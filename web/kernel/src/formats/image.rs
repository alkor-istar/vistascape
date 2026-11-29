//! Texture image decoders: BMP, TGA and a PCX wrapper.
//!
//! PNG, JPEG and WebP are decoded by the browser (`createImageBitmap`); these
//! three are the formats the renderer's texture loader accepted and the ones a
//! browser cannot be relied on for. Every decoder returns RGBA8, top-down, so
//! the mip chain ([`crate::textures::build_mip_chain`]) can consume the result
//! directly.
//!
//! Alpha: a 24-bit image is opaque, a 32-bit TGA always keeps its alpha byte
//! (see [`decode_tga`]), and a 32-bit BMP does not — `BI_RGB`'s fourth byte is
//! unused, so it decodes to 255 (the same rule Pillow applies).

use crate::formats::pcx;

/// Largest side a decoded texture may have (the WebGL2 `MAX_TEXTURE_SIZE` of
/// common desktop GPUs). Every decoder checks it before allocating, so a
/// crafted header cannot ask for gigabytes or overflow a 32-bit `usize`.
pub const MAX_TEXTURE_DIM: usize = 16384;
/// Largest pixel count a decoded texture may have: 64 Mpx, i.e. 256 MB of
/// RGBA8 (the wasm heap is at most 4 GB, and the mip chain adds a third).
pub const MAX_TEXTURE_PIXELS: usize = 1 << 26;

/// Validate decoded dimensions and return the RGBA8 byte length,
/// `width * height * 4`, with every step checked.
pub fn rgba_len(width: usize, height: usize) -> Result<usize, String> {
    if width == 0 || height == 0 {
        return Err(format!("image has an empty size {width}x{height}"));
    }
    if width > MAX_TEXTURE_DIM || height > MAX_TEXTURE_DIM {
        return Err(format!(
            "image {width}x{height} exceeds the {MAX_TEXTURE_DIM}-pixel side limit"
        ));
    }
    let pixels = width
        .checked_mul(height)
        .filter(|&n| n <= MAX_TEXTURE_PIXELS)
        .ok_or_else(|| {
            format!("image {width}x{height} exceeds the {MAX_TEXTURE_PIXELS}-pixel limit")
        })?;
    pixels
        .checked_mul(4)
        .ok_or_else(|| format!("image {width}x{height} is too large"))
}

/// A decoded image: RGBA8, top-down, `width * height * 4` bytes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ImageRgba {
    pub width: usize,
    pub height: usize,
    pub pixels: Vec<u8>,
}

impl ImageRgba {
    /// A zeroed image; the size is validated by [`rgba_len`] first.
    fn new(width: usize, height: usize) -> Result<Self, String> {
        let len = rgba_len(width, height)?;
        Ok(Self {
            width,
            height,
            pixels: vec![0u8; len],
        })
    }
}

/// Decode `data` by file extension (`bmp`, `tga`, `pcx`, with or without the
/// leading dot).
pub fn decode(data: &[u8], ext: &str) -> Result<ImageRgba, String> {
    match ext.trim_start_matches('.').to_ascii_lowercase().as_str() {
        "bmp" => decode_bmp(data),
        "tga" => decode_tga(data),
        "pcx" => decode_pcx(data),
        other => Err(format!(
            "unsupported texture image format {other:?} (the kernel decodes bmp, tga and pcx)"
        )),
    }
}

fn u16_at(data: &[u8], offset: usize) -> u16 {
    u16::from_le_bytes([data[offset], data[offset + 1]])
}

fn u32_at(data: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes([
        data[offset],
        data[offset + 1],
        data[offset + 2],
        data[offset + 3],
    ])
}

fn i32_at(data: &[u8], offset: usize) -> i32 {
    u32_at(data, offset) as i32
}

