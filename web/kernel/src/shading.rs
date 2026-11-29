//! The shade-map precompute (docs/architecture.md rules 3 and 7): a
//! per-vertex Lambert shade plus the 1-bit self-shadow flag, stored as
//! `shade | (shadowed << 8)`.
//!
//! The shade uses the central-difference heightfield normal (step
//! ±polygon size, one-sided at the buffer edges) and the same recipe as
//! the leaf pass: `ftol(256·max(n·sun, 0))`, or the exaggerated
//! linear-in-angle curve. A **shadowed** point stores the ambient-only variant:
//! `ftol(256·(n·(0,0,0.1))) = clamp(ftol(25.6·n_z), 0, 255)` —
//! the 24-bit render path never reads this byte (it uses only the flag bits),
//! but it is what a saved `.V4S` shade map contains (shadow-mechanism.md §4).
//!
//! **Irregularity noise**: after the raw shade, every written
//! point adds `noise(lighting_roughness) >> 4` before the clamp. That is
//! three **stream-0** draws — the first discarded, then
//! `(((r1·r2) >> 6) + 0x20)·irregularity >> 6` — and the stream is
//! **reseeded from `random_seed` at the top of the build**, not continued from
//! the Preview or the render loop. The map is therefore a pure function of
//! `(random_seed, W, H, polygon_size, irregularity)`. `irregularity == 0`
//! draws nothing. The guard copies take no draws, and neither the march nor
//! the progress calls consume any (a per-row draw would desynchronise the
//! sequence — the two saved-map oracles match 99.6 % only with the pure
//! per-point order).
//!
//! The builder runs only when the caller decides the map must be rebuilt
//! (`colorMaps.ts`'s key); there is no `shade_last_built` cache. The reseed
//! therefore sits at the top of the build.
//!
//! Contrast and exposure are not part of the map (those are the evaluator's).
//!
//! The self-shadow march is 1/1024-cell fixed point, one
//! major-axis cell per step, shadowed as soon as the terrain under the ray is
//! higher than the ray, lit when the ray leaves the grid or rises above the
//! highest point. The ray starts half a z-step above the vertex, so
//! a steep grazing ray cannot shadow its own point. The step's components are
//! f32, scaled by `polygon_size`, and the ray's bounds are the working
//! buffer `W×H`, not the wider allocation: computing the step in f64 puts the
//! z step at 30719 instead of 30720 at az −90/decl 45, and
//! `x <= (full_width−1)<<10` lets rays reach the extra guard line.
//! No penumbra here; the leaf pass interpolates the flag magnitudes instead
//! (docs/architecture.md rule 8).
//!
//! **Stride and guard lines**: only every `polygon_size` point of
//! the `W×H` working area is computed. Column `W` and row `H` are then a
//! *copy* of the last computed line, never zero — the
//! emitter's far corner legitimately reads them. Every render path forces
//! `polygon_size = 1` (terrain.md rule 3), so the renderer always sees the
//! dense map; the stride exists for byte parity when the pass is called at a
//! larger step.

use crate::coloring::elevation_range;
use crate::generation::rng::Lcg;
use crate::grid::Grid;

/// The light parameters the shade map depends on.
#[derive(Clone, Debug, PartialEq, serde::Deserialize)]
#[serde(default)]
pub struct ShadeParams {
    pub sun_azimuth: f64,
    pub sun_declination: f64,
    /// 0/1 (`Shadows`): gates the self-shadow march only.
    pub shadows: i32,
    pub lighting_roughness: i32,
    /// 0/1 (`Exaggeration`): the acos shading curve.
    pub exaggeration: i32,
    pub contrast: i32,
    pub grid_dx: f64,
    pub grid_dy: f64,
    /// The non-destructive vertical scale, baked like the renderer's grid
    /// edit before the normals and the shadow march (see
    /// [`crate::coloring::scaled_grid`]).
    pub vertical_scale: f64,
    /// The map's sampling step; the renderer clamps 0 to 1. Every
    /// render path forces 1 before sweeping (terrain.md rule 3).
    pub polygon_size: i32,
    /// The scene's seed: the irregularity noise's stream is
    /// reseeded from it at the top of every build, exactly like
    /// the colour pass's jitter.
    pub random_seed: i32,
}

impl Default for ShadeParams {
    fn default() -> Self {
        Self {
            sun_azimuth: -90.0,
            sun_declination: 45.0,
            shadows: 1,
            lighting_roughness: 100,
            exaggeration: 0,
            contrast: 192,
            grid_dx: 30.0,
            grid_dy: 30.0,
            vertical_scale: 1.0,
            polygon_size: 1,
            random_seed: 0,
        }
    }
}

