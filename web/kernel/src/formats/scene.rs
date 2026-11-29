//! The `.V4S` / `.SCM` / Vista `.DEM` scene codec.
//!
//! One model for both on-disk variants (docs/formats/v4s.md):
//!
//! * `vp4`   — magic `VP4 DEM File`, little-endian 0x400-byte header with
//!   section offsets (every bundled `Scenes/*.V4S` and `*.SCM`);
//! * `vista` — magic `Vista DEM File`, big-endian 0x800-byte header, elevation
//!   rows at 0x800 (the bundled `startup.v4s`, VistaScape `.DEM` landscapes).
//!
//! `Scene::to_bytes` reproduces the input byte for byte, including the saver's
//! section order and the PackBits/delta row encoding. The reference
//! implementation is `tools/formats/v4s.py`; `tests/v4s_roundtrip.rs` checks
//! every bundled file against it.
//!
//! # The JSON meta block
//!
//! `Scene::meta` mirrors the `scene.json` that `v4s.py dump` writes (same keys,
//! snake_case) so the two can be compared field by field:
//!
//! ```text
//! format, header{}, header_extra{}, file_size,
//! colors{entries[[0,R,G,B] x256]}, attributes{entries[[5 bytes] x256]},
//! palette[[4] x256], cloud_colors[[4] x256],
//! objects_raw (hex), objects_offset, background_name, background_name_raw (hex),
//! foreground_name, foreground_name_raw (hex), path_raw (hex), path_nodes
//! ```
//!
//! `objects_offset` is VistaScape's own key (not in `v4s.py`): the file offset
//! `objects_raw` was read from, absent when VistaScape built the section (see
//! `write_vp4`).
//!
//! Grids travel beside the JSON as raw little-endian payloads (see
//! `to_container`), never inside it.

use serde_json::{Map, Value};

use crate::textures::relocate_level0_pointers;

use super::header::{self, hex_decode, hex_encode, latin1_to_string, string_to_latin1};
use super::rows;
use super::v4s_fields::{
    Field, VISTA_FIELDS, VISTA_SECTION_KEYS, VP4_FIELDS, VP4_SECTION_KEYS, VP4_STRINGS,
};

pub const VP4_MAGIC: &[u8] = b"VP4 DEM File";
pub const VISTA_MAGIC: &[u8] = b"Vista DEM File";
pub const VP4_HEADER_SIZE: usize = 0x400;
pub const VISTA_HEADER_SIZE: usize = 0x800;
pub const COLOR_TABLE_SIZE: usize = 0x400;
pub const ATTRIBUTE_TABLE_SIZE: usize = 0x500;
pub const NAME_SIZE: usize = 0x80;
pub const PATH_SIZE: usize = 0x50 + 0x9c40;
pub const CLOUD_SIZE: usize = 256;

/// Largest grid side (`width`/`height` header field, buffer samples) the
/// reader accepts. The largest real tier is the hidden OhMyGod 4098 buffer
/// (docs/architecture.md rule 1); the cap doubles that for headroom
/// (`2 * 4096 + 2`) and keeps a corrupt header from asking for gigabytes.
pub const MAX_SCENE_DIM: usize = 8194;

/// Validate a `width`/`height` header value: 1..=[`MAX_SCENE_DIM`].
fn scene_dim(key: &str, value: i32) -> Result<usize, String> {
    if value <= 0 || value as usize > MAX_SCENE_DIM {
        return Err(format!(
            "scene {key} {value} is outside 1..={MAX_SCENE_DIM}"
        ));
    }
    Ok(value as usize)
}

/// `width * height * bytes`, refusing an overflow.
fn grid_bytes(width: usize, height: usize, bytes: usize) -> Result<usize, String> {
    width
        .checked_mul(height)
        .and_then(|n| n.checked_mul(bytes))
        .ok_or_else(|| format!("grid {width}x{height} is too large"))
}

/// Element type of a grid payload.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Dtype {
    /// Signed 16-bit, little-endian in the container (big-endian in the file).
    I16,
    /// Unsigned 8-bit (cloud bitmap).
    U8,
}

impl Dtype {
    pub fn name(self) -> &'static str {
        match self {
            Dtype::I16 => "i16",
            Dtype::U8 => "u8",
        }
    }

    pub fn from_name(name: &str) -> Result<Self, String> {
        match name {
            "i16" => Ok(Dtype::I16),
            "u8" => Ok(Dtype::U8),
            other => Err(format!("unknown grid dtype {other:?}")),
        }
    }
}

/// One grid section: heights, colormap, shademap or the cloud bitmap.
#[derive(Clone, Debug)]
pub struct Grid {
    pub name: String,
    pub dtype: Dtype,
    pub width: usize,
    pub height: usize,
    /// Row-major payload, `width * height * dtype.width()` bytes.
    pub data: Vec<u8>,
}

impl Grid {
    pub fn new(name: &str, dtype: Dtype, width: usize, height: usize, data: Vec<u8>) -> Self {
        Grid {
            name: name.to_owned(),
            dtype,
            width,
            height,
            data,
        }
    }

    /// The payload as little-endian i16 samples (panics on a `u8` grid).
    pub fn as_i16(&self) -> Vec<i16> {
        self.data
            .as_chunks::<2>()
            .0
            .iter()
            .map(|c| i16::from_le_bytes(*c))
            .collect()
    }

    pub fn from_i16(name: &str, width: usize, height: usize, values: &[i16]) -> Self {
        Grid::new(name, Dtype::I16, width, height, i16_le_bytes(values))
    }
}

