//! Erosion edits (Enhanced terrain edits).
//!
//! This module hosts the erosion family: [`thermal`] (talus relaxation) and
//! [`hydraulic`] (droplet erosion, with its deposition map). Both follow the
//! determinism rules below.
//!
//! ## Thermal erosion
//!
//! Material slides down any slope steeper than the talus (angle of repose).
//! Each iteration is a **Jacobi** step over the 8-neighbourhood: every cell
//! reads the heights of the previous iteration and the transfers are added to a
//! separate delta buffer, so the result does not depend on a cell's neighbours
//! having been visited first. For a cell `i` and each lower neighbour `j` at
//! distance `d_ij` (the cell spacing, times √2 on diagonals), the excess is
//! `e_ij = (h_i − h_j) − tan(talus)·d_ij`. When any excess is positive, the
//! cell gives away `rate/2 · max(e_ij)` in total, split between the
//! neighbours in proportion to their excess. What one cell loses its
//! neighbours gain, so the mass is conserved (up to `f32` rounding) and the
//! surface relaxes towards the talus.
//!
//! The outermost ring of the sample lattice (rows `0` and `h`, columns `0` and
//! `w`) is pinned: it never moves, and transfers between it and the interior
//! are skipped, so a landscape keeps its edge and its seam with neighbouring
//! tiles. Slopes into that ring are therefore not relaxed.
//!
//! ## Hydraulic erosion
//!
//! Particle ("droplet") erosion on an `f32` copy of the lattice. Each droplet
//! starts at a uniformly random interior position drawn from a counter-based
//! hash of `(seed, droplet index)` (SplitMix64, independent of the Classic LCG
//! streams), with speed 1, water 1 and no sediment, and walks one cell per
//! step for at most [`LIFETIME`] steps:
//!
//! 1. The bilinear height and gradient at its position turn its direction,
//!    `dir = dir·inertia − ∇h·(1 − inertia)`, normalised. A zero direction (a
//!    flat spot) stops it.
//! 2. It moves one cell along `dir`. A droplet that would leave the interior
//!    (its 2×2 cell touching the pinned border ring) carries its sediment off
//!    the map: that material is "removed at the border".
//! 3. With `Δh` the height change of the move, its carrying capacity is
//!    `max(−Δh, 0.01·spacing) · speed · water · capacity` metres.
//!    - Moving uphill, it drops `min(Δh, sediment)` into the pit behind it.
//!    - Carrying more than its capacity, it drops `deposition` of the excess.
//!    - Otherwise it erodes `min((capacity − sediment)·strength, −Δh)`, taken
//!      from the interior lattice nodes within `radius` cells of its cell's
//!      corner, weighted by `radius − distance` and renormalised over the
//!      nodes inside the interior (the border ring is pinned, as for thermal).
//!      No node is cut below the droplet's next height, so droplets that
//!      converge cannot dig runaway pits.
//!
//!    Deposits go to the four corners of its cell, bilinearly.
//! 4. `speed² += (−Δh / spacing)·4` (never below 0) and
//!    `water ·= 1 − evaporation`.
//!
//! A droplet that stops inside the map drops what it still carries where it
//! stands, so the material balance is exact up to `f32` rounding: eroded =
//! deposited + removed at the border. The droplets run one after another in
//! index order (each sees the previous ones' changes), which is what makes the
//! result a pure function of `(grid, seed, params)`.
//!
//! The **deposition map** is a side output: one `u8` per buffer sample (the
//! grid's `(h+2)·(w+2)` layout, zero on the border ring and the spare
//! row/column) holding the net height gained, `round_half_even(gain · 32)`
//! clamped to `0..=255` ([`DEPOSITION_UNITS_PER_METRE`]: 1/32 m per unit,
//! saturating near 8 m). Cells that lost height read 0.
//!
//! ## Determinism
//!
//! `f32` only, a fixed evaluation and accumulation order, only `+ − × ÷` and
//! the correctly rounded `sqrt` (no `tan`, `exp`, `powf` or `mul_add`; the
//! talus tangent comes from a fixed Taylor series), integer hashing for the
//! droplets' randomness, and one round-half-to-even quantisation to `i16` at
//! the very end. Native and wasm builds are bit-identical (`tests` and
//! `hydraulic_tests` hold golden hashes that the wasm Vitest tests
//! `tests/unit/terrain-erosion.test.ts` and
//! `tests/unit/terrain-hydraulic.test.ts` assert too).

use crate::grid::Grid;
use crate::progress::Progress;

/// The most iterations one edit may run.
pub const MAX_ITERATIONS: u32 = 2000;
/// The talus angle range accepted, in degrees.
pub const TALUS_RANGE: (f32, f32) = (1.0, 89.0);
/// Rows per progress tick: one iteration of a 4098-row grid ticks about 128
/// times, so a cancel lands within a few milliseconds.
const ROWS_PER_TICK: usize = 32;

/// The parameters of one thermal-erosion edit. `spacing` is the cell size in
/// metres, captured in the edit so the replay is pure.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ThermalParams {
    /// Relaxation passes, `1..=`[`MAX_ITERATIONS`].
    pub iterations: u32,
    /// Angle of repose in degrees, within [`TALUS_RANGE`].
    pub talus_deg: f32,
    /// Fraction `0..=1` of the largest excess a cell may shed per pass (half
    /// of it at most, which keeps the relaxation stable).
    pub rate: f32,
    /// Cell spacing in metres.
    pub spacing: f32,
}

fn validate(params: &ThermalParams) -> Result<(), String> {
    if params.iterations == 0 || params.iterations > MAX_ITERATIONS {
        return Err(format!(
            "thermal erosion iterations must be 1 to {MAX_ITERATIONS} (got {})",
            params.iterations
        ));
    }
    if !(params.talus_deg >= TALUS_RANGE.0 && params.talus_deg <= TALUS_RANGE.1) {
        return Err(format!(
            "thermal erosion talus angle must be {} to {} degrees",
            TALUS_RANGE.0, TALUS_RANGE.1
        ));
    }
    if !(params.rate > 0.0 && params.rate <= 1.0) {
        return Err("thermal erosion rate must be above 0 and at most 1".to_string());
    }
    if !params.spacing.is_finite() || params.spacing <= 0.0 {
        return Err("thermal erosion spacing must be a positive number of metres".to_string());
    }
    Ok(())
}

/// Ticks per iteration (one per chunk of rows) for a lattice of `rows` rows.
fn chunks(rows: usize) -> usize {
    rows.div_ceil(ROWS_PER_TICK)
}

/// The progress units [`thermal`] ticks for a `w x h` grid: one per chunk of
/// rows per iteration, plus one chunk's worth for the final quantisation.
pub fn thermal_progress_units(_w: usize, h: usize, iterations: u32) -> u32 {
    (iterations as usize * chunks(h + 1) + chunks(h + 1)) as u32
}

