//! The fractal landscape generator, matching the expected
//! output.
//!
//! Spec: docs/architecture.md (rules 1–13). Reference implementation:
//! the algorithm specification, which reproduces all 65 R6 golden grids
//! (feature-size-1 Roughen included, from the shaded Preview's stream state).
//! Every comment naming a `0x…` address refers to the renderer's function;
//! every step is an integer operation on int16 samples with int32
//! intermediates, and every store wraps to 16 bits ("no clamping anywhere",
//! rule 2).

pub mod rng;

use crate::grid::{Grid, MAX_SIZE};
use crate::progress::Progress;
use rng::{noise_one, trunc_shr, Lcg};

/// The feature sizes the UI and the `.SCR` commands offer (`fractal_divisor`).
pub const DIVISORS: [u32; 4] = [1, 2, 4, 8];

/// Generation parameters — also the terrain source (the edit log's `source`).
///
/// `seed` is the **stored** `random_seed`, used directly. The
/// Creation screen's field and the Randomize button store what the user typed
/// / drew (rule 11: only the `.SCR` `GenerateFractal`/`RandomSeed` text path
/// rounds through a 32-bit float, via [`parse_seed`]).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct GenerateParams {
    pub seed: i32,
    /// Working dimension (256/512/1024/2048/4096); the buffer is `size + 2`.
    pub size: usize,
    /// `fractal_dimension` / `FractalRoughness`, default 100.
    pub roughness: i32,
    /// `fractal_divisor` / feature size: 1, 2, 4 or 8.
    pub divisor: u32,
    /// `island_mode`.
    pub island: bool,
}

impl GenerateParams {
    /// Rule 2: `step0 = 8 / fractal_divisor` in integer arithmetic, clamped to
    /// at least 1 (divisor 1/2/4/8 → 8/4/2/1).
    pub fn step0(&self) -> usize {
        (8 / self.divisor as usize).max(1)
    }

    /// Rule 2: `param = w / step0`.
    pub fn param(&self) -> usize {
        self.size / self.step0()
    }

    /// Accept any size the algorithm supports and refuse the rest with a
    /// message instead of the renderer's silent flatten (rule 3/14).
    pub fn validate(&self) -> Result<(), String> {
        if !DIVISORS.contains(&self.divisor) {
            return Err(format!(
                "feature size must be 1, 2, 4 or 8 (got {})",
                self.divisor
            ));
        }
        if self.size < 4 || self.size > MAX_SIZE {
            return Err(format!(
                "grid size must be between 4 and {MAX_SIZE} samples (got {})",
                self.size
            ));
        }
        if !self.size.is_multiple_of(self.step0()) {
            return Err(format!(
                "a {} sample grid cannot be generated at feature size {}: \
                 the size must be a multiple of the feature step {}",
                self.size,
                self.divisor,
                self.step0()
            ));
        }
        let param = self.param();
        if !param.is_power_of_two() || param < 2 {
            return Err(format!(
                "a {} sample grid cannot be generated at feature size {}: \
                 the subdivision count {} is not a power of two",
                self.size, self.divisor, param
            ));
        }
        Ok(())
    }
}

/// Rule 11, script path: parse a whitespace-delimited token and a float, then `ftol`, keeping the low 32
/// bits. Only `.SCR` `GenerateFractal`/`RandomSeed` (and the R6 fixtures, which
/// are script runs) take this round-trip; the Creation screen's seed field
/// stores the field int exactly and the driver uses `random_seed` as-is.
pub fn parse_seed(typed: i32) -> i32 {
    (typed as f32) as i64 as u32 as i32
}

/// Generate the `(size+2)²` elevation buffer (driver , rule 2).
pub fn generate(params: &GenerateParams) -> Result<Grid, String> {
    generate_with(params, &mut ())
}

/// `generate` with progress and cancellation.
pub fn generate_with(
    params: &GenerateParams,
    sink: &mut dyn crate::progress::ProgressSink,
) -> Result<Grid, String> {
    params.validate()?;
    let mut rng = Lcg::new(params.seed);
    let mut progress = Progress::new(sink, work_units(params.size, params.param()) as u32);
    generate_into(params, &mut rng, &mut progress)
}

