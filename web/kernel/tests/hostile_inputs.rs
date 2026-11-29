//! Crafted and randomised hostile inputs for the decoders the worker runs on
//! user files: the BMP/TGA/PCX texture decoders, the `.V4S` texture table and
//! its embedded blobs, the scene codec and `Grid::from_data`.
//!
//! The contract under test: a malformed input gives `Err`, never a panic, an
//! unbounded allocation or an arithmetic overflow (debug builds check
//! overflow, so an unchecked header product would panic here).

mod common;

use vistascape_kernel::formats::image::{
    decode, decode_bmp, decode_tga, MAX_TEXTURE_DIM, MAX_TEXTURE_PIXELS,
};
use vistascape_kernel::formats::Scene;
use vistascape_kernel::grid::Grid;
use vistascape_kernel::textures::{
    decode_section_blob, decode_texture_blob, parse_texture_table, ENTRY_STRIDE, TABLE_ENTRIES,
};

/// xorshift64*: a deterministic generator, so a failure reproduces.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.0 = x;
        x.wrapping_mul(0x2545_f491_4f6c_dd1d)
    }

    fn below(&mut self, n: usize) -> usize {
        (self.next() % n.max(1) as u64) as usize
    }

    /// A value biased towards the boundaries a header field can hit.
    fn nasty_u32(&mut self) -> u32 {
        const EDGES: [u32; 12] = [
            0,
            1,
            2,
            0x7f,
            0xff,
            0xffff,
            0x1_0000,
            0x7fff_ffff,
            0x8000_0000,
            0xffff_fffe,
            0xffff_ffff,
            16385,
        ];
        if self.next() & 1 == 0 {
            EDGES[self.below(EDGES.len())]
        } else {
            self.next() as u32
        }
    }
}

// ---------------------------------------------------------------- builders

/// A valid 24-bit bottom-up BMP of `w x h`.
fn bmp24(w: usize, h: usize) -> Vec<u8> {
    let row = (w * 3).div_ceil(4) * 4;
    let mut out = vec![0u8; 54 + row * h];
    out[0..2].copy_from_slice(b"BM");
    out[10..14].copy_from_slice(&54u32.to_le_bytes());
    out[14..18].copy_from_slice(&40u32.to_le_bytes());
    out[18..22].copy_from_slice(&(w as i32).to_le_bytes());
    out[22..26].copy_from_slice(&(h as i32).to_le_bytes());
    out[26..28].copy_from_slice(&1u16.to_le_bytes());
    out[28..30].copy_from_slice(&24u16.to_le_bytes());
    for (i, b) in out[54..].iter_mut().enumerate() {
        *b = (i * 7) as u8;
    }
    out
}

/// A valid 8-bit BMP of `w x h` with a 4-entry palette.
fn bmp8(w: usize, h: usize) -> Vec<u8> {
    let row = w.div_ceil(4) * 4;
    let mut out = vec![0u8; 54 + 16 + row * h];
    out[0..2].copy_from_slice(b"BM");
    out[10..14].copy_from_slice(&70u32.to_le_bytes());
    out[14..18].copy_from_slice(&40u32.to_le_bytes());
    out[18..22].copy_from_slice(&(w as i32).to_le_bytes());
    out[22..26].copy_from_slice(&(h as i32).to_le_bytes());
    out[26..28].copy_from_slice(&1u16.to_le_bytes());
    out[28..30].copy_from_slice(&8u16.to_le_bytes());
    out[46..50].copy_from_slice(&4u32.to_le_bytes());
    for (i, b) in out[70..].iter_mut().enumerate() {
        // Indexes past the 4-entry palette included on purpose.
        *b = (i * 37) as u8;
    }
    out
}