/// `tan(deg°)` from fixed Taylor series of sine and cosine (`+ − × ÷` only),
/// the same on every target. Accurate to a few ulp for `1..=89` degrees.
pub(crate) fn tan_deg(deg: f32) -> f32 {
    let x = deg * (core::f32::consts::PI / 180.0);
    let x2 = x * x;
    // sin x = x · Σ (−x²)^k / (2k+1)!, cos x = Σ (−x²)^k / (2k)!
    let (mut sin, mut cos) = (1.0f32, 1.0f32);
    for k in (1..=14).rev() {
        let (a, b) = ((2 * k) as f32, (2 * k + 1) as f32);
        cos = 1.0 - cos * x2 / (a * (a - 1.0));
        sin = 1.0 - sin * x2 / (a * b);
    }
    x * sin / cos
}

/// Thermal erosion of a grid (see the module documentation).
pub fn thermal(
    grid: &Grid,
    params: &ThermalParams,
    progress: &mut Progress<'_>,
) -> Result<Grid, String> {
    validate(params)?;
    let (w, h) = (grid.width(), grid.height());
    if w == 0 || h == 0 {
        return Err(format!("unable to erode a {w}x{h} grid"));
    }
    let (cols, rows) = (w + 1, h + 1);
    let mut lattice: Vec<f32> = Vec::with_capacity(cols * rows);
    for r in 0..rows {
        for c in 0..cols {
            lattice.push(grid.get(r, c) as f32);
        }
    }
    relax(&mut lattice, cols, rows, params, progress)?;

    // Quantise once; the border ring and the spare last row/column keep the
    // input's values (the ring is pinned, so they are unchanged).
    let mut out = grid.clone();
    for r in 1..rows.saturating_sub(1) {
        for c in 1..cols.saturating_sub(1) {
            out.set(r, c, quantise(lattice[r * cols + c]));
        }
        if r % ROWS_PER_TICK == 0 {
            progress.tick()?;
        }
    }
    // Top the quantisation up to its fixed unit count.
    for _ in (rows.saturating_sub(2) / ROWS_PER_TICK)..chunks(rows) {
        progress.tick()?;
    }
    Ok(out)
}

/// Round half to even, saturating to the `i16` range.
fn quantise(value: f32) -> i16 {
    value.round_ties_even().clamp(-32768.0, 32767.0) as i16
}

/// The 8 neighbours: row offset, column offset, diagonal?
const NEIGHBOURS: [(isize, isize, bool); 8] = [
    (-1, -1, true),
    (-1, 0, false),
    (-1, 1, true),
    (0, -1, false),
    (0, 1, false),
    (1, -1, true),
    (1, 0, false),
    (1, 1, true),
];

