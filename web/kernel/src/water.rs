//! Water: the sea-level grid edit, the water slot picker and the wave height
//! field (docs/architecture.md, D2 notes).
//!
//! Three pieces of the renderer live here, all integer/float-exact:
//!
//!  - the working area's minimum (ignoring 0 and -0x8000), maximum and the
//!    first strict maximum's grid position (wave source #4);
//!  - the sea-level edit: flatten below the level, mark the shore (slot 0x32)
//!    and the water (slots 0x33–0x37, depth-graded with one RNG draw), shift
//!    the buffer down, force the beach to height 1;
//!  - the wave height at a world position: three sine terms from three sources
//!    10 000 km away plus one weaker term from the map's peak, with the
//!    distance truncated to float32 (a staircase at that range).
//!
//! VistaScape keeps the sea level **non-destructive**: this
//! module produces the derived grid the renderer and the colour map see, and
//! the raw grid stays in the document. The wave field is precomputed per grid
//! sample because the float32 truncation of `d ≈ 1e7` cannot be reproduced in
//! GLSL (float32 there has a 1.0 spacing at that magnitude *and* loses the
//! squares' precision, so the ring phase would be wrong).

use crate::coloring::rng_draw;
use crate::generation::rng::preview_state;
use crate::grid::Grid;

/// Shore/beach slot (`0x32`): not displaced by waves.
pub const BEACH_SLOT: u8 = 0x32;
/// First water slot (`0x33`, water1).
pub const WATER_FIRST: u8 = 0x33;
/// Last water slot (`0x37`, water5).
pub const WATER_LAST: u8 = 0x37;

/// The three distant sources' bearings relative to `wave_source` (degrees).
pub const SOURCE_OFFSETS: [f64; 3] = [90.0, 91.0, 87.0];
/// Ring divisors: one per distant source, plus the peak term's.
pub const DIVISORS: [f64; 4] = [23.0, 19.0, 13.0, 51.0];
/// The peak term's weight.
pub const PEAK_RING_COEFF: f64 = 0.14;
/// Distance of the three distant sources from the origin (magnitude 1e7 m).
pub const DISTANT_SOURCE_R: f64 = 1e7;
/// Degrees → radians divisor.
pub const DEG_TO_RAD: f64 = 57.295_779_513_082_32;

/// The result of the interleaved working-area scan.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MinMaxPeak {
    /// Smallest sample that is neither 0 nor -0x8000.
    pub min: i32,
    /// Largest sample.
    pub max: i32,
    /// Column of the first strict maximum in row-major order.
    pub peak_col: usize,
    /// Row of the first strict maximum.
    pub peak_row: usize,
}

/// Min (ignoring 0 and -0x8000), max and the peak position over the
/// working area `0..=w x 0..=h`.
pub fn min_max_peak(grid: &Grid) -> MinMaxPeak {
    let mut min = 0x7fff;
    let mut max = -0x7fff;
    let mut peak_col = 0usize;
    let mut peak_row = 0usize;
    for row in 0..=grid.height() {
        for col in 0..=grid.width() {
            let value = grid.get(row, col) as i32;
            if value < min && value != 0 && value > -0x8000 {
                min = value;
            }
            if max < value {
                max = value;
                peak_col = col;
                peak_row = row;
            }
        }
    }
    if max < min {
        min = max;
    }
    MinMaxPeak {
        min,
        max,
        peak_col,
        peak_row,
    }
}

/// Map a value to a water slot. `v < 11` draws one RNG step and
/// bumps to water2 when the draw is `<= -0x60` (33 of the 256 byte values,
/// 12.9 %); 11..25 → water3, 26..45 → water4, 46+ → water5.
///
/// The sea creation calls this with a depth-derived value (always < 17); the
/// renderer calls it with the leaf triangle's tilt in degrees, which is what
/// makes the water colour slope-graded (water1 flat … water5 waterfalls).
///
/// **The draw is not a stable per-sample hash.** It advances the *global*
/// render state, which the terrain code re-seeds from geometry all the time:
/// the midpoint zone dither and the split kick both reseed the stream from an
/// edge seed — state := seed, then one draw — and a grid-corner record calls
/// it with the corner hash. The leaf emitter draws once for each of its two
/// triangles, so a flat triangle's slot is the first draw after the last
/// subdivision re-seed — a hash of the last edge, not of the cell, and still
/// uniform, hence 33/256. The documented water2 *area* fraction is 13.3 %
/// (VistaScape's own recolour renders give 13.2 %), which this rate reproduces
/// (measuring the recolour *influence* area instead roughly doubles it,
/// because of the renderer's 2×2 supersampling).
pub fn water_slot(v: i32, state: &mut u32) -> u8 {
    match v {
        // The depth compare is inclusive at -0x60.
        ..0xb => {
            if rng_draw(state) <= -0x60 {
                0x34
            } else {
                0x33
            }
        }
        0xb..0x1a => 0x35,
        0x1a..0x2e => 0x36,
        _ => 0x37,
    }
}