/// The driver body.
fn generate_into(
    params: &GenerateParams,
    rng: &mut Lcg,
    progress: &mut Progress<'_>,
) -> Result<Grid, String> {
    let size = params.size;
    let param = params.param();
    let mut grid = Grid::new(size, size);
    if params.island {
        square_diamond(&mut grid, param, params.roughness, rng, true, progress)?;
    } else {
        mountain_base(&mut grid, param, params.roughness, rng, progress)?;
        square_diamond(&mut grid, param, params.roughness, rng, false, progress)?;
    }
    Ok(grid)
}

/// One progress tick per row of the square/diamond passes plus one for the
/// mountain base's corners and edge loops.
fn work_units(size: usize, param: usize) -> usize {
    let mut total = 1;
    let mut step = param;
    while step > 1 {
        total += size / step + 1;
        step /= 2;
    }
    total
}

/// Mountain base  (rule 6): four noisy corners, noisy 1D midpoint
/// displacement down column 0 and along row 0, then a noise-free
/// diamond-square from the full width down to `param`.
fn mountain_base(
    g: &mut Grid,
    param: usize,
    rough: i32,
    rng: &mut Lcg,
    progress: &mut Progress<'_>,
) -> Result<(), String> {
    let (w, h) = (g.width(), g.height());
    // Rule 6: the corners use the full working width as their step.
    for (r, c) in [(0, 0), (0, w), (h, 0), (h, w)] {
        let v = noise_one(rng, w as i32, rough);
        g.set(r, c, v as i16);
    }

    // Rule 6: 1D midpoint displacement, the only truncating average.
    let mut step = param;
    while step > 1 {
        let half = step / 2;
        let mut i = 0;
        while i < h - 1 {
            let mid = trunc_shr(g.get(i, 0) as i32 + g.get(i + step, 0) as i32, 1);
            let v = mid + noise_one(rng, step as i32, rough);
            g.set(i + half, 0, v as i16);
            i += step;
        }
        let mut j = 0;
        while j < w - 1 {
            let mid = trunc_shr(g.get(0, j) as i32 + g.get(0, j + step) as i32, 1);
            let v = mid + noise_one(rng, step as i32, rough);
            g.set(0, j + half, v as i16);
            j += step;
        }
        step = half;
    }
    progress.tick()?;

    // Rule 6: noise-free diamond-square, step from the working width down to
    // `param` inclusive. `>>` here is a floor, not a truncating divide.
    let mut step = w;
    while step >= param {
        let half = step / 2;
        let mut r = 0;
        while r < h - 1 {
            if r + step <= h {
                let mut c = 0;
                while c < w - 1 {
                    let v = (g.get(r + step, c) as i32 + g.get(r + step, c + step) as i32) >> 1;
                    g.set(r + step, c + half, v as i16);
                    c += step;
                }
            }
            let mut c = 0;
            while c < w - 1 {
                if c + step <= w {
                    let v = (g.get(r, c + step) as i32 + g.get(r + step, c + step) as i32) >> 1;
                    g.set(r + half, c + step, v as i16);
                }
                c += step;
            }
            let mut c = 0;
            while c < w - 1 {
                let v = (g.get(r + half, c) as i32
                    + g.get(r + half, c + step) as i32
                    + g.get(r, c + half) as i32
                    + g.get(r + step, c + half) as i32)
                    >> 2;
                g.set(r + half, c + half, v as i16);
                c += step;
            }
            progress.tick()?;
            r += step;
        }
        step = half;
    }
    Ok(())
}

