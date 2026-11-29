//! Atmosphere precomputes (docs/architecture.md rules 5, 7.1, 7.5).
//!
//! Three deterministic tables the renderer needs, all pure integer/float
//! routines so they run identically in `cargo test` and in the browser:
//!
//!  - [`star_map`] — the 10 000-entry star table, rule 5;
//!  - [`cloud_table`] — the 256-entry density → colour/alpha table
//!    rule 7.1;
//!  - [`cloud_pattern`] — the generated cloud density bitmap,
//!    rule 7.5;
//!  - [`cloud_from_landscape`] — the Cloud Texture dialog's *Landscape ->
//!    Cloud* conversion, rule 7.5.
//!
//! The `.CLD` decoder already lives in [`crate::formats::cld`]; the scene's
//! `clouds` section is the same 256 × 256 bitmap.

/// Star table entries and their stride in bytes.
pub const STAR_COUNT: usize = 10_000;
pub const STAR_ENTRY: usize = 10;
/// Cloud pattern dimensions.
pub const CLOUD_SIZE: usize = 256;

// : one draw of the render LCG, `((s>>16)&0xff) - 0x80`.
use crate::coloring::rng_draw as rng8;

/// Build the star map: `STAR_COUNT` × `STAR_ENTRY` bytes of
/// `x, y, z` (i16 LE), a pad byte, then `r, g, b`.
///
/// All draws come from the one render LCG seeded with `seed`; three draws are
/// discarded first. Verified against the render fixtures (the
/// reference's star pixels land on these projected positions).
pub fn star_map(seed: u32) -> Vec<u8> {
    let mut state = seed;
    for _ in 0..3 {
        rng8(&mut state);
    }
    let mut out = Vec::with_capacity(STAR_COUNT * STAR_ENTRY);
    for _ in 0..STAR_COUNT {
        let mut x = rng8(&mut state);
        let mut y = rng8(&mut state);
        let mut z = rng8(&mut state);
        if z == 0 {
            z = 1;
        }
        let length = (f64::from(x * x + y * y + z * z)).sqrt().trunc() as i32;
        let length = if length == 0 { 1 } else { length };
        let k = (16_000.0 / f64::from(length)).trunc() as i32;
        x *= k;
        y *= k;
        z *= k;

        let base = (rng8(&mut state) & 0x7f) + 0x20;
        let r = base + (rng8(&mut state) & 0x1f);
        let g = base + (rng8(&mut state) & 0x1f);
        let b = base + (rng8(&mut state) & 0x1f);

        out.extend_from_slice(&(x as i16).to_le_bytes());
        out.extend_from_slice(&(y as i16).to_le_bytes());
        out.extend_from_slice(&(z as i16).to_le_bytes());
        out.push(0);
        out.push(r.clamp(0, 255) as u8);
        out.push(g.clamp(0, 255) as u8);
        out.push(b.clamp(0, 255) as u8);
    }
    out
}

/// The cloud thresholds derived from coverage/sharpness:
/// `mid = (100 - coverage) * 255 / 100`, `lo/hi = mid ∓ (100 - sharpness)/2`.
pub fn cloud_thresholds(coverage: i32, sharpness: i32) -> (i32, i32) {
    let coverage = coverage.clamp(0, 100);
    let sharpness = sharpness.clamp(0, 100);
    let mid = (100 - coverage) * 255 / 100;
    let half = (100 - sharpness) / 2;
    (mid - half, mid + half)
}

/// Build the 256-entry cloud density → colour table, returned as
/// `256 × 4` bytes of `R, G, B, A` (the renderer packs `0xAARRGGBB`).
///
/// Verified byte-exact against the three bundled scenes' `cloud_colors`
/// sections (docs/architecture.md rule 7.1).
pub fn cloud_table(coverage: i32, sharpness: i32, edge_brightness: i32, rgb: [u8; 3]) -> Vec<u8> {
    let (lo, hi) = cloud_thresholds(coverage, sharpness);
    let span = if hi - lo == 0 { 1 } else { hi - lo };
    let edge = edge_brightness.clamp(0, 255);
    let mut out = Vec::with_capacity(CLOUD_SIZE * 4);
    for i in 0..CLOUD_SIZE as i32 {
        let a = if i < lo {
            0
        } else if i > hi {
            255
        } else {
            (i - lo) * 255 / span
        };
        let add = (255 - a).min(edge);
        out.push((i32::from(rgb[0]) + add).min(255) as u8);
        out.push((i32::from(rgb[1]) + add).min(255) as u8);
        out.push((i32::from(rgb[2]) + add).min(255) as u8);
        out.push(a.clamp(0, 255) as u8);
    }
    out
}

