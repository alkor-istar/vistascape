//! Refine: smooth grid subdivision with shaped detail (an Enhanced terrain edit).
//!
//! Each ×2 level **predicts** the new samples with a limited 4-point
//! (Catmull-Rom-type) stencil instead of the 2- or 4-sample average Enlarge
//! uses, then adds shaped detail to the new samples only. Coarse samples are
//! copied and never displaced, so every coarse height is kept exactly. A ×4
//! refine is two levels; the cell spacing halves per level.
//!
//! ## The interpolant
//!
//! A separable cubic Hermite per axis, evaluated at the cell midpoint. A knot's
//! tangent is the Catmull-Rom one, limited:
//!
//! - monotone data (both secants of one sign): the Fritsch–Butland harmonic
//!   mean `2·d₀·d₁ / (d₀ + d₁)`, which is C1 and never overshoots;
//! - a local extremum (secants of opposite sign) is a peak or a ridge: the
//!   one-sided tangents `s·d₀` (left) and `s·d₁` (right), `s` the peak
//!   sharpness. `s = 0` rounds the top into a dome, `s = 1` keeps the
//!   knife-edge kink at the knot only;
//! - a zero secant on either side: a flat tangent.
//!
//! The end knots take their one secant, so a tilted plane is reproduced. The
//! limited cubic is blended with the linear midpoint by `smoothness`. The
//! x-then-y and y-then-x tensor orders are averaged, so the result is
//! symmetric under transposition. With the limiter (and no detail) every fine
//! sample lies within the range of its coarse cell's four corners.
//!
//! ## Detail
//!
//! New samples get `a_l · mask · shape(n)`: `n` is a counter-based hash of
//! `(seed, level, col, row)` (not the Classic LCG streams), the level gain is
//! `a_l = detail · 2^(−l·(1 + decay))`, and the mask comes from the predicted
//! surface's own slope and curvature: steep faces are damped by `steep`,
//! convex crests blend towards a ridged shape by `ridged`, concave cells are
//! damped so channels stay clean for erosion.
//!
//! ## Determinism
//!
//! `f32` only, a fixed evaluation order, only `+ − × ÷` (no `sqrt`, `exp`,
//! `powf` or `mul_add`), an integer hash, and one round-half-to-even
//! quantisation to `i16` at the very end. Native and wasm builds are
//! bit-identical (`tests` holds a golden hash that the wasm Vitest test
//! `tests/unit/terrain-refine.test.ts` asserts too).
//!
//! The 1D pieces ([`knot_tangents`], [`hermite`]) are public so a render-side
//! sub-cell surface can use the very same limited interpolant.

use crate::grid::{Grid, MAX_SIZE};
use crate::progress::Progress;

/// `tan²(30°)`: below this slope the steep-face damping is off.
const STEEP_LOW: f32 = 1.0 / 3.0;
/// `tan²(55°)`: above this slope the steep-face damping is complete.
const STEEP_HIGH: f32 = 2.039_607_8;
/// Change of slope across one fine sample (dimensionless) at which a crest or
/// a hollow counts fully.
const CURVATURE_FULL: f32 = 0.25;
/// How much of the detail a fully concave sample keeps.
const CONCAVE_KEEP: f32 = 0.5;

/// The parameters of one Refine edit. Fractions are clamped to `0..=1` by
/// [`refine`]; `detail` is metres at the coarse spacing, `spacing` the coarse
/// cell size in metres (captured in the edit so the replay is pure).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct RefineParams {
    /// 2 or 4 (one or two ×2 levels).
    pub factor: u32,
    /// Blend from the linear midpoint (0) to the limited cubic (1).
    pub smoothness: f32,
    /// One-sided tangent scale at peaks and ridges (0 = dome, 1 = kink).
    pub peak_sharpness: f32,
    /// Detail amplitude in metres at the coarse spacing.
    pub detail: f32,
    /// Level decay: 0 adds the same slope per level, 1 halves it per level.
    pub decay: f32,
    /// Steep-face detail damping.
    pub steep: f32,
    /// Ridged detail on convex crests.
    pub ridged: f32,
    /// Coarse cell spacing in metres.
    pub spacing: f32,
}

impl RefineParams {
    /// The defaults the UI starts from: a smooth, gently detailed ×2.
    pub fn new(factor: u32, spacing: f32) -> Self {
        Self {
            factor,
            smoothness: 1.0,
            peak_sharpness: 0.5,
            detail: 0.0,
            decay: 0.5,
            steep: 0.8,
            ridged: 0.5,
            spacing,
        }
    }
}

