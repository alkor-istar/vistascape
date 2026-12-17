//! Horizon angles and ambient occlusion (Enhanced `terrainAo`): the baked
//! lighting layers of the terrain analysis (`analysis.rs`, module comment
//! "The packed layers").
//!
//! It generalises the Classic 1-bit self-shadow march (`shading.rs`, which
//! stays as it is for Classic): instead of one sun direction, every lattice
//! sample records the **horizon** in eight fixed directions, and the ambient
//! occlusion is integrated from those horizons.
//!
//! ## Directions
//!
//! The eight lattice steps [`DIRECTIONS`] `(dc, dr)`, counter-clockwise from
//! east: E, NE, N, NW, W, SW, S, SE (row + 1 is north, +y). With unequal
//! spacings the diagonals are not at exactly 45°: direction `k` points along
//! `(dc · spacing_x, dr · spacing_y)`.
//!
//! ## March
//!
//! From sample `p` (height `z₀`) along direction `k`, the march visits the
//! lattice points `p + s·(dc, dr)` for the steps [`STEPS`] (every cell up to
//! 6, then two per octave: 8, 12, 16, 24, …) until it leaves the lattice. A
//! step `s ≥ 8` reads level `⌊log2 s⌋ − 2` of a **max-height pyramid** (block
//! size at most `s/4`): the block containing the target point reports its
//! highest sample *and that sample's position*, so the elevation is measured
//! to a real terrain point and a narrow peak between steps is not missed. The
//! horizon is the largest tangent `H = max (z − z₀) / distance` (unclamped:
//! on a peak it is negative).
//!
//! ## Occlusion
//!
//! The local tangent along direction `k` is `T = ∂z/∂u` from the same central
//! differences the analysis uses (lattice edge clamped). Within the azimuth
//! slice, the cosine-weighted visibility above the tangent plane is
//! `cos²(h − t)` (`h = atan H`, `t = atan T`), 1 when `H ≤ T`; the AO is the
//! mean over the eight slices. So a plane, flat or tilted, is unoccluded (AO
//! = 1) and a pit or a valley floor is darker.
//!
//! ## Encoding
//!
//! - AO: `round(255 · ao)`, analysis channel 0.A.
//! - Horizon `k`: `round(255 · sin max(h, 0))`, analysis layer `2 + k / 4`,
//!   channel `k % 4`. The horizon is stored relative to the horizontal (not
//!   to the tangent plane), so a sun at elevation `e` in direction `k` is
//!   hidden by terrain when `sin e < sin h`.
//!
//! ## Resolution
//!
//! At most [`FULL_RESOLUTION_SAMPLES`] samples are marched: larger lattices
//! are marched at every 2nd (2049²) or 4th (4097²) sample ([`decimation`];
//! AO is low frequency) and the encoded bytes are interpolated bilinearly
//! back to every sample. The march itself always reads the full-resolution
//! pyramid, so the first steps still see single cells.
//!
//! ## Determinism
//!
//! `f32` only: `+ − × ÷`, `sqrt`, `round` and integer ops, fixed visit
//! orders and fixed pyramid tie-breaking (the first child in row-major order
//! wins). Native and wasm results are bit-identical; the golden hash in
//! `analysis.rs` covers the horizon layers too.

use crate::grid::Grid;
use crate::progress::Progress;

use super::analysis::AnalysisParams;

/// The eight march directions `(dc, dr)`: E, NE, N, NW, W, SW, S, SE.
pub const DIRECTIONS: [(isize, isize); 8] = [
    (1, 0),
    (1, 1),
    (0, 1),
    (-1, 1),
    (-1, 0),
    (-1, -1),
    (0, -1),
    (1, -1),
];
/// Analysis layers the horizons fill (two RGBA8 layers, four directions each).
pub const HORIZON_LAYERS: usize = 2;
/// Bytes per marched sample: AO then the eight horizons.
const BYTES: usize = 9;
/// The most samples the march visits (larger lattices are decimated).
pub const FULL_RESOLUTION_SAMPLES: usize = 1025 * 1025;
/// Marched rows per progress tick.
const ROWS_PER_TICK: usize = 8;

/// The march steps up to `limit` cells (module comment, "March").
pub fn steps(limit: usize) -> Vec<usize> {
    let mut out: Vec<usize> = (1..=6usize.min(limit)).collect();
    let mut octave = 8usize;
    while octave <= limit {
        out.push(octave);
        if octave + octave / 2 <= limit {
            out.push(octave + octave / 2);
        }
        octave *= 2;
    }
    out
}

