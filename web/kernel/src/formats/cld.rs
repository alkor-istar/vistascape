//! `.CLD` cloud patterns: an 8-bit 256 × 256 PCX whose pixels are cloud density
//! (0 = clear, 255 = dense). The scene stores the same bitmap in its `clouds`
//! section (docs/formats/cld.md).

use super::pcx::{self, PcxImage};

pub const CLOUD_SIZE: usize = 256;

/// A cloud pattern: the 256 × 256 density bitmap plus the PCX container it came
/// from, so writing it back is byte-identical.
#[derive(Clone, Debug)]
pub struct CloudPattern {
    pub image: PcxImage,
}

impl CloudPattern {
    /// Decode a `.CLD` file.
    pub fn parse(data: &[u8]) -> Result<CloudPattern, String> {
        let image = pcx::parse(data)?;
        if image.width != CLOUD_SIZE || image.height != CLOUD_SIZE {
            return Err(format!(
                "cloud pattern is {}x{}, expected {CLOUD_SIZE}x{CLOUD_SIZE}",
                image.width, image.height
            ));
        }
        Ok(CloudPattern { image })
    }

    /// Encode back to `.CLD` bytes.
    pub fn to_bytes(&self) -> Result<Vec<u8>, String> {
        pcx::write(&self.image)
    }

    /// The density bitmap, row-major.
    pub fn pixels(&self) -> &[u8] {
        &self.image.pixels
    }

    /// Build a pattern from a raw density bitmap (256 × 256).
    pub fn from_pixels(pixels: &[u8]) -> Result<CloudPattern, String> {
        if pixels.len() != CLOUD_SIZE * CLOUD_SIZE {
            return Err(format!(
                "cloud bitmap has {} bytes, expected {}",
                pixels.len(),
                CLOUD_SIZE * CLOUD_SIZE
            ));
        }
        let mut header = vec![0u8; pcx::HEADER_SIZE];
        header[0] = 0x0a;
        header[1] = 5;
        header[2] = 1;
        header[3] = 8;
        header[8] = (CLOUD_SIZE - 1) as u8;
        header[10] = (CLOUD_SIZE - 1) as u8;
        header[12] = 0;
        header[13] = 1;
        header[14] = 0;
        header[15] = 1;
        header[65] = 1;
        header[66] = CLOUD_SIZE as u8;
        header[67] = 1;
        let palette = (0..768).map(|i| (i / 3) as u8).collect();
        Ok(CloudPattern {
            image: PcxImage {
                header,
                width: CLOUD_SIZE,
                height: CLOUD_SIZE,
                bytes_per_line: CLOUD_SIZE,
                pixels: pixels.to_vec(),
                palette: Some(palette),
                trailing: Vec::new(),
            },
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generated_pattern_round_trips() {
        let pixels: Vec<u8> = (0..CLOUD_SIZE * CLOUD_SIZE)
            .map(|i| (i % 256) as u8)
            .collect();
        let pattern = CloudPattern::from_pixels(&pixels).unwrap();
        let bytes = pattern.to_bytes().unwrap();
        let back = CloudPattern::parse(&bytes).unwrap();
        assert_eq!(back.pixels(), pixels.as_slice());
    }

    #[test]
    fn rejects_a_wrong_size() {
        let pixels = vec![0u8; 16 * 16];
        assert!(CloudPattern::from_pixels(&pixels).is_err());
    }
}
