//! Synthetic scene images shared by the native codec tests.
//!
//! Everything here is built from the codec's own public model, so the tests do
//! not need an installation, a reference dump, or any file outside this crate.

#![allow(dead_code)]

use serde_json::{json, Value};
use vistascape_kernel::formats::{Grid, Scene};
use vistascape_kernel::textures::{ENTRY_STRIDE, TABLE_ENTRIES};

/// File-side dimensions of the synthetic landscape buffer (the `.V4S` stores
/// the `(h+2) x (w+2)` buffer, so the working grid is two smaller).
pub const FILE_WIDTH: usize = 10;
pub const FILE_HEIGHT: usize = 8;

/// A deterministic elevation buffer with a small valley and ridge.
pub fn heights() -> Vec<i16> {
    (0..FILE_WIDTH * FILE_HEIGHT)
        .map(|index| {
            let row = index / FILE_WIDTH;
            let col = index % FILE_WIDTH;
            let d = (row as i32 - 4).abs() + (col as i32 - 5).abs();
            (600 - d * 37) as i16
        })
        .collect()
}

fn words(width: usize, height: usize, salt: i32) -> Vec<i16> {
    (0..width * height)
        .map(|index| ((index as i32 * 29 + salt) % 512 - 256) as i16)
        .collect()
}

/// A 256-entry colour table as the JSON object the scene reader produces.
fn table(stride: usize, salt: u8) -> Value {
    let entries: Vec<Value> = (0..256)
        .map(|entry| {
            let row: Vec<Value> = (0..stride)
                .map(|column| Value::from((entry * 7 + column * 13) as u8 ^ salt))
                .collect();
            Value::Array(row)
        })
        .collect();
    json!({ "entries": entries })
}

/// A path block with a short node chain; the payload is intentionally opaque
/// to the scene codec, which preserves it verbatim.
pub fn path_raw(nodes: usize) -> Vec<u8> {
    let mut raw = vec![0u8; vistascape_kernel::formats::scene::PATH_SIZE];
    raw[0..4].copy_from_slice(&(nodes as i32).to_le_bytes());
    for node in 0..nodes.min(3) {
        let base = 0x50 + node * 0x28;
        raw[base..base + 4].copy_from_slice(&(node as f32 * 120.0).to_le_bytes());
        raw[base + 4..base + 8].copy_from_slice(&(node as f32 * 60.0).to_le_bytes());
        raw[base + 8..base + 12].copy_from_slice(&(300.0 + node as f32 * 20.0).to_le_bytes());
    }
    raw
}

/// The embedded-texture section: a full 256-slot table with two small mip
/// chains appended. Level-0 pointers use the section-relative convention the
/// writer accepts (the file offset is added when the section is laid out).
pub fn objects_section() -> Vec<u8> {
    const LEVELS: usize = 0x104;
    let mut section = vec![0u8; TABLE_ENTRIES * ENTRY_STRIDE];
    let mut blob = Vec::new();
    for (slot, side) in [(0x2dusize, 4usize), (0x2e, 8)] {
        let base = slot * ENTRY_STRIDE;
        section[base] = slot as u8;
        section[base + 2..base + 4].copy_from_slice(&100i16.to_le_bytes());
        let name = b"grass.tga\0";
        section[base + 4..base + 4 + name.len()].copy_from_slice(name);
        let mut offset = 0usize;
        for level in 0..9 {
            let level_side = (side >> level).max(1);
            let at = base + LEVELS + level * 0x10;
            section[at..at + 4].copy_from_slice(&(level_side as i32).to_le_bytes());
            section[at + 4..at + 8].copy_from_slice(&(level_side as i32).to_le_bytes());
            let (size, pointer) = if level == 0 {
                (
                    (level_side * level_side * 4) as i32,
                    (TABLE_ENTRIES * ENTRY_STRIDE + offset) as i32,
                )
            } else {
                (0, offset as i32)
            };
            section[at + 8..at + 12].copy_from_slice(&size.to_le_bytes());
            section[at + 12..at + 16].copy_from_slice(&pointer.to_le_bytes());
            blob.extend(std::iter::repeat_n(
                0x5a + slot as u8,
                level_side * level_side * 4,
            ));
            offset += level_side * level_side * 4;
        }
    }
    section.extend_from_slice(&blob);
    section
}

