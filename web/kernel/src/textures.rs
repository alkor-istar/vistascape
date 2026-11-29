//! The 256-slot texture table, its embedded mip chains and the surface-detail
//! noise (docs/architecture.md rules 1–8; specification
//! the algorithm specification).
//!
//! The renderer keeps one global array at : 256 entries of
//! [`ENTRY_STRIDE`] bytes indexed by colour slot, each holding the enable flag,
//! the Deformation value, the file name and nine mip-level records. The `.V4S`
//! "objects" section is that table followed by the embedded pixel blobs
//! (docs/formats/v4s.md §Textures section, D6 §2). Everything here is a pure
//! function of its inputs, so the table decodes identically natively and in
//! the browser.
//!
//! Pixels are 32-bit words `A<<24 | R<<16 | G<<8 | B` stored little-endian
//! (bytes `B, G, R, A`), top-down; the mip chain is the alpha-weighted 2×2 box
//! of  ([`build_mip_chain`]).

use serde::Serialize;

use crate::formats::header::latin1_to_string;

/// Bytes per table entry: `0x104` of header plus nine 16-byte level records.
pub const ENTRY_STRIDE: usize = 0x194;
/// Entries in the table (one per colour slot).
pub const TABLE_ENTRIES: usize = 256;
/// Mip levels per texture ( generates nine; the shader picks 0–7).
pub const MIP_LEVELS: usize = 9;
/// The Deformation default  writes into every entry.
pub const DEFORM_DEFAULT: i16 = 100;
/// The four road slots  forces to Deformation 0.
pub const ROAD_SLOTS: [usize; 4] = [0x58, 0x59, 0x5a, 0x5b];
/// The Deformation the road slots are forced to.
pub const ROAD_DEFORM: i16 = 0;

/// Dialog group → colour slots, in the dialogs' 4→1 order (rule 2).
pub const SLOT_MAP: &[(&str, &[u8])] = &[
    ("ground_snow", &[0x2d, 0x2c, 0x2b, 0x2a]),
    ("ground_bare", &[0x29, 0x28, 0x27, 0x26]),
    ("ground_under_tree", &[0x3b, 0x3a, 0x39, 0x38]),
    ("ground_cliff", &[0x31, 0x30, 0x2f, 0x2e]),
    ("water", &[0x37, 0x36, 0x35, 0x34, 0x33]),
    ("beach", &[0x32]),
    ("tree", &[0x22, 0x23, 0x24, 0x25]),
    ("sun", &[0x4d]),
    ("moon", &[0x4f]),
    ("house_top", &[0x54, 0x55, 0x56, 0x57]),
    ("house_front", &[0x44, 0x45, 0x46, 0x47]),
    ("house_side", &[0x50, 0x51, 0x52, 0x53]),
    ("road", &[0x58]),
];

/// Detail level → (preset A, preset B, `FrTextureSize`, `FrTextureDepth`)
/// (, rule 6).
pub const LEVEL_PRESETS: [(u8, u8, u32, u8); 5] = [
    (5, 4, 32000, 0),
    (6, 5, 20, 4),
    (7, 6, 15, 6),
    (8, 7, 10, 8),
    (8, 7, 7, 8),
];

/// Byte offsets of one table entry (rule 1).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct EntryLayout {
    /// u8: the slot is textured iff non-zero (the loader stores the slot index).
    pub flag: usize,
    /// i16: the Deformation value (UV jitter amplitude ×4).
    pub deform: usize,
    /// char\[0x100\]: the file name; empty means the slot is unused.
    pub name: usize,
    /// First of nine 16-byte level records.
    pub levels: usize,
    /// Bytes per level record: w, h, size, blob offset.
    pub level_record: usize,
    /// `levels + 9 * level_record`, which equals [`ENTRY_STRIDE`].
    pub end: usize,
}

/// The entry layout; `end == ENTRY_STRIDE`, i.e. the records fill the stride.
pub fn entry_layout() -> EntryLayout {
    EntryLayout {
        flag: 0x000,
        deform: 0x002,
        name: 0x004,
        levels: 0x104,
        level_record: 0x10,
        end: 0x104 + MIP_LEVELS * 0x10,
    }
}