/// The unit vector *toward* the sun. x east, y north, z up;
/// azimuth is counter-clockwise from north (west positive).
pub fn sun_vector(azimuth_deg: f64, declination_deg: f64) -> [f64; 3] {
    let a = azimuth_deg.to_radians();
    let d = declination_deg.to_radians();
    [-a.sin() * d.cos(), a.cos() * d.cos(), d.sin()]
}

/// The shade before the irregularity noise, in 0..=255 after the
/// caller's clamp. `dot` is the **f32** `n·sun` stored by the caller.
///
/// The exaggerated curve divides by the renderer's `1.5708`, not exactly π/2,
/// and stores its `1 − acos/1.5708` result as f32 too.
#[allow(clippy::approx_constant)]
pub fn shade_from_dot(dot: f32, exaggeration: bool) -> f64 {
    if exaggeration {
        let d = (dot as f64).clamp(0.0, 1.0);
        let curved = (1.0 - d.acos() / 1.5708) as f32 as f64;
        (curved * 256.0).trunc()
    } else {
        ((dot as f64).max(0.0) * 256.0).trunc()
    }
}

/// The reference shade of a flat horizontal plane: the
/// auto-exposure gain's `ref`. 255 when contrast is 0.
pub fn ref_shade(declination_deg: f64, contrast: i32, exaggeration: bool) -> i32 {
    if contrast == 0 {
        return 255;
    }
    let value = if exaggeration {
        (((declination_deg / 90.0) as f32) as f64 * 256.0).trunc()
    } else {
        shade_from_dot(declination_deg.to_radians().sin() as f32, false)
    };
    value.clamp(0.0, 255.0) as i32
}

/// The exposure gain: `base - 128 + 2·exposure`, with
/// `base = 48` (auto off) or `(255 - ref)/3 + 48` (auto on). C integer
/// division truncates toward zero.
pub fn gain(exposure: i32, auto: bool, reference: i32) -> i32 {
    let base = if auto {
        (255 - reference) / 3 + 0x30
    } else {
        0x30
    };
    base - 0x80 + exposure * 2
}

/// The self-shadow march step, kept in f32.
///
/// The major axis is chosen from the **f32** sun components; each component
/// rounds to f32 once, then the whole step is scaled by `polygon_size` and
/// converted with `ftol(step * 1024.0f)`. Returns the fixed-point step and the
/// f32 cell.
///
/// Building the step in f64 leaves `sz/sx` one ulp below
/// 1 at az −90 / decl 45, so the z step would be 30719 instead of 30720
/// and the ray would drift one 1/1024 unit lower per step.
fn march_step(sun: [f64; 3], dx: f64, dy: f64, ps: i32) -> ([i64; 3], [f32; 3]) {
    // The stored sun components are f32, and each chain below keeps 53-bit
    // intermediates (the x87 control word runs at double precision), rounding
    // to f32 once per stored component.
    let sx = sun[0] as f32 as f64;
    let sy = sun[1] as f32 as f64;
    let sz = sun[2] as f32 as f64;
    let fdx = dx as f32 as f64;
    let fdy = dy as f32 as f64;
    let cell = if sx.abs() >= sy.abs() {
        if sx >= 0.0 {
            [1.0f32, (sy / sx * fdx / fdy) as f32, (sz / sx * fdx) as f32]
        } else {
            [
                -1.0f32,
                (-sy / sx * fdx / fdy) as f32,
                (-sz / sx * fdx) as f32,
            ]
        }
    } else if sy >= 0.0 {
        [(sx / sy * fdy / fdx) as f32, 1.0f32, (sz / sy * fdy) as f32]
    } else {
        [
            (-sx / sy * fdy / fdx) as f32,
            -1.0f32,
            (-sz / sy * fdy) as f32,
        ]
    };
    let psf = ps.max(1) as f64;
    let scaled = [
        (psf * cell[0] as f64) as f32,
        (psf * cell[1] as f64) as f32,
        (psf * cell[2] as f64) as f32,
    ];
    // ftol(cell * 1024.0f): ×2^10 is exact, so no extra rounding before the
    // truncation.
    let st = [
        (scaled[0] as f64 * 1024.0).trunc() as i64,
        (scaled[1] as f64 * 1024.0).trunc() as i64,
        (scaled[2] as f64 * 1024.0).trunc() as i64,
    ];
    (st, scaled)
}