fn base_meta(format: &str, name: &str) -> Value {
    let magic = if format == "vista" {
        "Vista DEM File"
    } else {
        "VP4 DEM File"
    };
    json!({
        "format": format,
        "header": {
            "magic": magic,
            "name": name,
            "description": "synthetic test landscape",
            "compression": 0,
        },
        "header_extra": {},
        "colors": table(4, 0x11),
        "attributes": table(5, 0x22),
        "palette": table(4, 0x33),
        "cloud_colors": table(4, 0x44),
        "background_name": "sky.bmp",
        "foreground_name": "haze.bmp",
        "path_raw": to_hex(&path_raw(3)),
        "path_nodes": 3,
    })
}

/// A complete VP4 scene with every section except the object table.
pub fn vp4_scene() -> Scene {
    let heights = Grid::from_i16("heights", FILE_WIDTH, FILE_HEIGHT, &heights());
    let colormap = Grid::from_i16(
        "colormap",
        FILE_WIDTH,
        FILE_HEIGHT,
        &words(FILE_WIDTH, FILE_HEIGHT, 7),
    );
    let shademap = Grid::from_i16(
        "shademap",
        FILE_WIDTH,
        FILE_HEIGHT,
        &words(FILE_WIDTH, FILE_HEIGHT, 19),
    );
    Scene {
        meta: base_meta("vp4", "Synthetic VP4"),
        grids: vec![heights, colormap, shademap],
    }
}

/// The same scene plus an embedded-texture section.
pub fn vp4_scene_with_objects() -> Scene {
    let mut scene = vp4_scene();
    scene.meta.as_object_mut().unwrap().insert(
        "objects_raw".to_owned(),
        Value::from(to_hex(&objects_section())),
    );
    scene
}

/// A synthetic VP4 `.V4S` image.
pub fn vp4_bytes() -> Vec<u8> {
    vp4_scene().to_bytes().expect("synthetic VP4 scene writes")
}

/// A synthetic VP4 `.V4S` image carrying an embedded-texture table.
pub fn vp4_bytes_with_objects() -> Vec<u8> {
    vp4_scene_with_objects()
        .to_bytes()
        .expect("synthetic VP4 scene with objects writes")
}

/// A header-only VP4 image, the shape of a `.SCM` scheme.
pub fn scm_bytes() -> Vec<u8> {
    let scene = Scene {
        meta: base_meta("vp4", "Synthetic SCM"),
        grids: Vec::new(),
    };
    // A scheme has no landscape sections; keep only the header strings.
    let mut meta = scene.meta;
    if let Some(map) = meta.as_object_mut() {
        for key in [
            "colors",
            "attributes",
            "palette",
            "cloud_colors",
            "background_name",
            "foreground_name",
            "path_raw",
            "path_nodes",
        ] {
            map.remove(key);
        }
        map["header"]["width"] = Value::from(0);
        map["header"]["height"] = Value::from(0);
    }
    Scene {
        meta,
        grids: Vec::new(),
    }
    .to_bytes()
    .expect("synthetic SCM writes")
}

/// A synthetic Vista-endian scene with a small landscape.
pub fn vista_bytes() -> Vec<u8> {
    let mut meta = base_meta("vista", "Synthetic Vista");
    meta["header"]["has_landscape"] = Value::from(1);
    meta["header"]["width"] = Value::from(FILE_WIDTH as i64);
    meta["header"]["height"] = Value::from(FILE_HEIGHT as i64);
    Scene {
        meta,
        grids: vec![Grid::from_i16(
            "heights",
            FILE_WIDTH,
            FILE_HEIGHT,
            &heights(),
        )],
    }
    .to_bytes()
    .expect("synthetic Vista scene writes")
}

/// Lowercase hex, as the scene metadata stores opaque sections.
pub fn to_hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        use std::fmt::Write;
        let _ = write!(out, "{byte:02x}");
    }
    out
}

/// Reverse [`to_hex`] (used by the tests that edit opaque sections).
pub fn from_hex(text: &str) -> Vec<u8> {
    let digits: Vec<u8> = text.bytes().collect();
    let (pairs, rest) = digits.as_chunks::<2>();
    assert!(rest.is_empty(), "odd-length hex");
    pairs
        .iter()
        .map(|pair| {
            let hi = (pair[0] as char).to_digit(16).expect("hex digit") as u8;
            let lo = (pair[1] as char).to_digit(16).expect("hex digit") as u8;
            (hi << 4) | lo
        })
        .collect()
}