/// A parsed scene: JSON metadata plus the optional grids.
#[derive(Clone, Debug)]
pub struct Scene {
    pub meta: Value,
    pub grids: Vec<Grid>,
}

fn words_to_json(data: &[u8], stride: usize, count: usize) -> Value {
    data.chunks_exact(stride)
        .take(count)
        .map(|row| row.iter().map(|&b| Value::from(b)).collect::<Value>())
        .collect()
}

/// Little-endian bytes of int16 samples.
fn i16_le_bytes(values: &[i16]) -> Vec<u8> {
    let mut out = Vec::with_capacity(values.len() * 2);
    for v in values {
        out.extend_from_slice(&v.to_le_bytes());
    }
    out
}

/// Big-endian bytes of int16 samples.
fn i16_be_bytes(values: &[i16]) -> Vec<u8> {
    let mut out = Vec::with_capacity(values.len() * 2);
    for v in values {
        out.extend_from_slice(&v.to_be_bytes());
    }
    out
}

fn json_words(value: &Value, stride: usize, count: usize) -> Result<Vec<u8>, String> {
    let entries = value
        .as_array()
        .ok_or_else(|| "expected an array of colour entries".to_owned())?;
    if entries.len() != count {
        return Err(format!("expected {count} entries, found {}", entries.len()));
    }
    let mut out = Vec::with_capacity(count * stride);
    for entry in entries {
        let row = entry.as_array().ok_or("entry is not an array")?;
        for i in 0..stride {
            let v = row.get(i).map(header::as_u8).unwrap_or(0);
            out.push(v);
        }
    }
    Ok(out)
}

impl Scene {
    /// Parse a `.V4S`, `.SCM` or Vista `.DEM` file.
    pub fn from_bytes(data: &[u8]) -> Result<Scene, String> {
        if data.starts_with(VP4_MAGIC) {
            Self::read_vp4(data)
        } else if data.starts_with(VISTA_MAGIC) {
            Self::read_vista(data)
        } else {
            Err("not a legacy landscape scene (bad magic)".to_owned())
        }
    }

    fn read_vp4(data: &[u8]) -> Result<Scene, String> {
        let parsed = header::parse(data, VP4_STRINGS, VP4_FIELDS, false, VP4_HEADER_SIZE)?;
        let compression = parsed
            .fields
            .get("compression")
            .map(header::as_i32)
            .unwrap_or(0);
        if (compression >> 24) & 7 != 0 {
            return Err(
                "scrambled rows (compression mode != 0) are not readable by the legacy reader either".to_owned(),
            );
        }
        let width = parsed.fields.get("width").map(header::as_i32).unwrap_or(0);
        let height = parsed.fields.get("height").map(header::as_i32).unwrap_or(0);
        let has_grid_section = ["ofs_heights", "ofs_colormap", "ofs_shademap"]
            .iter()
            .any(|k| parsed.fields.get(*k).map(header::as_i32).unwrap_or(0) > 0);
        // A header-only scene (e.g. a `.SCM`) may carry any dimensions; they
        // only matter when a grid section is read.
        let (width, height) = if has_grid_section {
            (scene_dim("width", width)?, scene_dim("height", height)?)
        } else {
            (width.max(0) as usize, height.max(0) as usize)
        };
        let mut scene = Scene::with_header("vp4", parsed, data.len());
        scene.read_sections(data, width, height, compression & 1 != 0, VP4_SECTION_KEYS)?;
        Ok(scene)
    }

    fn read_vista(data: &[u8]) -> Result<Scene, String> {
        // Both variants share the three fixed strings (magic, name,
        // description); only the field table and byte order differ.
        let mut parsed = header::parse(data, VP4_STRINGS, VISTA_FIELDS, true, VP4_HEADER_SIZE)?;
        // the implementation: the loader copies the first leaf byte to all four flags.
        if let Some(leaves) = parsed.fields.get("tree1_leaves").cloned() {
            for key in ["tree2_leaves", "tree3_leaves", "tree4_leaves"] {
                parsed.fields.insert(key.to_owned(), leaves.clone());
            }
        }
        // the implementation: a flags dword of 0 forces 258 x 258 and skips the optional
        // sections, whatever the header's width/height/offsets say.
        let flags = parsed
            .fields
            .get("has_landscape")
            .map(header::as_i32)
            .unwrap_or(0);
        let dim = |key: &str| match parsed.fields.get(key).map(header::as_i32).unwrap_or(0) {
            n if flags == 0 || n == 0 => Ok(258),
            n => scene_dim(key, n),
        };
        let width = dim("width")?;
        let height = dim("height")?;
        let compression = parsed
            .fields
            .get("compression")
            .map(header::as_i32)
            .unwrap_or(0);
        let mut scene = Scene::with_header("vista", parsed, data.len());
        if data.len() < VISTA_HEADER_SIZE {
            return Err("Vista file is shorter than its 0x800-byte header".to_owned());
        }
        scene.set_meta(
            "colors",
            object_with_entries(words_to_json(
                &data[VP4_HEADER_SIZE..VISTA_HEADER_SIZE],
                4,
                256,
            )),
        );
        // The Vista loader reads elevations unconditionally, whatever
        // `has_landscape` says.
        let compressed = compression & 1 != 0;
        let (heights, _) = decode_heights(data, VISTA_HEADER_SIZE, width, height, compressed)?;
        scene
            .grids
            .push(Grid::from_i16("heights", width, height, &heights));
        if flags & 1 != 0 {
            scene.read_sections(data, width, height, compressed, VISTA_SECTION_KEYS)?;
        }
        Ok(scene)
    }