/// The pyramid level a step reads.
fn level_for(step: usize) -> usize {
    if step < 8 {
        0
    } else {
        (usize::BITS - 1 - step.leading_zeros()) as usize - 2
    }
}

/// The marched-sample stride for a `w × h` grid.
pub fn decimation(w: usize, h: usize) -> usize {
    let mut f = 1;
    while coarse_len(w, f) * coarse_len(h, f) > FULL_RESOLUTION_SAMPLES {
        f *= 2;
    }
    f
}

/// Marched lattice size along an axis of `n + 1` samples at stride `f`.
fn coarse_len(n: usize, f: usize) -> usize {
    n.div_ceil(f) + 1
}

/// Progress ticks [`horizon_bytes`] reports for a `w × h` grid.
pub fn progress_units(w: usize, h: usize) -> u32 {
    let f = decimation(w, h);
    (1 + coarse_len(h, f).div_ceil(ROWS_PER_TICK)) as u32
}

/// The max-height pyramid: per level, the lattice index of each block's
/// highest sample (level 0 is the lattice itself and is not stored).
struct Pyramid {
    levels: Vec<(usize, usize, Vec<u32>)>,
}

impl Pyramid {
    fn build(z: &[f32], cols: usize, rows: usize, depth: usize) -> Self {
        let mut levels: Vec<(usize, usize, Vec<u32>)> = Vec::with_capacity(depth);
        for k in 1..=depth {
            let (pc, pr) = if k == 1 {
                (cols, rows)
            } else {
                let (c, r, _) = &levels[k - 2];
                (*c, *r)
            };
            let (lc, lr) = (pc.div_ceil(2), pr.div_ceil(2));
            let mut index = vec![0u32; lc * lr];
            for r in 0..lr {
                for c in 0..lc {
                    let mut best = u32::MAX;
                    let mut best_z = f32::NEG_INFINITY;
                    for (dr, dc) in [(0, 0), (0, 1), (1, 0), (1, 1)] {
                        let (cr, cc) = (2 * r + dr, 2 * c + dc);
                        if cr >= pr || cc >= pc {
                            continue;
                        }
                        let candidate = if k == 1 {
                            (cr * cols + cc) as u32
                        } else {
                            levels[k - 2].2[cr * pc + cc]
                        };
                        let value = z[candidate as usize];
                        if best == u32::MAX || value > best_z {
                            best = candidate;
                            best_z = value;
                        }
                    }
                    index[r * lc + c] = best;
                }
            }
            levels.push((lc, lr, index));
        }
        Self { levels }
    }

    /// The lattice index of the highest sample in the level-`k` block holding `(r, c)`.
    fn highest(&self, k: usize, r: usize, c: usize, cols: usize) -> usize {
        if k == 0 {
            return r * cols + c;
        }
        let (lc, _, index) = &self.levels[k - 1];
        index[(r >> k) * lc + (c >> k)] as usize
    }
}

/// AO and the eight horizon sines at one sample (module comment).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SampleHorizon {
    pub ao: f32,
    /// `sin max(h, 0)` per direction.
    pub sines: [f32; 8],
}

struct Marcher<'a> {
    z: &'a [f32],
    cols: usize,
    rows: usize,
    pyramid: Pyramid,
    steps: Vec<usize>,
    params: AnalysisParams,
}