/// Mountain detail  (island = false) and island
/// (island = true) — rule 7. Same loop, three writes per (r, c) in this order:
/// the two square steps then the centre. The guards differ: the detail pass
/// uses `<=` (so it fills row h / column w at `step = w`), the island pass uses
/// strict `<` (so the whole island border stays 0) — and only the island pass
/// picks a random corner instead of averaging.
fn square_diamond(
    g: &mut Grid,
    param: usize,
    rough: i32,
    rng: &mut Lcg,
    island: bool,
    progress: &mut Progress<'_>,
) -> Result<(), String> {
    let (w, h) = (g.width(), g.height());
    let (r_limit, c_limit) = if island { (h - 1, w - 1) } else { (h, w) };
    let mut step = param;
    while step > 1 {
        let half = step / 2;
        let mut r = 0;
        while r < h - 1 {
            let rcond = r + step <= r_limit;
            let mut c = 0;
            while c < w - 1 {
                let ccond = c + step <= c_limit;
                if rcond {
                    let v = (g.get(r + step, c) as i32 + g.get(r + step, c + step) as i32) >> 1;
                    let n = noise_one(rng, step as i32, rough);
                    g.set(r + step, c + half, (v + n) as i16);
                }
                if ccond {
                    let v = (g.get(r, c + step) as i32 + g.get(r + step, c + step) as i32) >> 1;
                    let n = noise_one(rng, step as i32, rough);
                    g.set(r + half, c + step, (v + n) as i16);
                }
                if island {
                    // the implementation: one draw, `draw & 3` picks one of the four
                    // neighbours and discards the average.
                    let v = match rng.draw2() {
                        0 => g.get(r + half, c),
                        1 => g.get(r + half, c + step),
                        2 => g.get(r, c + half),
                        _ => g.get(r + step, c + half),
                    };
                    g.set(r + half, c + half, v);
                } else {
                    let v = (g.get(r + half, c) as i32
                        + g.get(r + half, c + step) as i32
                        + g.get(r, c + half) as i32
                        + g.get(r + step, c + half) as i32)
                        >> 2;
                    let n = noise_one(rng, step as i32, rough);
                    g.set(r + half, c + half, (v + n) as i16);
                }
                c += step;
            }
            progress.tick()?;
            r += step;
        }
        step = half;
    }
    Ok(())
}

/// Roughen at feature size 1  (rule 8): adaptive per-pixel roughen
/// over rows `1..h`, columns `1..w`, amplitude from the snapshot gradient.
///
/// The renderer draws from whatever state stream 0 was left in; every
/// grid-editing command's redraw runs the shaded Preview first, which reseeds
/// from `random_seed`, so the entry state is the pure function
/// [`rng::preview_state`] — the caller passes a stream positioned there (the
/// edit layer builds it with [`Lcg::after_preview`]).
pub fn roughen(
    g: &Grid,
    rough: i32,
    rng: &mut Lcg,
    progress: &mut Progress<'_>,
) -> Result<Grid, String> {
    let (w, h) = (g.width(), g.height());
    // Reads come from the unmodified input (the renderer's snapshot).
    let mut out = g.clone();
    for r in 1..h {
        for c in 1..w {
            let cur = g.get(r, c) as i32;
            let grad = (cur - g.get(r, c - 1) as i32)
                .abs()
                .max((cur - g.get(r, c + 1) as i32).abs())
                .max((cur - g.get(r - 1, c) as i32).abs())
                .max((cur - g.get(r + 1, c) as i32).abs());
            let fb8 =
                trunc_shr64((grad as i64 * 4 + 3) * rough as i64, 7) + trunc_shr(rough, 2) as i64;
            let n = noise_one(rng, 1, fb8 as i32);
            out.set(r, c, (cur + n) as i16);
        }
        progress.tick()?;
    }
    Ok(out)
}

/// Fractalize at feature size > 1  (rule 9): reseed, then walk the
/// whole `(w+2)x(h+2)` buffer with the adaptive-amplitude diamond-square and
/// the random-corner square step.
pub fn feature_pass(
    g: &Grid,
    step_start: usize,
    rough: i32,
    rng: &mut Lcg,
    progress: &mut Progress<'_>,
) -> Result<Grid, String> {
    let (w, h) = (g.width(), g.height());
    let (w2, h2) = (g.full_width(), g.full_height());
    let mut out = g.clone();
    let mut step = step_start;
    while step > 1 {
        let half = step / 2;
        let mut r = 0;
        while r + step < h2 {
            let rcond = r + step < h;
            let mut c = 0;
            while c + step < w2 {
                let ccond = c + step < w;
                let a = out.get(r, c) as i32;
                let b = out.get(r, c + step) as i32;
                let cc = out.get(r + step, c) as i32;
                let d = out.get(r + step, c + step) as i32;
                let grad = (a - b).abs() + (cc - d).abs() + (a - cc).abs() + (b - d).abs();
                let fb8 = trunc_shr64((grad as i64 / step as i64) * rough as i64, 7)
                    + trunc_shr(rough, 2) as i64;
                if rcond {
                    let v = (out.get(r + step, c) as i32 + out.get(r + step, c + step) as i32) >> 1;
                    let n = noise_one(rng, step as i32, fb8 as i32);
                    out.set(r + step, c + half, (v + n) as i16);
                }
                if ccond {
                    let v = (out.get(r, c + step) as i32 + out.get(r + step, c + step) as i32) >> 1;
                    let n = noise_one(rng, step as i32, fb8 as i32);
                    out.set(r + half, c + step, (v + n) as i16);
                }
                let v = match rng.draw2() {
                    0 => out.get(r + half, c),
                    1 => out.get(r + half, c + step),
                    2 => out.get(r, c + half),
                    _ => out.get(r + step, c + half),
                };
                out.set(r + half, c + half, v);
                c += step;
            }
            progress.tick()?;
            r += step;
        }
        step = half;
    }
    Ok(out)
}