/// Decode an uncompressed (`BI_RGB`) 8-, 24- or 32-bit BMP.
///
/// The palette of an 8-bit image is the `biClrUsed` table after the info
/// header; a negative `biHeight` means the rows are stored top-down.
pub fn decode_bmp(data: &[u8]) -> Result<ImageRgba, String> {
    const FILE_HEADER: usize = 14;
    const INFO_HEADER: usize = 40;
    if data.len() < FILE_HEADER + INFO_HEADER {
        return Err("BMP is shorter than its 54-byte header".to_owned());
    }
    if &data[0..2] != b"BM" {
        return Err("not a BMP (missing the BM signature)".to_owned());
    }
    let pixel_offset = u32_at(data, 10) as usize;
    let header_size = u32_at(data, 14) as usize;
    if header_size < INFO_HEADER {
        return Err(format!(
            "BMP info header is {header_size} bytes, expected at least {INFO_HEADER}"
        ));
    }
    let width = i32_at(data, 18);
    let height = i32_at(data, 22);
    if u16_at(data, 26) != 1 {
        return Err("BMP has more than one plane".to_owned());
    }
    let bpp = u16_at(data, 28);
    let compression = u32_at(data, 30);
    if compression != 0 {
        return Err(format!(
            "BMP compression {compression} is not supported (uncompressed BI_RGB only)"
        ));
    }
    if width <= 0 || height == 0 {
        return Err(format!("BMP has an empty size {width}x{height}"));
    }
    let (w, h) = (width as usize, height.unsigned_abs() as usize);
    // Bound the size before any arithmetic on it (a 32-bit usize on wasm32).
    rgba_len(w, h).map_err(|e| format!("BMP {e}"))?;
    let top_down = height < 0;
    let bytes_pp = match bpp {
        8 => 1,
        24 => 3,
        32 => 4,
        other => return Err(format!("BMP depth {other} is not supported (8, 24 or 32)")),
    };
    let overflow = || "BMP pixel area overflows".to_owned();
    // Rows are padded to a multiple of four bytes.
    let row = w
        .checked_mul(bytes_pp)
        .and_then(|n| n.checked_next_multiple_of(4))
        .ok_or_else(overflow)?;
    let end = row
        .checked_mul(h)
        .and_then(|n| n.checked_add(pixel_offset))
        .ok_or_else(overflow)?;
    if end > data.len() {
        return Err(format!(
            "BMP pixel area ends at {end}, file is {} bytes",
            data.len()
        ));
    }
    // Indexes past the palette's `biClrUsed` entries decode to black, as
    // Pillow does; the table always has 256 entries, so a u8 index is in range.
    let mut palette = [[0u8; 3]; 256];
    if bpp == 8 {
        let used = u32_at(data, 46) as usize;
        let count = if used == 0 { 256 } else { used.min(256) };
        let at = FILE_HEADER
            .checked_add(header_size)
            .ok_or_else(|| "BMP info header size overflows".to_owned())?;
        if at
            .checked_add(count * 4)
            .is_none_or(|palette_end| palette_end > data.len())
        {
            return Err("BMP palette runs past the end of the file".to_owned());
        }
        for (i, entry) in palette.iter_mut().enumerate().take(count) {
            let o = at + i * 4;
            *entry = [data[o + 2], data[o + 1], data[o]];
        }
    }
    let mut image = ImageRgba::new(w, h)?;
    for y in 0..h {
        let source_row = if top_down { y } else { h - 1 - y };
        let base = pixel_offset + source_row * row;
        for x in 0..w {
            let o = (y * w + x) * 4;
            let s = base + x * bytes_pp;
            let rgb = match bpp {
                8 => palette[data[s] as usize],
                _ => [data[s + 2], data[s + 1], data[s]],
            };
            image.pixels[o..o + 3].copy_from_slice(&rgb);
            image.pixels[o + 3] = 255;
        }
    }
    Ok(image)
}