impl Marcher<'_> {
    fn z(&self, r: isize, c: isize) -> f32 {
        let r = r.clamp(0, self.rows as isize - 1) as usize;
        let c = c.clamp(0, self.cols as isize - 1) as usize;
        self.z[r * self.cols + c]
    }

    fn sample(&self, r: usize, c: usize) -> SampleHorizon {
        let (dx, dy) = (self.params.spacing_x, self.params.spacing_y);
        let (ri, ci) = (r as isize, c as isize);
        let z0 = self.z[r * self.cols + c];
        let p = (self.z(ri, ci + 1) - self.z(ri, ci - 1)) / (2.0 * dx);
        let q = (self.z(ri + 1, ci) - self.z(ri - 1, ci)) / (2.0 * dy);
        let mut visibility = 0.0f32;
        let mut sines = [0.0f32; 8];
        for (k, &(dc, dr)) in DIRECTIONS.iter().enumerate() {
            let (ux, uy) = (dc as f32 * dx, dr as f32 * dy);
            let length = (ux * ux + uy * uy).sqrt();
            let tangent = (p * ux + q * uy) / length;
            let mut horizon = f32::NEG_INFINITY;
            for &s in &self.steps {
                let (tr, tc) = (ri + s as isize * dr, ci + s as isize * dc);
                if tr < 0 || tc < 0 || tr >= self.rows as isize || tc >= self.cols as isize {
                    break;
                }
                let j = self
                    .pyramid
                    .highest(level_for(s), tr as usize, tc as usize, self.cols);
                let (jr, jc) = ((j / self.cols) as isize, (j % self.cols) as isize);
                let (hx, hy) = ((jc - ci) as f32 * dx, (jr - ri) as f32 * dy);
                let distance = (hx * hx + hy * hy).sqrt();
                if distance > 0.0 {
                    let rise = (self.z[j] - z0) / distance;
                    if rise > horizon {
                        horizon = rise;
                    }
                }
            }
            visibility += if horizon > tangent {
                let sin = (horizon - tangent)
                    / ((1.0 + horizon * horizon).sqrt() * (1.0 + tangent * tangent).sqrt());
                1.0 - sin * sin
            } else {
                1.0
            };
            if horizon > 0.0 {
                sines[k] = horizon / (1.0 + horizon * horizon).sqrt();
            }
        }
        SampleHorizon {
            ao: visibility / 8.0,
            sines,
        }
    }
}

/// The lattice heights in metres, `(h+1)·(w+1)`, row-major.
fn heights(grid: &Grid, scale: f32) -> Vec<f32> {
    let (w, h) = (grid.width(), grid.height());
    let mut z = Vec::with_capacity((w + 1) * (h + 1));
    for r in 0..=h {
        for c in 0..=w {
            z.push(grid.get(r, c) as f32 * scale);
        }
    }
    z
}

fn pyramid_depth(cols: usize, rows: usize) -> usize {
    let limit = cols.max(rows);
    steps(limit).last().map_or(0, |&s| level_for(s))
}

/// The unencoded AO and horizons of every lattice sample at full resolution
/// (tests and small grids; the bake itself uses [`horizon_bytes`]).
pub fn horizons(grid: &Grid, params: &AnalysisParams) -> Vec<SampleHorizon> {
    let (cols, rows) = (grid.width() + 1, grid.height() + 1);
    let z = heights(grid, params.vertical_scale);
    let marcher = Marcher {
        z: &z,
        cols,
        rows,
        pyramid: Pyramid::build(&z, cols, rows, pyramid_depth(cols, rows)),
        steps: steps(cols.max(rows)),
        params: *params,
    };
    let mut out = Vec::with_capacity(cols * rows);
    for r in 0..rows {
        for c in 0..cols {
            out.push(marcher.sample(r, c));
        }
    }
    out
}

fn byte(value: f32) -> u8 {
    (255.0 * value).round().clamp(0.0, 255.0) as u8
}

/// The marched samples, encoded: [`BYTES`] per sample (AO, then the eight
/// horizons), over the stride-`step` lattice.
pub struct HorizonBytes {
    pub step: usize,
    pub cols: usize,
    pub rows: usize,
    pub bytes: Vec<u8>,
}

/// March the stride-[`decimation`] lattice and encode it.
pub fn horizon_bytes(
    grid: &Grid,
    params: &AnalysisParams,
    progress: &mut Progress,
) -> Result<HorizonBytes, String> {
    let (w, h) = (grid.width(), grid.height());
    let (cols, rows) = (w + 1, h + 1);
    let z = heights(grid, params.vertical_scale);
    let marcher = Marcher {
        z: &z,
        cols,
        rows,
        pyramid: Pyramid::build(&z, cols, rows, pyramid_depth(cols, rows)),
        steps: steps(cols.max(rows)),
        params: *params,
    };
    progress.tick()?;
    let f = decimation(w, h);
    let (ccols, crows) = (coarse_len(w, f), coarse_len(h, f));
    let mut bytes = vec![0u8; ccols * crows * BYTES];
    for i in 0..crows {
        if i % ROWS_PER_TICK == 0 {
            progress.tick()?;
        }
        let r = (i * f).min(h);
        for j in 0..ccols {
            let c = (j * f).min(w);
            let s = marcher.sample(r, c);
            let b = (i * ccols + j) * BYTES;
            bytes[b] = byte(s.ao);
            for k in 0..8 {
                bytes[b + 1 + k] = byte(s.sines[k]);
            }
        }
    }
    Ok(HorizonBytes {
        step: f,
        cols: ccols,
        rows: crows,
        bytes,
    })
}