    /// A scene holding just the parsed header block.
    fn with_header(format: &str, parsed: header::ParsedHeader, file_size: usize) -> Scene {
        let mut meta = Map::new();
        meta.insert("format".to_owned(), Value::from(format));
        meta.insert("header".to_owned(), Value::Object(parsed.fields));
        meta.insert("header_extra".to_owned(), Value::Object(parsed.extra));
        meta.insert("file_size".to_owned(), Value::from(file_size as u64));
        Scene {
            meta: Value::Object(meta),
            grids: Vec::new(),
        }
    }

    fn set_meta(&mut self, key: &str, value: Value) {
        if let Value::Object(map) = &mut self.meta {
            map.insert(key.to_owned(), value);
        }
    }

    fn header(&self) -> Option<&Map<String, Value>> {
        self.meta.get("header").and_then(Value::as_object)
    }

    /// An owned copy of the header object for the writer to fill with the
    /// section offsets.
    fn header_to_write(&self) -> Result<Map<String, Value>, String> {
        self.header()
            .cloned()
            .ok_or_else(|| "scene meta has no header object".to_owned())
    }

    /// Build the header block from `fields` and the preserved `header_extra`.
    fn build_header(
        &self,
        fields: &Map<String, Value>,
        table: &[Field],
        big_endian: bool,
    ) -> Result<Vec<u8>, String> {
        let empty = Map::new();
        let extra = self
            .meta
            .get("header_extra")
            .and_then(Value::as_object)
            .unwrap_or(&empty);
        header::build(
            fields,
            extra,
            VP4_STRINGS,
            table,
            big_endian,
            VP4_HEADER_SIZE,
        )
    }

    /// The header object for writing; a container without one (malformed or
    /// hand-built JSON) is an error, not a panic.
    fn header_field(&self, key: &str) -> Option<&Value> {
        self.header().and_then(|h| h.get(key))
    }

    /// Header field as an integer (0 when absent).
    pub fn header_i32(&self, key: &str) -> i32 {
        self.header_field(key).map(header::as_i32).unwrap_or(0)
    }

    /// Whether the scene carries a grid with this name.
    pub fn grid(&self, name: &str) -> Option<&Grid> {
        self.grids.iter().find(|g| g.name == name)
    }

    fn read_sections(
        &mut self,
        data: &[u8],
        width: usize,
        height: usize,
        compressed: bool,
        keys: &[&str],
    ) -> Result<(), String> {
        for key in keys {
            let offset = self.header_i32(key);
            if offset <= 0 {
                continue;
            }
            let offset = offset as usize;
            if offset >= data.len() {
                return Err(format!("section {key} starts past the end of the file"));
            }
            let name = key.trim_start_matches("ofs_");
            match name {
                "colors" => {
                    let raw = slice(data, offset, COLOR_TABLE_SIZE)?;
                    self.set_meta("colors", object_with_entries(words_to_json(raw, 4, 256)));
                }
                "attributes" => {
                    let raw = slice(data, offset, ATTRIBUTE_TABLE_SIZE)?;
                    self.set_meta(
                        "attributes",
                        object_with_entries(words_to_json(raw, 5, 256)),
                    );
                }
                "objects" => {
                    let next = self
                        .header()
                        .into_iter()
                        .flatten()
                        .filter(|(k, _)| k.starts_with("ofs_"))
                        .map(|(_, v)| header::as_i32(v))
                        .filter(|v| *v > offset as i32)
                        .min()
                        .unwrap_or(data.len() as i32) as usize;
                    let end = next.clamp(offset, data.len());
                    let raw = &data[offset..end];
                    self.set_meta("objects_raw", Value::from(hex_encode(raw)));
                    // The bytes are verbatim, so any embedded level-0 pointers
                    // are absolute for this offset (see `write_vp4`).
                    self.set_meta("objects_offset", Value::from(offset as u64));
                }
                "heights" => {
                    let (values, _) = decode_heights(data, offset, width, height, compressed)?;
                    self.grids
                        .push(Grid::from_i16("heights", width, height, &values));
                }
                "colormap" | "shademap" => {
                    let (values, _) = decode_words(data, offset, width, height, compressed)?;
                    self.grids
                        .push(Grid::from_i16(name, width, height, &values));
                }
                "palette" | "cloud_colors" => {
                    let raw = slice(data, offset, COLOR_TABLE_SIZE)?;
                    self.set_meta(name, words_to_json(raw, 4, 256));
                }
                "clouds" => {
                    let (pixels, _) = decode_clouds(data, offset, compressed)?;
                    self.grids.push(Grid::new(
                        "clouds",
                        Dtype::U8,
                        CLOUD_SIZE,
                        CLOUD_SIZE,
                        pixels,
                    ));
                }
                "background_name" | "foreground_name" => {
                    let raw = slice(data, offset, NAME_SIZE)?;
                    let text = latin1_to_string(raw);
                    let mut canon = string_to_latin1(&text);
                    canon.resize(NAME_SIZE, 0);
                    self.set_meta(name, Value::from(text));
                    if raw != canon.as_slice() {
                        self.set_meta(&format!("{name}_raw"), Value::from(hex_encode(raw)));
                    }
                }
                "path" => {
                    let raw = slice(data, offset, PATH_SIZE)?;
                    let nodes = if raw.len() >= 4 {
                        i32::from_le_bytes([raw[0], raw[1], raw[2], raw[3]])
                    } else {
                        0
                    };
                    self.set_meta("path_raw", Value::from(hex_encode(raw)));
                    self.set_meta("path_nodes", Value::from(nodes));
                }
                other => return Err(format!("unknown section {other}")),
            }
        }
        Ok(())
    }

