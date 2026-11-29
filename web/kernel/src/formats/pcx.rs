//! 8-bit ZSoft PCX (RLE, one plane) — the container of a `.CLD` cloud pattern.
//!
//! Port of `tools/formats/cld.py`: the 128-byte header is kept verbatim, the
//! pixel data is re-encoded with the standard run encoding (runs of at most 63,
//! never crossing a scan line), and the 0x0C + 768-byte VGA palette tail is
//! preserved. Layout: docs/formats/cld.md.

pub const HEADER_SIZE: usize = 128;
const PALETTE_MARKER: u8 = 0x0c;
const PALETTE_SIZE: usize = 768;

/// A decoded 8-bit PCX image.
#[derive(Clone, Debug)]
pub struct PcxImage {
    /// The 128 header bytes, written back unchanged.
    pub header: Vec<u8>,
    pub width: usize,
    pub height: usize,
    pub bytes_per_line: usize,
    /// Row-major pixels, `width * height` bytes (padding dropped).
    pub pixels: Vec<u8>,
    /// The VGA palette when the file carries one.
    pub palette: Option<Vec<u8>>,
    /// Bytes between the pixel data and the palette.
    pub trailing: Vec<u8>,
}

fn u16_at(data: &[u8], offset: usize) -> u16 {
    u16::from_le_bytes([data[offset], data[offset + 1]])
}

/// Decode an 8-bit RLE PCX image.
pub fn parse(data: &[u8]) -> Result<PcxImage, String> {
    if data.len() < HEADER_SIZE {
        return Err("PCX file is shorter than its 128-byte header".to_owned());
    }
    let manufacturer = data[0];
    let encoding = data[2];
    let bits_per_pixel = data[3];
    let planes = data[65];
    if manufacturer != 0x0a || encoding != 1 || bits_per_pixel != 8 || planes != 1 {
        return Err("not an 8-bit RLE PCX".to_owned());
    }
    let x_min = u16_at(data, 4) as usize;
    let y_min = u16_at(data, 6) as usize;
    let x_max = u16_at(data, 8) as usize;
    let y_max = u16_at(data, 10) as usize;
    let bytes_per_line = u16_at(data, 66) as usize;
    // An inverted bounding box (max < min) is rejected rather than wrapped.
    let (Some(width), Some(height)) = (
        (x_max + 1).checked_sub(x_min),
        (y_max + 1).checked_sub(y_min),
    ) else {
        return Err("PCX header has an inverted image bounding box".to_owned());
    };
    if width == 0 || height == 0 || bytes_per_line < width {
        return Err("PCX header has an empty or inconsistent image size".to_owned());
    }
    // Check the declared size before the RLE decode: a 20 MB file can expand
    // to ~1.26 GB, so a generous header must be refused here, not after
    // `rle_decode` has filled the buffer (and `pixels` has allocated again).
    crate::formats::image::rgba_len(width, height).map_err(|e| format!("PCX {e}"))?;
    // u16 fields keep this below 2^32, but that still overflows a 32-bit
    // usize (wasm32); rle_decode then bounds the allocation by the input.
    let count = bytes_per_line
        .checked_mul(height)
        .ok_or_else(|| "PCX image is too large".to_owned())?;
    let (raw, end) = rle_decode(data, HEADER_SIZE, count)?;
    let mut pixels = Vec::with_capacity(width * height);
    for y in 0..height {
        let row = &raw[y * bytes_per_line..(y + 1) * bytes_per_line];
        pixels.extend_from_slice(&row[..width]);
    }
    let mut tail = &data[end..];
    let mut palette = None;
    if tail.len() > PALETTE_SIZE && tail[tail.len() - PALETTE_SIZE - 1] == PALETTE_MARKER {
        palette = Some(tail[tail.len() - PALETTE_SIZE..].to_vec());
        tail = &tail[..tail.len() - PALETTE_SIZE - 1];
    }
    Ok(PcxImage {
        header: data[..HEADER_SIZE].to_vec(),
        width,
        height,
        bytes_per_line,
        pixels,
        palette,
        trailing: tail.to_vec(),
    })
}

/// Encode an 8-bit RLE PCX image (the inverse of [`parse`]).
pub fn write(image: &PcxImage) -> Result<Vec<u8>, String> {
    if image.header.len() != HEADER_SIZE {
        return Err("PCX header must be 128 bytes".to_owned());
    }
    if image.pixels.len() != image.width * image.height {
        return Err(format!(
            "PCX pixels are {} bytes, image is {}x{}",
            image.pixels.len(),
            image.width,
            image.height
        ));
    }
    let mut out = Vec::with_capacity(HEADER_SIZE + image.pixels.len() + 800);
    out.extend_from_slice(&image.header);
    let mut line = vec![0u8; image.bytes_per_line.max(image.width)];
    for y in 0..image.height {
        line[..image.width].copy_from_slice(&image.pixels[y * image.width..(y + 1) * image.width]);
        rle_encode_line(&line[..image.bytes_per_line], &mut out);
    }
    out.extend_from_slice(&image.trailing);
    if let Some(palette) = &image.palette {
        if palette.len() != PALETTE_SIZE {
            return Err("PCX palette must be 768 bytes".to_owned());
        }
        out.push(PALETTE_MARKER);
        out.extend_from_slice(palette);
    }
    Ok(out)
}