/// The sea-level edit's result: the shifted heights and the water/beach slots
/// (`0` where the cell is land and the colouring pipeline decides).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SeaLevel {
    /// `(h+2)*(w+2)` int16 samples, shifted down by the sea level.
    pub heights: Vec<i16>,
    /// One slot byte per buffer sample; 0 = land.
    pub slots: Vec<u8>,
}

/// Apply `sea` to the grid.
///
/// `seed` is the scene's `random_seed`. The edit never reseeds stream 0; the
/// state it finds is the shaded Preview's redraw state,
/// `LCG^50700(random_seed)` (`LCG^25350` below 64 samples) — docs/architecture.md open
/// question 4, open-questions-static §9/§10.
pub fn apply_sea_level(grid: &Grid, sea: i32, seed: u32) -> SeaLevel {
    let rows = grid.full_height();
    let cols = grid.full_width();
    // The snapshot is the whole buffer, border included.
    let snap = grid.data();
    let min_elev = min_max_peak(grid).min;

    // Flatten below-sea terrain up to the sea level (strict `<`).
    let mut heights: Vec<i16> = snap
        .iter()
        .map(|&h| if (h as i32) < sea { sea as i16 } else { h })
        .collect();

    // The depth step; C integer division truncates toward zero. All of the
    // edit's int arithmetic is 32-bit in the renderer, so an extreme `sea`
    // wraps (explicitly, so debug and release agree).
    let mut step = sea.wrapping_sub(min_elev) / 6;
    if step == 0 {
        step = 1;
    }

    let mut slots = vec![0u8; rows * cols];
    let mut state = preview_state(seed as i32, grid.width(), grid.height());
    for row in 0..rows.saturating_sub(1) {
        let up = if row >= 1 { row - 1 } else { row };
        let down = if row < rows - 1 { row + 1 } else { row };
        for col in 0..cols.saturating_sub(1) {
            let left = if col >= 1 { col - 1 } else { col };
            let right = if col < cols - 1 { col + 1 } else { col };
            let orig = snap[row * cols + col] as i32;
            if orig > sea {
                continue;
            }
            let shore = snap[up * cols + col] as i32 > sea
                || snap[down * cols + col] as i32 > sea
                || snap[row * cols + left] as i32 > sea
                || snap[row * cols + right] as i32 > sea;
            if shore {
                slots[row * cols + col] = BEACH_SLOT;
                continue;
            }
            let depth = sea.wrapping_sub(orig);
            let v = if depth < step {
                let base = step.wrapping_sub(depth).wrapping_mul(16).wrapping_div(step);
                base.wrapping_sub(rng_draw(&mut state) & 0xf)
            } else {
                0
            };
            slots[row * cols + col] = water_slot(v, &mut state);
        }
    }

    for height in heights.iter_mut() {
        *height = (*height as i32).wrapping_sub(sea) as i16;
    }
    if min_elev <= sea {
        for row in 0..rows.saturating_sub(1) {
            for col in 0..cols.saturating_sub(1) {
                if slots[row * cols + col] == BEACH_SLOT {
                    heights[row * cols + col] = 1;
                }
            }
        }
    }

    SeaLevel { heights, slots }
}

/// The wave parameters (docs/parameters.md §Water).
#[derive(Clone, Debug, PartialEq, serde::Deserialize)]
#[serde(default)]
pub struct WaveParams {
    pub length: f64,
    pub speed: f64,
    pub amplitude: f64,
    /// Phase in percent of a cycle (`wave_phase`).
    pub phase: f64,
    pub source: f64,
    /// Grid position of wave source #4; `None` uses the grid's peak.
    pub peak_col: Option<usize>,
    pub peak_row: Option<usize>,
    pub cell_x: f64,
    pub cell_y: f64,
    /// Enhanced mode: skip the float32 truncation (a smooth wave field).
    pub smooth: bool,
    /// The three distant sources still sit at the origin: the renderer only
    /// computes them in the wave setters, which a Vista-format load does not
    /// run (`render/wave.ts` `waveSourcesAtOrigin`).
    pub sources_at_origin: bool,
}