    /// Serialise back to the renderer format.
    pub fn to_bytes(&self) -> Result<Vec<u8>, String> {
        if self.header().is_none() {
            return Err("scene meta has no header object".to_owned());
        }
        match self.meta.get("format").and_then(Value::as_str) {
            Some("vp4") => self.write_vp4(),
            Some("vista") => self.write_vista(),
            other => Err(format!("unknown scene format {other:?}")),
        }
    }

    fn present(&self, name: &str) -> bool {
        match name {
            "heights" | "colormap" | "shademap" | "clouds" => self.grid(name).is_some(),
            "colors" | "attributes" | "palette" | "cloud_colors" | "background_name"
            | "foreground_name" => self.meta.get(name).is_some(),
            _ => self.meta.get(format!("{name}_raw")).is_some(),
        }
    }

    fn section_bytes(
        &self,
        name: &str,
        width: usize,
        height: usize,
        compressed: bool,
    ) -> Result<Vec<u8>, String> {
        match name {
            "colors" | "attributes" | "palette" | "cloud_colors" => {
                let stride = if name == "attributes" { 5 } else { 4 };
                let value = self
                    .meta
                    .get(name)
                    .ok_or_else(|| format!("scene has no {name}"))?;
                let entries = value
                    .get("entries")
                    .cloned()
                    .unwrap_or_else(|| value.clone());
                json_words(&entries, stride, 256)
            }
            "objects" | "path" => {
                let text = self
                    .meta
                    .get(format!("{name}_raw"))
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                hex_decode(text)
            }
            "heights" => {
                let grid = self.grid("heights").ok_or("scene has no heights")?;
                encode_heights(&grid.as_i16(), width, height, compressed)
            }
            "colormap" | "shademap" => {
                let grid = self
                    .grid(name)
                    .ok_or_else(|| format!("scene has no {name}"))?;
                encode_words(&grid.as_i16(), width, height, compressed)
            }
            "clouds" => {
                let grid = self.grid("clouds").ok_or("scene has no clouds")?;
                encode_clouds(&grid.data, compressed)
            }
            "background_name" | "foreground_name" => {
                if let Some(raw) = self.meta.get(format!("{name}_raw")).and_then(Value::as_str) {
                    return hex_decode(raw);
                }
                let text = self
                    .meta
                    .get(name)
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let mut bytes = string_to_latin1(text);
                bytes.resize(NAME_SIZE, 0);
                Ok(bytes)
            }
            other => Err(format!("unknown section {other}")),
        }
    }

    /// The heights grid's own dimensions, validated like a header value.
    fn heights_dims(&self) -> Result<Option<(usize, usize)>, String> {
        let Some(grid) = self.grid("heights") else {
            return Ok(None);
        };
        let as_dim = |key: &str, n: usize| scene_dim(key, i32::try_from(n).unwrap_or(-1));
        Ok(Some((
            as_dim("heights width", grid.width)?,
            as_dim("heights height", grid.height)?,
        )))
    }

    /// Point the header's `width`/`height` at the heights grid the file will
    /// carry, keeping a value that already decodes to it (`keep`) so an
    /// unchanged scene stays byte-identical.
    fn sync_dims(
        fields: &mut Map<String, Value>,
        dims: (usize, usize),
        keep: impl Fn(i32, usize) -> bool,
    ) {
        for (key, dim) in [("width", dims.0), ("height", dims.1)] {
            let stored = fields.get(key).map(header::as_i32).unwrap_or(0);
            if !keep(stored, dim) {
                fields.insert(key.to_owned(), Value::from(dim as i64));
            }
        }
    }

    fn write_vp4(&self) -> Result<Vec<u8>, String> {
        let mut fields = self.header_to_write()?;
        // The heights grid defines the landscape size; the header must
        // describe it or the reader would decode the rows at the wrong width.
        let (width, height) = if let Some(dims) = self.heights_dims()? {
            Self::sync_dims(&mut fields, dims, |stored, dim| stored == dim as i32);
            dims
        } else if ["colormap", "shademap"]
            .iter()
            .any(|name| self.grid(name).is_some())
        {
            (
                scene_dim("width", self.header_i32("width"))?,
                scene_dim("height", self.header_i32("height"))?,
            )
        } else {
            (0, 0)
        };
        let compressed = self.header_i32("compression") & 1 != 0;
        // The saver's order.
        let order = [
            "colors",
            "attributes",
            "objects",
            "heights",
            "colormap",
            "shademap",
            "palette",
            "clouds",
            "cloud_colors",
            "background_name",
            "foreground_name",
            "path",
        ];
        let mut body: Vec<u8> = Vec::new();
        for name in order {
            let key = format!("ofs_{name}");
            if self.present(name) {
                let offset = VP4_HEADER_SIZE + body.len();
                fields.insert(key, Value::from(offset as i64));
                let mut bytes = self.section_bytes(name, width, height, compressed)?;
                // The embedded-texture table's level-0 pointers are file
                // offsets, and only here is the section's own offset known.
                // A table this port built (`objectsSectionFromTextures`)
                // carries section-relative pointers and no `objects_offset`:
                // add the offset. A section copied verbatim from a file
                // carries the absolute pointers for the offset it was read
                // from (`objects_offset`): move them only by the distance the
                // section moved, so an unchanged layout is byte-identical.
                if name == "objects" {
                    let from = self
                        .meta
                        .get("objects_offset")
                        .and_then(Value::as_i64)
                        .unwrap_or(0);
                    relocate_level0_pointers(&mut bytes, offset as i64 - from);
                }
                body.extend_from_slice(&bytes);
            } else {
                fields.insert(key, Value::from(0));
            }
        }
        let mut out = self.build_header(&fields, VP4_FIELDS, false)?;
        out.extend_from_slice(&body);
        Ok(out)
    }