/// The valley term  (rule 10), shared by Stretch and the colour
/// pass. Returns the whole term, final `>> 11` floor included.
pub fn slope(g: &Grid, x: i32, y: i32, radius: i32, mn: i32, mx: i32, v: &ValleyParams) -> i64 {
    if !v.effect {
        return 0;
    }
    let rx = (radius as f64 / v.cell_x) as i32;
    let ry = (radius as f64 / v.cell_y) as i32;
    // Input guard, not original behaviour: a zero (or tiny) cell size makes
    // the radius ±inf, which `as i32` saturates, so `y + ry` would overflow
    // (a debug trap; in release a wrapped, negative index panics on the
    // lookup). Sum in 64 bits and keep every sample inside the buffer. For any
    // radius whose sums fit in 32 bits and stay inside the buffer — every
    // non-negative radius — the samples are exactly the renderer's.
    let (cols_max, rows_max) = (g.full_width() as i64 - 1, g.full_height() as i64 - 1);
    let (x64, y64, rx, ry) = (x as i64, y as i64, rx as i64, ry as i64);
    let xl = (x64 - rx).max(0).min(cols_max) as i32;
    let xr = (x64 + rx).min(g.width() as i64).max(0) as i32;
    let yu = (y64 - ry).max(0).min(rows_max) as i32;
    let yd = (y64 + ry).min(g.height() as i64).max(0) as i32;
    let centre = g.get(y as usize, x as usize) as i64;
    let mut s: i64 = 0;
    for (sx, sy) in [
        (xr, y),
        (xl, y),
        (x, yd),
        (x, yu),
        (xl, yu),
        (xl, yd),
        (xr, yd),
        (xr, yu),
    ] {
        let value = g.get(sy as usize, sx as usize) as i32;
        if value != -0x8000 {
            s += centre - value as i64;
        }
    }
    // `fidiv` by the integer width: a width of 0 gives ±inf (or NaN when
    // s == 0), which `ftol` turns into the x87 integer indefinite whose low
    // 32 bits are 0 — so Stretch changes nothing, in debug and release alike.
    let d = ftol32(s as f64 * (v.cell_x + v.cell_y) / v.width as f64);
    // Both IMULs are 32-bit and wrap (`d·range`, then `t·strength`); the last
    // shift is a signed `SAR`, i.e. floor.
    let t = trunc_shr(d.wrapping_mul(mx.wrapping_sub(mn)), 7);
    (t.wrapping_mul(v.strength) >> 11) as i64
}

/// MSVC `_ftol` kept to 32 bits: truncate toward zero into an int64 (`FISTP
/// qword`), keep the low 32 bits. NaN and values outside the int64 range give
/// the integer indefinite `0x8000_0000_0000_0000`, i.e. 0 after the cut.
pub fn ftol32(x: f64) -> i32 {
    const LIMIT: f64 = 9_223_372_036_854_775_808.0; // 2^63
    if x.is_nan() || x >= LIMIT || x < -LIMIT {
        return 0;
    }
    x as i64 as i32
}

/// The valley-model parameters Stretch reads (/`b4`/`b0` and the
/// float32 cell spacing /).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ValleyParams {
    pub effect: bool,
    pub width: i32,
    pub strength: i32,
    pub cell_x: f64,
    pub cell_y: f64,
}

impl Default for ValleyParams {
    fn default() -> Self {
        Self {
            effect: true,
            width: 200,
            strength: 100,
            cell_x: 30.0,
            cell_y: 30.0,
        }
    }
}