/// Options only the tests change: `limited = false` gives the plain
/// Catmull-Rom (Kobbelt `w = 1/16`) stencil, to show what the limiter avoids.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Stencil {
    pub limited: bool,
}

const LIMITED: Stencil = Stencil { limited: true };

/// The levels a factor needs (2 → 1, 4 → 2), or an error.
fn levels_for(factor: u32) -> Result<u32, String> {
    match factor {
        2 => Ok(1),
        4 => Ok(2),
        _ => Err(format!("refine factor must be 2 or 4 (got {factor})")),
    }
}

fn unit(name: &str, value: f32) -> Result<f32, String> {
    if value.is_finite() {
        Ok(value.clamp(0.0, 1.0))
    } else {
        Err(format!("refine {name} must be a finite number"))
    }
}

/// The progress units [`refine`] ticks for a `w x h` grid (rows and columns of
/// every pass, plus the quantisation rows).
pub fn progress_units(w: usize, h: usize, factor: u32) -> u32 {
    let mut units = 0usize;
    let (mut w, mut h) = (w, h);
    for _ in 0..levels_for(factor).unwrap_or(1) {
        let (fw, fh) = (2 * w, 2 * h);
        // x-pass rows, its y-pass columns, y-pass columns, its x-pass rows,
        // the detail rows.
        units += (h + 1) + (fw + 1) + (w + 1) + (fh + 1) + (fh + 1);
        w = fw;
        h = fh;
    }
    (units + h + 2) as u32
}

/// Refine a grid by `params.factor` (see the module documentation).
pub fn refine(
    grid: &Grid,
    seed: i32,
    params: &RefineParams,
    progress: &mut Progress<'_>,
) -> Result<Grid, String> {
    refine_with(grid, seed, params, LIMITED, progress)
}

pub(crate) fn refine_with(
    grid: &Grid,
    seed: i32,
    params: &RefineParams,
    stencil: Stencil,
    progress: &mut Progress<'_>,
) -> Result<Grid, String> {
    let levels = levels_for(params.factor)?;
    let (w, h) = (grid.width(), grid.height());
    if w == 0 || h == 0 {
        return Err(format!("unable to refine a {w}x{h} grid"));
    }
    let factor = params.factor as usize;
    let (fw, fh) = (w * factor, h * factor);
    if fw > MAX_SIZE || fh > MAX_SIZE {
        return Err(format!(
            "unable to refine: {fw}x{fh} samples exceeds the kernel's {MAX_SIZE} sample limit"
        ));
    }
    let smoothness = unit("smoothness", params.smoothness)?;
    let peak = unit("peak sharpness", params.peak_sharpness)?;
    let decay = unit("detail smoothness", params.decay)?;
    let steep = unit("steep-face damping", params.steep)?;
    let ridged = unit("crest ridging", params.ridged)?;
    if !params.detail.is_finite() || params.detail < 0.0 {
        return Err("refine detail must be a finite, non-negative height".to_string());
    }
    if !params.spacing.is_finite() || params.spacing <= 0.0 {
        return Err("refine spacing must be a positive number of metres".to_string());
    }

    // The sample lattice is rows 0..=h, columns 0..=w (the exported cells).
    let (mut cols, mut rows) = (w + 1, h + 1);
    let mut lattice: Vec<f32> = Vec::with_capacity(cols * rows);
    for r in 0..rows {
        for c in 0..cols {
            lattice.push(grid.get(r, c) as f32);
        }
    }

    // Per-level gain ratio 2^-(1 + decay) and the spacing of the new samples.
    let ratio = 0.5 * exp2_neg_unit(decay);
    let mut gain = params.detail;
    let mut spacing = params.spacing;
    let line = LineParams {
        smoothness,
        peak,
        limited: stencil.limited,
    };
    for level in 1..=levels {
        gain *= ratio;
        spacing *= 0.5;
        let mut fine = predict(&lattice, cols, rows, &line, progress)?;
        let (fcols, frows) = (2 * cols - 1, 2 * rows - 1);
        let shape = DetailShape {
            gain,
            spacing,
            steep,
            ridged,
            seed,
            level,
        };
        add_detail(&mut fine, fcols, frows, &shape, progress)?;
        lattice = fine;
        cols = fcols;
        rows = frows;
    }

    // Quantise once. The buffer's spare last row/column repeats the edge
    // samples, like Enlarge's replication does.
    let mut out = Grid::new(fw, fh);
    for r in 0..=fh + 1 {
        let src_row = r.min(fh);
        for c in 0..=fw + 1 {
            let value = lattice[src_row * cols + c.min(fw)];
            out.set(r, c, quantise(value));
        }
        progress.tick()?;
    }
    Ok(out)
}