    fn write_vista(&self) -> Result<Vec<u8>, String> {
        let mut fields = self.header_to_write()?;
        // The grid size follows the reader's rule (`read_vista`, the implementation): a
        // flags dword of 0 means 258 x 258 whatever `width`/`height` say (so a
        // heights-only GUI export of a larger landscape, or junk in those
        // fields, still loads), and so does a zero dimension. The writer must
        // use the same rule, or a file that loads could not be saved back.
        let flags = self.header_i32("has_landscape");
        let (width, height) = if let Some(dims) = self.heights_dims()? {
            if flags == 0 {
                if dims != (258, 258) {
                    return Err(format!(
                        "a Vista file with a zero flags dword always loads as 258 x 258; \
                         set has_landscape to write a {} x {} grid",
                        dims.0, dims.1
                    ));
                }
            } else {
                Self::sync_dims(&mut fields, dims, |stored, dim| {
                    stored == dim as i32 || (stored == 0 && dim == 258)
                });
            }
            dims
        } else {
            let dim = |key: &str| match self.header_i32(key) {
                n if flags == 0 || n == 0 => Ok(258),
                n => scene_dim(key, n),
            };
            if ["colormap", "shademap"]
                .iter()
                .any(|name| self.grid(name).is_some())
            {
                (dim("width")?, dim("height")?)
            } else {
                (258, 258)
            }
        };
        let compressed = self.header_i32("compression") & 1 != 0;
        let mut body: Vec<u8> = Vec::new();
        if let Some(grid) = self.grid("heights") {
            body.extend_from_slice(&encode_heights(&grid.as_i16(), width, height, compressed)?);
        }
        for name in [
            "colormap",
            "shademap",
            "palette",
            "clouds",
            "cloud_colors",
            "background_name",
            "foreground_name",
        ] {
            let key = format!("ofs_{name}");
            if self.present(name) {
                let offset = VISTA_HEADER_SIZE + body.len();
                fields.insert(key, Value::from(offset as i64));
                body.extend_from_slice(&self.section_bytes(name, width, height, compressed)?);
            } else {
                fields.insert(key, Value::from(0));
            }
        }
        let mut out = self.build_header(&fields, VISTA_FIELDS, true)?;
        out.extend_from_slice(&self.section_bytes("colors", width, height, compressed)?);
        out.extend_from_slice(&body);
        Ok(out)
    }

    /// Serialise to the worker-boundary container: a 4-byte little-endian JSON
    /// length, the JSON meta (with a `grids` descriptor array), then each grid
    /// payload in descriptor order.
    pub fn to_container(&self) -> Result<Vec<u8>, String> {
        let mut meta = self.meta.clone();
        let descriptors: Vec<Value> = self
            .grids
            .iter()
            .map(|g| {
                let mut d = Map::new();
                d.insert("name".to_owned(), Value::from(g.name.clone()));
                d.insert("dtype".to_owned(), Value::from(g.dtype.name()));
                d.insert("width".to_owned(), Value::from(g.width as u64));
                d.insert("height".to_owned(), Value::from(g.height as u64));
                d.insert("byte_length".to_owned(), Value::from(g.data.len() as u64));
                Value::Object(d)
            })
            .collect();
        if let Value::Object(map) = &mut meta {
            map.insert("grids".to_owned(), Value::Array(descriptors));
        }
        let text = serde_json::to_vec(&meta).map_err(|e| e.to_string())?;
        let mut out = Vec::with_capacity(
            4 + text.len() + self.grids.iter().map(|g| g.data.len()).sum::<usize>(),
        );
        out.extend_from_slice(&(text.len() as u32).to_le_bytes());
        out.extend_from_slice(&text);
        for grid in &self.grids {
            out.extend_from_slice(&grid.data);
        }
        Ok(out)
    }

    /// Parse the container written by [`Scene::to_container`].
    pub fn from_container(bytes: &[u8]) -> Result<Scene, String> {
        if bytes.len() < 4 {
            return Err("scene container is shorter than its header".to_owned());
        }
        let len = u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as usize;
        if len > bytes.len() - 4 {
            return Err("scene container JSON length runs past the buffer".to_owned());
        }
        let meta: Value =
            serde_json::from_slice(&bytes[4..4 + len]).map_err(|e| format!("scene JSON: {e}"))?;
        let descriptors = meta
            .get("grids")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mut at = 4 + len;
        let mut grids = Vec::with_capacity(descriptors.len());
        for d in descriptors {
            let name = d.get("name").and_then(Value::as_str).unwrap_or_default();
            let dtype = Dtype::from_name(d.get("dtype").and_then(Value::as_str).unwrap_or("i16"))?;
            let width = d.get("width").and_then(Value::as_u64).unwrap_or(0) as usize;
            let height = d.get("height").and_then(Value::as_u64).unwrap_or(0) as usize;
            let byte_length = d.get("byte_length").and_then(Value::as_u64).unwrap_or(0) as usize;
            if byte_length > bytes.len() - at {
                return Err(format!("grid {name} runs past the container"));
            }
            grids.push(Grid::new(
                name,
                dtype,
                width,
                height,
                bytes[at..at + byte_length].to_vec(),
            ));
            at += byte_length;
        }
        let mut meta = meta;
        if let Value::Object(map) = &mut meta {
            map.remove("grids");
        }
        Ok(Scene { meta, grids })
    }
}