/// The four values a detail level derives; `None` above Ultra.
pub fn level_presets(level: u8) -> Option<(u8, u8, u32, u8)> {
    LEVEL_PRESETS.get(level as usize).copied()
}

/// The depth-indexed gain table (, rule 5): `T[0] = large`,
/// `T[7] = small`, `T[i] = large + (small − large)·i/7` with C integer
/// division (truncation toward zero, so a falling ramp rounds up).
pub fn roughness_table(large: i32, small: i32) -> [i32; 8] {
    let mut table = [0i32; 8];
    table[0] = large;
    table[7] = small;
    let step = small as i64 - large as i64;
    for (i, slot) in table.iter_mut().enumerate().take(7).skip(1) {
        let q = (step.abs() * i as i64 / 7) as i32;
        *slot = large + if step >= 0 { q } else { -q };
    }
    table
}

/// : one LCG step from `seed`, returning `((s>>16) & 0xff) − 0x80`,
/// i.e. −128..=127. The step lives in [`crate::generation::rng`].
pub use crate::generation::rng::rand_s8;

/// : the per-grid-point value noise in [−0.5, 0.5), from the
/// canonical position hash ( → ).
pub fn value_noise(a: i64, b: i64) -> f64 {
    let hash = crate::generation::rng::position_hash(a as i32, b as i32) as u32;
    ((hash & 0xFFFF) as i32 - 0x8000) as f64 * 1.525_878_906_25e-5
}

/// : the per-cell mip level `7 − clamp(ftol(ratio^¼), 0, 7)`.
pub fn mip_level(ratio: f64) -> i32 {
    7 - (ratio.max(0.0).sqrt().sqrt().trunc() as i32).clamp(0, 7)
}

/// `trunc(deform / 4)`: the UV jitter amplitude in texels (C integer division,
/// so it is 0 for 0–3 and 25 at the default 100).
pub fn deform_k(deform: i32) -> i32 {
    deform / 4
}

/// : the planar world-space uv of one vertex, in texels of `mip`:
/// `(trunc(deform/4)·noise + world) / 2^mip`.
pub fn tex_uv(deform: i32, world: (f64, f64), noise: (f64, f64), mip: u8) -> (f64, f64) {
    let k = deform_k(deform) as f64;
    let div = (1u32 << mip) as f64;
    ((k * noise.0 + world.0) / div, (k * noise.1 + world.1) / div)
}

/// The per-vertex uv offset amplitude in texels of the selected mip:
/// `±trunc(deform/4)/2`.
pub fn tex_jitter_texels(deform: i32) -> f64 {
    deform_k(deform).unsigned_abs() as f64 * 0.5
}

/// : the z kick of a new subdivision edge midpoint,
/// `rand_s8(seed) · T[clamp(depth,0,7)] · |edge| · |amp| / 250000`.
pub fn midpoint_z_noise(depth: i32, edge: f64, amp: f64, seed: u32, table: &[i32; 8]) -> f64 {
    let gain = table[depth.clamp(0, 7) as usize] as f64;
    rand_s8(seed) as f64 * gain * edge.abs() * amp.abs() / 250_000.0
}

/// : the x/y displacement of a grid vertex,
/// `rand_s8(ftol(seed·0.9864213579)) · edge / 750 · (rough_attr/100)`.
pub fn horizontal_jitter(seed: f64, edge: f64, on: bool, rough_attr: f64) -> f64 {
    if !on {
        return 0.0;
    }
    let mixed = (seed * 0.986_421_357_9).trunc() as i64 as u32;
    rand_s8(mixed) as f64 * edge / 750.0 * (rough_attr / 100.0)
}

/// : the textured-quad split count
/// `n = (((xr+yr)/2 · maxdim/640) << A) / minz`; the quad splits while `n ≥ 2`.
pub fn quad_split_count(x_range: f64, y_range: f64, maxdim: f64, preset_a: u8, minz: f64) -> i32 {
    let n = ((x_range + y_range) / 2.0) * maxdim / 640.0 * (1u32 << preset_a) as f64;
    (n / minz.max(1.0)) as i32
}