/// Round half to even, saturating to the `i16` range.
fn quantise(value: f32) -> i16 {
    value.round_ties_even().clamp(-32768.0, 32767.0) as i16
}

/// `2^(−x)` for `x` in `0..=1`, from `+ − × ÷` only (a degree-10 Taylor series
/// of `e^t`, `t = −x·ln 2`; truncation error below 1e-9), so it is the same on
/// every target.
fn exp2_neg_unit(x: f32) -> f32 {
    let t = -x * core::f32::consts::LN_2;
    let mut sum = 1.0f32;
    for k in (1..=10).rev() {
        sum = 1.0 + sum * t / k as f32;
    }
    sum
}

fn smoothstep(edge0: f32, edge1: f32, x: f32) -> f32 {
    let t = ((x - edge0) / (edge1 - edge0)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

// --- the 1D interpolant -----------------------------------------------------

/// The limited tangents at an interior knot whose left and right secants are
/// `d0` and `d1`: `(left, right)`. They differ only at a peak or a ridge,
/// where `sharpness` scales the one-sided secants.
pub fn knot_tangents(d0: f32, d1: f32, sharpness: f32) -> (f32, f32) {
    if (d0 > 0.0 && d1 > 0.0) || (d0 < 0.0 && d1 < 0.0) {
        let m = 2.0 * d0 * d1 / (d0 + d1);
        (m, m)
    } else if (d0 > 0.0 && d1 < 0.0) || (d0 < 0.0 && d1 > 0.0) {
        (sharpness * d0, sharpness * d1)
    } else {
        (0.0, 0.0)
    }
}

/// The cubic Hermite segment from `v0` (tangent `m0`) to `v1` (tangent `m1`)
/// at `t` in `0..=1`, tangents per unit of `t`.
pub fn hermite(v0: f32, v1: f32, m0: f32, m1: f32, t: f32) -> f32 {
    let t2 = t * t;
    let t3 = t2 * t;
    let h00 = 2.0 * t3 - 3.0 * t2 + 1.0;
    let h01 = 3.0 * t2 - 2.0 * t3;
    let h10 = t3 - 2.0 * t2 + t;
    let h11 = t3 - t2;
    v0 * h00 + v1 * h01 + m0 * h10 + m1 * h11
}

struct LineParams {
    smoothness: f32,
    peak: f32,
    limited: bool,
}

/// Refine one line of `n` knots into `2n − 1` samples: knots copied, each
/// midpoint `lerp(linear, Hermite(½), smoothness)`. `tangents` is scratch.
fn refine_line(src: &[f32], dst: &mut [f32], tangents: &mut Vec<(f32, f32)>, p: &LineParams) {
    let n = src.len();
    debug_assert_eq!(dst.len(), 2 * n - 1);
    if n == 1 {
        dst[0] = src[0];
        return;
    }
    tangents.clear();
    for i in 0..n {
        let tangent = if i == 0 {
            let d = src[1] - src[0];
            (d, d)
        } else if i == n - 1 {
            let d = src[n - 1] - src[n - 2];
            (d, d)
        } else {
            let d0 = src[i] - src[i - 1];
            let d1 = src[i + 1] - src[i];
            if p.limited {
                knot_tangents(d0, d1, p.peak)
            } else {
                let m = 0.5 * (d0 + d1);
                (m, m)
            }
        };
        tangents.push(tangent);
    }
    for i in 0..n - 1 {
        dst[2 * i] = src[i];
        let linear = 0.5 * (src[i] + src[i + 1]);
        // Hermite at t = ½: (v0 + v1)/2 + (m0 − m1)/8.
        let bend = 0.125 * (tangents[i].1 - tangents[i + 1].0);
        dst[2 * i + 1] = linear + p.smoothness * bend;
    }
    dst[2 * n - 2] = src[n - 1];
}

/// The predicted fine lattice `(2·cols − 1) × (2·rows − 1)`: the average of the
/// x-then-y and y-then-x tensor orders.
fn predict(
    lattice: &[f32],
    cols: usize,
    rows: usize,
    p: &LineParams,
    progress: &mut Progress<'_>,
) -> Result<Vec<f32>, String> {
    let (fcols, frows) = (2 * cols - 1, 2 * rows - 1);
    let mut tangents = Vec::with_capacity(cols.max(rows));
    let mut src = vec![0.0f32; cols.max(rows)];
    let mut dst = vec![0.0f32; fcols.max(frows)];

    // Order A, x then y. `half` is rows × fcols.
    let mut half = vec![0.0f32; rows * fcols];
    for r in 0..rows {
        refine_line(
            &lattice[r * cols..(r + 1) * cols],
            &mut half[r * fcols..(r + 1) * fcols],
            &mut tangents,
            p,
        );
        progress.tick()?;
    }
    let mut fine = vec![0.0f32; frows * fcols];
    for c in 0..fcols {
        for r in 0..rows {
            src[r] = half[r * fcols + c];
        }
        refine_line(&src[..rows], &mut dst[..frows], &mut tangents, p);
        for r in 0..frows {
            fine[r * fcols + c] = dst[r];
        }
        progress.tick()?;
    }

    // Order B, y then x, reusing the buffer as frows × cols.
    half.clear();
    half.resize(frows * cols, 0.0);
    for c in 0..cols {
        for r in 0..rows {
            src[r] = lattice[r * cols + c];
        }
        refine_line(&src[..rows], &mut dst[..frows], &mut tangents, p);
        for r in 0..frows {
            half[r * cols + c] = dst[r];
        }
        progress.tick()?;
    }
    for r in 0..frows {
        refine_line(
            &half[r * cols..(r + 1) * cols],
            &mut dst[..fcols],
            &mut tangents,
            p,
        );
        let row = &mut fine[r * fcols..(r + 1) * fcols];
        for (value, b) in row.iter_mut().zip(&dst[..fcols]) {
            *value = 0.5 * (*value + *b);
        }
        progress.tick()?;
    }

    // The knots are copies in both orders, so they are exact already; set them
    // explicitly anyway so pass-through never depends on rounding.
    for r in 0..rows {
        for c in 0..cols {
            fine[2 * r * fcols + 2 * c] = lattice[r * cols + c];
        }
    }
    Ok(fine)
}

// --- detail -------------------------------------------------------------------

struct DetailShape {
    /// `a_l` in metres.
    gain: f32,
    /// Spacing of this level's lattice in metres.
    spacing: f32,
    steep: f32,
    ridged: f32,
    seed: i32,
    level: u32,
}

/// SplitMix64's finaliser step (the counter-based hash family).
fn splitmix(z: u64) -> u64 {
    let mut z = z.wrapping_add(0x9E37_79B9_7F4A_7C15);
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    z ^ (z >> 31)
}

/// A uniform value in `[−1, 1)` (24 bits) for one sample of one level.
pub(crate) fn hash_unit(seed: i32, level: u32, col: usize, row: usize) -> f32 {
    let key = (seed as u32 as u64) ^ ((level as u64) << 32);
    let h = splitmix(splitmix(splitmix(key) ^ col as u64) ^ row as u64);
    (h >> 40) as f32 * (1.0 / 8_388_608.0) - 1.0
}

/// Add the level's detail to the new samples of `fine` (in place; the masks
/// read the prediction, which is kept in a rolling window of three rows).
fn add_detail(
    fine: &mut [f32],
    cols: usize,
    rows: usize,
    d: &DetailShape,
    progress: &mut Progress<'_>,
) -> Result<(), String> {
    if d.gain == 0.0 {
        for _ in 0..rows {
            progress.tick()?;
        }
        return Ok(());
    }
    let mut above = vec![0.0f32; cols];
    let mut here = vec![0.0f32; cols];
    let mut below = vec![0.0f32; cols];
    here.copy_from_slice(&fine[0..cols]);
    let inv_spacing = 1.0 / d.spacing;
    for r in 0..rows {
        if r + 1 < rows {
            below.copy_from_slice(&fine[(r + 1) * cols..(r + 2) * cols]);
        }
        for c in 0..cols {
            if r % 2 == 0 && c % 2 == 0 {
                continue; // a kept sample
            }
            let v = here[c];
            // One-sided at the borders, central inside.
            let (cl, cr) = (c.saturating_sub(1), (c + 1).min(cols - 1));
            let gx = (here[cr] - here[cl]) * inv_spacing / (cr - cl) as f32;
            let (up, down) = (
                if r > 0 { above[c] } else { v },
                if r + 1 < rows { below[c] } else { v },
            );
            let span = (r + 1).min(rows - 1) - r.saturating_sub(1);
            let gy = (down - up) * inv_spacing / span as f32;
            let slope2 = gx * gx + gy * gy;
            let steep = 1.0 - d.steep * smoothstep(STEEP_LOW, STEEP_HIGH, slope2);
            // Change of slope across the sample: > 0 on a crest, < 0 in a hollow.
            let interior = r > 0 && r + 1 < rows && c > 0 && c + 1 < cols;
            let bend = if interior {
                (4.0 * v - here[c - 1] - here[c + 1] - up - down) * inv_spacing
            } else {
                0.0
            };
            let crest = smoothstep(0.0, CURVATURE_FULL, bend);
            let hollow = smoothstep(0.0, CURVATURE_FULL, -bend);
            let n = hash_unit(d.seed, d.level, c, r);
            let ridged_n = 1.0 - 2.0 * n.abs();
            let shape = n + d.ridged * crest * (ridged_n - n);
            let damp = 1.0 - (1.0 - CONCAVE_KEEP) * hollow;
            fine[r * cols + c] = v + d.gain * steep * damp * shape;
        }
        core::mem::swap(&mut above, &mut here);
        core::mem::swap(&mut here, &mut below);
        progress.tick()?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::progress::{ProgressSink, CANCELLED};

    /// A grid with the given working size and sample values (rows 0..=h,
    /// columns 0..=w); the spare border repeats the edge.
    fn grid(w: usize, h: usize, value: impl Fn(usize, usize) -> i32) -> Grid {
        let mut g = Grid::new(w, h);
        for r in 0..=h + 1 {
            for c in 0..=w + 1 {
                g.set(r, c, value(r.min(h), c.min(w)) as i16);
            }
        }
        g
    }

    /// Pseudo-random heights in `0..range` (integer hash, no RNG state).
    fn noisy(w: usize, h: usize, range: u32, salt: u64) -> Grid {
        grid(w, h, |r, c| {
            (splitmix(salt ^ ((r as u64) << 20) ^ c as u64) % range as u64) as i32
        })
    }

    fn params(factor: u32) -> RefineParams {
        RefineParams::new(factor, 30.0)
    }

    fn run(g: &Grid, p: &RefineParams) -> Grid {
        let mut sink = ();
        let total = progress_units(g.width(), g.height(), p.factor);
        refine(g, 7, p, &mut Progress::new(&mut sink, total)).expect("refines")
    }

    fn run_plain(g: &Grid, p: &RefineParams) -> Grid {
        let mut sink = ();
        refine_with(
            g,
            7,
            p,
            Stencil { limited: false },
            &mut Progress::new(&mut sink, 1),
        )
        .expect("refines")
    }

    fn samples(g: &Grid) -> impl Iterator<Item = (usize, usize, i32)> + '_ {
        (0..=g.height()).flat_map(move |r| (0..=g.width()).map(move |c| (r, c, g.get(r, c) as i32)))
    }

    /// FNV-1a 64 over the exported cells (rows 0..=h, columns 0..=w), int16
    /// little-endian: the same digest `tests/unit/terrain-refine.test.ts`
    /// computes over the wasm result.
    fn fnv1a(g: &Grid) -> u64 {
        let mut hash = 0xcbf2_9ce4_8422_2325u64;
        for (_, _, v) in samples(g) {
            for byte in (v as i16).to_le_bytes() {
                hash ^= byte as u64;
                hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
            }
        }
        hash
    }

    #[test]
    fn every_coarse_height_passes_through() {
        let g = noisy(16, 12, 3000, 1);
        for factor in [2u32, 4] {
            for detail in [0.0f32, 40.0] {
                let mut p = params(factor);
                p.detail = detail;
                let out = run(&g, &p);
                let f = factor as usize;
                assert_eq!((out.width(), out.height()), (16 * f, 12 * f));
                for (r, c, v) in samples(&g) {
                    assert_eq!(
                        out.get(f * r, f * c) as i32,
                        v,
                        "({r},{c}) ×{factor} {detail}"
                    );
                }
            }
        }
    }

    #[test]
    fn a_spike_stays_within_its_range_and_peaks_only_at_its_knot() {
        let h = 1000;
        let g = grid(8, 8, |r, c| if (r, c) == (4, 4) { h } else { 0 });
        for sharpness in [0.0f32, 0.5, 1.0] {
            let mut p = params(2);
            p.peak_sharpness = sharpness;
            let out = run(&g, &p);
            let mut peaks = Vec::new();
            for (r, c, v) in samples(&out) {
                assert!((0..=h).contains(&v), "({r},{c}) = {v}");
                if v == h {
                    peaks.push((r, c));
                }
            }
            assert_eq!(peaks, vec![(8, 8)]);
        }
        // The plain Catmull-Rom stencil rings below the base, by at most h/16.
        let out = run_plain(&g, &params(2));
        let min = samples(&out).map(|(_, _, v)| v).min().unwrap();
        assert!(min < 0, "the unlimited stencil undershoots");
        assert!(min as f32 >= -(h as f32) / 16.0 - 0.5, "undershoot {min}");
    }

    /// An L1 pyramid: planar faces, ridges along row 8 and column 8.
    fn pyramid() -> Grid {
        grid(16, 16, |r, c| {
            1600 - 100 * ((r as i32 - 8).abs() + (c as i32 - 8).abs())
        })
    }

    #[test]
    fn a_sharp_pyramid_keeps_its_ridges() {
        // s = 1: every face and ridge is reproduced exactly (piecewise linear).
        for factor in [2u32, 4] {
            let mut p = params(factor);
            p.peak_sharpness = 1.0;
            let out = run(&pyramid(), &p);
            let f = factor as i32;
            for (r, c, v) in samples(&out) {
                let (dr, dc) = (r as i32 - 8 * f, c as i32 - 8 * f);
                assert_eq!(v, 1600 - 100 / f * (dr.abs() + dc.abs()), "({r},{c}) ×{f}");
            }
        }
    }

    #[test]
    fn a_rounded_pyramid_flattens_at_the_apex_and_stays_c1_on_its_faces() {
        let mut p = params(2);
        p.peak_sharpness = 0.0;
        let out = run(&pyramid(), &p);
        let at = |r: usize, c: usize| out.get(r, c) as i32;
        // The apex tangent is zero: the step next to the apex (3k/8) is smaller
        // than the linear one (k/2) and than the next step out (5k/8).
        assert_eq!(knot_tangents(100.0, -100.0, 0.0), (0.0, 0.0));
        let near = at(16, 16) - at(16, 17);
        let next = at(16, 17) - at(16, 18);
        assert_eq!((near, next), (38, 62)); // 37.5 and 62.5, rounded half to even
        assert!(near < 50 && near < next);
        assert_eq!(at(16, 15), at(16, 17), "symmetric about the apex");
        // Away from the ridges the faces are planes, so the jump in the first
        // difference across every knot is zero (discrete C1).
        for (r, c, _) in samples(&out) {
            let away = |i: usize| (i as i32 - 16).abs() >= 4 && (1..=31).contains(&i);
            if away(r) && away(c) && r % 2 == 0 && c % 2 == 0 {
                assert_eq!(at(r, c - 1) - 2 * at(r, c) + at(r, c + 1), 0, "x ({r},{c})");
                assert_eq!(at(r - 1, c) - 2 * at(r, c) + at(r + 1, c), 0, "y ({r},{c})");
            }
        }
    }

    #[test]
    fn a_tilted_plane_is_reproduced_exactly() {
        let g = grid(12, 10, |r, c| 7 * r as i32 + 13 * c as i32 - 50);
        for factor in [2u32, 4] {
            for sharpness in [0.0f32, 1.0] {
                let mut p = params(factor);
                p.peak_sharpness = sharpness;
                let out = run(&g, &p);
                let f = factor as f64;
                for (r, c, v) in samples(&out) {
                    let exact = (7.0 * r as f64 + 13.0 * c as f64) / f - 50.0;
                    assert_eq!(v, exact.round_ties_even() as i32, "({r},{c}) ×{factor}");
                }
            }
        }
    }

    #[test]
    fn a_monotone_ramp_stays_monotone() {
        let steps = [
            0, 0, 5, 100, 101, 400, 400, 401, 900, 2000, 2003, 2003, 2500,
        ];
        let g = grid(12, 12, |r, c| steps[c] + 2 * steps[r]);
        for factor in [2u32, 4] {
            let out = run(&g, &params(factor));
            for r in 0..=out.height() {
                for c in 0..=out.width() {
                    if c > 0 {
                        assert!(out.get(r, c) >= out.get(r, c - 1), "x ({r},{c})");
                    }
                    if r > 0 {
                        assert!(out.get(r, c) >= out.get(r - 1, c), "y ({r},{c})");
                    }
                }
            }
        }
    }

    #[test]
    fn no_fine_sample_leaves_its_coarse_cell_range() {
        let g = noisy(16, 16, 4000, 2);
        for factor in [2u32, 4] {
            for sharpness in [0.0f32, 0.6, 1.0] {
                let mut p = params(factor);
                p.peak_sharpness = sharpness;
                let out = run(&g, &p);
                let f = factor as usize;
                for (r, c, v) in samples(&out) {
                    let (r0, c0) = ((r / f).min(15), (c / f).min(15));
                    let corners = [(r0, c0), (r0, c0 + 1), (r0 + 1, c0), (r0 + 1, c0 + 1)]
                        .map(|(rr, cc)| g.get(rr, cc) as i32);
                    let (lo, hi) = (
                        *corners.iter().min().unwrap(),
                        *corners.iter().max().unwrap(),
                    );
                    assert!(
                        (lo..=hi).contains(&v),
                        "({r},{c}) = {v} outside {lo}..={hi}"
                    );
                }
            }
        }
    }

    #[test]
    fn refining_commutes_with_transposition() {
        let g = noisy(13, 9, 3000, 3);
        let t = grid(9, 13, |r, c| g.get(c, r) as i32);
        for factor in [2u32, 4] {
            let mut p = params(factor);
            p.peak_sharpness = 0.3;
            let (a, b) = (run(&g, &p), run(&t, &p));
            for (r, c, v) in samples(&a) {
                assert_eq!(b.get(c, r) as i32, v, "({r},{c}) ×{factor}");
            }
        }
    }

    #[test]
    fn steep_faces_carry_little_detail() {
        let rms = |slope_per_cell: i32| {
            let g = grid(16, 16, |_, c| slope_per_cell * c as i32);
            let mut p = params(2);
            p.detail = 20.0;
            p.steep = 1.0;
            p.ridged = 0.0;
            let out = run(&g, &p);
            let mut sum = 0.0f64;
            let mut n = 0.0f64;
            for (_, c, v) in samples(&out) {
                let plane = slope_per_cell as f64 * c as f64 / 2.0;
                sum += (v as f64 - plane).powi(2);
                n += 1.0;
            }
            (sum / n).sqrt()
        };
        let flat = rms(0);
        // 52 m per 30 m cell is a 60° face.
        let steep = rms(52);
        assert!(flat > 1.0, "a flat plane gets detail ({flat})");
        assert!(steep <= 0.1 * flat, "steep {steep} vs flat {flat}");
    }

    #[test]
    fn detail_decays_by_level() {
        let g = grid(8, 8, |_, _| 0);
        let mut p = params(4);
        p.detail = 64.0;
        p.decay = 1.0;
        let out = run(&g, &p);
        // decay 1: a_1 = 64/4 = 16 and a_2 = 64/16 = 4. The level-1 samples
        // are knots of level 2, and a flat prediction has no slope or
        // curvature, so they carry exactly a_1 · n.
        let level1 = samples(&out)
            .filter(|(r, c, _)| r % 4 == 0 && c % 4 == 2)
            .map(|(_, _, v)| v.abs())
            .max()
            .unwrap();
        assert!((8..=16).contains(&level1), "level-1 detail {level1}");
        assert!((exp2_neg_unit(1.0) - 0.5).abs() < 1e-6);
        assert!((exp2_neg_unit(0.5) - core::f32::consts::FRAC_1_SQRT_2).abs() < 1e-6);
        assert_eq!(exp2_neg_unit(0.0), 1.0);
    }

    #[test]
    fn hermite_matches_the_midpoint_stencil() {
        let (v0, v1, m0, m1) = (10.0f32, 30.0, 5.0, 25.0);
        let mid = 0.5 * (v0 + v1) + 0.125 * (m0 - m1);
        assert!((hermite(v0, v1, m0, m1, 0.5) - mid).abs() < 1e-5);
        assert_eq!(hermite(v0, v1, m0, m1, 0.0), v0);
        assert_eq!(hermite(v0, v1, m0, m1, 1.0), v1);
    }

    #[test]
    fn the_spare_border_repeats_the_edge_and_edges_are_refined_alone() {
        let g = noisy(10, 10, 2000, 4);
        let mut p = params(2);
        p.detail = 30.0;
        let out = run(&g, &p);
        for i in 0..=21 {
            assert_eq!(out.get(21, i), out.get(20, i.min(20)));
            assert_eq!(out.get(i, 21), out.get(i.min(20), 20));
        }
        // Changing an interior row far away leaves the top edge untouched
        // beyond the stencil's reach.
        let mut moved = g.clone();
        moved.set(8, 5, moved.get(8, 5) + 500);
        let other = run(&moved, &p);
        for c in 0..=20 {
            assert_eq!(out.get(0, c), other.get(0, c), "edge ({c})");
        }
    }

    #[test]
    fn it_is_deterministic_and_matches_the_golden_hash() {
        let g = golden_input();
        let p = golden_params();
        let a = run_seeded(&g, &p);
        let b = run_seeded(&g, &p);
        assert_eq!(a, b);
        assert_eq!((a.width(), a.height()), (256, 256));
        assert_eq!(format!("{:016x}", fnv1a(&a)), GOLDEN);
    }

    /// The cross-target parity case: a 65² → 257² refine (×4) with detail.
    /// `tests/unit/terrain-refine.test.ts` builds the same input and asserts
    /// the same digest over the wasm kernel's result.
    const GOLDEN: &str = "45c3c08daaacb225";

    fn golden_input() -> Grid {
        grid(64, 64, |r, c| {
            let (r, c) = (r as i32, c as i32);
            let ridge = 1200 - 25 * (r - 32).abs() - 9 * (c - 20).abs();
            ridge.max(0) + (r * 7 + c * 13) % 41 * 3
        })
    }

    fn golden_params() -> RefineParams {
        RefineParams {
            factor: 4,
            smoothness: 0.9,
            peak_sharpness: 0.6,
            detail: 40.0,
            decay: 0.5,
            steep: 0.7,
            ridged: 0.5,
            spacing: 30.0,
        }
    }

    fn run_seeded(g: &Grid, p: &RefineParams) -> Grid {
        let mut sink = ();
        refine(g, 4242, p, &mut Progress::new(&mut sink, 1)).expect("refines")
    }

    #[test]
    fn invalid_parameters_and_oversized_results_are_refused() {
        let g = noisy(8, 8, 100, 5);
        let mut sink = ();
        let mut progress = Progress::new(&mut sink, 1);
        assert!(refine(&g, 0, &params(3), &mut progress).is_err());
        let mut p = params(2);
        p.spacing = 0.0;
        assert!(refine(&g, 0, &p, &mut progress).is_err());
        let mut p = params(2);
        p.detail = f32::NAN;
        assert!(refine(&g, 0, &p, &mut progress).is_err());
        let big = Grid::new(2048, 64);
        assert!(refine(&big, 0, &params(4), &mut progress).is_err());
        assert!(refine(&big, 0, &params(2), &mut progress).is_ok());
    }

    struct CancelAfter(u32);
    impl ProgressSink for CancelAfter {
        fn report(&mut self, _fraction: f32) -> bool {
            if self.0 == 0 {
                return false;
            }
            self.0 -= 1;
            true
        }
    }

    #[test]
    fn a_cancel_stops_the_refine() {
        let g = noisy(32, 32, 1000, 6);
        let mut sink = CancelAfter(10);
        let mut progress = Progress::new(&mut sink, progress_units(32, 32, 4));
        assert_eq!(
            refine(&g, 0, &params(4), &mut progress),
            Err(CANCELLED.to_string())
        );
    }

    #[test]
    fn progress_units_match_the_ticks() {
        struct Count(u32);
        impl ProgressSink for Count {
            fn report(&mut self, _fraction: f32) -> bool {
                self.0 += 1;
                true
            }
        }
        for (w, h, factor) in [(8, 6, 2), (8, 6, 4), (5, 9, 4)] {
            let g = noisy(w, h, 500, 7);
            let mut count = Count(0);
            let mut p = params(factor);
            p.detail = 10.0;
            refine(&g, 1, &p, &mut Progress::new(&mut count, 1)).expect("refines");
            assert_eq!(count.0, progress_units(w, h, factor), "{w}x{h} ×{factor}");
        }
    }
}