/// Stretch  (rule 10): `elev += slope(c, r, ftol(4·divisor·cellX)) /
/// (4·divisor)` over the whole buffer. No RNG; a no-op with the valley effect
/// off. `mn`/`mx` must be the values of the last scan (rule 12).
pub fn stretch(
    g: &Grid,
    divisor: u32,
    mn: i32,
    mx: i32,
    valley: &ValleyParams,
    progress: &mut Progress<'_>,
) -> Result<Grid, String> {
    if divisor == 0 {
        return Err("feature size must not be 0".to_string());
    }
    let radius = ((divisor as f64 * 4.0) * valley.cell_x) as i32;
    let scale = divisor as i64 * 4;
    let (w2, h2) = (g.full_width(), g.full_height());
    let mut out = g.clone();
    for r in 0..h2 {
        for c in 0..w2 {
            let sl = slope(g, c as i32, r as i32, radius, mn, mx, valley);
            out.set(r, c, (g.get(r, c) as i64 + sl / scale) as i16);
        }
        progress.tick()?;
    }
    Ok(out)
}

/// Post-scan  (rule 12): min/max over rows `0..h-2`, columns
/// `0..w-2`; the min skips 0 and the −0x8000 "no data" sentinel.
pub fn scan_minmax(g: &Grid) -> (i32, i32) {
    let mut mn = 0x7fff;
    let mut mx = -0x7fff;
    for r in 0..g.height().saturating_sub(1) {
        for c in 0..g.width().saturating_sub(1) {
            let v = g.get(r, c) as i32;
            if v > mx {
                mx = v;
            }
            if v < mn && v != 0 && v != -0x8000 {
                mn = v;
            }
        }
    }
    if mx < mn {
        mn = mx;
    }
    (mn, mx)
}

/// Tree line and snow line  (rule 12): `min + (max−min)/3` and
/// `min + 2(max−min)/3`, truncating.
pub fn tree_and_snow_lines(mn: i32, mx: i32) -> (i32, i32) {
    let span = mx - mn;
    (mn + span / 3, mn + 2 * span / 3)
}

/// 64-bit form of [`trunc_shr`] for the adaptive-amplitude products, which the
/// specification evaluates in int64 (the algorithm specification).
pub fn trunc_shr64(x: i64, n: u32) -> i64 {
    (x + ((x >> 63) & ((1 << n) - 1))) >> n
}

#[cfg(test)]
mod tests {
    use super::*;

    fn params(
        seed: i32,
        size: usize,
        roughness: i32,
        divisor: u32,
        island: bool,
    ) -> GenerateParams {
        GenerateParams {
            seed,
            size,
            roughness,
            divisor,
            island,
        }
    }

    #[test]
    fn parse_seed_reproduces_the_script_float_round_trip() {
        assert_eq!(parse_seed(0), 0);
        assert_eq!(parse_seed(1), 1);
        assert_eq!(parse_seed(-7), -7);
        assert_eq!(parse_seed(12_345), 12_345);
        assert_eq!(parse_seed(16_777_217), 16_777_216);
        assert_eq!(parse_seed(2_147_483_647), -2_147_483_648);
        assert_eq!(parse_seed(2_000_000_000), 2_000_000_000);
    }

    #[test]
    fn step_and_param_follow_the_divisor() {
        for (divisor, step0) in [(1, 8), (2, 4), (4, 2), (8, 1)] {
            let p = params(0, 256, 100, divisor, false);
            assert_eq!(p.step0(), step0);
            assert_eq!(p.param(), 256 / step0);
        }
    }

    #[test]
    fn validation_rejects_unsupported_sizes_and_divisors() {
        assert!(params(0, 256, 100, 1, false).validate().is_ok());
        assert!(params(0, 4096, 100, 8, true).validate().is_ok());
        assert!(params(0, 300, 100, 1, false).validate().is_err());
        assert!(params(0, 256, 100, 3, false).validate().is_err());
        assert!(params(0, 256, 100, 0, false).validate().is_err());
        assert!(params(0, 8192, 100, 1, false).validate().is_err());
        // 256 / 8 = 32 is a power of two, but 192 / 8 = 24 is not.
        assert!(params(0, 192, 100, 8, false).validate().is_err());
    }

    #[test]
    fn generation_is_deterministic_and_seed_sensitive() {
        let a = generate(&params(12345, 256, 100, 1, false)).expect("generates");
        let b = generate(&params(12345, 256, 100, 1, false)).expect("generates");
        assert_eq!(a, b);
        let c = generate(&params(12346, 256, 100, 1, false)).expect("generates");
        assert_ne!(a, c);
    }