/// : the RGB speckle amplitude of a new split vertex, on the 0..255
/// scale — `rand_s8(hash)·32/(counter+3)` over 0..65535, i.e. `128·32/(c+3)/257`.
pub fn speckle_amplitude(counter: i32) -> f64 {
    128.0 * 32.0 / (counter + 3) as f64 / 257.0
}

/// One mip-level record of a table entry (rule 1, D6 §2).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
pub struct LevelRecord {
    pub width: i32,
    pub height: i32,
    /// Level 0 only: the allocation size in bytes (`w·h·6`); 0 elsewhere.
    pub size: i32,
    /// Level 0: the blob's file offset. Levels ≥ 1: the offset inside the blob.
    pub offset: i32,
}

/// One decoded table entry.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct TextureEntry {
    /// The enable flag; the loader stores the slot index here, not 1.
    pub flag: u8,
    /// The Deformation value (default 100; road slots 0).
    pub deform: i16,
    /// The file name as typed (empty means the slot is unused).
    pub name: String,
    pub levels: [LevelRecord; MIP_LEVELS],
}

impl TextureEntry {
    /// Rule 3: the entry's own flag is the only enable; [`parse_texture_table`]
    /// has already cleared entries whose name is empty.
    pub fn is_textured(&self) -> bool {
        self.flag != 0
    }
}

fn i32_at(bytes: &[u8], offset: usize) -> i32 {
    i32::from_le_bytes([
        bytes[offset],
        bytes[offset + 1],
        bytes[offset + 2],
        bytes[offset + 3],
    ])
}

/// Parse the 256-entry texture table at the start of `bytes` (the `.V4S`
/// "objects" section; anything after the table is the blob area).
///
/// The loader clears an entry whose name is empty — flag, size and
/// blob offsets are zeroed — so a table that carries junk there decodes to an
/// unused slot. A short table is an error, not a partial read.
pub fn parse_texture_table(bytes: &[u8]) -> Result<Vec<TextureEntry>, String> {
    let need = TABLE_ENTRIES * ENTRY_STRIDE;
    if bytes.len() < need {
        return Err(format!(
            "texture table is {} bytes, expected {need} (256 × 0x{ENTRY_STRIDE:x})",
            bytes.len()
        ));
    }
    let layout = entry_layout();
    let mut entries = Vec::with_capacity(TABLE_ENTRIES);
    for slot in 0..TABLE_ENTRIES {
        let base = slot * ENTRY_STRIDE;
        let flag = bytes[base + layout.flag];
        let deform =
            i16::from_le_bytes([bytes[base + layout.deform], bytes[base + layout.deform + 1]]);
        let name_bytes = &bytes[base + layout.name..base + layout.levels];
        // Latin-1, like every other string in the file: each byte is the
        // code point U+00XX (the writer, `objectsSectionFromTextures`, stores
        // the low byte of each char and `?` above U+00FF), so a name
        // round-trips whatever bytes the renderer saved.
        let name = latin1_to_string(name_bytes);
        let mut levels = [LevelRecord::default(); MIP_LEVELS];
        for (k, level) in levels.iter_mut().enumerate() {
            let at = base + layout.levels + k * layout.level_record;
            *level = LevelRecord {
                width: i32_at(bytes, at),
                height: i32_at(bytes, at + 4),
                size: i32_at(bytes, at + 8),
                offset: i32_at(bytes, at + 12),
            };
        }
        let flag = if name.is_empty() {
            for level in &mut levels {
                level.size = 0;
                level.offset = 0;
            }
            0
        } else {
            flag
        };
        entries.push(TextureEntry {
            flag,
            deform,
            name,
            levels,
        });
    }
    Ok(entries)
}