/// Decode an uncompressed (type 2) or RLE (type 10) 24-/32-bit TGA.
///
/// The image descriptor's origin bits are honoured: bit 5 means top-down, bit 4
/// right-to-left. A 32-bit image always keeps its fourth byte as alpha: the
/// bundled VistaScape tree maps are 32-bit TGAs with attribute bits 0 but a real
/// alpha channel, and the renderer uses that channel for the 2D billboards.
pub fn decode_tga(data: &[u8]) -> Result<ImageRgba, String> {
    const HEADER: usize = 18;
    if data.len() < HEADER {
        return Err("TGA is shorter than its 18-byte header".to_owned());
    }
    let id_length = data[0] as usize;
    if data[1] != 0 {
        return Err("colour-mapped TGA is not supported".to_owned());
    }
    let image_type = data[2];
    let rle = match image_type {
        2 => false,
        10 => true,
        other => {
            return Err(format!(
                "TGA image type {other} is not supported (2 = raw, 10 = RLE)"
            ))
        }
    };
    let (w, h) = (u16_at(data, 12) as usize, u16_at(data, 14) as usize);
    if w == 0 || h == 0 {
        return Err(format!("TGA has an empty size {w}x{h}"));
    }
    let bpp = data[16];
    let bytes_pp = match bpp {
        24 => 3,
        32 => 4,
        other => return Err(format!("TGA depth {other} is not supported (24 or 32)")),
    };
    let descriptor = data[17];
    let top_down = descriptor & 0x20 != 0;
    let right_to_left = descriptor & 0x10 != 0;
    let mut at = HEADER + id_length;
    if at > data.len() {
        return Err("TGA id field runs past the end of the file".to_owned());
    }
    rgba_len(w, h).map_err(|e| format!("TGA {e}"))?;
    let count = w * h; // bounded by MAX_TEXTURE_PIXELS
                       // Refuse a header the remaining bytes cannot fill before allocating: raw
                       // data needs `count * bytes_pp` bytes, and one RLE packet (a header byte
                       // plus at least one pixel) covers at most 128 pixels.
    let remaining = data.len() - at;
    let least = if rle {
        count.div_ceil(128) * (1 + bytes_pp)
    } else {
        count * bytes_pp
    };
    if least > remaining {
        return Err(format!(
            "TGA pixel data ends early: {w}x{h} needs at least {least} bytes, file has {remaining}"
        ));
    }
    let mut image = ImageRgba::new(w, h)?;
    let mut index = 0;
    while index < count {
        let (run, repeated) = if rle {
            let packet = *data
                .get(at)
                .ok_or_else(|| "TGA pixel data ends early".to_owned())?;
            at += 1;
            ((packet & 0x7f) as usize + 1, packet & 0x80 != 0)
        } else {
            (1, false)
        };
        if index + run > count {
            return Err("TGA packet overruns the image".to_owned());
        }
        let pixels = if repeated { 1 } else { run };
        let end = at + pixels * bytes_pp;
        if end > data.len() {
            return Err("TGA pixel data ends early".to_owned());
        }
        for i in 0..run {
            let source = if repeated { at } else { at + i * bytes_pp };
            store_tga_pixel(
                &mut image,
                index + i,
                &data[source..source + bytes_pp],
                top_down,
                right_to_left,
            );
        }
        at = end;
        index += run;
    }
    Ok(image)
}

fn store_tga_pixel(
    image: &mut ImageRgba,
    index: usize,
    pixel: &[u8],
    top_down: bool,
    right_to_left: bool,
) {
    let (w, h) = (image.width, image.height);
    let (sx, sy) = (index % w, index / w);
    let x = if right_to_left { w - 1 - sx } else { sx };
    let y = if top_down { sy } else { h - 1 - sy };
    let o = (y * w + x) * 4;
    image.pixels[o..o + 3].copy_from_slice(&[pixel[2], pixel[1], pixel[0]]);
    image.pixels[o + 3] = if pixel.len() == 4 { pixel[3] } else { 255 };
}