    #[test]
    fn script_seeds_two_to_the_24_apart_give_the_same_grid() {
        // Rule 11: a draw reads only bits 16..23 of the state, so script seeds
        // that round to values 2^24 apart give the same grid.
        let a = generate(&params(parse_seed(0), 256, 100, 1, false)).expect("generates");
        let b = generate(&params(parse_seed(16_777_217), 256, 100, 1, false)).expect("generates");
        let c =
            generate(&params(parse_seed(2_147_483_647), 256, 100, 1, false)).expect("generates");
        assert_eq!(a, b);
        assert_eq!(a, c);
    }

    #[test]
    fn the_stored_seed_is_used_exactly() {
        // The Creation screen stores the field int as-is; it must not be
        // rounded through f32 (B4.2: `the implementation = field int`, live readback of
        // 1677721716). 16777217 and 16777216 are different stored seeds.
        let a = generate(&params(16_777_216, 256, 100, 1, false)).expect("generates");
        let b = generate(&params(16_777_217, 256, 100, 1, false)).expect("generates");
        assert_ne!(a, b);
    }

    #[test]
    fn island_mode_leaves_the_border_zero() {
        let g = generate(&params(12345, 256, 100, 1, true)).expect("generates");
        for c in 0..=g.width() {
            assert_eq!(g.get(g.height(), c), 0, "row h, col {c}");
            assert_eq!(g.get(c, g.width()), 0, "row {c}, col w");
        }
    }

    #[test]
    fn mountain_mode_fills_the_last_row_and_column() {
        let g = generate(&params(12345, 256, 100, 1, false)).expect("generates");
        assert!(g.get(g.height(), 128) != 0 || g.get(128, g.width()) != 0);
    }

    #[test]
    fn the_buffer_edge_beyond_h_and_w_is_never_written() {
        let g = generate(&params(12345, 256, 100, 1, false)).expect("generates");
        for c in 0..g.full_width() {
            assert_eq!(g.get(g.height() + 1, c), 0);
        }
        for r in 0..g.full_height() {
            assert_eq!(g.get(r, g.width() + 1), 0);
        }
    }

    #[test]
    fn scan_minmax_skips_zero_and_the_sentinel() {
        let mut g = Grid::new(4, 4);
        g.set(1, 1, 0);
        g.set(1, 2, -0x8000);
        g.set(2, 2, 500);
        g.set(0, 0, -300);
        let (mn, mx) = scan_minmax(&g);
        assert_eq!((mn, mx), (-300, 500));
    }

    #[test]
    fn tree_and_snow_lines_are_thirds_of_the_span() {
        assert_eq!(tree_and_snow_lines(-300, 600), (0, 300));
        assert_eq!(tree_and_snow_lines(0, 100), (33, 66));
    }

    #[test]
    fn stretch_is_a_no_op_with_the_valley_effect_off() {
        let g = generate(&params(1, 256, 100, 1, false)).expect("generates");
        let (mn, mx) = scan_minmax(&g);
        let valley = ValleyParams {
            effect: false,
            ..ValleyParams::default()
        };
        let out =
            stretch(&g, 1, mn, mx, &valley, &mut Progress::new(&mut (), 1)).expect("stretches");
        assert_eq!(out, g);
    }

    #[test]
    fn stretch_changes_the_grid_with_the_valley_effect_on() {
        let g = generate(&params(1, 256, 100, 1, false)).expect("generates");
        let (mn, mx) = scan_minmax(&g);
        let out = stretch(
            &g,
            1,
            mn,
            mx,
            &ValleyParams::default(),
            &mut Progress::new(&mut (), 1),
        )
        .expect("stretches");
        assert_ne!(out, g);
    }

    #[test]
    fn stretch_with_a_zero_or_negative_valley_width_matches_the_original() {
        // Width 0: the x87 divide gives ±inf/NaN and ftol's integer indefinite
        // truncates to 0, so the renderer changes no cell, in debug and
        // release alike.
        let g = generate(&params(1, 256, 100, 1, false)).expect("generates");
        let (mn, mx) = scan_minmax(&g);
        let zero = ValleyParams {
            width: 0,
            ..ValleyParams::default()
        };
        let out = stretch(&g, 1, mn, mx, &zero, &mut Progress::new(&mut (), 1)).expect("stretches");
        assert_eq!(out, g);
        // A negative width is finite: it stretches with the sign flipped and
        // must not panic either.
        let negative = ValleyParams {
            width: -200,
            ..ValleyParams::default()
        };
        let out =
            stretch(&g, 1, mn, mx, &negative, &mut Progress::new(&mut (), 1)).expect("stretches");
        assert_ne!(out, g);
    }