fn object_with_entries(entries: Value) -> Value {
    let mut map = Map::new();
    map.insert("entries".to_owned(), entries);
    Value::Object(map)
}

fn slice(data: &[u8], offset: usize, size: usize) -> Result<&[u8], String> {
    if offset.checked_add(size).is_none_or(|end| end > data.len()) {
        return Err(format!(
            "section at {offset:#x} needs {size} bytes, file has {}",
            data.len()
        ));
    }
    Ok(&data[offset..offset + size])
}

/// Decode the elevation section: delta rows, PackBits, or plain little-endian
/// int16 when uncompressed.
pub fn decode_heights(
    data: &[u8],
    pos: usize,
    width: usize,
    height: usize,
    compressed: bool,
) -> Result<(Vec<i16>, usize), String> {
    let n = grid_bytes(width, height, 2)?;
    if !compressed {
        let raw = slice(data, pos, n)?;
        let values = raw
            .as_chunks::<2>()
            .0
            .iter()
            .map(|c| i16::from_le_bytes(*c))
            .collect();
        return Ok((values, pos + n));
    }
    let (rows, end) = rows::read_rows(data, pos, height)?;
    // Grow row by row: every row must decode before the next is allocated, so
    // a short file with a large declared width cannot reserve the whole grid.
    let mut grid = Vec::new();
    for row in &rows {
        let decoded = rows::delta_decode(&rows::packbits_decode(row), width)?;
        grid.extend_from_slice(&decoded);
    }
    Ok((grid, end))
}

/// Decode a colour-map or shade-map section: big-endian int16 per cell,
/// PackBits per row.
pub fn decode_words(
    data: &[u8],
    pos: usize,
    width: usize,
    height: usize,
    compressed: bool,
) -> Result<(Vec<i16>, usize), String> {
    let n = grid_bytes(width, height, 2)?;
    if !compressed {
        let raw = slice(data, pos, n)?;
        let values = raw
            .as_chunks::<2>()
            .0
            .iter()
            .map(|c| i16::from_be_bytes(*c))
            .collect();
        return Ok((values, pos + n));
    }
    let (rows, end) = rows::read_rows(data, pos, height)?;
    let mut grid = Vec::new();
    for (y, row) in rows.iter().enumerate() {
        let raw = rows::packbits_decode(row);
        if raw.len() != width * 2 {
            return Err(format!(
                "row {y}: {} bytes, expected {}",
                raw.len(),
                width * 2
            ));
        }
        grid.extend(
            raw.as_chunks::<2>()
                .0
                .iter()
                .map(|c| i16::from_be_bytes(*c)),
        );
    }
    Ok((grid, end))
}

/// Decode the 256 × 256 cloud bitmap.
pub fn decode_clouds(
    data: &[u8],
    pos: usize,
    compressed: bool,
) -> Result<(Vec<u8>, usize), String> {
    if !compressed {
        let n = CLOUD_SIZE * CLOUD_SIZE;
        return Ok((slice(data, pos, n)?.to_vec(), pos + n));
    }
    let (rows, end) = rows::read_rows(data, pos, CLOUD_SIZE)?;
    let mut grid = Vec::with_capacity(CLOUD_SIZE * CLOUD_SIZE);
    // Check each row as it decodes: one PackBits row can expand to 129 bytes
    // per 2 input bytes, and joining 256 of them before the length test let a
    // ~17 MB section reserve ~1 GB (a wasm32 abort, not an error).
    for (y, row) in rows.iter().enumerate() {
        let decoded = rows::packbits_decode(row);
        if decoded.len() != CLOUD_SIZE {
            return Err(format!(
                "cloud row {y}: {} bytes, expected {CLOUD_SIZE}",
                decoded.len()
            ));
        }
        grid.extend_from_slice(&decoded);
    }
    Ok((grid, end))
}

pub fn encode_heights(
    values: &[i16],
    width: usize,
    height: usize,
    compressed: bool,
) -> Result<Vec<u8>, String> {
    if values.len() != width * height {
        return Err(format!(
            "heights have {} samples, grid is {width}x{height}",
            values.len()
        ));
    }
    if !compressed {
        return Ok(i16_le_bytes(values));
    }
    let mut out = Vec::new();
    for y in 0..height {
        let row = &values[y * width..(y + 1) * width];
        out.extend_from_slice(&rows::frame(&rows::packbits_encode(&rows::delta_encode(
            row,
        ))));
    }
    Ok(out)
}

pub fn encode_words(
    values: &[i16],
    width: usize,
    height: usize,
    compressed: bool,
) -> Result<Vec<u8>, String> {
    if values.len() != width * height {
        return Err(format!(
            "grid has {} samples, expected {width}x{height}",
            values.len()
        ));
    }
    if !compressed {
        return Ok(i16_be_bytes(values));
    }
    let mut out = Vec::new();
    for y in 0..height {
        let row = &values[y * width..(y + 1) * width];
        out.extend_from_slice(&rows::frame(&rows::packbits_encode(&i16_be_bytes(row))));
    }
    Ok(out)
}