/// Move an embedded table's level-0 pointers by `shift` bytes: add the
/// section's file offset to a section-relative table, or the distance the
/// section moved to a table that already holds absolute pointers.
///
/// VistaScape's writer (`objectsSectionFromTextures` in `web/src/scene/v4s.ts`)
/// stores `0x19400 + blob offset` — the level-0 block's offset *inside the
/// section* — because the section's own file offset is not known until
/// `Scene::write_vp4` lays the sections out; the renderer stores the blob's
/// file offset (G1: `0x1a100` for a section at `0xd00`). Entries saved
/// names-only have `size == 0` and are left alone, so a table whose pixels were
/// not embedded keeps its zeroed pointers; so is an entry with an empty name,
/// which the loader clears and the writer never produces with
/// pixels. The add wraps like the renderer's int32 arithmetic, so a shift and
/// its negation always cancel.
pub fn relocate_level0_pointers(section: &mut [u8], shift: i64) {
    let need = TABLE_ENTRIES * ENTRY_STRIDE;
    if section.len() < need || shift == 0 {
        return;
    }
    let layout = entry_layout();
    let at = layout.levels + 8;
    let shift = shift as i32;
    for slot in 0..TABLE_ENTRIES {
        let base = slot * ENTRY_STRIDE;
        let size = i32_at(section, base + at);
        let pointer = i32_at(section, base + at + 4);
        if size <= 0 || pointer == 0 || section[base + layout.name] == 0 {
            continue;
        }
        let moved = pointer.wrapping_add(shift);
        section[base + at + 4..base + at + 8].copy_from_slice(&moved.to_le_bytes());
    }
}

/// One decoded mip level: RGBA8, top-down.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MipLevel {
    pub width: usize,
    pub height: usize,
    pub pixels: Vec<u8>,
}

/// Turn a run of `A<<24 | R<<16 | G<<8 | B` little-endian words into RGBA8.
fn argb_words_to_rgba(words: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(words.len());
    for word in words.as_chunks::<4>().0 {
        out.extend_from_slice(&[word[2], word[1], word[0], word[3]]);
    }
    out
}

/// Decode an entry's embedded pixels from `blob` (the bytes at the entry's
/// level-0 offset) into the nine RGBA8 levels.
///
/// Level 0's record holds the blob's *file* offset, so it is read at the blob
/// start; levels ≥ 1 hold offsets relative to the blob start (D6 §2).
pub fn decode_texture_blob(entry: &TextureEntry, blob: &[u8]) -> Result<Vec<MipLevel>, String> {
    if !entry.is_textured() {
        return Err(format!(
            "slot {:?} has no embedded texture (flag 0)",
            entry.name
        ));
    }
    if entry.levels[0].size == 0 {
        return Err(format!(
            "slot {:?} was saved names-only (no embedded pixels)",
            entry.name
        ));
    }
    let mut levels = Vec::with_capacity(MIP_LEVELS);
    for (k, record) in entry.levels.iter().enumerate() {
        if record.width <= 0 || record.height <= 0 {
            return Err(format!(
                "slot {:?} level {k} has an empty size {}x{}",
                entry.name, record.width, record.height
            ));
        }
        let (width, height) = (record.width as usize, record.height as usize);
        // A hostile table can claim any size: bound it (and the byte count,
        // which overflows a 32-bit usize on wasm32) before slicing.
        let len = crate::formats::image::rgba_len(width, height)
            .map_err(|e| format!("slot {:?} level {k}: {e}", entry.name))?;
        let at = if k == 0 {
            0
        } else if record.offset < 0 {
            return Err(format!(
                "slot {:?} level {k} has a negative offset",
                entry.name
            ));
        } else {
            record.offset as usize
        };
        let end = at
            .checked_add(len)
            .ok_or_else(|| format!("slot {:?} level {k} overflows", entry.name))?;
        if end > blob.len() {
            return Err(format!(
                "slot {:?} level {k} needs {len} bytes at {at}, blob is {}",
                entry.name,
                blob.len()
            ));
        }
        levels.push(MipLevel {
            width,
            height,
            pixels: argb_words_to_rgba(&blob[at..end]),
        });
    }
    Ok(levels)
}