/// The self-shadow flag per buffer sample. All lit when shadows
/// are off or the **declination** is at or above 85°: the stored f32
/// declination is compared with 85.0f directly (`asin(sun_z)` is not the same
/// test at the boundary). `step` is `polygon_size`; the march's step is scaled
/// by it.
///
/// The ray's bounds are the **working** buffer `W×H` (`x <= W<<10`,
/// `y <= H<<10`), not the `(W+2)`-wide allocation: using
/// `x <= (full_width-1)<<10` lets the ray reach the extra guard line one cell
/// further east.
pub fn shadow_map(
    grid: &Grid,
    sun: [f64; 3],
    declination_deg: f64,
    dx: f64,
    dy: f64,
    step: usize,
) -> Vec<bool> {
    let rows = grid.full_height();
    let cols = grid.full_width();
    let mut shadow = vec![false; rows * cols];
    // Compare the stored f32 declination with 85.0f directly; the asin of the
    // sun vector round-trips to 84.999997 at 85°.
    if declination_deg as f32 >= 85.0 {
        return shadow;
    }
    let (_, max_elev) = elevation_range(grid);
    let (st, cell) = march_step(sun, dx, dy, step as i32);
    let max_x = (cols as i64 - 2).max(0) * 1024;
    let max_y = (rows as i64 - 2).max(0) * 1024;
    let ceiling = max_elev as i64 * 1024;
    let limit = cols.max(rows) * 2 + 4;
    // Every ray is independent, so each is marched to completion on its own
    // (at most `limit` steps), rather than all rays in lockstep.
    for row in 0..rows {
        for col in 0..cols {
            let (mut x, mut y) = (col as i64 * 1024, row as i64 * 1024);
            // z0 = ftol((h + step.z/2) * 1024.0f): half a z-step above the
            // vertex, so the first height test is 1.5 steps up and a point
            // never shadows itself.
            let mut z =
                ((grid.get(row, col) as f64 + cell[2] as f64 * 0.5) * 1024.0).trunc() as i64;
            for _ in 0..limit {
                // Guard: a zero cell size (or a near-axis sun with an
                // extreme one) makes a step ±inf, which `as i64` saturates;
                // saturating keeps the ray out of range so it stops at once
                // instead of overflowing (and wrapping back in, in release).
                x = x.saturating_add(st[0]);
                y = y.saturating_add(st[1]);
                z = z.saturating_add(st[2]);
                if x < 0 || x > max_x || y < 0 || y > max_y || z >= ceiling {
                    break;
                }
                let cx = (x >> 10).clamp(0, cols as i64 - 1) as usize;
                let cy = (y >> 10).clamp(0, rows as i64 - 1) as usize;
                // Integer division truncates toward zero.
                if grid.get(cy, cx) as i64 > z / 1024 {
                    shadow[row * cols + col] = true;
                    break;
                }
            }
        }
    }
    shadow
}

/// The central-difference heightfield normal at one buffer sample, kept in
/// the **f32** chain end to end.
///
/// **The tangent's rise is only one cell, not two**: the sample's
/// differences are `gx = (z[col+step] − z[col−step]) / (2·step)` (one-sided
/// at the low column edge, C-truncated integer division), then the tangent is
/// `A = (2·dx, 0, gx)`, `B = (0, 2·dx, gy)` with `2·dx = ftol(2·grid_dx)`, so
/// the cross is `(−2dx·gx, −2dx·gy, (2dx)²)` — **half the geometric slope**,
/// so the map's shade is brighter than a true facet normal on every slope.
/// The saved map of `open5-ground` matches this, and the shadowed ambient
/// byte, `ftol(25.6·nz)`, matches the GUI save's 22–27 where the true-slope
/// normal gives 9–15.
///
/// Each cross component is stored as f32, `sqrt(double(sum of the f32
/// squares))` is taken and stored as f32, and each component is divided by
/// that length with an f32 store. An f64 normal looks identical to the eye but
/// puts points a word away from the saved maps.
///
/// The y difference always divides by `2·step`, even at the low
/// row edge where the march clamps to row 0 — an original quirk.
/// `_dy` is unused on purpose: both edge lengths come from `ftol(grid_dx)`,
/// so a y slope is divided by `dx` even when `dy` differs.
fn vertex_normal(grid: &Grid, row: usize, col: usize, dx: f64, _dy: f64, step: usize) -> [f32; 3] {
    let rows = grid.full_height();
    let cols = grid.full_width();
    let step_i = step.max(1) as i64;
    let gx: i64 = if col < step {
        let hi = (col + step).min(cols - 1);
        (grid.get(row, hi) as i64 - grid.get(row, col) as i64) / step_i
    } else {
        let (lo, hi) = (col - step, (col + step).min(cols - 1));
        (grid.get(row, hi) as i64 - grid.get(row, lo) as i64) / (2 * step_i)
    };
    let lo = row.saturating_sub(step);
    let gy: i64 = {
        let hi = (row + step).min(rows - 1);
        (grid.get(hi, col) as i64 - grid.get(lo, col) as i64) / (2 * step_i)
    };
    // 2·dx as ftol(grid_dx * 2.0f); grid_dx is an f32.
    let two_dx = (2.0 * (dx as f32 as f64)).trunc() as i64;
    let cx = (-(two_dx as f64) * gx as f64) as f32;
    let cy = (-(two_dx as f64) * gy as f64) as f32;
    // `two_dx` is ftol(2·grid_dx): a ~1e12 m cell spacing squares past i64.
    let cz = (two_dx.saturating_mul(two_dx) as f64) as f32;
    // The f32 squares (exact in f64) are summed into a double, square-rooted,
    // and stored as f32.
    let len2 = (cx as f64) * (cx as f64) + (cy as f64) * (cy as f64) + (cz as f64) * (cz as f64);
    let mut len = len2.sqrt() as f32;
    if len == 0.0 {
        len = 1.0;
    }
    let l = len as f64;
    [
        (cx as f64 / l) as f32,
        (cy as f64 / l) as f32,
        (cz as f64 / l) as f32,
    ]
}

