//! The elevation buffer: signed int16 samples in a `(h+2) x (w+2)` block.
//!
//! docs/architecture.md rule 1: the renderer keeps one contiguous,
//! zero-filled `(w+2)*(h+2)` int16 block and the generator writes
//! only rows `0..h` / columns `0..w`. The last row and column of the *buffer*
//! are real storage — Smooth's border ring rebuilds them and Stretch sweeps the
//! whole buffer — but an elevation export prints rows `0..=h`, columns `0..=w`
//! (rule 1, docs/formats/dem.md).

/// Largest working dimension the kernel will allocate: the hidden OhMyGod
/// tier of the 256/512/1024/2048/4096 sample sizes (docs/architecture.md
/// rule 1). A 4098² buffer is 33.6 MB of int16.
pub const MAX_SIZE: usize = 4096;

/// A signed int16 elevation grid with its working dimensions.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Grid {
    w: usize,
    h: usize,
    data: Vec<i16>,
}

impl Grid {
    /// A zero-filled grid with working dimensions `w x h` (buffer `(h+2)x(w+2)`).
    pub fn new(w: usize, h: usize) -> Self {
        Self {
            w,
            h,
            data: vec![0; (w + 2) * (h + 2)],
        }
    }

    /// Wrap a buffer that already has the `(h+2)*(w+2)` layout.
    ///
    /// `data.len()` must equal `(w+2)*(h+2)` exactly; the product is
    /// computed with checked arithmetic, so dimensions whose product wraps (a
    /// 32-bit `usize` on wasm32) are rejected instead of matching a short
    /// buffer. A zero working dimension is a valid layout (0x0 is the 2x2
    /// border-only grid an air path passes to `expand_path`); the terrain
    /// tools, which index `w - 1`, reject it at their entry (`api::grid_from`).
    pub fn from_data(w: usize, h: usize, data: Vec<i16>) -> Result<Self, String> {
        let expected = w
            .checked_add(2)
            .zip(h.checked_add(2))
            .and_then(|(fw, fh)| fw.checked_mul(fh))
            .ok_or_else(|| format!("grid {w}x{h} is too large"))?;
        if data.len() != expected {
            return Err(format!(
                "grid buffer is {} samples, expected {expected} for {w}x{h}",
                data.len()
            ));
        }
        Ok(Self { w, h, data })
    }

    pub fn width(&self) -> usize {
        self.w
    }

    pub fn height(&self) -> usize {
        self.h
    }

    pub fn full_width(&self) -> usize {
        self.w + 2
    }

    pub fn full_height(&self) -> usize {
        self.h + 2
    }

    pub fn data(&self) -> &[i16] {
        &self.data
    }

    pub fn data_mut(&mut self) -> &mut [i16] {
        &mut self.data
    }

    /// The sample buffer, by value (no copy).
    pub fn into_data(self) -> Vec<i16> {
        self.data
    }

    pub fn get(&self, r: usize, c: usize) -> i16 {
        self.data[r * (self.w + 2) + c]
    }

    pub fn set(&mut self, r: usize, c: usize, v: i16) {
        self.data[r * (self.w + 2) + c] = v;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn buffer_is_two_larger_than_the_working_dims() {
        let g = Grid::new(256, 256);
        assert_eq!(g.full_width(), 258);
        assert_eq!(g.full_height(), 258);
        assert_eq!(g.data().len(), 258 * 258);
    }

    #[test]
    fn from_data_rejects_a_wrong_length() {
        assert!(Grid::from_data(2, 2, vec![0; 15]).is_err());
        assert!(Grid::from_data(2, 2, vec![0; 16]).is_ok());
    }

    #[test]
    fn from_data_rejects_wrapping_dimensions() {
        // A zero working dimension is a valid border-only layout.
        assert!(Grid::from_data(0, 2, vec![0; 8]).is_ok());
        assert!(Grid::from_data(0, 0, vec![0; 4]).is_ok());
        assert!(Grid::from_data(0, 0, vec![0; 3]).is_err());
        // `w + 2` overflows.
        assert!(Grid::from_data(usize::MAX, 1, vec![0; 3]).is_err());
        assert!(Grid::from_data(usize::MAX - 1, 1, Vec::new()).is_err());
        // `(w+2)*(h+2)` wraps to a tiny value: 2^(bits/2) squared is 0 mod
        // 2^bits, so (2^(bits/2) - 2) on both sides wraps to an empty buffer.
        let half = 1usize << (usize::BITS / 2);
        assert!(Grid::from_data(half - 2, half - 2, Vec::new()).is_err());
        // Half the address space times 2 or 4 also wraps to 0.
        let wrap = usize::MAX / 2 + 1;
        assert!(Grid::from_data(wrap - 2, 0, vec![0; 16]).is_err());
        assert!(Grid::from_data(wrap - 2, 2, vec![0; 16]).is_err());
    }
}
