//! Enhanced ecological tree placement (`ECOLOGICAL_TREES`).
//!
//! The Poisson-disk pass ([`super::poisson`]) gives every eligible cell of a
//! zone the same acceptance probability `p = density / 256`. The ecological
//! pass multiplies it by a per-cell **suitability** `s ∈ [0, 1]`:
//!
//! ```text
//! s = f_moisture · f_slope · f_aspect · f_altitude
//! ```
//!
//! - **Moisture** reads the topographic wetness index from the terrain
//!   analysis (`uTerrainAux` layer 0, channel G: `twi = b/8 − 2`, averaged over
//!   the cell's four corners). `m = smoothstep(4, 10, twi)` and
//!   `f_moisture = 1 − w·(1 − m)` with `w` the moisture weight: ridges and
//!   steep convex ground (low wetness) thin out, hollows and valley floors keep
//!   their trees. Without analysis layers the term is 1.
//! - **Slope**: `tan β` from the cell's corner gradient;
//!   `f_slope = 1 − smoothstep(½·tan β_max, tan β_max, tan β)`. 90° turns the
//!   term off. The classic eligibility rule (corner span below one cell width)
//!   still applies on top.
//! - **Aspect**: the cell's northness `c ∈ [−1, 1]` (+1 = the ground falls
//!   toward +y, the scene's north), faded in over the first 15° of slope so
//!   flat ground has no aspect. `f_aspect = 1 − max(0, −b·c)`: a positive bias
//!   `b` favours north-facing (shaded, moister in the northern hemisphere)
//!   slopes by thinning the south-facing ones, a negative bias the reverse.
//! - **Altitude band**: the forest band is the height range of the eligible
//!   (under-tree) cells; the top 30 % of it thins toward the tree line,
//!   `f_altitude = 1 − 0.8·smoothstep(0.7, 1, t)` with `t` the cell's relative
//!   height in the band. This term has no parameter.
//!
//! ## Determinism
//!
//! Only `+ − × ÷`, `sqrt` and comparisons on `f64`, all correctly rounded in
//! IEEE 754, so the native and the wasm builds agree bit for bit. The maximum
//! slope's tangent comes from [`tan_deg`], a fixed series rather than the
//! platform `tan`.
//!
//! The suitability feeds the Poisson pass unchanged otherwise: a suitability of
//! exactly 1 everywhere reproduces the Poisson result byte for byte (the
//! equivalence test in `poisson.rs`).

use super::*;

/// Topographic wetness index where the moisture term starts to rise.
pub const TWI_DRY: f64 = 4.0;
/// Topographic wetness index where the moisture term reaches 1.
pub const TWI_WET: f64 = 10.0;
/// Slope (tan β) over which the aspect term fades in: tan 15°.
const ASPECT_FADE_TAN: f64 = 0.267_949_192_431_122_7;
/// Where the tree-line thinning starts in the forest band, and its strength.
const BAND_START: f64 = 0.7;
const BAND_STRENGTH: f64 = 0.8;

/// The `tree_ecology` setting `[moisture weight, max slope°, aspect bias]`,
/// sanitised: weight in 0..=1, slope in 1..=90, bias in −1..=1; non-finite
/// values fall back to the defaults.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct EcologyParams {
    pub moisture_weight: f64,
    pub max_slope_deg: f64,
    pub aspect_bias: f64,
}

/// The setting's defaults (`tree_ecology` in `gen-schema.ts`).
pub const DEFAULT_ECOLOGY: [f64; 3] = [0.6, 40.0, 0.2];

impl EcologyParams {
    pub fn from_setting(values: &[f64; 3]) -> Self {
        let pick = |value: f64, default: f64, min: f64, max: f64| {
            if value.is_finite() {
                value.clamp(min, max)
            } else {
                default
            }
        };
        Self {
            moisture_weight: pick(values[0], DEFAULT_ECOLOGY[0], 0.0, 1.0),
            max_slope_deg: pick(values[1], DEFAULT_ECOLOGY[1], 1.0, 90.0),
            aspect_bias: pick(values[2], DEFAULT_ECOLOGY[2], -1.0, 1.0),
        }
    }
}