pub fn encode_clouds(pixels: &[u8], compressed: bool) -> Result<Vec<u8>, String> {
    if pixels.len() != CLOUD_SIZE * CLOUD_SIZE {
        return Err(format!(
            "cloud bitmap has {} bytes, expected {}",
            pixels.len(),
            CLOUD_SIZE * CLOUD_SIZE
        ));
    }
    if !compressed {
        return Ok(pixels.to_vec());
    }
    let mut out = Vec::new();
    for row in pixels.as_chunks::<CLOUD_SIZE>().0 {
        out.extend_from_slice(&rows::frame(&rows::packbits_encode(row)));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_a_foreign_file() {
        assert!(Scene::from_bytes(b"not a scene at all").is_err());
    }

    #[test]
    fn decode_heights_rejects_trailing_bytes_in_a_row() {
        // Width 2: a big-endian start word plus one delta is the whole row; a
        // second delta is extra and must fail like `decode_words`' row length.
        let exact = rows::frame(&rows::packbits_encode(&[0x00, 0x00, 0x01]));
        assert!(decode_heights(&exact, 0, 2, 1, true).is_ok());
        let trailing = rows::frame(&rows::packbits_encode(&[0x00, 0x00, 0x01, 0x02]));
        assert!(decode_heights(&trailing, 0, 2, 1, true).is_err());
    }

    #[test]
    fn decode_clouds_rejects_a_row_of_the_wrong_length() {
        let rows_of = |bad: Option<(usize, usize)>| {
            let mut out = Vec::new();
            for y in 0..CLOUD_SIZE {
                let len = match bad {
                    Some((row, n)) if row == y => n,
                    _ => CLOUD_SIZE,
                };
                out.extend_from_slice(&rows::frame(&rows::packbits_encode(&vec![y as u8; len])));
            }
            out
        };
        let (pixels, end) = decode_clouds(&rows_of(None), 0, true).expect("exact rows");
        assert_eq!(end, rows_of(None).len());
        assert_eq!(pixels.len(), CLOUD_SIZE * CLOUD_SIZE);
        assert_eq!(pixels[CLOUD_SIZE], 1);
        // A short row and an over-long row are rejected as soon as they decode,
        // before the rest of the section is joined.
        let short = decode_clouds(&rows_of(Some((3, CLOUD_SIZE - 1))), 0, true);
        assert!(short.unwrap_err().contains("cloud row 3"));
        let long = decode_clouds(&rows_of(Some((3, CLOUD_SIZE + 1))), 0, true);
        assert!(long.unwrap_err().contains("cloud row 3"));
    }

    #[test]
    fn container_round_trips_meta_and_grids() {
        let mut scene = Scene {
            meta: Value::Object(Map::new()),
            grids: vec![
                Grid::from_i16("heights", 2, 2, &[1, -2, 3, -4]),
                Grid::new("clouds", Dtype::U8, 2, 2, vec![9, 8, 7, 6]),
            ],
        };
        scene.set_meta("format", Value::from("vp4"));
        let bytes = scene.to_container().unwrap();
        let back = Scene::from_container(&bytes).unwrap();
        assert_eq!(back.meta.get("format").and_then(Value::as_str), Some("vp4"));
        assert_eq!(back.grid("heights").unwrap().as_i16(), vec![1, -2, 3, -4]);
        assert_eq!(back.grid("clouds").unwrap().data, vec![9, 8, 7, 6]);
        assert_eq!(back.grid("heights").unwrap().width, 2);
    }

    fn vista_header(width: i32, height: i32, compressed: bool) -> Vec<u8> {
        let mut d = vec![0u8; VISTA_HEADER_SIZE];
        d[..VISTA_MAGIC.len()].copy_from_slice(VISTA_MAGIC);
        d[0x80..0x84].copy_from_slice(&i32::from(compressed).to_be_bytes());
        d[0x88..0x8c].copy_from_slice(&width.to_be_bytes());
        d[0x8c..0x90].copy_from_slice(&height.to_be_bytes());
        d
    }

    #[test]
    fn bad_dimensions_are_errors_not_panics() {
        for (w, h) in [
            (-2, 4),
            (4, -2),
            (i32::MIN, 4),
            (0x4000_0000, 4),
            (4, i32::MAX),
            (MAX_SCENE_DIM as i32 + 1, 4),
        ] {
            for compressed in [false, true] {
                let data = vista_header(w, h, compressed);
                assert!(
                    Scene::from_bytes(&data).is_err(),
                    "vista {w}x{h} compressed={compressed}"
                );
            }
        }
        // VP4: a grid section with a negative width.
        let mut vp4 = vec![0u8; VP4_HEADER_SIZE + 64];
        vp4[..VP4_MAGIC.len()].copy_from_slice(VP4_MAGIC);
        let field = |key: &str| {
            VP4_FIELDS
                .iter()
                .find(|f| f.key == key)
                .map(|f| f.offset)
                .unwrap()
        };
        vp4[field("width")..field("width") + 4].copy_from_slice(&(-3i32).to_le_bytes());
        vp4[field("height")..field("height") + 4].copy_from_slice(&4i32.to_le_bytes());
        vp4[field("ofs_heights")..field("ofs_heights") + 4]
            .copy_from_slice(&(VP4_HEADER_SIZE as i32).to_le_bytes());
        assert!(Scene::from_bytes(&vp4).is_err());
    }

    #[test]
    fn a_section_offset_near_usize_max_does_not_wrap() {
        assert!(slice(&[0u8; 8], usize::MAX - 1, 4).is_err());
        assert!(decode_heights(&[0u8; 8], 4, usize::MAX / 2, 4, false).is_err());
    }

    #[test]
    fn writing_a_container_without_a_header_is_an_error() {
        let mut scene = Scene {
            meta: Value::Object(Map::new()),
            grids: Vec::new(),
        };
        for format in ["vp4", "vista"] {
            scene.set_meta("format", Value::from(format));
            assert_eq!(
                scene.to_bytes().unwrap_err(),
                "scene meta has no header object"
            );
        }
        assert_eq!(scene.header_i32("width"), 0);
    }

    /// A Vista file: header with `flags` at 0x84, then 258 x 258 compressed
    /// elevation rows (what the reader decodes whenever `flags` is 0).
    fn vista_file(width: i32, height: i32, flags: i32) -> (Vec<u8>, Vec<i16>) {
        let mut data = vista_header(width, height, true);
        data[0x84..0x88].copy_from_slice(&flags.to_be_bytes());
        let values: Vec<i16> = (0..258 * 258).map(|i| ((i * 13) % 900) as i16).collect();
        data.extend_from_slice(&encode_heights(&values, 258, 258, true).unwrap());
        (data, values)
    }

    /// The reader forces 258 x 258 when the flags dword is 0, whatever the
    /// header's width/height say — e.g. a heights-only GUI export
    /// of a 514 landscape, or junk. The writer used the header values and
    /// refused (or mis-sized) the grid, so such a file loaded but could not be
    /// saved back.
    #[test]
    fn a_vista_file_with_zero_flags_saves_back_whatever_its_header_dims() {
        for (w, h) in [(514, 514), (-7, 3), (i32::MAX, 0), (258, 258), (0, 0)] {
            let (data, values) = vista_file(w, h, 0);
            let scene = Scene::from_bytes(&data).unwrap_or_else(|e| panic!("{w}x{h}: {e}"));
            assert_eq!(scene.grid("heights").unwrap().as_i16(), values);
            let written = scene.to_bytes().unwrap_or_else(|e| panic!("{w}x{h}: {e}"));
            assert_eq!(written, data, "{w}x{h}: not byte-identical");
            // Through the worker container too (the save path the app uses).
            let back = Scene::from_container(&scene.to_container().unwrap()).unwrap();
            assert_eq!(back.to_bytes().unwrap(), data, "{w}x{h}: container");
        }
    }

    /// The app's Vista export sets the full flags (`VISTA_HEADER_FLAGS`) and
    /// keeps the imported header, so a zero-flags file's junk width meets a
    /// 258 x 258 grid. The header must follow the grid, or the saved file
    /// would be decoded at the junk width.
    #[test]
    fn a_vista_export_writes_the_grid_dims_into_the_header() {
        let (data, values) = vista_file(514, 514, 0);
        let mut scene = Scene::from_bytes(&data).unwrap();
        if let Some(Value::Object(header)) = scene.meta.get_mut("header") {
            header.insert("has_landscape".to_owned(), Value::from(0x8000_001fu32));
        }
        let written = scene.to_bytes().expect("export");
        let again = Scene::from_bytes(&written).expect("reload");
        assert_eq!(again.header_i32("width"), 258);
        assert_eq!(again.header_i32("height"), 258);
        assert_eq!(again.grid("heights").unwrap().as_i16(), values);
        // A zero dimension already means 258 and is kept.
        let (data, _) = vista_file(0, 0, 1);
        let scene = Scene::from_bytes(&data).unwrap();
        assert_eq!(scene.to_bytes().unwrap(), data);
    }

    /// The one shape the Vista variant cannot store: flags 0 (always 258 x
    /// 258 on load) with a grid of another size. That is an error, not a file
    /// that would load as something else.
    #[test]
    fn a_zero_flags_vista_with_another_grid_size_is_an_error() {
        let (data, _) = vista_file(258, 258, 0);
        let mut scene = Scene::from_bytes(&data).unwrap();
        scene.grids[0] = Grid::from_i16("heights", 4, 4, &[0; 16]);
        assert!(scene.to_bytes().is_err());
    }

    /// VP4: the heights grid defines the size; a header that disagrees (an
    /// edited container) is rewritten instead of failing the export.
    #[test]
    fn a_vp4_export_writes_the_heights_dims_into_the_header() {
        let mut header = Map::new();
        header.insert("magic".to_owned(), Value::from("VP4 DEM File"));
        header.insert("width".to_owned(), Value::from(99));
        header.insert("height".to_owned(), Value::from(-1));
        header.insert("compression".to_owned(), Value::from(1));
        let mut meta = Map::new();
        meta.insert("format".to_owned(), Value::from("vp4"));
        meta.insert("header".to_owned(), Value::Object(header));
        let values: Vec<i16> = (0..12).collect();
        let scene = Scene {
            meta: Value::Object(meta),
            grids: vec![Grid::from_i16("heights", 4, 3, &values)],
        };
        let written = scene.to_bytes().expect("export");
        let again = Scene::from_bytes(&written).expect("reload");
        assert_eq!(
            (again.header_i32("width"), again.header_i32("height")),
            (4, 3)
        );
        assert_eq!(again.grid("heights").unwrap().as_i16(), values);
        // A grid the header cannot describe is still an error.
        let mut huge = scene.clone();
        huge.grids[0] = Grid::new("heights", Dtype::I16, MAX_SCENE_DIM + 1, 1, Vec::new());
        assert!(huge.to_bytes().is_err());
    }

    #[test]
    fn a_huge_header_extra_offset_does_not_overflow() {
        let (data, _) = vista_file(258, 258, 1);
        let mut scene = Scene::from_bytes(&data).unwrap();
        if let Some(Value::Object(extra)) = scene.meta.get_mut("header_extra") {
            extra.insert(format!("{:#x}", usize::MAX), Value::from("ffff"));
        }
        assert!(scene.to_bytes().is_ok());
    }

    #[test]
    fn words_section_round_trips() {
        let values: Vec<i16> = (0..16).map(|i| (i * 37) as i16).collect();
        let encoded = encode_words(&values, 4, 4, true).unwrap();
        let (decoded, _) = decode_words(&encoded, 0, 4, 4, true).unwrap();
        assert_eq!(decoded, values);
    }
}