/// Run the relaxation passes in place on an `f32` lattice of `cols x rows`
/// samples (no quantisation). Ticks [`chunks`]`(rows)` units per iteration.
pub(crate) fn relax(
    lattice: &mut [f32],
    cols: usize,
    rows: usize,
    params: &ThermalParams,
    progress: &mut Progress<'_>,
) -> Result<(), String> {
    let per_pass = chunks(rows);
    if cols < 3 || rows < 3 {
        // No interior: nothing can move.
        for _ in 0..params.iterations as usize * per_pass {
            progress.tick()?;
        }
        return Ok(());
    }
    let tan = tan_deg(params.talus_deg);
    let orth = tan * params.spacing;
    let diag = orth * 2.0f32.sqrt();
    let share = params.rate * 0.5;
    let mut delta = vec![0.0f32; lattice.len()];
    for _ in 0..params.iterations {
        delta.fill(0.0);
        for r in 1..rows - 1 {
            for c in 1..cols - 1 {
                let i = r * cols + c;
                let hi = lattice[i];
                // The excess over each limit, summed and maximised.
                let mut excess = [0.0f32; 8];
                let (mut total, mut peak) = (0.0f32, 0.0f32);
                for (k, &(dr, dc, is_diag)) in NEIGHBOURS.iter().enumerate() {
                    let (nr, nc) = ((r as isize + dr) as usize, (c as isize + dc) as usize);
                    if nr == 0 || nc == 0 || nr == rows - 1 || nc == cols - 1 {
                        continue;
                    }
                    let limit = if is_diag { diag } else { orth };
                    let e = hi - lattice[nr * cols + nc] - limit;
                    if e > 0.0 {
                        excess[k] = e;
                        total += e;
                        if e > peak {
                            peak = e;
                        }
                    }
                }
                if total > 0.0 {
                    let moved = share * peak;
                    delta[i] -= moved;
                    for (k, &(dr, dc, _)) in NEIGHBOURS.iter().enumerate() {
                        if excess[k] > 0.0 {
                            let (nr, nc) = ((r as isize + dr) as usize, (c as isize + dc) as usize);
                            delta[nr * cols + nc] += moved * (excess[k] / total);
                        }
                    }
                }
            }
            if r % ROWS_PER_TICK == 0 {
                progress.tick()?;
            }
        }
        // Rows 1..rows-1 tick at multiples of the chunk; top up to the fixed
        // count so the total is exact whatever the grid height.
        for _ in ((rows - 2) / ROWS_PER_TICK)..per_pass {
            progress.tick()?;
        }
        for (value, d) in lattice.iter_mut().zip(&delta) {
            *value += *d;
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Hydraulic (droplet) erosion
// ---------------------------------------------------------------------------

/// Steps one droplet walks at most (one cell per step).
pub const LIFETIME: u32 = 48;
/// The most droplets per working cell one edit may run.
pub const MAX_DROPLETS_PER_CELL: f32 = 4.0;
/// The erosion brush radius range accepted, in cells.
pub const RADIUS_RANGE: (f32, f32) = (1.0, 8.0);
/// The largest sediment capacity factor accepted.
pub const MAX_CAPACITY: f32 = 64.0;
/// The deposition map's scale: units per metre of net deposit (1/32 m per
/// unit, so the `u8` saturates near 8 m).
pub const DEPOSITION_UNITS_PER_METRE: f32 = 32.0;
/// Droplets per progress tick: about a millisecond of work, so a cancel
/// lands at once even on a 4098² grid.
const DROPLETS_PER_TICK: u64 = 2048;
/// Speed gain per unit of slope (`speed² += slope · GRAVITY`).
const GRAVITY: f32 = 4.0;
/// The capacity's height-drop floor, as a fraction of the cell spacing, so a
/// droplet on a gentle run still carries a little.
const MIN_SLOPE: f32 = 0.01;

/// The parameters of one hydraulic-erosion edit. `spacing` is the cell size in
/// metres, captured in the edit so the replay is pure.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct HydraulicParams {
    /// Droplets per working cell, above 0 and at most
    /// [`MAX_DROPLETS_PER_CELL`].
    pub droplets: f32,
    /// How much of its direction a droplet keeps per step, `0..1`.
    pub inertia: f32,
    /// Sediment capacity factor, above 0 and at most [`MAX_CAPACITY`].
    pub capacity: f32,
    /// Erosion rate: the fraction (above 0, at most 1) of the free capacity
    /// picked up per step.
    pub strength: f32,
    /// Deposition rate: the fraction `0..=1` of the excess sediment dropped
    /// per step.
    pub deposition: f32,
    /// Water lost per step, `0..1`.
    pub evaporation: f32,
    /// Erosion brush radius in cells, within [`RADIUS_RANGE`].
    pub radius: f32,
    /// Cell spacing in metres.
    pub spacing: f32,
}

/// A hydraulic run's result: the eroded grid and its deposition map.
#[derive(Clone, Debug, PartialEq)]
pub struct HydraulicOutput {
    pub grid: Grid,
    /// One `u8` per buffer sample (`(h+2)·(w+2)`, row-major); see the module
    /// documentation.
    pub deposition: Vec<u8>,
}

/// The material bookkeeping of one run, in metres of height summed over the
/// lattice nodes (tallied in `f64`).
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct MassTally {
    pub eroded: f64,
    pub deposited: f64,
    /// Sediment carried off the map through the border.
    pub exported: f64,
}

fn validate_hydraulic(p: &HydraulicParams) -> Result<(), String> {
    if !(p.droplets > 0.0 && p.droplets <= MAX_DROPLETS_PER_CELL) {
        return Err(format!(
            "hydraulic erosion droplets must be above 0 and at most {MAX_DROPLETS_PER_CELL} per cell"
        ));
    }
    if !(p.inertia >= 0.0 && p.inertia < 1.0) {
        return Err("hydraulic erosion inertia must be at least 0 and below 1".to_string());
    }
    if !(p.capacity > 0.0 && p.capacity <= MAX_CAPACITY) {
        return Err(format!(
            "hydraulic erosion capacity must be above 0 and at most {MAX_CAPACITY}"
        ));
    }
    if !(p.strength > 0.0 && p.strength <= 1.0) {
        return Err("hydraulic erosion strength must be above 0 and at most 1".to_string());
    }
    if !(p.deposition >= 0.0 && p.deposition <= 1.0) {
        return Err("hydraulic erosion deposition must be 0 to 1".to_string());
    }
    if !(p.evaporation >= 0.0 && p.evaporation < 1.0) {
        return Err("hydraulic erosion evaporation must be at least 0 and below 1".to_string());
    }
    if !(p.radius >= RADIUS_RANGE.0 && p.radius <= RADIUS_RANGE.1) {
        return Err(format!(
            "hydraulic erosion radius must be {} to {} cells",
            RADIUS_RANGE.0, RADIUS_RANGE.1
        ));
    }
    if !p.spacing.is_finite() || p.spacing <= 0.0 {
        return Err("hydraulic erosion spacing must be a positive number of metres".to_string());
    }
    Ok(())
}

/// The number of droplets a `w x h` grid runs: `floor(droplets · w · h)`.
pub fn droplet_count(w: usize, h: usize, droplets: f32) -> u64 {
    (droplets as f64 * w as f64 * h as f64) as u64
}

/// The progress units [`hydraulic`] ticks for a `w x h` grid: one per
/// [`DROPLETS_PER_TICK`] droplets (rounded up), plus one per chunk of rows for
/// the final quantisation.
pub fn hydraulic_progress_units(w: usize, h: usize, droplets: f32) -> u32 {
    let n = droplet_count(w, h, droplets.clamp(0.0, MAX_DROPLETS_PER_CELL));
    (n.div_ceil(DROPLETS_PER_TICK) + chunks(h + 1) as u64) as u32
}

/// SplitMix64's output function: a well-mixed 64-bit hash of a counter.
fn splitmix64(x: u64) -> u64 {
    let mut z = x.wrapping_add(0x9e37_79b9_7f4a_7c15);
    z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    z ^ (z >> 31)
}

/// The start of droplet `index` as two fractions in `[0, 1)`: two 24-bit
/// fields of one hash (exact in `f32`).
fn droplet_start(seed: i32, index: u64) -> (f32, f32) {
    let z = splitmix64(((seed as u32 as u64) << 32) ^ index);
    let scale = 1.0 / 16_777_216.0f32;
    (
        (z >> 40) as f32 * scale,
        ((z >> 16) & 0x00ff_ffff) as f32 * scale,
    )
}

/// The erosion brush: node offsets `(row, col, weight)` within `radius`,
/// weighted `radius − distance` and normalised to sum to 1, in row-major order.
struct Brush {
    offsets: Vec<(isize, isize, f32)>,
    /// The brush's reach in whole cells.
    reach: usize,
}

impl Brush {
    fn new(radius: f32) -> Self {
        // `radius >= 1`; only offsets closer than `radius` carry weight.
        let reach = radius as usize;
        let r = reach as isize;
        let mut offsets = Vec::new();
        let mut sum = 0.0f32;
        for dy in -r..=r {
            for dx in -r..=r {
                let d = ((dx * dx + dy * dy) as f32).sqrt();
                if d < radius {
                    let w = radius - d;
                    offsets.push((dy, dx, w));
                    sum += w;
                }
            }
        }
        for offset in &mut offsets {
            offset.2 /= sum;
        }
        Self { offsets, reach }
    }
}

/// Bilinear height and gradient (metres per cell) at `(x, y)`; the 2×2 cell
/// at `(floor x, floor y)` must lie in the lattice.
#[inline]
fn sample(lattice: &[f32], cols: usize, x: f32, y: f32) -> (f32, f32, f32) {
    let (ix, iy) = (x as usize, y as usize);
    let (u, v) = (x - ix as f32, y - iy as f32);
    let i = iy * cols + ix;
    let (nw, ne, sw, se) = (
        lattice[i],
        lattice[i + 1],
        lattice[i + cols],
        lattice[i + cols + 1],
    );
    let gx = (ne - nw) * (1.0 - v) + (se - sw) * v;
    let gy = (sw - nw) * (1.0 - u) + (se - ne) * u;
    let h = nw * (1.0 - u) * (1.0 - v) + ne * u * (1.0 - v) + sw * (1.0 - u) * v + se * u * v;
    (h, gx, gy)
}

/// Drop `amount` on the four corners of the cell under `(x, y)`, bilinearly.
/// Returns what was actually added (the four parts' sum).
#[inline]
fn deposit(lattice: &mut [f32], cols: usize, x: f32, y: f32, amount: f32) -> f32 {
    let (ix, iy) = (x as usize, y as usize);
    let (u, v) = (x - ix as f32, y - iy as f32);
    let i = iy * cols + ix;
    let parts = [
        amount * (1.0 - u) * (1.0 - v),
        amount * u * (1.0 - v),
        amount * (1.0 - u) * v,
        amount * u * v,
    ];
    lattice[i] += parts[0];
    lattice[i + 1] += parts[1];
    lattice[i + cols] += parts[2];
    lattice[i + cols + 1] += parts[3];
    parts[0] + parts[1] + parts[2] + parts[3]
}

/// `want`, but never more than `room` (and never below 0).
#[inline]
fn cap(want: f32, room: f32) -> f32 {
    if room <= 0.0 {
        0.0
    } else if want < room {
        want
    } else {
        room
    }
}

/// Take `amount` from the interior nodes within the brush around the corner
/// node of the cell under `(x, y)`, never cutting a node below `floor` (the
/// droplet's next height, so converging droplets cannot dig runaway pits).
/// Returns what was actually removed.
#[allow(clippy::too_many_arguments)]
#[inline]
fn erode_at(
    lattice: &mut [f32],
    cols: usize,
    rows: usize,
    x: f32,
    y: f32,
    amount: f32,
    floor: f32,
    brush: &Brush,
    weights: &mut Vec<f32>,
) -> f32 {
    let (ix, iy) = (x as usize, y as usize);
    let r = brush.reach;
    let mut removed = 0.0f32;
    if ix > r && iy > r && ix + r < cols - 1 && iy + r < rows - 1 {
        // The whole brush lies in the interior: the precomputed weights.
        for &(oy, ox, w) in &brush.offsets {
            let i = (iy as isize + oy) as usize * cols + (ix as isize + ox) as usize;
            let take = cap(amount * w, lattice[i] - floor);
            lattice[i] -= take;
            removed += take;
        }
        return removed;
    }
    // Near the border: renormalise over the nodes inside the interior.
    weights.clear();
    let mut sum = 0.0f32;
    for &(oy, ox, w) in &brush.offsets {
        let (ny, nx) = (iy as isize + oy, ix as isize + ox);
        let interior = ny >= 1 && nx >= 1 && ny <= rows as isize - 2 && nx <= cols as isize - 2;
        let w = if interior { w } else { 0.0 };
        weights.push(w);
        sum += w;
    }
    for (&(oy, ox, _), &w) in brush.offsets.iter().zip(weights.iter()) {
        if w > 0.0 {
            let i = (iy as isize + oy) as usize * cols + (ix as isize + ox) as usize;
            let take = cap(amount * (w / sum), lattice[i] - floor);
            lattice[i] -= take;
            removed += take;
        }
    }
    removed
}

/// Run `count` droplets in place on an `f32` lattice of `cols x rows` samples
/// (no quantisation). Ticks once per [`DROPLETS_PER_TICK`] droplets (rounded
/// up) and returns the material bookkeeping.
pub(crate) fn simulate(
    lattice: &mut [f32],
    cols: usize,
    rows: usize,
    seed: i32,
    count: u64,
    params: &HydraulicParams,
    progress: &mut Progress<'_>,
) -> Result<MassTally, String> {
    let mut tally = MassTally::default();
    if cols < 4 || rows < 4 {
        // No interior cell a droplet could stand in.
        for _ in 0..count.div_ceil(DROPLETS_PER_TICK) {
            progress.tick()?;
        }
        return Ok(tally);
    }
    let brush = Brush::new(params.radius);
    let mut weights: Vec<f32> = Vec::with_capacity(brush.offsets.len());
    // A droplet stands inside while its 2×2 cell lies in the interior (nodes
    // `1..=cols-2`), i.e. `1 <= x < cols - 2`.
    let (x_end, y_end) = ((cols - 2) as f32, (rows - 2) as f32);
    let (x_span, y_span) = ((cols - 3) as f32, (rows - 3) as f32);
    let inside = |x: f32, y: f32| x >= 1.0 && x < x_end && y >= 1.0 && y < y_end;
    let min_drop = MIN_SLOPE * params.spacing;
    let keep = params.inertia;
    let turn = 1.0 - params.inertia;
    let dry = 1.0 - params.evaporation;

    for index in 0..count {
        let (fx, fy) = droplet_start(seed, index);
        let (mut x, mut y) = (1.0 + fx * x_span, 1.0 + fy * y_span);
        // `fx · span` can round up to the span itself: skip that droplet.
        if inside(x, y) {
            let (mut dx, mut dy) = (0.0f32, 0.0f32);
            let (mut speed, mut water, mut sediment) = (1.0f32, 1.0f32, 0.0f32);
            let mut on_map = true;
            for _ in 0..LIFETIME {
                let (h, gx, gy) = sample(lattice, cols, x, y);
                dx = dx * keep - gx * turn;
                dy = dy * keep - gy * turn;
                let len = (dx * dx + dy * dy).sqrt();
                if len == 0.0 {
                    break;
                }
                dx /= len;
                dy /= len;
                let (nx, ny) = (x + dx, y + dy);
                if !inside(nx, ny) {
                    tally.exported += sediment as f64;
                    on_map = false;
                    break;
                }
                let dh = sample(lattice, cols, nx, ny).0 - h;
                let drop = if -dh > min_drop { -dh } else { min_drop };
                let capacity = drop * speed * water * params.capacity;
                if dh > 0.0 || sediment > capacity {
                    let amount = if dh > 0.0 {
                        if dh < sediment {
                            dh
                        } else {
                            sediment
                        }
                    } else {
                        (sediment - capacity) * params.deposition
                    };
                    if amount > 0.0 {
                        let added = deposit(lattice, cols, x, y, amount);
                        tally.deposited += added as f64;
                        sediment -= added;
                    }
                } else {
                    let wanted = (capacity - sediment) * params.strength;
                    let amount = if wanted < -dh { wanted } else { -dh };
                    if amount > 0.0 {
                        let removed = erode_at(
                            lattice,
                            cols,
                            rows,
                            x,
                            y,
                            amount,
                            h + dh,
                            &brush,
                            &mut weights,
                        );
                        tally.eroded += removed as f64;
                        sediment += removed;
                    }
                }
                let gain = speed * speed + (-dh / params.spacing) * GRAVITY;
                speed = if gain > 0.0 { gain.sqrt() } else { 0.0 };
                water *= dry;
                x = nx;
                y = ny;
            }
            // A droplet that stops on the map drops what it still carries.
            if on_map && sediment != 0.0 {
                tally.deposited += deposit(lattice, cols, x, y, sediment) as f64;
            }
        }
        if (index + 1).is_multiple_of(DROPLETS_PER_TICK) {
            progress.tick()?;
        }
    }
    if !count.is_multiple_of(DROPLETS_PER_TICK) {
        progress.tick()?;
    }
    Ok(tally)
}

/// Hydraulic (droplet) erosion of a grid, with its deposition map (see the
/// module documentation). `seed` is the scene's random seed.
pub fn hydraulic(
    grid: &Grid,
    seed: i32,
    params: &HydraulicParams,
    progress: &mut Progress<'_>,
) -> Result<HydraulicOutput, String> {
    validate_hydraulic(params)?;
    let (w, h) = (grid.width(), grid.height());
    if w == 0 || h == 0 {
        return Err(format!("unable to erode a {w}x{h} grid"));
    }
    let (cols, rows) = (w + 1, h + 1);
    let mut lattice: Vec<f32> = Vec::with_capacity(cols * rows);
    for r in 0..rows {
        for c in 0..cols {
            lattice.push(grid.get(r, c) as f32);
        }
    }
    let count = droplet_count(w, h, params.droplets);
    simulate(&mut lattice, cols, rows, seed, count, params, progress)?;

    // Quantise once (the border ring and the spare row/column keep the input's
    // values), and measure the net deposit against the input.
    let mut out = grid.clone();
    let stride = w + 2;
    let mut deposition = vec![0u8; stride * (h + 2)];
    for r in 1..rows.saturating_sub(1) {
        for c in 1..cols.saturating_sub(1) {
            let value = lattice[r * cols + c];
            out.set(r, c, quantise(value));
            let gain = (value - grid.get(r, c) as f32) * DEPOSITION_UNITS_PER_METRE;
            if gain > 0.0 {
                deposition[r * stride + c] = gain.round_ties_even().min(255.0) as u8;
            }
        }
        if r % ROWS_PER_TICK == 0 {
            progress.tick()?;
        }
    }
    for _ in (rows.saturating_sub(2) / ROWS_PER_TICK)..chunks(rows) {
        progress.tick()?;
    }
    Ok(HydraulicOutput {
        grid: out,
        deposition,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::progress::{ProgressSink, CANCELLED};

    fn grid(w: usize, h: usize, value: impl Fn(usize, usize) -> i32) -> Grid {
        let mut g = Grid::new(w, h);
        for r in 0..=h + 1 {
            for c in 0..=w + 1 {
                g.set(r, c, value(r.min(h), c.min(w)) as i16);
            }
        }
        g
    }

    fn params(iterations: u32, talus_deg: f32) -> ThermalParams {
        ThermalParams {
            iterations,
            talus_deg,
            rate: 0.5,
            spacing: 30.0,
        }
    }

    fn run(g: &Grid, p: &ThermalParams) -> Grid {
        let mut sink = ();
        let total = thermal_progress_units(g.width(), g.height(), p.iterations);
        thermal(g, p, &mut Progress::new(&mut sink, total)).expect("erodes")
    }

    fn lattice_of(g: &Grid) -> (Vec<f32>, usize, usize) {
        let (cols, rows) = (g.width() + 1, g.height() + 1);
        let mut v = Vec::new();
        for r in 0..rows {
            for c in 0..cols {
                v.push(g.get(r, c) as f32);
            }
        }
        (v, cols, rows)
    }

    fn fnv1a(g: &Grid) -> u64 {
        let mut hash = 0xcbf2_9ce4_8422_2325u64;
        for r in 0..=g.height() {
            for c in 0..=g.width() {
                for byte in g.get(r, c).to_le_bytes() {
                    hash ^= byte as u64;
                    hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
                }
            }
        }
        hash
    }

    fn cone(w: usize, h: usize) -> Grid {
        grid(w, h, |r, c| {
            let (dr, dc) = (r as i32 - h as i32 / 2, c as i32 - w as i32 / 2);
            (1500 - 150 * (dr.abs().max(dc.abs()))).max(0)
        })
    }

    /// Steepest interior-to-interior slope (rise over run), in tan units.
    fn max_slope(g: &Grid, spacing: f32) -> f32 {
        let (v, cols, rows) = lattice_of(g);
        lattice_slope(&v, cols, rows, spacing)
    }

    fn lattice_slope(v: &[f32], cols: usize, rows: usize, spacing: f32) -> f32 {
        let mut worst = 0.0f32;
        for r in 1..rows - 1 {
            for c in 1..cols - 1 {
                for &(dr, dc, d) in &NEIGHBOURS {
                    let (nr, nc) = ((r as isize + dr) as usize, (c as isize + dc) as usize);
                    if nr == 0 || nc == 0 || nr == rows - 1 || nc == cols - 1 {
                        continue;
                    }
                    let run = if d { spacing * 2.0f32.sqrt() } else { spacing };
                    worst = worst.max((v[r * cols + c] - v[nr * cols + nc]) / run);
                }
            }
        }
        worst
    }

    #[test]
    fn tan_matches_libm() {
        for deg in [1.0f32, 15.0, 30.0, 33.7, 45.0, 60.0, 80.0, 89.0] {
            let want = deg.to_radians().tan();
            assert!((tan_deg(deg) - want).abs() <= want * 2e-6, "{deg}");
        }
    }

    #[test]
    fn a_flat_grid_is_unchanged() {
        let g = grid(24, 20, |_, _| 321);
        assert_eq!(run(&g, &params(40, 30.0)), g);
    }

    #[test]
    fn a_grid_below_the_talus_is_unchanged() {
        // A ramp of about 9.6 degrees (5 m per 30 m cell), talus 30.
        let g = grid(24, 20, |_, c| 5 * c as i32);
        assert_eq!(run(&g, &params(20, 30.0)), g);
    }

    #[test]
    fn mass_is_conserved_in_f32_and_after_quantising() {
        let g = cone(40, 40);
        let p = params(60, 25.0);
        let (mut v, cols, rows) = lattice_of(&g);
        let before: f64 = v.iter().map(|x| *x as f64).sum();
        let mut sink = ();
        relax(
            &mut v,
            cols,
            rows,
            &p,
            &mut Progress::new(&mut sink, 1_000_000),
        )
        .unwrap();
        let after: f64 = v.iter().map(|x| *x as f64).sum();
        assert!((after - before).abs() < before * 1e-6, "{before} {after}");
        assert!(v.iter().zip(lattice_of(&g).0).any(|(a, b)| *a != b));

        // Quantising adds at most half a metre per interior cell, randomly.
        let out = run(&g, &p);
        let sum = |g: &Grid| -> i64 {
            (0..=g.height())
                .flat_map(|r| (0..=g.width()).map(move |c| (r, c)))
                .map(|(r, c)| g.get(r, c) as i64)
                .sum()
        };
        let cells = (40 * 40) as f64;
        assert!(((sum(&out) - sum(&g)) as f64).abs() < 0.3 * cells.sqrt() * 5.0);
    }

    #[test]
    fn a_cone_and_a_spike_relax_to_the_talus() {
        for g in [
            cone(48, 48),
            grid(33, 33, |r, c| if (r, c) == (16, 16) { 3000 } else { 0 }),
        ] {
            let p = params(1500, 35.0);
            let limit = tan_deg(35.0);
            // In f32, before quantising: tight.
            let (mut v, cols, rows) = lattice_of(&g);
            let mut sink = ();
            relax(
                &mut v,
                cols,
                rows,
                &p,
                &mut Progress::new(&mut sink, 1_000_000),
            )
            .unwrap();
            let exact = lattice_slope(&v, cols, rows, 30.0);
            assert!(exact <= limit + 0.005, "slope {exact} > {limit}");
            // After quantising to whole metres: one metre of rounding per cell.
            let out = run(&g, &p);
            let slope = max_slope(&out, 30.0);
            assert!(slope <= limit + 1.5 / 30.0, "slope {slope} > {limit}");
            assert!(slope < max_slope(&g, 30.0));
        }
    }

    #[test]
    fn a_step_relaxes_to_a_slope() {
        let g = grid(40, 8, |_, c| if c < 20 { 300 } else { 0 });
        let out = run(&g, &params(1500, 40.0));
        assert!(max_slope(&out, 30.0) <= tan_deg(40.0) + 1.5 / 30.0);
        // The step's top lost height and its foot gained it.
        assert!(out.get(4, 19) < 300 && out.get(4, 21) > 0);
    }

    #[test]
    fn the_border_ring_is_untouched() {
        let g = cone(24, 24);
        let out = run(&g, &params(100, 20.0));
        for i in 0..=24 {
            for (r, c) in [(0, i), (24, i), (i, 0), (i, 24)] {
                assert_eq!(out.get(r, c), g.get(r, c));
            }
        }
        // Spare row and column repeat the edge.
        assert_eq!(out.get(25, 7), out.get(24, 7));
    }

    #[test]
    fn invalid_parameters_are_refused() {
        let g = cone(8, 8);
        let mut sink = ();
        let mut bad = |p: ThermalParams| thermal(&g, &p, &mut Progress::new(&mut sink, 1)).is_err();
        assert!(bad(ThermalParams {
            iterations: 0,
            ..params(1, 30.0)
        }));
        assert!(bad(ThermalParams {
            iterations: MAX_ITERATIONS + 1,
            ..params(1, 30.0)
        }));
        assert!(bad(params(1, 0.5)));
        assert!(bad(params(1, f32::NAN)));
        assert!(bad(ThermalParams {
            rate: 0.0,
            ..params(1, 30.0)
        }));
        assert!(bad(ThermalParams {
            spacing: 0.0,
            ..params(1, 30.0)
        }));
    }

    struct Recorder {
        seen: Vec<f32>,
        cancel_at: Option<f32>,
    }

    impl ProgressSink for Recorder {
        fn report(&mut self, fraction: f32) -> bool {
            self.seen.push(fraction);
            self.cancel_at.is_none_or(|limit| fraction < limit)
        }
    }

    #[test]
    fn progress_is_monotone_and_ends_at_one() {
        for (w, h) in [(40usize, 40usize), (100, 33), (5, 70), (2, 2)] {
            let g = cone(w, h);
            let p = params(6, 30.0);
            let mut rec = Recorder {
                seen: Vec::new(),
                cancel_at: None,
            };
            let total = thermal_progress_units(w, h, p.iterations);
            thermal(&g, &p, &mut Progress::new(&mut rec, total)).unwrap();
            assert_eq!(rec.seen.len() as u32, total, "{w}x{h}");
            assert!(rec.seen.windows(2).all(|x| x[0] < x[1]));
            assert_eq!(*rec.seen.last().unwrap(), 1.0);
        }
    }

    #[test]
    fn a_cancel_stops_early() {
        let g = cone(64, 64);
        let p = params(50, 30.0);
        let mut rec = Recorder {
            seen: Vec::new(),
            cancel_at: Some(0.3),
        };
        let total = thermal_progress_units(64, 64, 50);
        let err = thermal(&g, &p, &mut Progress::new(&mut rec, total)).unwrap_err();
        assert_eq!(err, CANCELLED);
        assert!((rec.seen.len() as u32) < total / 2);
    }

    /// The cross-target parity case. `tests/unit/terrain-erosion.test.ts`
    /// builds the same input and asserts the same digest over the wasm
    /// kernel's result.
    const GOLDEN: &str = "701c5dd003190b94";

    fn golden_input() -> Grid {
        grid(128, 128, |r, c| {
            let (r, c) = (r as i32, c as i32);
            let ridge = 1800 - 40 * (r - 64).abs() - 15 * (c - 40).abs();
            ridge.max(0) + (r * 7 + c * 13) % 41 * 3
        })
    }

    fn golden_params() -> ThermalParams {
        ThermalParams {
            iterations: 40,
            talus_deg: 33.0,
            rate: 0.6,
            spacing: 30.0,
        }
    }

    #[test]
    fn it_is_deterministic_and_matches_the_golden_hash() {
        let g = golden_input();
        let a = run(&g, &golden_params());
        assert_eq!(a, run(&g, &golden_params()));
        assert_ne!(a, g);
        assert_eq!(format!("{:016x}", fnv1a(&a)), GOLDEN);
    }
}

#[cfg(test)]
mod hydraulic_tests {
    use super::*;
    use crate::progress::{ProgressSink, CANCELLED};

    fn grid(w: usize, h: usize, value: impl Fn(usize, usize) -> i32) -> Grid {
        let mut g = Grid::new(w, h);
        for r in 0..=h + 1 {
            for c in 0..=w + 1 {
                g.set(r, c, value(r.min(h), c.min(w)) as i16);
            }
        }
        g
    }

    fn params(droplets: f32) -> HydraulicParams {
        HydraulicParams {
            droplets,
            inertia: 0.1,
            capacity: 4.0,
            strength: 0.3,
            deposition: 0.3,
            evaporation: 0.02,
            radius: 3.0,
            spacing: 30.0,
        }
    }

    fn run(g: &Grid, seed: i32, p: &HydraulicParams) -> HydraulicOutput {
        let mut sink = ();
        let total = hydraulic_progress_units(g.width(), g.height(), p.droplets);
        hydraulic(g, seed, p, &mut Progress::new(&mut sink, total)).expect("erodes")
    }

    fn lattice_of(g: &Grid) -> (Vec<f32>, usize, usize) {
        let (cols, rows) = (g.width() + 1, g.height() + 1);
        let mut v = Vec::new();
        for r in 0..rows {
            for c in 0..cols {
                v.push(g.get(r, c) as f32);
            }
        }
        (v, cols, rows)
    }

    fn fnv1a(bytes: impl IntoIterator<Item = u8>) -> u64 {
        let mut hash = 0xcbf2_9ce4_8422_2325u64;
        for byte in bytes {
            hash ^= byte as u64;
            hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
        }
        hash
    }

    /// FNV-1a 64 over the exported cells, `i16` little-endian (as `tests`).
    fn grid_hash(g: &Grid) -> u64 {
        fnv1a(
            (0..=g.height())
                .flat_map(|r| (0..=g.width()).map(move |c| (r, c)))
                .flat_map(|(r, c)| g.get(r, c).to_le_bytes()),
        )
    }

    /// A round cone (radially symmetric, so any channel is the erosion's).
    fn cone(n: usize, peak: f32, slope: f32) -> Grid {
        grid(n, n, |r, c| {
            let (dr, dc) = (r as f32 - n as f32 / 2.0, c as f32 - n as f32 / 2.0);
            (peak - slope * (dr * dr + dc * dc).sqrt()).max(0.0) as i32
        })
    }

    /// A V-shaped valley along the rows, falling towards row `n`.
    fn valley(n: usize) -> Grid {
        grid(n, n, |r, c| {
            let mid = n as i32 / 2;
            900 + 20 * (c as i32 - mid).abs() + 6 * (n as i32 - r as i32)
        })
    }

    fn lattice_sum(v: &[f32]) -> f64 {
        v.iter().map(|x| *x as f64).sum()
    }

    #[test]
    fn eroded_material_equals_deposited_plus_removed_at_the_border() {
        for (g, seed) in [(cone(64, 1500.0, 25.0), 3), (valley(64), 11)] {
            let p = params(1.0);
            let (mut v, cols, rows) = lattice_of(&g);
            let before = lattice_sum(&v);
            let mut sink = ();
            let count = droplet_count(g.width(), g.height(), p.droplets);
            let tally = simulate(
                &mut v,
                cols,
                rows,
                seed,
                count,
                &p,
                &mut Progress::new(&mut sink, u32::MAX),
            )
            .unwrap();
            assert!(tally.eroded > 1000.0, "{tally:?}");
            assert!(tally.exported > 0.0, "{tally:?}");
            // The bookkeeping balances (each transfer is tallied as applied).
            let balance = tally.eroded - tally.deposited - tally.exported;
            assert!(balance.abs() <= tally.eroded * 1e-5, "{tally:?}");
            // And the lattice agrees with it, up to f32 rounding of the heights.
            let change = lattice_sum(&v) - before;
            let expected = tally.deposited - tally.eroded;
            assert!(
                (change - expected).abs() <= tally.eroded * 1e-3,
                "{change} vs {expected}"
            );
        }
    }

    #[test]
    fn a_cone_grows_channels() {
        let n = 96;
        let g = cone(n, 2000.0, 30.0);
        let out = run(&g, 5, &params(1.0)).grid;
        // On a ring around the summit the cone is level (up to its integer
        // truncation); erosion cuts gullies and leaves spurs between them.
        let ring = |g: &Grid| -> Vec<f32> {
            (0..360)
                .map(|deg| {
                    let a = deg as f32 * core::f32::consts::PI / 180.0;
                    let (r, c) = (48.0 + 30.0 * a.sin(), 48.0 + 30.0 * a.cos());
                    g.get(r as usize, c as usize) as f32
                })
                .collect()
        };
        let spread = |v: &[f32]| {
            let mean = v.iter().sum::<f32>() / v.len() as f32;
            (v.iter().map(|x| (x - mean) * (x - mean)).sum::<f32>() / v.len() as f32).sqrt()
        };
        let (before, after) = (spread(&ring(&g)), spread(&ring(&out)));
        assert!(after > before + 5.0, "ring spread {before} -> {after}");
        // Some cells were incised by more than 20 m.
        let deepest = (1..n)
            .flat_map(|r| (1..n).map(move |c| (r, c)))
            .map(|(r, c)| out.get(r, c) as i32 - g.get(r, c) as i32)
            .min()
            .unwrap();
        assert!(deepest < -20, "deepest cut {deepest}");
        // The summit region lost material overall.
        let summit: i32 = (40..57)
            .flat_map(|r| (40..57).map(move |c| (r, c)))
            .map(|(r, c)| out.get(r, c) as i32 - g.get(r, c) as i32)
            .sum();
        assert!(summit < 0, "summit change {summit}");
    }

    #[test]
    fn a_v_valley_wears_its_walls_and_fills_its_floor() {
        let n = 64;
        let g = valley(n);
        let out = run(&g, 9, &params(1.0)).grid;
        let mean_change = |cols: &dyn Fn(i32) -> bool| -> f32 {
            let mut sum = 0i64;
            let mut count = 0;
            for r in 4..n - 4 {
                for c in 1..n {
                    if cols((c as i32 - 32).abs()) {
                        sum += out.get(r, c) as i64 - g.get(r, c) as i64;
                        count += 1;
                    }
                }
            }
            sum as f32 / count as f32
        };
        let walls = mean_change(&|d| (4..=24).contains(&d));
        let floor = mean_change(&|d| d <= 1);
        assert!(walls < 0.0, "walls {walls}");
        assert!(floor > walls, "floor {floor} walls {walls}");
    }

    #[test]
    fn a_flat_grid_is_unchanged() {
        let g = grid(40, 30, |_, _| 250);
        let out = run(&g, 1, &params(2.0));
        assert_eq!(out.grid, g);
        assert!(out.deposition.iter().all(|&d| d == 0));
    }

    #[test]
    fn a_nearly_flat_grid_stays_nearly_flat() {
        // A level plain with one metre of bumps.
        let g = grid(48, 48, |r, c| 300 + ((r * 7 + c * 13) % 5 == 0) as i32);
        let out = run(&g, 1, &params(1.0)).grid;
        let changes: Vec<i32> = (0..=48)
            .flat_map(|r| (0..=48).map(move |c| (r, c)))
            .map(|(r, c)| (out.get(r, c) as i32 - g.get(r, c) as i32).abs())
            .collect();
        let worst = *changes.iter().max().unwrap();
        let mean = changes.iter().sum::<i32>() as f32 / changes.len() as f32;
        assert!(worst <= 3, "worst change {worst} m");
        assert!(mean < 0.25, "mean change {mean} m");
    }

    #[test]
    fn the_border_ring_is_untouched_and_has_no_deposit() {
        let g = cone(40, 1200.0, 40.0);
        let out = run(&g, 2, &params(2.0));
        let stride = 42;
        for i in 0..=41 {
            for (r, c) in [(0, i), (40, i), (i, 0), (i, 40), (41, i), (i, 41)] {
                if r <= 41 && c <= 41 {
                    assert_eq!(out.grid.get(r, c), g.get(r, c), "({r}, {c})");
                    assert_eq!(out.deposition[r * stride + c], 0, "({r}, {c})");
                }
            }
        }
        assert_eq!(out.deposition.len(), 42 * 42);
    }

    #[test]
    fn the_deposition_map_follows_the_net_gain() {
        let g = valley(64);
        let out = run(&g, 4, &params(1.0));
        let stride = 66;
        let mut deposits = 0;
        for r in 1..64 {
            for c in 1..64 {
                let gain = out.grid.get(r, c) as i32 - g.get(r, c) as i32;
                let d = out.deposition[r * stride + c];
                if d > 0 {
                    deposits += 1;
                }
                // Quantising moves a height by at most half a metre.
                if gain >= 1 {
                    assert!(d >= 16, "({r}, {c}) gained {gain} m, deposit {d}");
                }
                if d >= 16 + 32 {
                    assert!(gain >= 1, "({r}, {c}) deposit {d}, gain {gain}");
                }
                if gain < 0 {
                    assert!(d <= 16, "({r}, {c}) lost {gain} m, deposit {d}");
                }
            }
        }
        assert!(deposits > 50, "{deposits} deposit cells");
    }

    #[test]
    fn the_seed_picks_the_droplets() {
        let g = cone(48, 1500.0, 30.0);
        let a = run(&g, 1, &params(0.5));
        assert_eq!(a, run(&g, 1, &params(0.5)));
        assert_ne!(a.grid, run(&g, 2, &params(0.5)).grid);
    }

    #[test]
    fn the_edit_log_runs_it_and_keeps_the_deposition_as_aux() {
        use crate::terrain::{apply, apply_with_aux, Edit};
        let g = valley(32);
        let edit = Edit::HydraulicErosion(params(0.5));
        let (grid, aux) = apply_with_aux(&g, 77, &edit, &mut ()).unwrap();
        let direct = run(&g, 77, &params(0.5));
        assert_eq!(grid, direct.grid);
        assert_eq!(aux.deposition.as_deref(), Some(&direct.deposition[..]));
        assert_eq!(apply(&g, 77, &edit, &mut ()).unwrap(), grid);
        // Other edits carry no aux.
        let (_, none) = apply_with_aux(&g, 77, &Edit::Smooth, &mut ()).unwrap();
        assert_eq!(none.deposition, None);
    }

    #[test]
    fn invalid_parameters_are_refused() {
        let g = cone(8, 100.0, 5.0);
        let base = params(1.0);
        let bad = [
            HydraulicParams {
                droplets: 0.0,
                ..base
            },
            HydraulicParams {
                droplets: MAX_DROPLETS_PER_CELL + 0.5,
                ..base
            },
            HydraulicParams {
                droplets: f32::NAN,
                ..base
            },
            HydraulicParams {
                inertia: -0.1,
                ..base
            },
            HydraulicParams {
                inertia: 1.0,
                ..base
            },
            HydraulicParams {
                capacity: 0.0,
                ..base
            },
            HydraulicParams {
                capacity: MAX_CAPACITY * 2.0,
                ..base
            },
            HydraulicParams {
                strength: 0.0,
                ..base
            },
            HydraulicParams {
                strength: 1.5,
                ..base
            },
            HydraulicParams {
                deposition: -0.5,
                ..base
            },
            HydraulicParams {
                deposition: 1.5,
                ..base
            },
            HydraulicParams {
                evaporation: 1.0,
                ..base
            },
            HydraulicParams {
                evaporation: -0.1,
                ..base
            },
            HydraulicParams {
                radius: 0.5,
                ..base
            },
            HydraulicParams {
                radius: 9.0,
                ..base
            },
            HydraulicParams {
                spacing: 0.0,
                ..base
            },
            HydraulicParams {
                spacing: f32::INFINITY,
                ..base
            },
        ];
        for p in bad {
            let mut sink = ();
            assert!(
                hydraulic(&g, 1, &p, &mut Progress::new(&mut sink, 1)).is_err(),
                "{p:?}"
            );
        }
        // The edges of the ranges are accepted.
        for p in [
            HydraulicParams {
                droplets: MAX_DROPLETS_PER_CELL,
                inertia: 0.0,
                deposition: 0.0,
                evaporation: 0.0,
                radius: RADIUS_RANGE.0,
                ..base
            },
            HydraulicParams {
                capacity: MAX_CAPACITY,
                strength: 1.0,
                deposition: 1.0,
                radius: RADIUS_RANGE.1,
                ..base
            },
        ] {
            run(&g, 1, &p);
        }
        assert!(hydraulic(&Grid::new(0, 4), 1, &base, &mut Progress::new(&mut (), 1)).is_err());
    }

    struct Recorder {
        seen: Vec<f32>,
        cancel_at: Option<f32>,
    }

    impl ProgressSink for Recorder {
        fn report(&mut self, fraction: f32) -> bool {
            self.seen.push(fraction);
            self.cancel_at.is_none_or(|limit| fraction < limit)
        }
    }

    #[test]
    fn progress_is_monotone_and_ends_at_one() {
        for (w, h, d) in [
            (64usize, 64usize, 1.0f32),
            (100, 33, 4.0),
            (5, 70, 0.3),
            (2, 2, 1.0),
            (128, 128, 0.25),
        ] {
            let g = cone(w.max(h), 900.0, 20.0);
            let g = grid(w, h, |r, c| g.get(r, c) as i32);
            let p = params(d);
            let mut rec = Recorder {
                seen: Vec::new(),
                cancel_at: None,
            };
            let total = hydraulic_progress_units(w, h, d);
            hydraulic(&g, 1, &p, &mut Progress::new(&mut rec, total)).unwrap();
            assert_eq!(rec.seen.len() as u32, total, "{w}x{h}");
            assert!(rec.seen.windows(2).all(|x| x[0] < x[1]), "{w}x{h}");
            assert_eq!(*rec.seen.last().unwrap(), 1.0);
        }
        // About one tick per 2048 droplets: a 4096² run at 0.5 per cell
        // ticks thousands of times, so a cancel lands within milliseconds.
        assert!(hydraulic_progress_units(4096, 4096, 0.5) > 4000);
    }

    #[test]
    fn a_cancel_stops_early() {
        let g = cone(128, 1500.0, 20.0);
        let p = params(2.0);
        let mut rec = Recorder {
            seen: Vec::new(),
            cancel_at: Some(0.3),
        };
        let total = hydraulic_progress_units(128, 128, 2.0);
        let err = hydraulic(&g, 1, &p, &mut Progress::new(&mut rec, total)).unwrap_err();
        assert_eq!(err, CANCELLED);
        assert!((rec.seen.len() as u32) < total / 2);
    }

    /// The cross-target parity case. `tests/unit/terrain-hydraulic.test.ts`
    /// builds the same input and asserts the same digests over the wasm
    /// kernel's result (grid and deposition map).
    const GOLDEN_GRID: &str = "69f428ce9eb041eb";
    const GOLDEN_DEPOSITION: &str = "bfaf4e9cafb54af7";
    const GOLDEN_SEED: i32 = 4242;

    fn golden_input() -> Grid {
        grid(128, 128, |r, c| {
            let (r, c) = (r as i32, c as i32);
            let ridge = 1800 - 40 * (r - 64).abs() - 15 * (c - 40).abs();
            ridge.max(0) + (r * 7 + c * 13) % 41 * 3
        })
    }

    fn golden_params() -> HydraulicParams {
        HydraulicParams {
            droplets: 1.0,
            inertia: 0.3,
            capacity: 4.0,
            strength: 0.3,
            deposition: 0.3,
            evaporation: 0.02,
            radius: 3.0,
            spacing: 30.0,
        }
    }

    #[test]
    fn it_is_deterministic_and_matches_the_golden_hashes() {
        let g = golden_input();
        let a = run(&g, GOLDEN_SEED, &golden_params());
        assert_eq!(a, run(&g, GOLDEN_SEED, &golden_params()));
        assert_ne!(a.grid, g);
        assert_eq!(format!("{:016x}", grid_hash(&a.grid)), GOLDEN_GRID);
        assert_eq!(
            format!("{:016x}", fnv1a(a.deposition.iter().copied())),
            GOLDEN_DEPOSITION
        );
    }

    #[test]
    #[ignore = "timing: cargo test --release --lib hydraulic_timing -- --ignored --nocapture"]
    fn hydraulic_timing() {
        for n in [256usize, 512, 1024] {
            let source = crate::generation::GenerateParams {
                seed: 12345,
                size: n,
                roughness: 100,
                divisor: 1,
                island: false,
            };
            let g = crate::generation::generate_with(&source, &mut ()).unwrap();
            let p = HydraulicParams {
                droplets: 0.5,
                ..golden_params()
            };
            let start = std::time::Instant::now();
            run(&g, 1, &p);
            let s = start.elapsed().as_secs_f64();
            let per = s / droplet_count(n, n, 0.5) as f64;
            println!(
                "{n}²: {s:.3} s at 0.5 droplets/cell ({:.2} µs/droplet; 4096² extrapolated {:.1} s)",
                per * 1e6,
                per * droplet_count(4096, 4096, 0.5) as f64
            );
        }
    }
}