fn tga_header(image_type: u8, w: u16, h: u16, bpp: u8) -> Vec<u8> {
    let mut out = vec![0u8, 0, image_type, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    out.extend_from_slice(&w.to_le_bytes());
    out.extend_from_slice(&h.to_le_bytes());
    out.extend_from_slice(&[bpp, 0x20]);
    out
}

/// A valid raw 24-bit TGA.
fn tga_raw(w: u16, h: u16) -> Vec<u8> {
    let mut out = tga_header(2, w, h, 24);
    out.extend((0..w as usize * h as usize * 3).map(|i| i as u8));
    out
}

/// A valid RLE 32-bit TGA: alternating run and raw packets.
fn tga_rle(w: u16, h: u16) -> Vec<u8> {
    let mut out = tga_header(10, w, h, 32);
    let mut left = w as usize * h as usize;
    let mut repeat = true;
    while left > 0 {
        let n = left.min(if repeat { 5 } else { 3 });
        if repeat {
            out.push(0x80 | (n as u8 - 1));
            out.extend_from_slice(&[1, 2, 3, 4]);
        } else {
            out.push(n as u8 - 1);
            out.extend((0..n * 4).map(|i| i as u8));
        }
        left -= n;
        repeat = !repeat;
    }
    out
}

/// A texture table with one embedded 4x4 texture in `slot` and its blob
/// (nine levels) appended; level 0's pointer is the section-relative offset.
fn section_with_blob(slot: usize) -> Vec<u8> {
    let mut section = vec![0u8; TABLE_ENTRIES * ENTRY_STRIDE];
    let base = slot * ENTRY_STRIDE;
    section[base] = slot as u8;
    section[base + 2..base + 4].copy_from_slice(&100i16.to_le_bytes());
    section[base + 4..base + 13].copy_from_slice(b"grass.tga");
    let blob_at = section.len();
    let mut offset = 0usize;
    let mut blob = Vec::new();
    for k in 0..9 {
        let side = (4usize >> k).max(1);
        let at = base + 0x104 + k * 0x10;
        section[at..at + 4].copy_from_slice(&(side as i32).to_le_bytes());
        section[at + 4..at + 8].copy_from_slice(&(side as i32).to_le_bytes());
        let (size, pointer) = if k == 0 {
            (4i32 * 4 * 6, blob_at as i32)
        } else {
            (0, offset as i32)
        };
        section[at + 8..at + 12].copy_from_slice(&size.to_le_bytes());
        section[at + 12..at + 16].copy_from_slice(&pointer.to_le_bytes());
        blob.extend(std::iter::repeat_n(0x5a, side * side * 4));
        offset += side * side * 4;
    }
    section.extend_from_slice(&blob);
    section
}

fn level_record_at(slot: usize, level: usize) -> usize {
    slot * ENTRY_STRIDE + 0x104 + level * 0x10
}

fn put_i32(bytes: &mut [u8], at: usize, value: i32) {
    bytes[at..at + 4].copy_from_slice(&value.to_le_bytes());
}

// ------------------------------------------------------------- BMP / TGA

#[test]
fn the_builders_produce_valid_images() {
    assert_eq!(decode_bmp(&bmp24(5, 3)).expect("bmp24").width, 5);
    assert_eq!(decode_bmp(&bmp8(5, 3)).expect("bmp8").height, 3);
    assert_eq!(decode_tga(&tga_raw(5, 3)).expect("tga raw").width, 5);
    assert_eq!(decode_tga(&tga_rle(7, 3)).expect("tga rle").width, 7);
}

#[test]
fn bmp_huge_dimensions_are_rejected_before_allocating() {
    for (w, h) in [
        (i32::MAX, 1),
        (1, i32::MAX),
        (i32::MAX, i32::MAX),
        (1, i32::MIN), // top-down, |h| = 2^31
        (0x4000_0000, 4),
        (MAX_TEXTURE_DIM as i32 + 1, 1),
        (MAX_TEXTURE_DIM as i32, MAX_TEXTURE_DIM as i32), // > MAX_TEXTURE_PIXELS
    ] {
        for bpp in [8u16, 24, 32] {
            let mut bytes = bmp24(2, 2);
            bytes[18..22].copy_from_slice(&w.to_le_bytes());
            bytes[22..26].copy_from_slice(&h.to_le_bytes());
            bytes[28..30].copy_from_slice(&bpp.to_le_bytes());
            assert!(decode_bmp(&bytes).is_err(), "{w}x{h} @ {bpp}");
        }
    }
    // A size inside the caps whose pixel area the file does not hold.
    let mut bytes = bmp24(2, 2);
    bytes[18..22].copy_from_slice(&4096i32.to_le_bytes());
    bytes[22..26].copy_from_slice(&4096i32.to_le_bytes());
    assert!(decode_bmp(&bytes).is_err());
}

#[test]
fn bmp_offsets_and_palettes_past_the_end_are_rejected() {
    // Pixel offset near u32::MAX: `offset + row * h` must not wrap.
    for offset in [u32::MAX, u32::MAX - 3, 0x8000_0000] {
        let mut bytes = bmp24(2, 2);
        bytes[10..14].copy_from_slice(&offset.to_le_bytes());
        assert!(decode_bmp(&bytes).is_err(), "pixel offset {offset:#x}");
    }
    // Info header size near u32::MAX: the palette position must not wrap.
    for size in [u32::MAX, u32::MAX - 13, 0x7fff_ffff] {
        let mut bytes = bmp8(2, 2);
        bytes[14..18].copy_from_slice(&size.to_le_bytes());
        assert!(decode_bmp(&bytes).is_err(), "header size {size:#x}");
    }
    // A 256-entry palette claimed by a file that only holds a few.
    let mut bytes = bmp8(1, 1);
    bytes[46..50].copy_from_slice(&0u32.to_le_bytes());
    bytes.truncate(54 + 16 + 4);
    assert!(decode_bmp(&bytes).is_err());
    // Palette indexes past `biClrUsed` decode (to black), they do not panic.
    let image = decode_bmp(&bmp8(16, 4)).expect("bmp8 with stray indexes");
    assert_eq!(image.pixels.len(), 16 * 4 * 4);
}

#[test]
fn every_truncation_of_a_valid_bmp_or_tga_is_an_error() {
    for (name, bytes) in [
        ("bmp24", bmp24(5, 3)),
        ("bmp8", bmp8(5, 3)),
        ("tga raw", tga_raw(5, 3)),
        ("tga rle", tga_rle(9, 4)),
    ] {
        let ext = if name.starts_with("bmp") {
            "bmp"
        } else {
            "tga"
        };
        assert!(decode(&bytes, ext).is_ok(), "{name} itself decodes");
        for len in 0..bytes.len() {
            // A BMP row's padding is not needed for the last row's pixels, but
            // the decoder asks for whole rows, so every cut is an error.
            assert!(decode(&bytes[..len], ext).is_err(), "{name} cut at {len}");
        }
    }
}

#[test]
fn tga_huge_dimensions_with_no_data_are_rejected_before_allocating() {
    for image_type in [2u8, 10] {
        for bpp in [24u8, 32] {
            // 65535² pixels: 17 GB of RGBA, and `w*h*4` overflows on wasm32.
            let bytes = tga_header(image_type, u16::MAX, u16::MAX, bpp);
            assert!(decode_tga(&bytes).is_err(), "type {image_type} {bpp} bpp");
            // Inside the pixel cap but far more than the data could fill.
            let mut bytes = tga_header(image_type, 8192, 8192, bpp);
            bytes.extend_from_slice(&[0xff; 64]);
            assert!(decode_tga(&bytes).is_err(), "type {image_type} {bpp} bpp");
        }
    }
    // One side over the cap.
    let bytes = tga_header(2, MAX_TEXTURE_DIM as u16 + 1, 1, 24);
    assert!(decode_tga(&bytes).is_err());
    assert!(MAX_TEXTURE_PIXELS < u16::MAX as usize * u16::MAX as usize);
}

#[test]
fn tga_rle_runs_and_id_fields_are_bounds_checked() {
    // A run packet longer than the image.
    let mut bytes = tga_header(10, 2, 1, 24);
    bytes.extend_from_slice(&[0xff, 1, 2, 3]);
    bytes.extend_from_slice(&[0; 16]);
    assert!(decode_tga(&bytes).is_err());
    // A raw packet longer than the image.
    let mut bytes = tga_header(10, 2, 1, 24);
    bytes.push(0x7f);
    bytes.extend_from_slice(&[0; 128 * 3]);
    assert!(decode_tga(&bytes).is_err());
    // A raw packet whose pixels run past the end of the file.
    let mut bytes = tga_header(10, 4, 1, 24);
    bytes.extend_from_slice(&[0x03, 1, 2, 3, 4, 5, 6]);
    assert!(decode_tga(&bytes).is_err());
    // An id field longer than the file.
    let mut bytes = tga_raw(1, 1);
    bytes[0] = 0xff;
    assert!(decode_tga(&bytes).is_err());
}

/// Random corruption of valid seeds: flipped bytes, header fields set to
/// boundary values, truncations and extensions. Only "no panic" is asserted.
#[test]
fn randomised_images_never_panic() {
    let seeds: Vec<(&str, Vec<u8>)> = vec![
        ("bmp", bmp24(6, 5)),
        ("bmp", bmp8(7, 3)),
        ("tga", tga_raw(4, 4)),
        ("tga", tga_rle(6, 5)),
        ("pcx", Vec::new()),
    ];
    let mut rng = Rng(0x9e37_79b9_7f4a_7c15);
    for round in 0..20_000 {
        let (ext, seed) = &seeds[round % seeds.len()];
        let mut bytes = seed.clone();
        let header = if *ext == "bmp" { 54 } else { 18 };
        for _ in 0..1 + rng.below(4) {
            match rng.below(4) {
                0 if !bytes.is_empty() => {
                    let at = rng.below(bytes.len());
                    bytes[at] = rng.next() as u8;
                }
                1 if bytes.len() >= header => {
                    let at = rng.below(header - 3);
                    bytes[at..at + 4].copy_from_slice(&rng.nasty_u32().to_le_bytes());
                }
                2 => bytes.truncate(rng.below(bytes.len() + 1)),
                _ => bytes.extend((0..rng.below(64)).map(|_| rng.next() as u8)),
            }
        }
        if round % 7 == 0 {
            // A totally random buffer with a valid signature.
            bytes = (0..rng.below(200)).map(|_| rng.next() as u8).collect();
            if *ext == "bmp" && bytes.len() >= 2 {
                bytes[0..2].copy_from_slice(b"BM");
            }
        }
        let _ = decode(&bytes, ext);
    }
}

// ------------------------------------------------------ texture table

#[test]
fn a_valid_embedded_section_decodes() {
    let section = section_with_blob(0x2d);
    let levels = decode_section_blob(&section, 0x2d, 0).expect("blob");
    assert_eq!((levels[0].width, levels[0].height), (4, 4));
    assert_eq!(levels[8].pixels.len(), 4);
}

#[test]
fn hostile_level_records_are_errors() {
    let slot = 0x2d;
    let cases: Vec<(&str, usize, usize, i32)> = vec![
        // (what, level, field offset in the record, value)
        ("huge width", 0, 0, i32::MAX),
        ("huge height", 0, 4, i32::MAX),
        ("both huge", 0, 0, 0x4000_0000),
        ("negative width", 0, 0, -4),
        ("zero height", 0, 4, 0),
        ("over the side cap", 0, 0, MAX_TEXTURE_DIM as i32 + 1),
        ("level 3 huge", 3, 0, i32::MAX),
        ("level 3 offset past the blob", 3, 12, i32::MAX),
        ("level 3 negative offset", 3, 12, i32::MIN),
        ("level 0 pointer past the section", 0, 12, i32::MAX),
        ("level 0 pointer negative", 0, 12, i32::MIN),
        ("level 0 pointer at the end", 0, 12, -1),
    ];
    for (what, level, field, value) in cases {
        let mut section = section_with_blob(slot);
        let at = level_record_at(slot, level) + field;
        put_i32(&mut section, at, value);
        if what == "both huge" {
            put_i32(&mut section, level_record_at(slot, 0) + 4, value);
        }
        assert!(
            decode_section_blob(&section, slot, 0).is_err(),
            "{what} should be rejected"
        );
    }
    // The table parses whatever the records say: it only reads fixed offsets.
    let mut section = section_with_blob(slot);
    put_i32(&mut section, level_record_at(slot, 0), i32::MAX);
    let entries = parse_texture_table(&section).expect("table");
    assert!(decode_texture_blob(&entries[slot], &section).is_err());
}

#[test]
fn section_start_and_slot_extremes_are_errors() {
    let section = section_with_blob(0x2d);
    // The subtraction `offset - section_start` must not overflow i32.
    for start in [u32::MAX, 0x8000_0000, 0x7fff_ffff, section.len() as u32 + 1] {
        assert!(
            decode_section_blob(&section, 0x2d, start).is_err(),
            "{start:#x}"
        );
    }
    // A level-0 pointer of i32::MIN with a large section start.
    let mut hostile = section.clone();
    put_i32(&mut hostile, level_record_at(0x2d, 0) + 12, i32::MIN);
    assert!(decode_section_blob(&hostile, 0x2d, u32::MAX).is_err());
    for slot in [TABLE_ENTRIES, usize::MAX] {
        assert!(decode_section_blob(&section, slot, 0).is_err());
    }
    // An unused slot and a names-only slot.
    assert!(decode_section_blob(&section, 0, 0).is_err());
}

#[test]
fn every_truncation_of_a_texture_section_is_an_error_or_a_clean_decode() {
    let section = section_with_blob(0x2d);
    let full = section.len();
    for len in (0..full).rev().step_by(97).chain([full - 1, full - 4]) {
        let result = decode_section_blob(&section[..len], 0x2d, 0);
        assert!(result.is_err(), "cut at {len} of {full}");
    }
}

#[test]
fn randomised_texture_sections_never_panic() {
    let slot = 0x2d;
    let seed = section_with_blob(slot);
    let mut rng = Rng(0x0123_4567_89ab_cdef);
    for _ in 0..3_000 {
        let mut section = seed.clone();
        for _ in 0..1 + rng.below(6) {
            let level = rng.below(9);
            let field = 4 * rng.below(4);
            let at = level_record_at(slot, level) + field;
            section[at..at + 4].copy_from_slice(&rng.nasty_u32().to_le_bytes());
        }
        if rng.below(4) == 0 {
            section.truncate(rng.below(section.len() + 1));
        }
        let start = if rng.below(2) == 0 {
            0
        } else {
            rng.nasty_u32()
        };
        let _ = decode_section_blob(&section, slot, start);
        let _ = decode_section_blob(&section, rng.below(300), start);
    }
}

// ------------------------------------------------------------ scenes

/// A synthetic scene, then truncated and byte-flipped copies of it: parsing
/// never panics, and anything that parses also writes.
#[test]
fn randomised_scene_bytes_never_panic_and_what_loads_saves() {
    let seeds = [common::vp4_bytes(), common::scm_bytes()];
    let mut rng = Rng(0xfeed_beef_dead_cafe);
    for round in 0..600 {
        let mut bytes = seeds[round % seeds.len()].clone();
        for _ in 0..1 + rng.below(4) {
            match rng.below(3) {
                0 => {
                    // A header dword (dimensions, offsets, flags all live in
                    // the first 0x800 bytes).
                    let at = 0x80 + 4 * rng.below(0x1e0);
                    if at + 4 <= bytes.len() {
                        bytes[at..at + 4].copy_from_slice(&rng.nasty_u32().to_le_bytes());
                    }
                }
                1 => {
                    let at = rng.below(bytes.len());
                    bytes[at] = rng.next() as u8;
                }
                _ => bytes.truncate(rng.below(bytes.len() + 1)),
            }
        }
        if let Ok(scene) = Scene::from_bytes(&bytes) {
            let written = scene
                .to_bytes()
                .unwrap_or_else(|e| panic!("round {round}: loads but cannot be saved: {e}"));
            Scene::from_bytes(&written)
                .unwrap_or_else(|e| panic!("round {round}: the saved file does not load: {e}"));
        }
    }
}

// ---------------------------------------------------------------- grids

#[test]
fn grid_from_data_refuses_wrapping_or_short_buffers() {
    assert!(Grid::from_data(u32::MAX as usize, u32::MAX as usize, Vec::new()).is_err());
    assert!(Grid::from_data(usize::MAX, usize::MAX, vec![0; 16]).is_err());
    assert!(Grid::from_data(0, 4, vec![0; 11]).is_err());
    assert!(Grid::from_data(4, 4, vec![0; 35]).is_err());
    assert!(Grid::from_data(4, 4, vec![0; 36]).is_ok());
}