impl Default for WaveParams {
    fn default() -> Self {
        Self {
            length: 10.0,
            speed: 25.0,
            amplitude: 10.0,
            phase: 0.0,
            source: 45.0,
            peak_col: None,
            peak_row: None,
            cell_x: 30.0,
            cell_y: 30.0,
            smooth: false,
            sources_at_origin: false,
        }
    }
}

/// The derived constants the wave setters build.
#[derive(Clone, Debug, PartialEq)]
pub struct WaveConstants {
    /// `80 / length`.
    pub k_l: f32,
    /// `2*pi / speed` per frame.
    pub d_phi: f32,
    /// `amplitude / 10`.
    pub amp: f32,
    /// The current phase in radians (a float32 held as f64).
    pub phi: f64,
    /// The three distant sources' float32 positions.
    pub sources: [(f32, f32); 3],
    /// The peak source's world position.
    pub peak: (f64, f64),
    /// Enhanced mode: no float32 truncation.
    pub smooth: bool,
}

fn fround(value: f64) -> f32 {
    value as f32
}

/// Build the derived constants. `L = 0` maps to 1 and `S = 0` to 1 (the GUI's
/// mapping; the script path does not guard, so a 0 length would divide by zero
/// in the renderer — VistaScape clamps both).
pub fn wave_constants(params: &WaveParams, peak: (usize, usize)) -> WaveConstants {
    let length = if params.length == 0.0 {
        1.0
    } else {
        params.length
    };
    let speed = if params.speed == 0.0 {
        1.0
    } else {
        params.speed
    };
    let mut sources = [(0.0f32, 0.0f32); 3];
    for (index, offset) in SOURCE_OFFSETS.iter().enumerate() {
        if params.sources_at_origin {
            continue;
        }
        let theta = (params.source + offset) / DEG_TO_RAD;
        sources[index] = (
            fround(theta.cos() * -DISTANT_SOURCE_R),
            fround(theta.sin() * DISTANT_SOURCE_R),
        );
    }
    WaveConstants {
        k_l: fround(80.0 / length),
        d_phi: fround(2.0 * std::f64::consts::PI / speed),
        amp: fround(params.amplitude / 10.0),
        // The phase is stored as float32 outside smooth mode.
        phi: if params.smooth {
            params.phase * 2.0 * std::f64::consts::PI / 100.0
        } else {
            fround(params.phase * 2.0 * std::f64::consts::PI / 100.0) as f64
        },
        sources,
        // `(int)col * (float)cellX`, formed exactly.
        peak: (
            peak.0 as f64 * fround(params.cell_x) as f64,
            peak.1 as f64 * fround(params.cell_y) as f64,
        ),
        smooth: params.smooth,
    }
}

/// One ring term's sine, matching the expected rounding:
/// the per-axis offsets to the source are stored as float32 (at 1e7 m that
/// rounds each to 0.5–1 m — the staircase), the distance stays double, and the
/// phase `d·kL/D` is stored as float32 for terms 2–4 (`round_phase`) while the
/// first term keeps the unrounded value. `x`, `y` are float32 already.
fn ring(ox: f64, oy: f64, constants: &WaveConstants, divisor: f64, round_phase: bool) -> f64 {
    let (a, b) = if constants.smooth {
        (ox, oy)
    } else {
        (fround(ox) as f64, fround(oy) as f64)
    };
    let mut phase = (a * a + b * b).sqrt() * constants.k_l as f64 / divisor;
    if round_phase && !constants.smooth {
        phase = fround(phase) as f64;
    }
    (phase + constants.phi).sin()
}

/// Store as float32 unless the Enhanced (smooth) mode is on.
fn store(value: f64, constants: &WaveConstants) -> f64 {
    if constants.smooth {
        value
    } else {
        fround(value) as f64
    }
}