#[inline]
fn smoothstep(edge0: f64, edge1: f64, x: f64) -> f64 {
    let t = ((x - edge0) / (edge1 - edge0)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

/// `tan` of an angle in degrees (0..90) from fixed Taylor series of sin and
/// cos: the same bits on every target. Accurate to ~1e-15 over 0..=89°.
pub fn tan_deg(degrees: f64) -> f64 {
    let x = degrees.clamp(0.0, 89.999) * (std::f64::consts::PI / 180.0);
    // Reduce to [0, π/4] via tan(x) = 1/tan(π/2 − x).
    let quarter = std::f64::consts::FRAC_PI_4;
    let (y, invert) = if x > quarter {
        (std::f64::consts::FRAC_PI_2 - x, true)
    } else {
        (x, false)
    };
    let y2 = y * y;
    let mut sin = 0.0;
    let mut cos = 0.0;
    let mut term_s = y;
    let mut term_c = 1.0;
    for n in 0..12 {
        sin += term_s;
        cos += term_c;
        let k = (2 * n + 2) as f64;
        term_s *= -y2 / (k * (k + 1.0));
        term_c *= -y2 / ((k - 1.0) * k);
    }
    if invert {
        cos / sin
    } else {
        sin / cos
    }
}

/// The per-cell suitability, `rows × cols` ([`placement_shape`]) in `0..=1`.
///
/// `grid` is the scaled grid placement reads; `color_map` the pre-cliff zone
/// map (only under-tree cells define the forest band); `wetness` one byte per
/// grid buffer sample (`uTerrainAux` 0.G) or `None` (moisture term 1).
pub fn suitability(
    grid: &Grid,
    color_map: &[u8],
    params: &TreeParams,
    wetness: Option<&[u8]>,
) -> Vec<f64> {
    let (rows, cols) = placement_shape(grid);
    let mut out = vec![1.0f64; rows * cols];
    if rows == 0 || cols == 0 {
        return out;
    }
    let ecology = EcologyParams::from_setting(&params.tree_ecology);
    let stride = grid.full_width();
    let wetness = wetness.filter(|bytes| bytes.len() == grid.data().len());
    let dx = sane(params.grid_dx);
    let dy = sane(params.grid_dy);
    let tan_max = if ecology.max_slope_deg >= 90.0 {
        f64::INFINITY
    } else {
        tan_deg(ecology.max_slope_deg)
    };
    let in_forest = |row: usize, col: usize| {
        let slot = color_map.get(row * stride + col).copied().unwrap_or(0);
        (UNDER_BASE..=UNDER_BASE + 3).contains(&slot)
    };
    let corners = |row: usize, col: usize| {
        [
            grid.get(row, col) as f64,
            grid.get(row, col + 1) as f64,
            grid.get(row + 1, col) as f64,
            grid.get(row + 1, col + 1) as f64,
        ]
    };

    // The forest band: the height range of the under-tree cells.
    let mut low = f64::INFINITY;
    let mut high = f64::NEG_INFINITY;
    for row in 0..grid.height() {
        for col in 0..grid.width() {
            if !in_forest(row, col) {
                continue;
            }
            let [h00, h10, h01, h11] = corners(row, col);
            let mean = (h00 + h10 + h01 + h11) * 0.25;
            low = low.min(mean);
            high = high.max(mean);
        }
    }
    let band = high - low;

    for row in 0..grid.height() {
        for col in 0..grid.width() {
            let [h00, h10, h01, h11] = corners(row, col);
            // Central differences across the cell; +y (row) is north.
            let gx = ((h10 + h11) - (h00 + h01)) / (2.0 * dx);
            let gy = ((h01 + h11) - (h00 + h10)) / (2.0 * dy);
            let tan_slope = (gx * gx + gy * gy).sqrt();

            let mut s = 1.0;
            if tan_max.is_finite() {
                s *= 1.0 - smoothstep(0.5 * tan_max, tan_max, tan_slope);
            }
            if ecology.aspect_bias != 0.0 && tan_slope > 0.0 {
                // Downhill toward +y (north-facing) when gy < 0.
                let northness = -gy / tan_slope * (tan_slope / ASPECT_FADE_TAN).min(1.0);
                s *= (1.0 - (-ecology.aspect_bias * northness).max(0.0)).clamp(0.0, 1.0);
            }
            if band > 0.0 {
                let mean = (h00 + h10 + h01 + h11) * 0.25;
                let t = (mean - low) / band;
                s *= 1.0 - BAND_STRENGTH * smoothstep(BAND_START, 1.0, t);
            }
            if let Some(bytes) = wetness {
                if ecology.moisture_weight > 0.0 {
                    let sum = bytes[row * stride + col] as f64
                        + bytes[row * stride + col + 1] as f64
                        + bytes[(row + 1) * stride + col] as f64
                        + bytes[(row + 1) * stride + col + 1] as f64;
                    let twi = sum * 0.25 / 8.0 - 2.0;
                    let m = smoothstep(TWI_DRY, TWI_WET, twi);
                    s *= 1.0 - ecology.moisture_weight * (1.0 - m);
                }
            }
            out[row * cols + col] = s.clamp(0.0, 1.0);
        }
    }
    out
}

#[inline]
fn sane(value: f64) -> f64 {
    if value.is_finite() && value > 0.0 {
        value.clamp(1e-3, 1e6)
    } else {
        1.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tan_deg_matches_the_platform_tangent() {
        for degrees in [0.0f64, 1.0, 15.0, 30.0, 40.0, 45.0, 60.0, 75.0, 89.0] {
            let expected = degrees.to_radians().tan();
            let got = tan_deg(degrees);
            assert!(
                (got - expected).abs() <= 1e-12 * expected.max(1.0),
                "{degrees}: {got} vs {expected}"
            );
        }
    }

    #[test]
    fn the_setting_is_sanitised() {
        let p = EcologyParams::from_setting(&[f64::NAN, 200.0, -5.0]);
        assert_eq!(p.moisture_weight, DEFAULT_ECOLOGY[0]);
        assert_eq!(p.max_slope_deg, 90.0);
        assert_eq!(p.aspect_bias, -1.0);
    }

    fn params(ecology: [f64; 3]) -> TreeParams {
        TreeParams {
            trees: 1,
            tree_ecology: ecology,
            ..TreeParams::default()
        }
    }

    #[test]
    fn flat_ground_without_wetness_is_fully_suitable() {
        let grid = Grid::new(10, 8);
        let color = vec![UNDER_BASE; 12 * 10];
        let s = suitability(&grid, &color, &params([0.6, 40.0, 0.5]), None);
        assert!(s.iter().all(|v| *v == 1.0));
    }

    #[test]
    fn steep_south_facing_dry_ground_is_less_suitable() {
        // A ramp rising toward +y (north): its ground falls toward the south.
        let mut grid = Grid::new(10, 10);
        for row in 0..12 {
            for col in 0..12 {
                grid.set(row, col, (row as i16) * 12);
            }
        }
        let color = vec![UNDER_BASE; 12 * 12];
        let neutral = suitability(&grid, &color, &params([0.0, 90.0, 0.0]), None);
        let biased = suitability(&grid, &color, &params([0.0, 90.0, 1.0]), None);
        let steep = suitability(&grid, &color, &params([0.0, 20.0, 0.0]), None);
        let cols = 11;
        let mid = 3 * cols + 5;
        assert!(biased[mid] < neutral[mid]);
        assert!(steep[mid] < neutral[mid]);
        let dry = vec![0u8; grid.data().len()];
        let wet = vec![160u8; grid.data().len()];
        let sd = suitability(&grid, &color, &params([1.0, 90.0, 0.0]), Some(&dry));
        let sw = suitability(&grid, &color, &params([1.0, 90.0, 0.0]), Some(&wet));
        assert_eq!(sd[mid], 0.0);
        assert!(sw[mid] > 0.0);
    }
}