/// Decode one slot's embedded pixels from a whole `.V4S` "objects" section
/// (`data`: the table, then the blobs). `section_start` is the file offset
/// the section was read from: the level-0 record holds the blob's *file*
/// offset, so the blob sits at `offset - section_start` inside `data`.
///
/// Every value comes from the file, so every one is checked: the slot, the
/// offset arithmetic (in i64), and the level sizes ([`decode_texture_blob`]).
pub fn decode_section_blob(
    data: &[u8],
    slot: usize,
    section_start: u32,
) -> Result<Vec<MipLevel>, String> {
    if slot >= TABLE_ENTRIES {
        return Err(format!(
            "texture slot {slot} is outside the {TABLE_ENTRIES}-entry table"
        ));
    }
    let entries = parse_texture_table(data)?;
    let entry = &entries[slot];
    let start = i64::from(entry.levels[0].offset) - i64::from(section_start);
    let blob = usize::try_from(start)
        .ok()
        .and_then(|at| data.get(at..))
        .unwrap_or(&[]);
    decode_texture_blob(entry, blob)
}

/// : one alpha-weighted 2×2 box step. Dimensions halve with a floor
/// of 1; a block that runs off the image replicates the edge pixel.
fn downsample(rgba: &[u8], width: usize, height: usize) -> (usize, usize, Vec<u8>) {
    let (nw, nh) = ((width / 2).max(1), (height / 2).max(1));
    let mut out = vec![0u8; nw * nh * 4];
    for y in 0..nh {
        let (y0, y1) = ((2 * y).min(height - 1), (2 * y + 1).min(height - 1));
        for x in 0..nw {
            let (x0, x1) = ((2 * x).min(width - 1), (2 * x + 1).min(width - 1));
            let at = [
                (y0 * width + x0) * 4,
                (y0 * width + x1) * 4,
                (y1 * width + x0) * 4,
                (y1 * width + x1) * 4,
            ];
            let weight = at.iter().map(|&i| rgba[i + 3] as u32).sum::<u32>().max(1);
            let o = (y * nw + x) * 4;
            for c in 0..3 {
                let acc: u32 = at
                    .iter()
                    .map(|&i| rgba[i + c] as u32 * rgba[i + 3] as u32)
                    .sum();
                out[o + c] = ((acc + weight / 2) / weight).min(255) as u8;
            }
            out[o + 3] = ((weight + 2) >> 2).min(255) as u8;
        }
    }
    (nw, nh, out)
}