/// The wave height at world position `(x, y)`. The running sum is
/// stored as float32 after every term.
pub fn wave_at(x: f64, y: f64, constants: &WaveConstants) -> f64 {
    let x = store(x, constants);
    let y = store(y, constants);
    let s = &constants.sources;
    let mut sum = store(
        ring(
            s[0].0 as f64 - x,
            s[0].1 as f64 - y,
            constants,
            DIVISORS[0],
            false,
        ),
        constants,
    );
    for index in 1..3 {
        let term = ring(
            s[index].0 as f64 - x,
            s[index].1 as f64 - y,
            constants,
            DIVISORS[index],
            true,
        );
        sum = store(term + sum, constants);
    }
    let peak = ring(
        constants.peak.0 - x,
        constants.peak.1 - y,
        constants,
        DIVISORS[3],
        true,
    );
    sum = store(peak * PEAK_RING_COEFF + sum, constants);
    sum * constants.amp as f64 / constants.k_l as f64
}

/// Advance the phase by one frame and return the new percent.
pub fn advance_phase(constants: &mut WaveConstants) -> f64 {
    constants.phi = store(constants.phi + constants.d_phi as f64, constants);
    constants.phi * 100.0 / (2.0 * std::f64::consts::PI)
}

/// The wave height at every buffer sample, row-major `(h+2)*(w+2)`.
///
/// The mesh's vertices sit exactly on grid samples, so one value per sample is
/// the whole displacement field (the renderer evaluates the same pure function
/// at its subdivided corners).
pub fn wave_heights(grid: &Grid, constants: &WaveConstants, cell_x: f64, cell_y: f64) -> Vec<f32> {
    let rows = grid.full_height();
    let cols = grid.full_width();
    let mut out = Vec::with_capacity(rows * cols);
    for row in 0..rows {
        for col in 0..cols {
            out.push(wave_at(col as f64 * cell_x, row as f64 * cell_y, constants) as f32);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn grid(values: &[i16], w: usize, h: usize) -> Grid {
        let mut data = vec![0i16; (w + 2) * (h + 2)];
        let cols = w + 2;
        for row in 0..h {
            for col in 0..w {
                data[row * cols + col] = values[row * w + col];
            }
        }
        Grid::from_data(w, h, data).expect("grid")
    }

    #[test]
    fn an_extreme_sea_level_wraps_instead_of_trapping() {
        // `sea - min_elev`, the depth terms and the height shift are 32-bit
        // in the renderer; i32::MIN/MAX used to overflow in debug.
        let g = grid(&[10, 20, 30, 40, 50, 60, 70, 80, 90], 3, 3);
        let high = apply_sea_level(&g, i32::MAX, 1);
        // Everything is below the sea: flattened to `sea as i16` (-1), then
        // shifted by -sea with a 32-bit wrap: -1 - i32::MAX = i32::MIN → 0.
        assert!(high.heights.iter().all(|&h| h == 0));
        assert!(high.slots.iter().any(|&s| s != 0));
        let low = apply_sea_level(&g, i32::MIN, 1);
        assert!(low.slots.iter().all(|&s| s == 0));
        assert_eq!(low.heights[0], (10i32.wrapping_sub(i32::MIN)) as i16);
        // `step == -1` with a numerator of i32::MIN: no `/` overflow panic.
        apply_sea_level(&g, i32::MIN + 9, 1);
    }

    #[test]
    fn water_slot_thresholds() {
        let mut state = 0u32;
        // 11..25 → water3, 26..45 → water4, 46+ → water5.
        assert_eq!(water_slot(11, &mut state), 0x35);
        assert_eq!(water_slot(25, &mut state), 0x35);
        assert_eq!(water_slot(26, &mut state), 0x36);
        assert_eq!(water_slot(45, &mut state), 0x36);
        assert_eq!(water_slot(46, &mut state), 0x37);
        assert_eq!(water_slot(90, &mut state), 0x37);
    }

    #[test]
    fn water_slot_below_eleven_draws_once() {
        // The draw is `(state >> 16 & 0xff) - 0x80`; only values below -0x5f
        // reach water2, so a long run must produce both slots and advance the
        // state once per call.
        let mut state = 0u32;
        let mut counts = [0usize; 2];
        for _ in 0..1000 {
            let before = state;
            let slot = water_slot(0, &mut state);
            assert_eq!(state, crate::coloring::lcg(before));
            counts[usize::from(slot == 0x34)] += 1;
        }
        assert_eq!(counts[0] + counts[1], 1000);
        assert!(
            counts[1] > 80 && counts[1] < 170,
            "water2 count {}",
            counts[1]
        );
    }

    #[test]
    fn water_slot_policy_is_33_of_256() {
        // The depth compare is inclusive at -0x60, so water2 is the draw
        // `<= -0x60`, i.e. the 33 byte values 0..=32.
        // Sample the policy through the real function: every draw value the
        // LCG reaches must map to water2 exactly when it is `<= -0x60`.
        let mut seen = [None::<u8>; 256];
        let mut state = 0u32;
        for _ in 0..(1 << 20) {
            let before = state;
            let slot = water_slot(0, &mut state);
            assert_eq!(state, crate::coloring::lcg(before));
            let draw = (((state >> 16) & 0xff) as i32) - 0x80;
            let index = (draw + 0x80) as usize;
            assert!(index < 256);
            seen[index] = Some(slot);
        }
        let mut water2 = 0usize;
        for (index, slot) in seen.iter().enumerate() {
            let slot = slot.expect("all 256 draws occur");
            let draw = index as i32 - 0x80;
            if draw <= -0x60 {
                assert_eq!(slot, 0x34, "draw {draw}");
                water2 += 1;
            } else {
                assert_eq!(slot, 0x33, "draw {draw}");
            }
        }
        assert_eq!(water2, 33);
    }

    #[test]
    fn water_slot_bump_count_and_sequence_are_pinned() {
        // 65 536 consecutive draws from state 0: the LCG's high byte gives
        // 8510 water2 slots (13.0 %, 0.7σ of 33/256). Pinning the exact count
        // fixes both the LCG constants and the threshold.
        let mut state = 0u32;
        let mut water2 = 0usize;
        for _ in 0..65_536 {
            if water_slot(0, &mut state) == 0x34 {
                water2 += 1;
            }
        }
        assert_eq!(water2, 8510);

        // The render driver seeds the stream with 0x143542 at the start of a
        // frame; the first twelve slots from that state are the
        // documented prefix (draws 96,115,36,52,119,24,-128,-105,…).
        let mut state = 0x143542u32;
        let slots: Vec<u8> = (0..12).map(|_| water_slot(0, &mut state)).collect();
        assert_eq!(
            slots,
            vec![0x33, 0x33, 0x33, 0x33, 0x33, 0x33, 0x34, 0x34, 0x33, 0x33, 0x33, 0x33]
        );
    }

    #[test]
    fn min_max_ignores_zero_and_the_sentinel() {
        let g = grid(&[0, 5, -32768, 9, 0, 0], 3, 2);
        let scan = min_max_peak(&g);
        assert_eq!(scan.min, 5);
        assert_eq!(scan.max, 9);
        assert_eq!((scan.peak_col, scan.peak_row), (0, 1));
    }

    #[test]
    fn sea_level_flattens_and_marks_the_shore() {
        // A 5x5 plateau at 10 with a 3x3 basin at 2, sea at 5: the basin's
        // centre is water, its ring is beach, the plateau keeps its offset.
        // (The basin floor is non-zero: `min_max_peak` ignores zero samples
        // when it takes the minimum, and the beach fix is gated on
        // `min <= sea`.)
        let mut values = vec![10i16; 25];
        for row in 1..4 {
            for col in 1..4 {
                values[row * 5 + col] = 2;
            }
        }
        let g = grid(&values, 5, 5);
        let result = apply_sea_level(&g, 5, 0);
        let cols = 7;
        // Water is at z = 0, beach at 1, land at h - sea.
        // Water1 or water2: `v < 11` draws one RNG step and may bump the slot.
        assert!(
            (WATER_FIRST..=0x34).contains(&result.slots[2 * cols + 2]),
            "basin centre is water, got {:#x}",
            result.slots[2 * cols + 2]
        );
        assert_eq!(result.heights[2 * cols + 2], 0);
        assert_eq!(result.slots[cols + 1], BEACH_SLOT, "basin ring is beach");
        assert_eq!(result.heights[cols + 1], 1, "beach forced to height 1");
        assert_eq!(result.slots[0], 0, "plateau untouched");
        assert_eq!(result.heights[0], 5);
    }

    #[test]
    fn sea_slots_land_on_the_buffer_corner_index() {
        // w = h = 5 (buffer 7x7): a 3x3 basin at rows 2..=4, cols 1..=3. The
        // slot of a cell is written at `row * (w+2) + col` — the same corner
        // index the renderer's `gridCorner` reads and the wave gate tests
        // (`detailMesh.ts`), so a per-cell or per-corner stride mix-up in the
        // sea edit would show up here (`docs/architecture.md` rule 11).
        let mut values = vec![10i16; 25];
        for row in 2..=4 {
            for col in 1..=3 {
                values[row * 5 + col] = 2;
            }
        }
        let g = grid(&values, 5, 5);
        let result = apply_sea_level(&g, 5, 0);
        let stride = g.full_width();
        assert_eq!(stride, 7);
        assert_eq!(result.slots.len(), stride * g.full_height());
        // The centre of the basin has no above-sea neighbour: water. The cells
        // touching the plateau are beach; the plateau itself is land.
        assert!(
            (WATER_FIRST..=WATER_LAST).contains(&result.slots[3 * stride + 2]),
            "basin centre should be water, got {:#x}",
            result.slots[3 * stride + 2]
        );
        for (row, col) in [(2, 1), (2, 2), (2, 3), (3, 1), (3, 3), (4, 1), (4, 3)] {
            assert_eq!(
                result.slots[row * stride + col],
                BEACH_SLOT,
                "beach at ({col},{row})"
            );
        }
        assert_eq!(result.slots[0], 0, "plateau corner is land");
        assert_eq!(result.slots[4 * stride], 0, "plateau is land");
    }

    #[test]
    fn wave_heights_sample_the_world_corner_and_ring_about_the_origin() {
        // One height per buffer sample at `(col*cell_x, row*cell_y)`: the
        // coordinate convention both the coarse mesh and the detail mesh use
        // (`docs/architecture.md` rule 3).
        let params = WaveParams {
            cell_x: 30.0,
            cell_y: 30.0,
            sources_at_origin: true,
            ..WaveParams::default()
        };
        let constants = wave_constants(&params, (0, 0));
        let grid = grid(&[10, 20, 30, 40], 2, 2);
        let heights = wave_heights(&grid, &constants, 30.0, 30.0);
        let stride = grid.full_width();
        assert_eq!(heights.len(), stride * grid.full_height());
        for row in 0..grid.full_height() {
            for col in 0..stride {
                let expected = wave_at(col as f64 * 30.0, row as f64 * 30.0, &constants) as f32;
                assert_eq!(
                    heights[row * stride + col],
                    expected,
                    "corner ({col},{row})"
                );
            }
        }
        // With the three distant sources at the origin (a Vista-format load)
        // the wave is a function of the distance from world (0,0) — a ring —
        // not of the bearing: mirrored and transposed points agree exactly.
        let a = wave_at(30.0, 40.0, &constants);
        assert_eq!(wave_at(-30.0, 40.0, &constants), a);
        assert_eq!(wave_at(40.0, 30.0, &constants), a);
        assert_eq!(wave_at(-40.0, -30.0, &constants), a);
        assert_ne!(wave_at(3000.0, 4000.0, &constants), a);
    }

    #[test]
    fn wave_is_periodic_in_the_phase() {
        let params = WaveParams::default();
        let constants = wave_constants(&params, (10, 10));
        let a = wave_at(3000.0, 3000.0, &constants);
        let mut shifted = constants.clone();
        shifted.phi += 2.0 * std::f64::consts::PI;
        let b = wave_at(3000.0, 3000.0, &shifted);
        assert!((a - b).abs() < 1e-9, "{a} vs {b}");
    }

    #[test]
    fn wave_amplitude_scales_linearly() {
        let base = wave_constants(&WaveParams::default(), (10, 10));
        let double = wave_constants(
            &WaveParams {
                amplitude: 20.0,
                ..WaveParams::default()
            },
            (10, 10),
        );
        let a = wave_at(1234.0, 4321.0, &base);
        let b = wave_at(1234.0, 4321.0, &double);
        assert!((2.0 * a - b).abs() < 1e-9, "{a} vs {b}");
    }

    #[test]
    fn phase_advance_is_one_frame() {
        let mut constants = wave_constants(&WaveParams::default(), (0, 0));
        assert_eq!(constants.phi, 0.0);
        let percent = advance_phase(&mut constants);
        assert!((percent - 4.0).abs() < 1e-6, "25 frames per cycle → 4 %");
        let percent = advance_phase(&mut constants);
        assert!((percent - 8.0).abs() < 1e-6);
    }
}