/// Decode an 8-bit palette PCX (the `.CLD` container's format) to RGBA8.
pub fn decode_pcx(data: &[u8]) -> Result<ImageRgba, String> {
    let image = pcx::parse(data)?;
    let palette = image
        .palette
        .ok_or_else(|| "PCX has no 256-colour palette tail".to_owned())?;
    if palette.len() < 256 * 3 {
        return Err("PCX palette is shorter than 256 entries".to_owned());
    }
    let mut out = ImageRgba::new(image.width, image.height).map_err(|e| format!("PCX {e}"))?;
    for (i, &index) in image.pixels.iter().enumerate() {
        let o = i * 4;
        let p = index as usize * 3;
        out.pixels[o..o + 3].copy_from_slice(&palette[p..p + 3]);
        out.pixels[o + 3] = 255;
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A 3×2 image whose pixel (x, y) is `(10x, 20y, 30(x+y))`.
    fn pattern() -> ImageRgba {
        let mut image = ImageRgba::new(3, 2).expect("3x2");
        for y in 0..2 {
            for x in 0..3 {
                let o = (y * 3 + x) * 4;
                image.pixels[o..o + 4].copy_from_slice(&[
                    (10 * x) as u8,
                    (20 * y) as u8,
                    (30 * (x + y)) as u8,
                    255,
                ]);
            }
        }
        image
    }

    /// A 24-bit BMP writer for the tests: rows bottom-up unless `top_down`.
    fn bmp24(image: &ImageRgba, top_down: bool) -> Vec<u8> {
        let row = (image.width * 3).div_ceil(4) * 4;
        let size = row * image.height;
        let mut out = vec![0u8; 54 + size];
        out[0..2].copy_from_slice(b"BM");
        out[2..6].copy_from_slice(&((54 + size) as u32).to_le_bytes());
        out[10..14].copy_from_slice(&54u32.to_le_bytes());
        out[14..18].copy_from_slice(&40u32.to_le_bytes());
        out[18..22].copy_from_slice(&(image.width as i32).to_le_bytes());
        let height = if top_down {
            -(image.height as i32)
        } else {
            image.height as i32
        };
        out[22..26].copy_from_slice(&height.to_le_bytes());
        out[26..28].copy_from_slice(&1u16.to_le_bytes());
        out[28..30].copy_from_slice(&24u16.to_le_bytes());
        out[34..38].copy_from_slice(&(size as u32).to_le_bytes());
        for y in 0..image.height {
            let source = if top_down { y } else { image.height - 1 - y };
            let base = 54 + y * row;
            for x in 0..image.width {
                let o = (source * image.width + x) * 4;
                out[base + x * 3] = image.pixels[o + 2];
                out[base + x * 3 + 1] = image.pixels[o + 1];
                out[base + x * 3 + 2] = image.pixels[o];
            }
        }
        out
    }

    /// A TGA writer for the tests: type 2, 24 or 32 bpp.
    fn tga(image: &ImageRgba, bpp: u8, top_down: bool, attribute_bits: u8) -> Vec<u8> {
        let descriptor = (if top_down { 0x20 } else { 0 }) | attribute_bits;
        let mut out = vec![0u8, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0];
        out.extend_from_slice(&(image.width as u16).to_le_bytes());
        out.extend_from_slice(&(image.height as u16).to_le_bytes());
        out.push(bpp);
        out.push(descriptor);
        let rows: Vec<usize> = if top_down {
            (0..image.height).collect()
        } else {
            (0..image.height).rev().collect()
        };
        for y in rows {
            for x in 0..image.width {
                let o = (y * image.width + x) * 4;
                out.extend_from_slice(&[image.pixels[o + 2], image.pixels[o + 1], image.pixels[o]]);
                if bpp == 32 {
                    out.push(image.pixels[o + 3]);
                }
            }
        }
        out
    }

    #[test]
    fn a_bottom_up_bmp24_decodes_top_down() {
        let source = pattern();
        let decoded = decode_bmp(&bmp24(&source, false)).expect("bmp");
        assert_eq!(decoded, source);
    }

    #[test]
    fn a_top_down_bmp24_decodes_top_down() {
        let source = pattern();
        let decoded = decode_bmp(&bmp24(&source, true)).expect("bmp");
        assert_eq!(decoded, source);
    }

    #[test]
    fn a_bmp32_drops_the_unused_alpha_byte() {
        let source = pattern();
        let mut bytes = bmp24(&source, false);
        // Convert the 24-bit file to 32-bit by rewriting the header and rows.
        bytes[28..30].copy_from_slice(&32u16.to_le_bytes());
        let row = (source.width * 4).div_ceil(4) * 4;
        let size = row * source.height;
        bytes[2..6].copy_from_slice(&((54 + size) as u32).to_le_bytes());
        bytes[34..38].copy_from_slice(&(size as u32).to_le_bytes());
        bytes.truncate(54);
        for y in (0..source.height).rev() {
            for x in 0..source.width {
                let o = (y * source.width + x) * 4;
                bytes.extend_from_slice(&[
                    source.pixels[o + 2],
                    source.pixels[o + 1],
                    source.pixels[o],
                    7,
                ]);
            }
            bytes.extend(std::iter::repeat_n(0u8, row - source.width * 4));
        }
        let decoded = decode_bmp(&bytes).expect("bmp");
        assert_eq!(decoded.pixels, source.pixels);
    }

    #[test]
    fn an_8_bit_bmp_uses_its_palette() {
        let mut bytes = vec![0u8; 54 + 4 + 4];
        bytes[0..2].copy_from_slice(b"BM");
        bytes[10..14].copy_from_slice(&62u32.to_le_bytes());
        bytes[14..18].copy_from_slice(&40u32.to_le_bytes());
        bytes[18..22].copy_from_slice(&2i32.to_le_bytes());
        bytes[22..26].copy_from_slice(&2i32.to_le_bytes());
        bytes[26..28].copy_from_slice(&1u16.to_le_bytes());
        bytes[28..30].copy_from_slice(&8u16.to_le_bytes());
        bytes[46..50].copy_from_slice(&2u32.to_le_bytes());
        bytes[54..58].copy_from_slice(&[3, 2, 1, 0]); // palette[0] = RGB(1, 2, 3)
        bytes[58..62].copy_from_slice(&[6, 5, 4, 0]); // palette[1] = RGB(4, 5, 6)
        bytes.extend_from_slice(&[1, 0, 0, 0]); // bottom row: 1, 0
        bytes.extend_from_slice(&[0, 1, 0, 0]); // top row: 0, 1
        let decoded = decode_bmp(&bytes).expect("bmp");
        assert_eq!(decoded.width, 2);
        assert_eq!(
            decoded.pixels,
            vec![1, 2, 3, 255, 4, 5, 6, 255, 4, 5, 6, 255, 1, 2, 3, 255]
        );
    }

    #[test]
    fn a_tga24_round_trips_both_origins() {
        let source = pattern();
        assert_eq!(decode_tga(&tga(&source, 24, true, 0)).expect("tga"), source);
        assert_eq!(
            decode_tga(&tga(&source, 24, false, 0)).expect("tga"),
            source
        );
    }

    #[test]
    fn a_tga32_keeps_its_alpha_whatever_the_attribute_bits() {
        let mut source = pattern();
        source.pixels[3] = 9;
        let declared = decode_tga(&tga(&source, 32, true, 8)).expect("tga");
        assert_eq!(declared.pixels[3], 9);
        // The bundled VistaScape tree TGAs are 32-bit with attribute bits 0 but a
        // real alpha channel; dropping it turns the billboard into a black box.
        let undeclared = decode_tga(&tga(&source, 32, true, 0)).expect("tga");
        assert_eq!(undeclared.pixels[3], 9);
    }

    #[test]
    fn a_right_to_left_tga_is_mirrored() {
        let source = pattern();
        let mut bytes = tga(&source, 24, true, 0);
        bytes[17] |= 0x10;
        let decoded = decode_tga(&bytes).expect("tga");
        for y in 0..2 {
            for x in 0..3 {
                let o = (y * 3 + x) * 4;
                let m = (y * 3 + (2 - x)) * 4;
                assert_eq!(decoded.pixels[o..o + 3], source.pixels[m..m + 3]);
            }
        }
    }

    #[test]
    fn an_rle_tga_expands_runs_and_raw_packets() {
        let mut bytes = vec![0u8, 0, 10, 0, 0, 0, 0, 0, 0, 0, 0, 0];
        bytes.extend_from_slice(&4u16.to_le_bytes());
        bytes.extend_from_slice(&1u16.to_le_bytes());
        bytes.extend_from_slice(&[24, 0x20]);
        // One raw packet of 2 pixels, then a run of 2 of the same pixel.
        bytes.extend_from_slice(&[1, 3, 2, 1, 6, 5, 4]);
        bytes.extend_from_slice(&[0x81, 9, 8, 7]);
        let decoded = decode_tga(&bytes).expect("tga");
        assert_eq!(
            decoded.pixels,
            vec![1, 2, 3, 255, 4, 5, 6, 255, 7, 8, 9, 255, 7, 8, 9, 255]
        );
    }

    #[test]
    fn malformed_input_is_rejected() {
        assert!(decode_bmp(b"BM").is_err());
        assert!(decode_bmp(&[0u8; 64]).is_err());
        assert!(decode_tga(&[0u8; 8]).is_err());
        assert!(decode_pcx(&[0u8; 8]).is_err());
        assert!(decode(&[], "png").is_err());
        // A TGA declaring a 1-pixel image with no pixel data.
        let mut bytes = vec![0u8, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0];
        bytes.extend_from_slice(&1u16.to_le_bytes());
        bytes.extend_from_slice(&1u16.to_le_bytes());
        bytes.extend_from_slice(&[24, 0]);
        assert!(decode_tga(&bytes).is_err());
    }
}