fn rle_decode(data: &[u8], pos: usize, count: usize) -> Result<(Vec<u8>, usize), String> {
    // One input byte yields at most 63 output bytes, so a corrupt header
    // cannot reserve more than the file could ever fill.
    let bound = data.len().saturating_sub(pos).saturating_mul(63);
    let mut out = Vec::with_capacity(count.min(bound));
    let mut at = pos;
    while out.len() < count {
        if at >= data.len() {
            return Err("PCX pixel data ends early".to_owned());
        }
        let b = data[at];
        at += 1;
        if b >= 0xc0 {
            if at >= data.len() {
                return Err("PCX run has no value byte".to_owned());
            }
            let n = (b & 0x3f) as usize;
            out.extend(std::iter::repeat_n(data[at], n));
            at += 1;
        } else {
            out.push(b);
        }
    }
    Ok((out, at))
}

fn rle_encode_line(line: &[u8], out: &mut Vec<u8>) {
    let mut i = 0;
    while i < line.len() {
        let b = line[i];
        let mut run = 1;
        while i + run < line.len() && run < 63 && line[i + run] == b {
            run += 1;
        }
        if run > 1 || b >= 0xc0 {
            out.push(0xc0 | run as u8);
            out.push(b);
        } else {
            out.push(b);
        }
        i += run;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn image(width: usize, height: usize) -> PcxImage {
        let mut header = vec![0u8; HEADER_SIZE];
        header[0] = 0x0a;
        header[1] = 5;
        header[2] = 1;
        header[3] = 8;
        header[8] = (width - 1) as u8;
        header[10] = (height - 1) as u8;
        header[65] = 1;
        header[66] = width as u8;
        PcxImage {
            header,
            width,
            height,
            bytes_per_line: width,
            pixels: (0..width * height).map(|i| (i % 251) as u8).collect(),
            palette: Some((0..PALETTE_SIZE).map(|i| (i % 256) as u8).collect()),
            trailing: Vec::new(),
        }
    }

    #[test]
    fn round_trips_pixels_and_palette() {
        let source = image(16, 4);
        let bytes = write(&source).unwrap();
        let back = parse(&bytes).unwrap();
        assert_eq!(back.pixels, source.pixels);
        assert_eq!(back.palette, source.palette);
        assert_eq!(back.width, 16);
        assert_eq!(back.height, 4);
    }

    #[test]
    fn encodes_runs_and_high_bytes() {
        let mut out = Vec::new();
        rle_encode_line(&[0xc1, 0xc1, 0x01], &mut out);
        assert_eq!(out, vec![0xc2, 0xc1, 0x01]);
    }

    #[test]
    fn rejects_non_pcx_data() {
        assert!(parse(&[0u8; HEADER_SIZE]).is_err());
    }

    #[test]
    fn rejects_an_inverted_bounding_box() {
        let mut data = vec![0u8; 200];
        data[0] = 0x0a;
        data[2] = 1;
        data[3] = 8;
        data[65] = 1;
        data[8] = 3; // x_max = 3
        data[6] = 5; // y_min = 5 > y_max = 0
        data[66] = 4;
        assert!(parse(&data).is_err());
        data[6] = 0;
        data[4] = 9; // x_min = 9 > x_max = 3
        assert!(parse(&data).is_err());
    }

    #[test]
    fn an_oversized_side_is_rejected_before_the_rle_decode() {
        // 16385 literals decode from a 16 KB file — the row itself is valid —
        // but the width exceeds MAX_TEXTURE_DIM. Before the early size check
        // this returned a PcxImage; it must fail instead.
        let width = 16385u16;
        let mut data = vec![0u8; HEADER_SIZE];
        data[0] = 0x0a;
        data[2] = 1;
        data[3] = 8;
        data[65] = 1;
        data[8..10].copy_from_slice(&(width - 1).to_le_bytes());
        data[10..12].copy_from_slice(&0u16.to_le_bytes());
        data[66..68].copy_from_slice(&width.to_le_bytes());
        data.extend(std::iter::repeat_n(1u8, width as usize));
        let error = parse(&data).unwrap_err();
        assert!(error.contains("side limit"), "{error}");
    }

    #[test]
    fn a_huge_declared_size_errors_instead_of_allocating() {
        let mut data = vec![0u8; 200];
        data[0] = 0x0a;
        data[2] = 1;
        data[3] = 8;
        data[65] = 1;
        data[8..10].copy_from_slice(&0xffffu16.to_le_bytes());
        data[10..12].copy_from_slice(&0xffffu16.to_le_bytes());
        data[66..68].copy_from_slice(&0xffffu16.to_le_bytes());
        assert!(parse(&data).is_err());
    }
}