/// The bilinear neighbours of full-resolution index `x` on a stride-`f` axis
/// of `len` marched samples covering `0..=n`: `(i0, i1, t)`.
fn axis(x: usize, f: usize, len: usize, n: usize) -> (usize, usize, f32) {
    let i0 = (x / f).min(len - 1);
    let i1 = (i0 + 1).min(len - 1);
    let (x0, x1) = ((i0 * f).min(n), (i1 * f).min(n));
    let t = if x1 > x0 {
        (x - x0) as f32 / (x1 - x0) as f32
    } else {
        0.0
    };
    (i0, i1, t)
}

/// Write the horizon bytes into packed analysis layers `out` (layer-major,
/// `layer` bytes per layer): AO into 0.A, horizons into layers
/// `first_layer` and `first_layer + 1`.
pub fn write_layers(
    grid: &Grid,
    baked: &HorizonBytes,
    out: &mut [u8],
    layer: usize,
    first_layer: usize,
) {
    let (w, h) = (grid.width(), grid.height());
    let stride = w + 2;
    let f = baked.step;
    let at = |i: usize, j: usize, n: usize| baked.bytes[(i * baked.cols + j) * BYTES + n] as f32;
    for r in 0..=h {
        let (i0, i1, ty) = axis(r, f, baked.rows, h);
        for c in 0..=w {
            let (j0, j1, tx) = axis(c, f, baked.cols, w);
            let value = |n: usize| -> u8 {
                if f == 1 {
                    return baked.bytes[(r * baked.cols + c) * BYTES + n];
                }
                let top = at(i0, j0, n) * (1.0 - tx) + at(i0, j1, n) * tx;
                let bottom = at(i1, j0, n) * (1.0 - tx) + at(i1, j1, n) * tx;
                (top * (1.0 - ty) + bottom * ty).round().clamp(0.0, 255.0) as u8
            };
            let b = (r * stride + c) * 4;
            out[b + 3] = value(0);
            for k in 0..8 {
                out[(first_layer + k / 4) * layer + b + k % 4] = value(1 + k);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn grid(w: usize, h: usize, value: impl Fn(usize, usize) -> f32) -> Grid {
        let mut g = Grid::new(w, h);
        for r in 0..=h + 1 {
            for c in 0..=w + 1 {
                g.set(r, c, value(r.min(h), c.min(w)).round() as i16);
            }
        }
        g
    }

    fn params(dx: f32, dy: f32) -> AnalysisParams {
        AnalysisParams {
            spacing_x: dx,
            spacing_y: dy,
            vertical_scale: 1.0,
        }
    }

    #[test]
    fn steps_cover_one_cell_to_the_grid() {
        assert_eq!(steps(4), vec![1, 2, 3, 4]);
        assert_eq!(steps(40), vec![1, 2, 3, 4, 5, 6, 8, 12, 16, 24, 32]);
        assert_eq!(level_for(7), 0);
        assert_eq!(level_for(8), 1);
        assert_eq!(level_for(12), 1);
        assert_eq!(level_for(16), 2);
        assert_eq!(level_for(4096), 10);
        // About a dozen pyramid-assisted steps reach across a 4097² grid.
        assert_eq!(steps(4097).len(), 6 + 10 + 9);
    }

    #[test]
    fn a_flat_plane_is_unoccluded_with_a_level_horizon() {
        let g = grid(40, 30, |_, _| 500.0);
        for s in horizons(&g, &params(30.0, 30.0)) {
            assert_eq!(s.ao, 1.0);
            assert_eq!(s.sines, [0.0; 8]);
        }
    }

    #[test]
    fn a_tilted_plane_is_nearly_unoccluded() {
        // A 1:3 slope towards the south-west (no curvature anywhere).
        let g = grid(48, 48, |r, c| 2000.0 + 10.0 * r as f32 + 6.0 * c as f32);
        let all = horizons(&g, &params(30.0, 30.0));
        let mid = all[24 * 49 + 24];
        assert!(mid.ao > 0.97, "{mid:?}");
        // Upslope (north-east) the horizon is the plane itself: tan = slope.
        let slope_ne = (10.0f32 + 6.0) / (30.0 * 2f32.sqrt());
        let sin_ne = slope_ne / (1.0 + slope_ne * slope_ne).sqrt();
        assert!((mid.sines[1] - sin_ne).abs() < 0.01, "{mid:?} vs {sin_ne}");
        // Downslope (south-west) it is below the horizontal: stored as 0.
        assert_eq!(mid.sines[5], 0.0);
    }

    #[test]
    fn a_pit_and_a_valley_are_darker_than_open_ground() {
        let pit = grid(40, 40, |r, c| {
            let d2 = (r as f32 - 20.0).powi(2) + (c as f32 - 20.0).powi(2);
            if d2 < 36.0 {
                100.0
            } else {
                400.0
            }
        });
        let all = horizons(&pit, &params(30.0, 30.0));
        let floor = all[20 * 41 + 20].ao;
        let rim = all[2 * 41 + 2].ao;
        assert!(floor < 0.5, "pit floor {floor}");
        assert!(rim > 0.99, "open ground {rim}");
        // A V valley: the axis is darker than the flank, which is darker
        // than a plane of the same slope would be (it sees the far flank).
        let valley = grid(64, 64, |_, c| 500.0 + 30.0 * (c as f32 - 32.0).abs());
        let v = horizons(&valley, &params(30.0, 30.0));
        let axis = v[32 * 65 + 32].ao;
        let flank = v[32 * 65 + 40].ao;
        assert!(axis < flank && flank < 1.0, "axis {axis}, flank {flank}");
        assert!(axis < 0.8, "axis {axis}");
    }

    #[test]
    fn a_step_edge_gives_the_analytic_horizon() {
        // A 120 m cliff along column 30; samples west of it look east at it.
        let g = grid(60, 20, |_, c| if c >= 30 { 220.0 } else { 100.0 });
        let all = horizons(&g, &params(25.0, 25.0));
        for (c, distance) in [(26usize, 4.0f32), (24, 6.0), (22, 8.0), (18, 12.0)] {
            let tan = 120.0 / (distance * 25.0);
            let want = tan / (1.0 + tan * tan).sqrt();
            let got = all[10 * 61 + c].sines[0];
            assert!((got - want).abs() < 1e-5, "column {c}: {got} want {want}");
            // Looking west (away from the cliff) the horizon is flat.
            assert_eq!(all[10 * 61 + c].sines[4], 0.0);
        }
        // On top of the cliff nothing rises.
        assert_eq!(all[10 * 61 + 40].sines, [0.0; 8]);
    }

    #[test]
    fn a_gaussian_bump_gives_the_analytic_horizon_angle() {
        // An isolated bump of height A and width sigma (cells) on a plane; a
        // sample due west at distance D sees max over x >= 1 cell of
        // (z(x) - z(0)) / x. Stored at 0.1 m per unit so rounding is tiny.
        let (a, sigma, centre) = (300.0f64, 4.0f64, 64usize);
        let bump = |off: f64| a * (-(off * off) / (2.0 * sigma * sigma)).exp();
        let g = grid(128, 128, |r, c| {
            let d2 = (r as f64 - centre as f64).powi(2) + (c as f64 - centre as f64).powi(2);
            (10.0 * a * (-d2 / (2.0 * sigma * sigma)).exp()) as f32
        });
        let spacing = 10.0f64;
        let p = AnalysisParams {
            vertical_scale: 0.1,
            ..params(spacing as f32, spacing as f32)
        };
        let all = horizons(&g, &p);
        for distance in [5usize, 12, 20, 40] {
            let c = centre - distance;
            let z0 = bump(distance as f64);
            let mut best = 0.0f64;
            for i in 100..=8000 {
                let x = i as f64 * 0.01;
                best = best.max((bump(x - distance as f64) - z0) / (x * spacing));
            }
            let want = best / (1.0 + best * best).sqrt();
            let got = all[centre * 129 + c].sines[0] as f64;
            assert!(
                (got - want).abs() < 0.02 * want + 0.002,
                "distance {distance}: {got} want {want}"
            );
        }
    }

    #[test]
    fn half_resolution_interpolates_between_marched_samples() {
        let (w, h) = (1100usize, 8usize);
        assert_eq!(decimation(w, h), 1);
        assert_eq!(decimation(1100, 1100), 2);
        assert_eq!(decimation(1024, 1024), 1);
        assert_eq!(decimation(2048, 2048), 2);
        assert_eq!(decimation(4096, 4096), 4);
        let f = 2;
        let (i0, i1, t) = axis(5, f, coarse_len(1100, f), 1100);
        assert_eq!((i0, i1, t), (2, 3, 0.5));
        // An odd axis ends on its last sample exactly.
        let len = coarse_len(9, 2);
        assert_eq!(len, 6);
        assert_eq!(axis(9, 2, len, 9), (4, 5, 1.0));
    }
}