    #[test]
    fn stretch_with_a_zero_cell_size_does_not_overflow() {
        // cell_y = 0 makes the slope radius +inf (`as i32` saturates), so
        // `y + ry` used to overflow: a debug trap, and in release a wrapped,
        // negative row index. The samples clamp to the buffer edge instead.
        let g = generate(&params(1, 64, 100, 1, false)).expect("generates");
        let (mn, mx) = scan_minmax(&g);
        for (cell_x, cell_y) in [(30.0, 0.0), (0.0, 30.0), (0.0, 0.0), (30.0, -0.0)] {
            let valley = ValleyParams {
                cell_x,
                cell_y,
                ..ValleyParams::default()
            };
            stretch(&g, 1, mn, mx, &valley, &mut Progress::new(&mut (), 1)).expect("stretches");
        }
        // A negative radius (negative valley width in the colour pass) with a
        // zero cell size: -inf saturates to i32::MIN and `x - rx` overflowed.
        let valley = ValleyParams {
            cell_y: 0.0,
            ..ValleyParams::default()
        };
        for (x, y) in [(0, 0), (64, 64), (65, 65), (10, 50)] {
            slope(&g, x, y, -200, mn, mx, &valley);
            slope(&g, x, y, 200, mn, mx, &valley);
        }
    }

    #[test]
    fn ftol32_keeps_the_low_bits_and_maps_overflow_to_zero() {
        assert_eq!(ftol32(-7.9), -7);
        assert_eq!(ftol32(7.9), 7);
        assert_eq!(ftol32(4_294_967_297.0), 1);
        assert_eq!(ftol32(f64::INFINITY), 0);
        assert_eq!(ftol32(f64::NEG_INFINITY), 0);
        assert_eq!(ftol32(f64::NAN), 0);
        assert_eq!(ftol32(1e300), 0);
    }

    #[test]
    fn roughen_is_reproducible_from_the_same_stream() {
        let g = generate(&params(12345, 256, 100, 1, false)).expect("generates");
        let a = roughen(
            &g,
            100,
            &mut Lcg::after_preview(12_345, 256, 256),
            &mut Progress::new(&mut (), 1),
        )
        .expect("roughens");
        let b = roughen(
            &g,
            100,
            &mut Lcg::after_preview(12_345, 256, 256),
            &mut Progress::new(&mut (), 1),
        )
        .expect("roughens");
        assert_eq!(a, b);
        assert_ne!(a, g);
        // A different entry state gives a different grid (the preview state is
        // not the generator's post-pass state).
        let from_seed = roughen(
            &g,
            100,
            &mut Lcg::new(12_345),
            &mut Progress::new(&mut (), 1),
        )
        .expect("roughens");
        assert_ne!(a, from_seed);
        // Rows h and column w are not roughened (rule 8).
        for c in 0..=g.width() {
            assert_eq!(a.get(g.height(), c), g.get(g.height(), c));
        }
    }

    #[test]
    fn extreme_roughness_values_do_not_panic() {
        // T15: the field stores any int32 (negative, 0, 99 999, the i32
        // extremes). The noise terms are wrapping multiplies and arithmetic
        // shifts — no divide, no clamp — so the generator and Roughen must
        // simply produce a grid.
        let extremes = [-1, 0, 99_999, i32::MIN, i32::MAX];
        for rough in extremes {
            let grid = generate(&params(1, 4, rough, 8, false)).expect("generates");
            assert_eq!(grid.width(), 4);
            let roughened = roughen(
                &grid,
                rough,
                &mut Lcg::new(1),
                &mut Progress::new(&mut (), 1),
            )
            .expect("roughens");
            assert_eq!(roughened.width(), 4);
        }
    }

    #[test]
    fn generation_honours_cancellation() {
        struct Cancel;
        impl crate::progress::ProgressSink for Cancel {
            fn report(&mut self, _fraction: f32) -> bool {
                false
            }
        }
        let err = generate_with(&params(1, 256, 100, 1, false), &mut Cancel).unwrap_err();
        assert_eq!(err, crate::progress::CANCELLED);
    }
}