/// One byte of the 256 × 256 pattern buffer as an `i32`.
fn density_at(buf: &[u8], row: usize, col: usize) -> i32 {
    i32::from(buf[row * CLOUD_SIZE + col])
}

/// Generate a cloud density pattern ( → ), 256 × 256
/// bytes row-major (`idx = col + row*256`).
///
/// `size` is the feature divisor (S=16, M=8, L=4, X=2; 0 → 8): the entry point
/// calls `the implementation(256 / size)` and this function derives the lattice step
/// `p / 4` from it. The RNG is the render LCG seeded with `seed` (the app's
/// *Generate clouds* seeds 123456, and its compiled-in startup pattern is that
/// same call at the default size 8 — verified byte-for-byte against a memory
/// dump, see the algorithm specification and
/// the test notes).
///
/// The algorithm works on the **byte** buffer in place, and every store wraps
/// to 8 bits like the renderer's `char *` stores:
///
/// 1. fill with `0x80`; lattice points (multiples of `step`) get
///    `0x80 + rnd(step)`; (the renderer would spin forever for `size > 64`,
///    where its `step` is 0 — VistaScape clamps to 1);
/// 2. diamond-square while `step > 1`: per block, the *bottom* edge midpoint,
///    the *right* edge midpoint, then the centre = mean of the block's **four
///    edge midpoints** (already noisy) `+ rnd(step)`. Only blocks with a whole
///    neighbour row/column are visited (`row < 256 - level`), so the last
///    partial block keeps its `0x80` fill;
/// 3. normalise on the `64..191` step-4 lattice,
///    `v = ((v - min) * 256) / span` in **wrapping u32 then signed** arithmetic
///    (values outside the sampled min/max wrap, like the renderer's `uint`
///    multiply cast back to `int`);
/// 4. blur the interior in place, raster order, `[2 4 2; 4 8 4; 2 4 2] >> 5`.
pub fn cloud_pattern(size: i32, seed: u32) -> Vec<u8> {
    let size = if size == 0 { 8 } else { size.max(1) };
    let step = ((256 / size) / 4).max(1) as usize;
    let mut state = seed;
    let mut rnd = |n: usize| -> i32 {
        let v = rng8(&mut state);
        // : `(draw * n) / 64`, truncating toward zero.
        (v * n as i32) / 64
    };

    let mut buf = vec![0x80u8; CLOUD_SIZE * CLOUD_SIZE];
    let mut row = 0;
    while row < CLOUD_SIZE {
        let mut col = 0;
        while col < CLOUD_SIZE {
            buf[row * CLOUD_SIZE + col] = (0x80 + rnd(step)) as u8;
            col += step;
        }
        row += step;
    }

    let mut level = step;
    while level > 1 {
        let half = level / 2;
        let mut row = 0;
        while row + level < CLOUD_SIZE {
            let mut col = 0;
            while col + level < CLOUD_SIZE {
                // Bottom edge midpoint, then the right edge's, then the centre
                // from the four (now noisy) edge midpoints — the renderer's
                // three draws per block, in that order.
                let a = i32::from(buf[(row + level) * CLOUD_SIZE + col]);
                let b = i32::from(buf[(row + level) * CLOUD_SIZE + col + level]);
                buf[(row + level) * CLOUD_SIZE + col + half] =
                    (((a + 1 + b) >> 1) + rnd(level)) as u8;
                let a = i32::from(buf[row * CLOUD_SIZE + col + level]);
                let b = i32::from(buf[(row + level) * CLOUD_SIZE + col + level]);
                buf[(row + half) * CLOUD_SIZE + col + level] =
                    (((a + 1 + b) >> 1) + rnd(level)) as u8;
                let left = i32::from(buf[(row + half) * CLOUD_SIZE + col]);
                let right = i32::from(buf[(row + half) * CLOUD_SIZE + col + level]);
                let top = i32::from(buf[row * CLOUD_SIZE + col + half]);
                let bottom = i32::from(buf[(row + level) * CLOUD_SIZE + col + half]);
                buf[(row + half) * CLOUD_SIZE + col + half] =
                    (((left + right + top + 2 + bottom) >> 2) + rnd(level)) as u8;
                col += level;
            }
            row += level;
        }
        level = half;
    }

    let mut min_val = 0x80u32;
    let mut max_val = 0x80u32;
    for row in (64..192).step_by(4) {
        for col in (64..192).step_by(4) {
            let v = u32::from(buf[row * CLOUD_SIZE + col]);
            min_val = min_val.min(v);
            max_val = max_val.max(v);
        }
    }
    let span = if max_val == min_val {
        1
    } else {
        max_val - min_val
    };
    for value in buf.iter_mut() {
        let diff = u32::from(*value).wrapping_sub(min_val);
        let scaled = diff.wrapping_mul(0x100) as i32 / span as i32;
        *value = (scaled & 0xff) as u8;
    }

    for row in 1..CLOUD_SIZE - 1 {
        for col in 1..CLOUD_SIZE - 1 {
            let total = 2
                * (density_at(&buf, row - 1, col - 1)
                    + density_at(&buf, row - 1, col + 1)
                    + density_at(&buf, row + 1, col - 1)
                    + density_at(&buf, row + 1, col + 1))
                + 4 * (density_at(&buf, row - 1, col)
                    + density_at(&buf, row + 1, col)
                    + density_at(&buf, row, col - 1)
                    + density_at(&buf, row, col + 1))
                + 8 * density_at(&buf, row, col);
            buf[row * CLOUD_SIZE + col] = (total >> 5) as u8;
        }
    }
    buf
}