/// The nine-level chain: level 0 is `rgba`, each later level one
/// [`downsample`] step. Once the image is 1×1 the remaining levels repeat it.
///
/// # Panics
/// When `rgba.len() != width * height * 4`.
pub fn build_mip_chain(rgba: &[u8], width: usize, height: usize) -> Vec<MipLevel> {
    assert_eq!(
        rgba.len(),
        width * height * 4,
        "mip chain input must be RGBA8 of width*height pixels"
    );
    let mut levels = Vec::with_capacity(MIP_LEVELS);
    levels.push(MipLevel {
        width,
        height,
        pixels: rgba.to_vec(),
    });
    while levels.len() < MIP_LEVELS {
        let prev = levels.last().expect("level 0 was pushed");
        let (w, h, pixels) = downsample(&prev.pixels, prev.width, prev.height);
        levels.push(MipLevel {
            width: w,
            height: h,
            pixels,
        });
    }
    levels
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_level_records_fill_the_stride() {
        let layout = entry_layout();
        assert_eq!(layout.end, ENTRY_STRIDE);
        assert_eq!(layout.levels, 0x104);
        assert_eq!(layout.end, 0x104 + 9 * 0x10);
    }

    #[test]
    fn the_slot_map_covers_the_dialog_groups() {
        assert_eq!(SLOT_MAP.len(), 13);
        let slots: usize = SLOT_MAP.iter().map(|(_, s)| s.len()).sum();
        assert_eq!(slots, 41);
        assert_eq!(SLOT_MAP[0], ("ground_snow", &[0x2d, 0x2c, 0x2b, 0x2a][..]));
        assert_eq!(SLOT_MAP[12], ("road", &[0x58][..]));
    }

    #[test]
    fn roughness_defaults_to_the_documented_ramp() {
        assert_eq!(roughness_table(100, 50), [100, 93, 86, 79, 72, 65, 58, 50]);
        // A falling ramp rounds the truncated step up (C division toward zero).
        assert_eq!(roughness_table(100, 0), [100, 86, 72, 58, 43, 29, 15, 0]);
        assert_eq!(roughness_table(0, 50), [0, 7, 14, 21, 28, 35, 42, 50]);
    }

    #[test]
    fn deformation_is_a_quarter_scale_uv_jitter() {
        assert_eq!(deform_k(0), 0);
        assert_eq!(deform_k(3), 0);
        assert_eq!(deform_k(100), 25);
        assert_eq!(deform_k(-100), -25);
        assert_eq!(tex_jitter_texels(100), 12.5);
        assert_eq!(tex_jitter_texels(0), 0.0);
        assert_eq!(tex_uv(0, (300.0, 600.0), (0.25, -0.25), 0), (300.0, 600.0));
        assert_eq!(
            tex_uv(100, (300.0, 600.0), (0.25, -0.25), 2),
            ((25.0 * 0.25 + 300.0) / 4.0, (25.0 * -0.25 + 600.0) / 4.0)
        );
    }

    #[test]
    fn the_mip_level_falls_off_with_the_fourth_root() {
        assert_eq!(mip_level(0.0), 7);
        assert_eq!(mip_level(0.5), 7);
        assert_eq!(mip_level(1.0), 6);
        assert_eq!(mip_level(16.0), 5);
        assert_eq!(mip_level(2401.0), 0);
        assert_eq!(mip_level(1e9), 0);
    }

    #[test]
    fn the_value_noise_stays_in_half_a_unit() {
        for a in -5..5i64 {
            for b in -5..5i64 {
                let n = value_noise(a, b);
                assert!((-0.5..0.5).contains(&n), "value_noise({a}, {b}) = {n}");
            }
        }
        // Zero maps to the hash's 0x7b / 0xea constants, so (0, b) != (1, b).
        assert_ne!(value_noise(0, 7), value_noise(1, 7));
    }

    #[test]
    fn the_presets_are_the_level_table() {
        assert_eq!(level_presets(0), Some((5, 4, 32000, 0)));
        assert_eq!(level_presets(4), Some((8, 7, 7, 8)));
        assert_eq!(level_presets(5), None);
        // Level Off still splits a quad that is large on screen (rule 8).
        assert_eq!(quad_split_count(200.0, 200.0, 800.0, 5, 100.0), 80);
        assert_eq!(quad_split_count(40.0, 40.0, 800.0, 5, 1000.0), 1);
    }

    #[test]
    fn the_speckle_fades_with_depth() {
        assert!(speckle_amplitude(0) > speckle_amplitude(5));
        assert!((speckle_amplitude(0) - 5.3).abs() < 0.05);
    }

    /// A 2×2 all-opaque block averages to its mean, and the alpha stays 255.
    #[test]
    fn the_mip_chain_averages_opaque_blocks() {
        let rgba = [
            0, 0, 0, 255, 10, 20, 30, 255, 40, 50, 60, 255, 70, 80, 90, 255,
        ];
        let chain = build_mip_chain(&rgba, 2, 2);
        assert_eq!(chain.len(), MIP_LEVELS);
        assert_eq!((chain[0].width, chain[0].height), (2, 2));
        assert_eq!((chain[1].width, chain[1].height), (1, 1));
        assert_eq!(chain[1].pixels, vec![30, 38, 45, 255]);
        // Beyond 1×1 the chain repeats the same pixel.
        assert_eq!(chain[8].pixels, chain[1].pixels);
    }

    /// The alpha weighting is the point of the D6 formula: a transparent pixel
    /// contributes nothing to the colour but does lower the next alpha.
    #[test]
    fn the_mip_chain_weights_by_alpha() {
        let rgba = [200, 0, 0, 255, 0, 0, 200, 0, 0, 0, 0, 0, 0, 0, 0, 0];
        let chain = build_mip_chain(&rgba, 2, 2);
        // W = 255, so the colour is the opaque pixel's and A' = (255+2)>>2 = 64.
        assert_eq!(chain[1].pixels, vec![200, 0, 0, 64]);
    }

    /// A fully transparent block has W = 0, which is forced to 1.
    #[test]
    fn the_mip_chain_handles_a_transparent_block() {
        let chain = build_mip_chain(&[9, 8, 7, 0, 9, 8, 7, 0, 9, 8, 7, 0, 9, 8, 7, 0], 2, 2);
        assert_eq!(chain[1].pixels, vec![0, 0, 0, 0]);
    }

    /// An odd dimension halves with a floor, so a 3×5 becomes 1×2.
    #[test]
    fn the_mip_chain_floors_odd_dimensions() {
        let chain = build_mip_chain(&[255u8; 3 * 5 * 4], 3, 5);
        assert_eq!((chain[1].width, chain[1].height), (1, 2));
        assert_eq!((chain[2].width, chain[2].height), (1, 1));
    }

    fn table_with(entries: &[(usize, u8, i16, &str, i32)]) -> Vec<u8> {
        let mut table = vec![0u8; TABLE_ENTRIES * ENTRY_STRIDE];
        for slot in 0..TABLE_ENTRIES {
            let base = slot * ENTRY_STRIDE;
            table[base + 2..base + 4].copy_from_slice(&DEFORM_DEFAULT.to_le_bytes());
        }
        for &(slot, flag, deform, name, size) in entries {
            let base = slot * ENTRY_STRIDE;
            table[base] = flag;
            table[base + 2..base + 4].copy_from_slice(&deform.to_le_bytes());
            table[base + 4..base + 4 + name.len()].copy_from_slice(name.as_bytes());
            let at = base + 0x104;
            table[at..at + 4].copy_from_slice(&8i32.to_le_bytes());
            table[at + 4..at + 8].copy_from_slice(&8i32.to_le_bytes());
            table[at + 8..at + 12].copy_from_slice(&size.to_le_bytes());
            table[at + 12..at + 16].copy_from_slice(&0x19400i32.to_le_bytes());
        }
        table
    }

    #[test]
    fn the_table_parses_flags_deform_and_names() {
        let table = table_with(&[(0x2d, 0x2d, 100, "Texture\\Ground\\Grass2.tga", 384)]);
        let entries = parse_texture_table(&table).expect("table");
        assert_eq!(entries.len(), TABLE_ENTRIES);
        let entry = &entries[0x2d];
        assert_eq!(entry.flag, 0x2d);
        assert_eq!(entry.deform, 100);
        assert_eq!(entry.name, "Texture\\Ground\\Grass2.tga");
        assert_eq!(entry.levels[0].width, 8);
        assert_eq!(entry.levels[0].size, 384);
        assert_eq!(entry.levels[0].offset, 0x19400);
        assert!(entry.is_textured());
        // Untouched slots keep the init default and stay unused.
        assert_eq!(entries[0].flag, 0);
        assert_eq!(entries[0].deform, DEFORM_DEFAULT);
        assert!(!entries[0].is_textured());
    }

    #[test]
    fn an_empty_name_clears_the_entry() {
        let table = table_with(&[(0x37, 0x37, 100, "", 384)]);
        let entry = &parse_texture_table(&table).expect("table")[0x37];
        assert_eq!(entry.flag, 0);
        assert_eq!(entry.levels[0].size, 0);
        assert_eq!(entry.levels[0].offset, 0);
        assert!(!entry.is_textured());
    }

    #[test]
    fn the_export_relocates_the_level_zero_pointers() {
        let mut section = table_with(&[
            (0x2d, 0x2d, 100, "grass.tga", 384),
            (0x44, 0x44, 100, "front.tga", 0),
        ]);
        // The writer's convention: level 0 holds the section-relative offset
        // (and nothing at all for a names-only entry).
        let base = 0x2d * ENTRY_STRIDE + 0x110;
        section[base..base + 4].copy_from_slice(&0x19400i32.to_le_bytes());
        let names_only = 0x44 * ENTRY_STRIDE + 0x110;
        section[names_only..names_only + 4].copy_from_slice(&0i32.to_le_bytes());
        let relative = section.clone();
        relocate_level0_pointers(&mut section, 0xd00);
        let entries = parse_texture_table(&section).expect("table");
        // The blob's file offset is the section's start plus the block offset.
        assert_eq!(entries[0x2d].levels[0].offset, 0x1a100);
        // A names-only entry (size 0) keeps its zeroed pointer.
        assert_eq!(entries[0x44].levels[0].offset, 0);
        // A negative shift undoes it exactly (a verbatim section moving back).
        relocate_level0_pointers(&mut section, -0xd00);
        assert_eq!(section, relative);
    }

    #[test]
    fn an_unnamed_entry_keeps_its_level_zero_pointer() {
        let mut section = table_with(&[(0x2d, 0x2d, 100, "", 384)]);
        let before = section.clone();
        relocate_level0_pointers(&mut section, 0xd00);
        assert_eq!(section, before);
    }

    #[test]
    fn texture_names_decode_as_latin1() {
        let mut section = table_with(&[(0x2d, 0x2d, 100, "x", 0)]);
        let base = 0x2d * ENTRY_STRIDE + 4;
        // `Texture\Caf\xe9\xff.tga` as the renderer writes it (one byte per char).
        let raw = b"Texture\\Caf\xe9\xff.tga";
        section[base..base + raw.len()].copy_from_slice(raw);
        let entries = parse_texture_table(&section).expect("table");
        assert_eq!(entries[0x2d].name, "Texture\\Caf\u{e9}\u{ff}.tga");
        // Encoding the decoded name gives back the same bytes.
        assert_eq!(
            crate::formats::header::string_to_latin1(&entries[0x2d].name),
            raw.to_vec()
        );
    }

    #[test]
    fn a_short_table_is_an_error() {
        let table = vec![0u8; TABLE_ENTRIES * ENTRY_STRIDE - 1];
        assert!(parse_texture_table(&table).is_err());
    }

    #[test]
    fn a_blob_decodes_level_zero_and_the_mips() {
        let table = table_with(&[(0x2d, 0x2d, 100, "grass.tga", 384)]);
        let mut entries = parse_texture_table(&table).expect("table");
        // Level records for a 2×2 image with one 1×1 mip level.
        let entry = &mut entries[0x2d];
        entry.levels[0] = LevelRecord {
            width: 2,
            height: 2,
            size: 24,
            offset: 0x19400,
        };
        entry.levels[1] = LevelRecord {
            width: 1,
            height: 1,
            size: 0,
            offset: 16,
        };
        for level in &mut entry.levels[2..] {
            *level = LevelRecord {
                width: 1,
                height: 1,
                size: 0,
                offset: 20,
            };
        }
        // Words are A<<24|R<<16|G<<8|B little-endian: B, G, R, A.
        let mut blob = vec![0u8; 24];
        blob[0..4].copy_from_slice(&[3, 2, 1, 255]);
        blob[4..8].copy_from_slice(&[6, 5, 4, 255]);
        blob[16..20].copy_from_slice(&[30, 20, 10, 255]);
        let levels = decode_texture_blob(entry, &blob).expect("blob");
        assert_eq!(
            levels[0].pixels,
            vec![1, 2, 3, 255, 4, 5, 6, 255, 0, 0, 0, 0, 0, 0, 0, 0]
        );
        assert_eq!(levels[1].pixels, vec![10, 20, 30, 255]);
        assert_eq!(levels[1].width, 1);
    }

    #[test]
    fn a_names_only_entry_has_no_blob() {
        let table = table_with(&[(0x22, 0x22, 100, "palm.tga", 0)]);
        let entries = parse_texture_table(&table).expect("table");
        assert!(decode_texture_blob(&entries[0x22], &[]).is_err());
        assert!(decode_texture_blob(&entries[0x23], &[]).is_err());
    }

    #[test]
    fn a_truncated_blob_is_an_error() {
        let table = table_with(&[(0x2d, 0x2d, 100, "grass.tga", 384)]);
        let entries = parse_texture_table(&table).expect("table");
        assert!(decode_texture_blob(&entries[0x2d], &[0u8; 8]).is_err());
    }
}