/// The irregularity noise for one written point, after three stream-0
/// draws — the first is discarded. The caller adds `>> 4` to the shade before
/// its clamp.
///
/// `>>` is an arithmetic shift, i.e. a floor here.
pub fn irregularity_noise(r1: i32, r2: i32, irregularity: i32) -> i32 {
    // Wrapping arithmetic is the renderer's 32-bit multiply/add; `irregularity`
    // is a scene word with no clamp, so a huge value would panic a debug build
    // (release already wraps).
    (r1.wrapping_mul(r2) >> 6)
        .wrapping_add(0x20)
        .wrapping_mul(irregularity)
        >> 6
}

/// The shade map, one `u16` per buffer sample.
///
/// The working area is `W×H` (`grid.width()`/`height()`); only every
/// `polygon_size` point of it is computed, then column `W` and row `H` are a
/// copy of the last computed line (never zero). VistaScape's extra buffer line
/// (`full_width()`/`full_height()` are two larger than the working area) is
/// filled with the same guard value so the tiled upload and a saved `.V4S`
/// stay a clean copy (the renderer's map has no second guard line).
///
/// The irregularity noise is seeded from `random_seed` **at the top of this
/// build**, rows and columns step `polygon_size`, three draws
/// per written point, and `irregularity == 0` draws nothing — see the module
/// docs. Each written point draws whether it ends up clipped or not, so the
/// draw index is the point's place in the sweep.
pub fn shade_map(grid: &Grid, params: &ShadeParams) -> Vec<u16> {
    let grid = &*crate::coloring::scaled_grid(grid, params.vertical_scale);
    let rows = grid.full_height();
    let cols = grid.full_width();
    let height = grid.height();
    let width = grid.width();
    let step = params.polygon_size.max(1) as usize;
    let sun = sun_vector(params.sun_azimuth, params.sun_declination);
    let exaggeration = params.exaggeration != 0;
    // Reseed all streams from the scene's seed at the start of the build. The
    // map only uses stream 0.
    let mut rng = Lcg::new(params.random_seed);
    let shadow = if params.shadows != 0 {
        shadow_map(
            grid,
            sun,
            params.sun_declination,
            params.grid_dx,
            params.grid_dy,
            step,
        )
    } else {
        vec![false; rows * cols]
    };
    let mut out = vec![0u16; rows * cols];
    for row in (0..height).step_by(step) {
        for col in (0..width).step_by(step) {
            let index = row * cols + col;
            let shade = if params.contrast == 0 {
                255
            } else {
                let n = vertex_normal(grid, row, col, params.grid_dx, params.grid_dy, step);
                if shadow[index] {
                    // The ambient-only variant for a shadowed point: the same
                    // shade with the constant (0, 0, 0.1f) vector, so the dot
                    // is f32 too.
                    let dot = ((n[2] as f64) * (0.1f32 as f64)) as f32;
                    shade_from_dot(dot, false).clamp(0.0, 255.0) as u16
                } else {
                    // The normal and the sun components are f32; they are
                    // multiplied as doubles and the dot is stored as f32.
                    let dot = ((n[0] as f64) * (sun[0] as f32 as f64)
                        + (n[1] as f64) * (sun[1] as f32 as f64)
                        + (n[2] as f64) * (sun[2] as f32 as f64))
                        as f32;
                    shade_from_dot(dot, exaggeration).clamp(0.0, 255.0) as u16
                }
            };
            // One noise per written point: three stream-0 steps, the first
            // discarded, added before the final clamp. The raw shade is
            // already clamped before the noise is applied.
            let mut value = shade as i32;
            if params.lighting_roughness != 0 {
                rng.draw();
                let r1 = rng.draw();
                let r2 = rng.draw();
                value =
                    value.wrapping_add(irregularity_noise(r1, r2, params.lighting_roughness) >> 4);
            }
            let flag = if shadow[index] { 0x100 } else { 0 };
            out[index] = value.clamp(0, 255) as u16 | flag;
        }
    }
    // Guard column W = column W-1, then guard row H = row H-1; the row copy
    // wins at the shared corner, which is the same value. A zero-width or
    // zero-height grid has no last line to copy.
    if height > 0 && width > 0 {
        for row in 0..=height {
            out[row * cols + width] = out[row * cols + width - 1];
        }
        for col in 0..=width {
            out[height * cols + col] = out[(height - 1) * cols + col];
        }
        // VistaScape's extra buffer line (beyond the renderer's W+1 × H+1 map).
        for row in 0..=height + 1 {
            if width + 1 < cols {
                out[row * cols + width + 1] = out[row * cols + width];
            }
        }
        if height + 1 < rows {
            for col in 0..cols {
                out[(height + 1) * cols + col] = out[height * cols + col];
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_zero_cell_size_does_not_overflow_the_shadow_march() {
        // dx or dy = 0 makes a step ±inf, saturated to i64::MAX by `as i64`;
        // `x += st[0]` used to overflow (debug trap; in release the ray
        // wrapped). The ray now leaves the grid at once: every sample is lit.
        let mut grid = Grid::new(8, 8);
        for r in 0..10 {
            for c in 0..10 {
                grid.set(r, c, ((r * 37 + c * 11) % 50) as i16);
            }
        }
        for azimuth in [0.0, -90.0, 30.0, 200.0] {
            let sun = sun_vector(azimuth, 20.0);
            for (dx, dy) in [(0.0, 30.0), (30.0, 0.0), (1e300, 30.0), (30.0, 1e-320)] {
                let map = shadow_map(&grid, sun, 20.0, dx, dy, 1);
                assert_eq!(map.len(), 100);
            }
        }
    }

    #[test]
    fn sun_vector_convention() {
        // East is -90 (x positive), north is 0 (y positive), up is z.
        let east = sun_vector(-90.0, 0.0);
        assert!((east[0] - 1.0).abs() < 1e-9 && east[1].abs() < 1e-9);
        let north = sun_vector(0.0, 0.0);
        assert!((north[1] - 1.0).abs() < 1e-9);
        let up = sun_vector(0.0, 90.0);
        assert!((up[2] - 1.0).abs() < 1e-9);
    }

    #[test]
    fn reference_shade_and_gain_match_the_doc() {
        // decl 45 -> ref 181, gain 200 with auto on, 176 off (docs/architecture.md 5).
        assert_eq!(ref_shade(45.0, 192, false), 181);
        assert_eq!(gain(128, true, 181), 200);
        assert_eq!(gain(128, false, 181), 176);
        assert_eq!(ref_shade(0.0, 192, false), 0);
        assert_eq!(gain(128, true, 0), 261);
        assert_eq!(ref_shade(45.0, 0, false), 255);
    }

    #[test]
    fn flat_ground_is_lit_by_sin_declination() {
        let grid = Grid::new(4, 4);
        let params = ShadeParams {
            sun_azimuth: -90.0,
            sun_declination: 45.0,
            shadows: 0,
            lighting_roughness: 0,
            ..ShadeParams::default()
        };
        let map = shade_map(&grid, &params);
        // sin(45)·256 = 181.
        assert!(map.iter().all(|value| value & 0xff == 181));
        assert!(map.iter().all(|value| value & 0x100 == 0));
    }

    #[test]
    fn the_map_normal_uses_half_the_geometric_slope() {
        // The tangent is (2·dx, 0, gx) with gx the per-cell rise, so
        // the normal is (-gx/(2·dx), -gy/(2·dx), 1) — half the geometric
        // slope. A 45° east-rising plane (z = 30·col) therefore gives
        // n = (-0.5, 0, 1)/√1.25 and 256·n·sun = 80 at the default sun, where
        // a true-slope normal would put the sun exactly edge-on (0). The GUI
        // save `open5-ground-gui-r0.v4s` matches this map 99.6 % byte-exact.
        let (w, h) = (6usize, 6usize);
        let mut grid = Grid::new(w, h);
        for row in 0..h + 2 {
            for col in 0..w + 2 {
                grid.set(row, col, (30 * col) as i16);
            }
        }
        let params = ShadeParams {
            shadows: 0,
            lighting_roughness: 0,
            ..ShadeParams::default()
        };
        let map = shade_map(&grid, &params);
        let cols = grid.full_width();
        for row in 1..h - 1 {
            for col in 1..w - 1 {
                assert_eq!(
                    map[row * cols + col] & 0xff,
                    80,
                    "half-slope shade at {row},{col}"
                );
            }
        }
    }

    #[test]
    fn the_low_row_edge_divides_by_two_steps() {
        // The row difference always divides by 2·step, even where the lower
        // row clamps to 0: row 0 of a north-rising plane gets half the
        // one-sided rise (shade 165 with a north sun), while row 1 and below
        // use the central difference (148). The column edge has no such
        // halving: its one-sided rise is divided by step.
        let (w, h) = (6usize, 6usize);
        let mut grid = Grid::new(w, h);
        for row in 0..h + 2 {
            for col in 0..w + 2 {
                grid.set(row, col, (10 * row) as i16);
            }
        }
        let params = ShadeParams {
            shadows: 0,
            sun_azimuth: 0.0,
            lighting_roughness: 0,
            ..ShadeParams::default()
        };
        let map = shade_map(&grid, &params);
        let cols = grid.full_width();
        assert_eq!(map[3] & 0xff, 165, "one-sided low row, halved");
        assert_eq!(map[cols + 3] & 0xff, 148, "central difference from row 1");
    }

    #[test]
    fn guard_lines_copy_the_last_computed_line() {
        // Column W and row H are a copy of the last line, never zero — the
        // emitter's far corner reads them.
        let (w, h) = (6usize, 5usize);
        let mut grid = Grid::new(w, h);
        for row in 0..h + 2 {
            for col in 0..w + 2 {
                grid.set(row, col, ((row * 13 + col * 7) % 31) as i16);
            }
        }
        let params = ShadeParams {
            shadows: 0,
            lighting_roughness: 0,
            ..ShadeParams::default()
        };
        let map = shade_map(&grid, &params);
        let cols = grid.full_width();
        for row in 0..=h {
            assert_eq!(
                map[row * cols + w],
                map[row * cols + w - 1],
                "guard column at row {row}"
            );
        }
        for col in 0..=w {
            assert_eq!(
                map[h * cols + col],
                map[(h - 1) * cols + col],
                "guard row at column {col}"
            );
        }
        // VistaScape's extra buffer line repeats the guard.
        for row in 0..=h + 1 {
            assert_eq!(map[row * cols + w + 1], map[row * cols + w]);
        }
        for col in 0..cols {
            assert_eq!(map[(h + 1) * cols + col], map[h * cols + col]);
        }
        assert!(map[h * cols..(h + 1) * cols].iter().any(|&v| v != 0));
    }

    #[test]
    fn the_map_is_written_only_every_polygon_size_point() {
        // The sweep walks the working area in steps of `polygon_size`.
        let grid = Grid::new(8, 8);
        let params = ShadeParams {
            shadows: 0,
            polygon_size: 2,
            lighting_roughness: 0,
            ..ShadeParams::default()
        };
        let map = shade_map(&grid, &params);
        let cols = grid.full_width();
        assert_eq!(map[0], 181, "strided point is computed");
        assert_eq!(map[2 * cols + 4], 181);
        assert_eq!(map[cols + 1], 0, "off-stride point is untouched");
        assert_eq!(map[3 * cols + 5], 0);
        // The guard column is column W-1 (off-stride, so untouched here): the
        // original copies a line, it does not invent a value.
        assert_eq!(map[8], map[7]);
    }

    #[test]
    fn the_irregularity_noise_helper_is_deterministic() {
        // (((r1·r2) >> 6) + 0x20)·irregularity >> 6 with arithmetic shifts.
        // The first stream-0 pair from seed 0 is (92, −124):
        // 92·−124 = −11408, >>6 = −179, +32 = −147, ·100 = −14700,
        // >>6 = −230. The caller adds `>> 4` → −15.
        assert_eq!(irregularity_noise(92, -124, 100), -230);
        assert_eq!(irregularity_noise(92, -124, 100) >> 4, -15);
        assert_eq!(irregularity_noise(92, -124, 0), 0);
    }

    #[test]
    fn extreme_irregularity_neither_overflows_nor_escapes_the_clamp() {
        // `lighting_roughness` is an unclamped scene word: `i32::MAX` used to
        // overflow both the helper's multiply and the shade add (debug trap).
        for roughness in [i32::MIN, i32::MIN + 1, i32::MAX - 1, i32::MAX] {
            let _ = irregularity_noise(127, -127, roughness);
            let grid = Grid::new(4, 4);
            let params = ShadeParams {
                shadows: 0,
                lighting_roughness: roughness,
                ..ShadeParams::default()
            };
            let map = shade_map(&grid, &params);
            assert_eq!(map.len(), grid.full_width() * grid.full_height());
            assert!(map.iter().all(|&word| word & !0x100 <= 0xff));
        }
    }

    #[test]
    fn a_huge_cell_spacing_does_not_overflow_the_vertex_normal() {
        // `two_dx` is ftol(2·grid_dx): a ~1e12 m cell squares past i64.
        let grid = Grid::new(4, 4);
        for dx in [1e12, 1e300, f64::MAX] {
            let normal = vertex_normal(&grid, 1, 1, dx, dx, 1);
            assert!(normal.iter().all(|v| v.is_finite()), "dx {dx}");
        }
    }

    #[test]
    fn the_irregularity_noise_is_seeded_and_row_major() {
        // The builder reseeds stream 0 from random_seed, then draws
        // 3 per written point (first discarded), row-major. On flat ground
        // (shade 181) with seed 0 and irregularity 100 the first two rows are:
        //   row 0: −15, −4, +8, +9   -> 166, 177, 189, 190
        //   row 1: +8, +3, −19, −5  -> 189, 184, 162, 176
        // A column-major or off-by-one-draw order would not cross the row
        // boundary like this.
        let grid = Grid::new(4, 4);
        let params = ShadeParams {
            shadows: 0,
            random_seed: 0,
            lighting_roughness: 100,
            ..ShadeParams::default()
        };
        let map = shade_map(&grid, &params);
        let cols = grid.full_width();
        let row0: Vec<u16> = (0..4).map(|col| map[col] & 0xff).collect();
        let row1: Vec<u16> = (0..4).map(|col| map[cols + col] & 0xff).collect();
        assert_eq!(row0, [166, 177, 189, 190]);
        assert_eq!(row1, [189, 184, 162, 176]);

        // A different seed is a different stream: seed 7 gives +4, +18, +12,
        // −10 on the first row.
        let other = shade_map(
            &grid,
            &ShadeParams {
                random_seed: 7,
                ..params
            },
        );
        let seeded: Vec<u16> = (0..4).map(|col| other[col] & 0xff).collect();
        assert_eq!(seeded, [185, 199, 193, 171]);
    }

    #[test]
    fn the_irregularity_noise_advances_only_at_written_points() {
        // With polygon_size 2 the builder draws once per *written* point, so
        // the second written point (0,2) takes the second noise value, not
        // the (0,1) one, and (2,0) is the fifth pair (four written columns per
        // row). Flat ground, seed 0, irregularity 100: the first written row
        // is (0,0) −15, (0,2) −4, (0,4) +8, (0,6) +9, then (2,0) +8, (2,2) +3.
        let grid = Grid::new(8, 8);
        let params = ShadeParams {
            shadows: 0,
            polygon_size: 2,
            random_seed: 0,
            lighting_roughness: 100,
            ..ShadeParams::default()
        };
        let map = shade_map(&grid, &params);
        let cols = grid.full_width();
        assert_eq!(map[0] & 0xff, 166, "(0,0)");
        assert_eq!(map[2] & 0xff, 177, "(0,2)");
        assert_eq!(map[2 * cols] & 0xff, 189, "(2,0), the fifth written point");
        assert_eq!(map[2 * cols + 2] & 0xff, 184, "(2,2), the sixth");
        assert_eq!(map[1], 0, "(0,1) is off-stride and untouched");
    }

    #[test]
    fn irregularity_zero_draws_nothing() {
        // The noise call sits behind `lighting_roughness != 0`: with the knob
        // at 0 the stream is never touched, so the map is exactly the
        // noise-free one whatever the seed.
        let grid = Grid::new(4, 4);
        let base = ShadeParams {
            shadows: 0,
            lighting_roughness: 0,
            random_seed: 0,
            ..ShadeParams::default()
        };
        let a = shade_map(&grid, &base);
        let b = shade_map(
            &grid,
            &ShadeParams {
                random_seed: 12_345,
                ..base
            },
        );
        assert_eq!(a, b);
        assert!(a.iter().all(|value| value & 0xff == 181));
    }

    #[test]
    fn a_shadowed_point_stores_the_ambient_byte() {
        // clamp(ftol(25.6·n_z)). A flat point behind an east wall is
        // shadowed with n = (0,0,1) -> shade 25, and the flag is set.
        let (w, h) = (6usize, 6usize);
        let mut grid = Grid::new(w, h);
        grid.set(4, 4, 1000);
        let params = ShadeParams {
            sun_azimuth: -90.0,
            sun_declination: 45.0,
            shadows: 1,
            lighting_roughness: 0,
            ..ShadeParams::default()
        };
        let map = shade_map(&grid, &params);
        let cols = grid.full_width();
        let point = map[4 * cols];
        assert_eq!(point & 0x100, 0x100, "point is shadowed");
        assert_eq!(point & 0xff, 25, "ambient variant, not the sun shade");
        // A lit point keeps the sun shade (n·sun·256 = 181 on flat ground).
        let lit = map[2 * cols];
        assert_eq!(lit & 0x100, 0);
        assert_eq!(lit & 0xff, 181);
    }

    #[test]
    fn the_march_starts_half_a_z_step_above_the_vertex() {
        // z0 = h + step.z/2, so the first height test is 1.5 steps
        // up. Here the ray from (1,1) reaches column 3 at z = 75 m; the 65 m
        // ridge there is below it. Starting at h (z = 60 m at that column)
        // would have marked the point shadowed. The 2000 m peak off the ray
        // keeps the elevation ceiling out of the way.
        let (w, h) = (6usize, 6usize);
        let mut grid = Grid::new(w, h);
        grid.set(1, 3, 65);
        grid.set(0, 5, 2000);
        let sun = sun_vector(-90.0, 45.0);
        let map = shadow_map(&grid, sun, 45.0, 30.0, 30.0, 1);
        let cols = grid.full_width();
        assert!(!map[cols + 1], "grazing ridge must not shadow");
    }

    #[test]
    fn the_march_step_is_built_in_f32() {
        // az -90 / decl 45: the stored f32 sun has sx == sz == 0.70710677, so
        // the f32 sz/sx is exactly 1 and the fixed-point z step is 30·1024 =
        // 30720. In f64 sz/sx is one ulp below 1 and the step was 30719, which
        // drifted the ray one 1/1024 unit lower per step (C8: 197 of the 230
        // spurious flags).
        let sun = sun_vector(-90.0, 45.0);
        let (st, cell) = march_step(sun, 30.0, 30.0, 1);
        assert_eq!(st, [1024, 0, 30720]);
        assert_eq!(cell[2], 30.0);
        assert_eq!(cell[0], 1.0);
        // A scale of 2 doubles every component, rise included.
        let (st2, _) = march_step(sun, 30.0, 30.0, 2);
        assert_eq!(st2, [2048, 0, 61440]);
    }

    #[test]
    fn the_march_bounds_are_the_working_buffer_not_the_extra_guard_line() {
        // The bounds are the working W/H: x <= 6<<10 for a 6-wide grid. A
        // 1000 m spike in VistaScape's *extra*
        // buffer column (full_width-1 = 7) must therefore never be sampled;
        // under the old `x <= (full_width-1)<<10` the ray reached it (C8: 33
        // flags).
        let (w, h) = (6usize, 6usize);
        let mut grid = Grid::new(w, h);
        grid.set(2, w + 1, 1000);
        let sun = sun_vector(-90.0, 45.0);
        let map = shadow_map(&grid, sun, 45.0, 30.0, 30.0, 1);
        assert!(
            !map.iter().any(|&shadowed| shadowed),
            "the extra guard column is out of the march's bounds"
        );
    }

    #[test]
    fn the_shade_normal_and_dot_are_f32() {
        // A 4·row + 16·col plane has gx = 16, gy = 4 at the interior. Its n·sun
        // is *exactly* 0.5 in f64 (shade 128), but the renderer's f32 normal
        // chain lands a hair below 0.5, so the GUI saves store 127 (C8's
        // 19-point group). The 15/-15 plane is the mirror case: f64 gives
        // 127.99999999999999 (127) and the f32 chain gives 128.
        let make = |a: i16, b: i16| {
            let (w, h) = (6usize, 6usize);
            let mut grid = Grid::new(w, h);
            for row in 0..h + 2 {
                for col in 0..w + 2 {
                    grid.set(row, col, a * row as i16 + b * col as i16);
                }
            }
            let params = ShadeParams {
                shadows: 0,
                lighting_roughness: 0,
                ..ShadeParams::default()
            };
            let map = shade_map(&grid, &params);
            let cols = grid.full_width();
            map[3 * cols + 3] & 0xff
        };
        assert_eq!(make(4, 16), 127, "gx=16, gy=4");
        assert_eq!(make(-15, 15), 128, "gx=15, gy=-15");
    }
}