/// Convert the landscape height grid into a cloud density pattern — the Cloud
/// Texture dialog's *Landscape -> Cloud* button (`0x7d5` → ,
/// docs/architecture.md rule 7.5).
///
/// The handler is a pure resample, with no RNG, blur or threshold pass:
///
/// ```text
/// span = max_elev - min_elev + 1            // int32; 0 -> 1
/// for j (pattern row) and i (pattern column), both 0..256:
///     r = (h - 1) - ((j * h) >> 8)          // pattern row 0 is grid row h-1
///     c = (i * w) >> 8
///     pattern[i + 256*j] = u8(((grid[r][c] - min_elev) << 8) / span)
/// ```
///
/// `w`/`h` are the working dims (/): the row index is
/// `(h - 1) - floor(j*h/256)` and the column `floor(i*w/256)`, so both stay
/// inside `0..h-1`/`0..w-1` — the working grid's last row/column (`h`, `w`) is
/// never read. At `w = h = 256` the general formula reduces to the renderer's
/// fast path `r = 255 - j`, `c = i`.
///
/// `min_elev`/`max_elev` are the stored globals (/), the
/// same stale pair the colour pass reads (docs/architecture.md rule 1): a height
/// outside `[min, max]` wraps mod 256, exactly like the renderer's int32
/// shift/divide and byte store. The `+1` keeps `max_elev` at 255 at most.
///
/// `grid` must have non-zero working dimensions (the API rejects a 0×0 grid
/// before it gets here).
pub fn cloud_from_landscape(grid: &crate::grid::Grid, min_elev: i32, max_elev: i32) -> Vec<u8> {
    // `int32` throughout: the renderer does `z - min`, `SHL 8`, `CDQ; IDIV`.
    let span = max_elev.wrapping_sub(min_elev).wrapping_add(1);
    let span = if span == 0 { 1 } else { span };
    let w = grid.width() as i32;
    let h = grid.height() as i32;
    debug_assert!(
        w > 0 && h > 0,
        "cloud_from_landscape needs a non-empty grid"
    );

    let mut out = vec![0u8; CLOUD_SIZE * CLOUD_SIZE];
    for j in 0..CLOUD_SIZE as i32 {
        let row = ((h - 1) - ((j * h) >> 8)) as usize;
        for i in 0..CLOUD_SIZE as i32 {
            let col = ((i * w) >> 8) as usize;
            let z = i32::from(grid.get(row, col));
            let value = z.wrapping_sub(min_elev).wrapping_shl(8).wrapping_div(span);
            out[(i + CLOUD_SIZE as i32 * j) as usize] = value as u8;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::grid::Grid;

    #[test]
    fn star_map_has_the_documented_shape() {
        let map = star_map(0);
        assert_eq!(map.len(), STAR_COUNT * STAR_ENTRY);
        // Every entry is a roughly 16000-long vector and a mid-grey colour.
        for entry in map.as_chunks::<STAR_ENTRY>().0 {
            let x = i16::from_le_bytes([entry[0], entry[1]]) as f64;
            let y = i16::from_le_bytes([entry[2], entry[3]]) as f64;
            let z = i16::from_le_bytes([entry[4], entry[5]]) as f64;
            // ~16000 by construction; the int16 truncation of k lets a
            // short raw vector (len < 2) overshoot to at most sqrt(3)·16000.
            let length = (x * x + y * y + z * z).sqrt();
            assert!((15_000.0..=28_000.0).contains(&length), "length {length}");
            for c in &entry[7..10] {
                assert!((0x20..=0xbe).contains(c), "colour {c}");
            }
        }
    }

    #[test]
    fn star_map_is_deterministic_and_seeded() {
        assert_eq!(star_map(0), star_map(0));
        assert_ne!(star_map(0), star_map(1));
    }

    #[test]
    fn cloud_thresholds_match_the_catalog() {
        assert_eq!(cloud_thresholds(40, 50), (128, 178));
        assert_eq!(cloud_thresholds(20, 20), (164, 244));
        assert_eq!(cloud_thresholds(60, 10), (57, 147));
        assert_eq!(cloud_thresholds(40, 1), (104, 202));
        assert_eq!(cloud_thresholds(0, 100), (255, 255));
        assert_eq!(cloud_thresholds(100, 100), (0, 0));
    }

    #[test]
    fn cloud_table_ramps_between_the_thresholds() {
        let table = cloud_table(40, 50, 20, [255, 255, 255]);
        assert_eq!(table.len(), 256 * 4);
        let alpha = |i: usize| table[i * 4 + 3];
        assert_eq!(alpha(0), 0);
        assert_eq!(alpha(127), 0);
        assert_eq!(alpha(128), 0);
        assert_eq!(alpha(178), 255);
        assert_eq!(alpha(255), 255);
        // Edge brightness lifts the partly transparent entries only.
        assert_eq!(&table[128 * 4..128 * 4 + 3], &[255, 255, 255]);
        let dark = cloud_table(40, 50, 0, [200, 100, 50]);
        assert_eq!(&dark[128 * 4..128 * 4 + 3], &[200, 100, 50]);
        let lifted = cloud_table(40, 50, 20, [200, 100, 50]);
        assert_eq!(&lifted[128 * 4..128 * 4 + 3], &[220, 120, 70]);
    }

    /// A pattern byte at pattern column `i`, row `j`.
    fn at(pattern: &[u8], i: usize, j: usize) -> u8 {
        pattern[i + CLOUD_SIZE * j]
    }

    #[test]
    fn cloud_from_landscape_resamples_and_flips_a_small_grid() {
        // 2 x 2 working grid: rows 1 and 0 are sampled (the `>> 8` of a 2-wide
        // grid), columns 0 and 1. Pattern row 0 is grid row h-1.
        let mut grid = Grid::new(2, 2);
        grid.set(0, 0, 10);
        grid.set(0, 1, 20);
        grid.set(1, 0, 0);
        grid.set(1, 1, 200);
        let pattern = cloud_from_landscape(&grid, 0, 200);

        assert_eq!(pattern.len(), CLOUD_SIZE * CLOUD_SIZE);
        // span = 200 - 0 + 1 = 201; e.g. 200 * 256 / 201 = 254 (truncated).
        assert_eq!(at(&pattern, 0, 0), 0); // grid(1,0)
        assert_eq!(at(&pattern, 0, 127), 0); // row 1 for j < 128
        assert_eq!(at(&pattern, 128, 0), 254); // grid(1,1)
        assert_eq!(at(&pattern, 0, 128), 12); // grid(0,0): 10 * 256 / 201
        assert_eq!(at(&pattern, 128, 128), 25); // grid(0,1): 20 * 256 / 201
        assert_eq!(at(&pattern, 255, 255), 25); // row 0 for j >= 128

        // Deterministic, and a different range gives different bytes.
        assert_eq!(cloud_from_landscape(&grid, 0, 200), pattern);
        assert_ne!(cloud_from_landscape(&grid, 0, 201), pattern);
    }

    #[test]
    fn cloud_from_landscape_256_axis_is_the_flipped_grid() {
        // The renderer's fast path: w = h = 256 -> r = 255 - j, c = i. With a
        // row index as the height, the pattern is each row's value flipped.
        let mut grid = Grid::new(256, 256);
        for row in 0..256 {
            for col in 0..256 {
                grid.set(row, col, row as i16);
            }
        }
        let pattern = cloud_from_landscape(&grid, 0, 255);
        // span = 256, so the byte is exactly the height.
        for j in 0..CLOUD_SIZE {
            assert_eq!(at(&pattern, 0, j), (255 - j) as u8, "row {j}");
            assert_eq!(at(&pattern, 255, j), (255 - j) as u8, "row {j}");
        }
    }

    #[test]
    fn cloud_from_landscape_wraps_heights_outside_the_stored_range() {
        // The stored range is the *stale* globals pair: a height below min
        // goes negative and the low byte wraps (the renderer's int32 divide
        // then byte store). 0 with min 10: (-10 * 256) / 11 = -232 -> 24.
        let mut grid = Grid::new(2, 2);
        grid.set(1, 0, 0);
        grid.set(1, 1, 20);
        grid.set(0, 0, 10);
        grid.set(0, 1, 15);
        let pattern = cloud_from_landscape(&grid, 10, 20);
        assert_eq!(at(&pattern, 0, 0), 24); // below the range: wraps
        assert_eq!(at(&pattern, 128, 0), 232); // max: 10 * 256 / 11
        assert_eq!(at(&pattern, 0, 128), 0); // min
        assert_eq!(at(&pattern, 128, 128), 116); // (15-10) * 256 / 11
    }

    #[test]
    fn cloud_from_landscape_never_reads_the_last_grid_row_or_column() {
        // A 3 x 3 working grid: the working row/column 3 (`h`, `w`) and the
        // buffer's border row/column 4 are not sampled; row 2 and column 2
        // (the last *sampled* working row/column) are.
        let mut grid = Grid::new(3, 3);
        for row in 0..5 {
            for col in 0..5 {
                grid.set(row, col, (row * 10 + col) as i16);
            }
        }
        let base = cloud_from_landscape(&grid, 0, 100);

        for (row, col) in [(3, 0), (0, 3), (3, 3), (4, 0), (0, 4), (4, 4)] {
            let mut edge = grid.clone();
            edge.set(row, col, 30_000);
            assert_eq!(
                cloud_from_landscape(&edge, 0, 100),
                base,
                "buffer cell ({row}, {col}) must not be sampled"
            );
        }

        let mut last = grid.clone();
        last.set(2, 2, 30_000);
        assert_ne!(cloud_from_landscape(&last, 0, 100), base);
    }

    #[test]
    fn cloud_pattern_is_a_normalised_bitmap() {
        let pattern = cloud_pattern(8, 123_456);
        assert_eq!(pattern.len(), CLOUD_SIZE * CLOUD_SIZE);
        // The interior is normalised to 0..255; the 1 px border keeps 0x80.
        let interior = &pattern[CLOUD_SIZE + 1..];
        assert!(interior.iter().any(|&v| v < 32));
        assert!(interior.iter().any(|&v| v > 224));
        assert_eq!(cloud_pattern(8, 123_456), pattern);
        assert_ne!(cloud_pattern(4, 123_456), pattern);
    }
}
