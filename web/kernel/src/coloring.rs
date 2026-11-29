//! Surface colouring: the colour-map precompute, the cliff pass and the strata
//! pattern (docs/architecture.md rules 1–2).
//!
//! Everything here is the renderer's integer arithmetic: `/` truncates toward
//! zero, `>>` is arithmetic, and the colour map is one byte per grid sample
//! (the low byte of the renderer's ushort at ). The map has the whole
//! `(h+2) x (w+2)` buffer so the shader can fetch any corner of a leaf
//! triangle, but the pass writes only `0..=h` / `0..=w` like ; the
//! two border rows/columns stay 0 (the RNG draw order depends on the bounds).
//!
//! The valley term `d` shifts the zone tests — snow uses
//! `h - d`, under-tree/bare `h + d` — exactly as the renderer's colour pass
//! calls it (, third argument = `valley_width`; docs/architecture.md rule 1).
//! The boundary jitter is seeded with the scene's random seed.

use crate::grid::Grid;

/// First snow slot; the four snow slots are `0x2a..=0x2d`.
pub const SNOW_BASE: u8 = 0x2a;
/// First bare slot; `0x26..=0x29`.
pub const BARE_BASE: u8 = 0x26;
/// First under-tree slot; `0x38..=0x3b`.
pub const UNDER_BASE: u8 = 0x38;
/// First cliff slot; `0x2e..=0x31`.
pub const CLIFF_BASE: u8 = 0x2e;
/// Water slots the cliff pass skips (`0x33..=0x37`).
pub const WATER_FIRST: u8 = 0x33;
pub const WATER_LAST: u8 = 0x37;
/// The four road slots (`0x58..=0x5b`).
pub const ROAD_FIRST: u8 = 0x58;
pub const ROAD_LAST: u8 = 0x5b;
/// Degrees per cliff band above the threshold.
pub const CLIFF_STEP: i32 = 7;
/// Seed of the strata pattern table.
pub const STRATA_SEED: u32 = 0x143542;

/// The colouring parameters (docs/parameters.md §Terrain colouring, §Cliffs).
#[derive(Clone, Debug, PartialEq, serde::Deserialize)]
#[serde(default)]
pub struct ColorParams {
    pub tree_line: i32,
    pub snow_line: i32,
    pub dither: i32,
    /// The valley term's inputs ( effect,  width,
    ///  strength). The colour pass calls  with
    /// `p = valley_width`; the cell spacing is the grid's (`the implementation/b0`).
    pub valley_effect: i32,
    pub valley_width: i32,
    pub valley_strength: i32,
    pub cliffs: i32,
    pub cliff_threshold: i32,
    /// 1 = colour by slope, 2 = strata bands (`cliff_strata`).
    pub cliff_strata: i32,
    pub cliff_strata_thickness: i32,
    pub cliff_strata_warp: i32,
    pub strata_dir: [f64; 3],
    /// The scene's random seed (the boundary jitter's RNG seed).
    pub random_seed: i32,
    /// Cell spacing in metres (the facet angle needs it).
    pub grid_dx: f64,
    pub grid_dy: f64,
    /// The scene's non-destructive vertical scale. The renderer bakes it into
    /// the stored grid (`ftol(elev·k)`, terrain.md rule 2), so the zone bands,
    /// the cliff angles and the strata see the scaled heights; VistaScape applies
    /// the same truncating scale before the precompute ([`scaled_grid`]).
    pub vertical_scale: f64,
    /// The elevation range the renderer's globals hold when the pass runs
    /// ( min,  max), when it is not the grid's own. A
    /// `.V4S` with a settings block is not rescanned by the loader, so a save
    /// after a load shades against the *previous* landscape's range until a
    /// generate, a terrain edit, a sea level or a vertical scale rescans
    /// (docs/architecture.md rule 1, `web/src/scene/colorInputs.ts`). `None` = the
    /// grid's own range ([`elevation_range`]).
    pub stored_range: Option<[i32; 2]>,
}

impl Default for ColorParams {
    fn default() -> Self {
        Self {
            tree_line: 908,
            snow_line: 1705,
            dither: 100,
            valley_effect: 1,
            valley_width: 200,
            valley_strength: 100,
            cliffs: 1,
            cliff_threshold: 45,
            cliff_strata: 1,
            cliff_strata_thickness: 20,
            cliff_strata_warp: 100,
            strata_dir: [0.0, 0.0, 1.0],
            random_seed: 0,
            grid_dx: 30.0,
            grid_dy: 30.0,
            vertical_scale: 1.0,
            stored_range: None,
        }
    }
}

/// The grid the renderer would hold after `VerticalScale k`: every sample
/// `ftol(elev·k)` stored back as int16 (terrain.md rule 2). Borrowed unchanged
/// when `k` is 1 (or not a usable number).
pub fn scaled_grid(grid: &Grid, factor: f64) -> std::borrow::Cow<'_, Grid> {
    if factor == 1.0 || !factor.is_finite() {
        std::borrow::Cow::Borrowed(grid)
    } else {
        std::borrow::Cow::Owned(crate::terrain::tools::vertical_scale(grid, factor))
    }
}

/// The render RNG ( / ): one LCG shared by the passes.
/// Its home is [`crate::generation::rng`]; these names are kept for the
/// atmosphere, water and coloring call sites.
pub use crate::generation::rng::{draw as rng_draw, lcg};

/// : the boundary jitter added to a cell's elevation before the zone
/// test. Three draws per cell (the first discarded), scaled by
/// `(max_elev - min_elev) >> 7` and by `Dither`.
pub fn jitter(range_param: i32, dither: i32, state: &mut u32) -> i32 {
    let _ = rng_draw(state);
    let r2 = rng_draw(state);
    let r3 = rng_draw(state);
    // 32-bit IMULs in the renderer: a stale or extreme range wraps.
    let v = ((((r2 * r3) >> 6) + 0x20).wrapping_mul(range_param)) >> 6;
    v.wrapping_mul(dither) >> 5
}

/// The elevation range the pickers and the jitter use: the working area
/// `0..=w x 0..=h` (the exported cells), not the buffer border.
///
/// This is the grid's own range, i.e. what the renderer's post-scan
/// leaves in / after a generate or an edit. A loaded scene
/// with a settings block keeps the *previous* landscape's range there, which
/// reaches this module as [`ColorParams::stored_range`].
pub fn elevation_range(grid: &Grid) -> (i32, i32) {
    let mut min = i32::MAX;
    let mut max = i32::MIN;
    for row in 0..=grid.height() {
        for col in 0..=grid.width() {
            let value = grid.get(row, col) as i32;
            min = min.min(value);
            max = max.max(value);
        }
    }
    if min > max {
        (0, 0)
    } else {
        (min, max)
    }
}

///  as the colour pass calls it ( pushes `valley_width`
/// as the third argument): the valley term of one grid point, positive on
/// peaks and negative in pits. The radius is `ftol(valley_width / cellX)`
/// cells; the divisor is the integer `valley_width` (docs/architecture.md rule 10
/// also uses the same routine for Stretch, with a different third argument).
pub fn valley_term(
    grid: &Grid,
    col: usize,
    row: usize,
    params: &ColorParams,
    min_elev: i32,
    max_elev: i32,
) -> i32 {
    crate::generation::slope(
        grid,
        col as i32,
        row as i32,
        params.valley_width,
        min_elev,
        max_elev,
        &valley_settings(params),
    ) as i32
}

fn valley_settings(params: &ColorParams) -> crate::generation::ValleyParams {
    crate::generation::ValleyParams {
        effect: params.valley_effect != 0,
        width: params.valley_width,
        strength: params.valley_strength,
        cell_x: params.grid_dx,
        cell_y: params.grid_dy,
    }
}

/// The zone picker ( /  / ): a quarter band of
/// snow, under-tree or bare by elevation. The branch order is load-bearing:
/// snow wins over under-tree when the lines cross.
///
/// `d` is the valley term: the snow test reads `h - d`, the
/// under-tree and bare tests `h + d` (docs/architecture.md rule 1). Pass 0 for the
/// expected pre-valley picker.
pub fn zone_slot_with_valley(
    h: i32,
    d: i32,
    min_elev: i32,
    max_elev: i32,
    tree_line: i32,
    snow_line: i32,
) -> u8 {
    // Both sums are 32-bit wraps in the renderer (`sub` / `add`).
    let snow_h = h.wrapping_sub(d);
    let tree_h = h.wrapping_add(d);
    // The differences, `* 4` and the subtraction from 3 are 32-bit and wrap
    // like the renderer's `sub`/`shl`; `wrapping_div` only differs from `/`
    // for `i32::MIN / -1`, where Rust always panics and x86 `idiv` faults.
    if snow_line < snow_h {
        let den = zero_to_one(max_elev.wrapping_sub(snow_line));
        let num = max_elev.wrapping_sub(snow_h).wrapping_mul(4);
        let band = 3i32.wrapping_sub(num.wrapping_div(den)).clamp(0, 3);
        SNOW_BASE + band as u8
    } else if tree_h < tree_line {
        let den = zero_to_one(tree_line.wrapping_sub(min_elev));
        let num = tree_h.wrapping_sub(min_elev).wrapping_mul(4);
        let band = num.wrapping_div(den).clamp(0, 3);
        UNDER_BASE + band as u8
    } else {
        let den = zero_to_one(snow_line.wrapping_sub(tree_line));
        let num = tree_h.wrapping_sub(tree_line).wrapping_mul(4);
        let band = num.wrapping_div(den).clamp(0, 3);
        BARE_BASE + band as u8
    }
}

/// The pickers force a **zero** denominator to 1; a negative one is kept (it
/// happens when the stale elevation range puts `max_elev` below the lines).
#[inline]
fn zero_to_one(value: i32) -> i32 {
    if value == 0 {
        1
    } else {
        value
    }
}

/// [`zone_slot_with_valley`] with no valley term (the picker's own arithmetic).
pub fn zone_slot(h: i32, min_elev: i32, max_elev: i32, tree_line: i32, snow_line: i32) -> u8 {
    zone_slot_with_valley(h, 0, min_elev, max_elev, tree_line, snow_line)
}

/// Whether  leaves a cell's existing slot alone: beach + water1-5
/// (`0x32..=0x37`) and the road slots (`0x58..=0x5b`). Such a cell takes **no**
/// jitter draw, so water and roads shift the RNG stream of every later cell
/// (and the tree pass that continues it, [`crate::trees::placement`]).
#[inline]
pub fn is_kept_slot(slot: u8) -> bool {
    is_beach_or_water(slot) || is_road_slot(slot)
}

/// Water1-5 (`0x33..=0x37`) and beach (`0x32`): the slots the sea-level and
/// water-tool edits write into the colour map.
#[inline]
pub fn is_beach_or_water(slot: u8) -> bool {
    (0x32..=WATER_LAST).contains(&slot)
}

/// The road slots (`0x58..=0x5b`).
#[inline]
pub fn is_road_slot(slot: u8) -> bool {
    (ROAD_FIRST..=ROAD_LAST).contains(&slot)
}

/// The overlay slots VistaScape writes **after** the cliff pass.
///
/// Water1-5 are the ones the renderer's pass skips anyway, so the rewrite is
/// idempotent; the road slots are overwritten by the renderer's pass (it skips
/// only water) but VistaScape keeps them, because the leaf re-pick tests the road
/// class first (docs/architecture.md rule 4, objects.md rule 2). Beach (`0x32`) is **not**
/// here: the renderer's cliff pass visits it (docs/architecture.md rule 2, W8).
#[inline]
pub fn survives_cliff(slot: u8) -> bool {
    (WATER_FIRST..=WATER_LAST).contains(&slot) || is_road_slot(slot)
}

///  with no water and no roads: see [`color_map_with_overlay`].
pub fn color_map(grid: &Grid, params: &ColorParams) -> Vec<u8> {
    color_map_with_overlay(grid, params, &[])
}

/// : one slot per buffer sample, walking `0..=h` / `0..=w` row-major
/// with three RNG draws per cell. The map is the zone picker (elevation +
/// boundary jitter + valley term) alone; the cliff pass overwrites steep
/// samples afterwards.
///
/// `overlay` (one byte per buffer sample, 0 = land, or empty) holds the slots
/// the renderer already has in its colour map when the pass runs — the
/// sea-level edit's water/beach and the road cells. A cell whose overlay slot is
/// kept ([`is_kept_slot`]) skips the jitter draw and keeps its slot through the
/// colour pass, exactly as the renderer; every non-zero overlay byte is written
/// into the result, so this is also the **pre-cliff** map the tree pass reads
/// (the cliff pass may rewrite a beach or road slot afterwards — see
/// [`compute_with_overlay`]).
pub fn color_map_with_overlay(grid: &Grid, params: &ColorParams, overlay: &[u8]) -> Vec<u8> {
    // The renderer reads the min/max *globals*, not the grid: after a load
    // they still hold the previous landscape's scan ( is not called
    // by the loader for a file with a settings block).
    let [min_elev, max_elev] = params
        .stored_range
        .unwrap_or_else(|| elevation_range(grid).into());
    // 32-bit `sub` then `SAR` in the renderer: a stale/extreme stored range
    // wraps.
    let range = max_elev.wrapping_sub(min_elev) >> 7;
    let mut state = params.random_seed as u32;
    let rows = grid.full_height();
    let cols = grid.full_width();
    let mut out = vec![0u8; rows * cols];
    let overlay = if overlay.len() == out.len() {
        overlay
    } else {
        &[][..]
    };
    let valley = valley_settings(params);
    //  walks `0..=h` / `0..=w` (the exported cells), not the two
    // buffer border rows/columns: the RNG draw order depends on it.
    for row in 0..=grid.height() {
        for col in 0..=grid.width() {
            let kept = overlay.get(row * cols + col).copied().unwrap_or(0);
            if is_kept_slot(kept) {
                continue;
            }
            let d = crate::generation::slope(
                grid,
                col as i32,
                row as i32,
                params.valley_width,
                min_elev,
                max_elev,
                &valley,
            ) as i32;
            let j = jitter(range, params.dither, &mut state);
            let h = (grid.get(row, col) as i32).wrapping_add(j);
            out[row * cols + col] =
                zone_slot_with_valley(h, d, min_elev, max_elev, params.tree_line, params.snow_line);
        }
    }
    for (slot, over) in out.iter_mut().zip(overlay) {
        if *over != 0 {
            *slot = *over;
        }
    }
    out
}

/// The pre-cliff colour map with the overlay (on the vertically scaled grid):
/// what the renderer's colour map holds when the tree pass  runs at
/// the end of , before the cliff pass .
pub fn zone_map_with_overlay(grid: &Grid, params: &ColorParams, overlay: &[u8]) -> Vec<u8> {
    let grid = &*scaled_grid(grid, params.vertical_scale);
    color_map_with_overlay(grid, params, overlay)
}

/// The tilt of one triangle in degrees, truncated.
/// The routine normalises the cross product and returns `ftol(acos(|nz|) *
/// 180/pi)`; a zero-length cross product becomes `(0, 0, 1)` (0 degrees).
fn triangle_angle(v1: [f64; 3], v2: [f64; 3]) -> f64 {
    let n = [
        v1[1] * v2[2] - v1[2] * v2[1],
        v1[2] * v2[0] - v1[0] * v2[2],
        v1[0] * v2[1] - v1[1] * v2[0],
    ];
    let len = (n[0] * n[0] + n[1] * n[1] + n[2] * n[2]).sqrt();
    if len == 0.0 {
        return 0.0;
    }
    let nz = (n[2] / len).abs().min(1.0);
    nz.acos().to_degrees().trunc()
}

/// Per-sample facet angle: the steeper of the cell's two triangles, truncated
/// to whole degrees. The last buffer row/column have no cell and stay 0.
pub fn facet_angles(grid: &Grid, dx: f64, dy: f64) -> Vec<f64> {
    let rows = grid.full_height();
    let cols = grid.full_width();
    let mut out = vec![0.0f64; rows * cols];
    for row in 0..rows.saturating_sub(1) {
        for col in 0..cols.saturating_sub(1) {
            let h00 = grid.get(row, col) as f64;
            let h10 = grid.get(row, col + 1) as f64;
            let h01 = grid.get(row + 1, col) as f64;
            let h11 = grid.get(row + 1, col + 1) as f64;
            // Triangle based at (col, row+1): edges to (col+1, row+1) and
            // (col, row); and the one based at (col, row): edges to
            // (col+1, row) and (col+1, row+1). The z terms are the
            // adjacent edges' own height differences — a1's second vector is
            // `h[row+ps][col] - h[row][col]` and a2's second is
            // `h[row+ps][col+ps] - h[row][col+ps]`; the earlier
            // row/column-transposed pairing (M4–M7 review C8) mis-bands 3818
            // of the G3 sea save's 14773 cliff cells.
            let a1 = triangle_angle([dx, 0.0, h11 - h01], [0.0, dy, h01 - h00]);
            let a2 = triangle_angle([dx, 0.0, h10 - h00], [0.0, dy, h11 - h10]);
            out[row * cols + col] = a1.max(a2);
        }
    }
    out
}

/// : threshold + k·7° picks cliff1..cliff4. `angle` is already
/// truncated to whole degrees.
pub fn cliff_slot_by_slope(angle: f64, threshold: i32) -> u8 {
    let a = angle as i32;
    // 32-bit adds in the renderer: an extreme threshold wraps.
    if a > threshold.wrapping_add(3 * CLIFF_STEP) {
        CLIFF_BASE + 3
    } else if a > threshold.wrapping_add(2 * CLIFF_STEP) {
        CLIFF_BASE + 2
    } else if a > threshold.wrapping_add(CLIFF_STEP) {
        CLIFF_BASE + 1
    } else {
        CLIFF_BASE
    }
}

/// : the 256-entry run-length pattern of cliff slots. The RNG is
/// seeded with `0x143542`; each iteration draws a run length `|d| % 6` (zero
/// repeats the iteration) and a slot `(d & 3) + 0x2e`.
pub fn strata_table() -> [u8; 256] {
    let mut state = STRATA_SEED;
    let mut table = [CLIFF_BASE; 256];
    let mut i = 0usize;
    while i < 256 {
        let d = rng_draw(&mut state);
        let n = (d.abs() % 6) as usize;
        let d = rng_draw(&mut state);
        let slot = ((d & 3) as u8) + CLIFF_BASE;
        for j in 0..n {
            if i + j < 256 {
                table[i + j] = slot;
            }
        }
        i += n;
    }
    table
}

/// : the per-cell warp hash — the low byte of `H(row, col)`
/// ( → ).
pub fn warp_noise(col: i64, row: i64) -> u32 {
    // The cell indices are grid coordinates, so the canonical i32 hash covers
    // every caller.
    crate::generation::rng::position_hash(row as i32, col as i32) as u32 & 0xff
}

/// : project the world position onto the strata direction, add the
/// cell's warp offset, scale by `4 / thickness`, truncate, `& 0xff` and look
/// the pattern table up.
pub fn strata_slot(
    wx: f64,
    wy: f64,
    z: f64,
    cell_col: i64,
    cell_row: i64,
    params: &ColorParams,
    table: &[u8; 256],
) -> u8 {
    let thickness = params.cliff_strata_thickness.max(1) as f64;
    let warp = ((warp_noise(cell_col, cell_row) as i64) * params.cliff_strata_warp as i64) >> 10;
    let dir = params.strata_dir;
    let v = (wx * dir[0] + wy * dir[1] + z * dir[2] + warp as f64) * 4.0 / thickness;
    let index = (v.trunc() as i64) as u8;
    table[index as usize]
}

/// : overwrite the slot of steep samples. Only water1-5 are skipped
/// (beach and the road slots are cliff-coloured like any other cell).
///
/// The pass walks `row < (h/ps)·ps`, `col < (w/ps)·ps` ( reads the
/// working dims /); VistaScape runs it at `ps = 1`, so the
/// last working sample row/column (`h`, `w`) is never visited and keeps the slot
/// the colour pass gave it. The G3 sea probe's steep shore cells on row/column
/// 256 stayed beach for exactly this reason
/// (the test notes).
pub fn cliff_pass(
    grid: &Grid,
    zone: &[u8],
    params: &ColorParams,
    angles: &[f64],
    table: &[u8; 256],
) -> Vec<u8> {
    let mut out = zone.to_vec();
    if params.cliffs == 0 {
        return out;
    }
    let cols = grid.full_width();
    let threshold = params.cliff_threshold;
    for row in 0..grid.height() {
        for col in 0..grid.width() {
            let index = row * cols + col;
            let angle = angles[index];
            if angle <= threshold as f64 {
                continue;
            }
            let slot = out[index];
            if (WATER_FIRST..=WATER_LAST).contains(&slot) {
                continue;
            }
            out[index] = if params.cliff_strata == 1 {
                cliff_slot_by_slope(angle, threshold)
            } else {
                strata_slot(
                    col as f64 * params.grid_dx,
                    row as f64 * params.grid_dy,
                    grid.get(row, col) as f64,
                    col as i64,
                    row as i64,
                    params,
                    table,
                )
            };
        }
    }
    out
}

/// The full colouring pipeline: colour map then cliff pass.
pub fn compute(grid: &Grid, params: &ColorParams) -> Vec<u8> {
    compute_with_overlay(grid, params, &[])
}

/// The colouring pipeline with the sea-level edit's water/beach slots overlaid
/// in the renderer's order (docs/architecture.md rule 6, docs/architecture.md rule 2).
///
/// The renderer writes the water and beach slots into the colour map when the
/// sea level is set, and the save-time cliff pass  runs **after**
/// that: it skips only water1-5, so a **steep beach cell (0x32) becomes a cliff
/// slot**, while a flat beach and every water slot keep theirs (the leaf
/// re-pick then reads the stored slot, W8). `overlay` is one byte per buffer
/// sample, 0 where the cell is land (an empty slice means "no water").
///
/// The colour pass already sees the whole overlay — its kept cells take no
/// jitter draw ([`color_map_with_overlay`]) — so the cliff pass runs on that
/// map, and only the slots in [`survives_cliff`] (water1-5, and the road slots
/// VistaScape keeps after the pass so they win the leaf re-pick) are rewritten
/// afterwards.
pub fn compute_with_overlay(grid: &Grid, params: &ColorParams, overlay: &[u8]) -> Vec<u8> {
    let grid = &*scaled_grid(grid, params.vertical_scale);
    let zone = color_map_with_overlay(grid, params, overlay);
    let angles = facet_angles(grid, params.grid_dx, params.grid_dy);
    let table = strata_table();
    let mut out = cliff_pass(grid, &zone, params, &angles, &table);
    if overlay.len() == out.len() {
        for (slot, over) in out.iter_mut().zip(overlay) {
            if survives_cliff(*over) {
                *slot = *over;
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strata_table_is_a_run_length_pattern() {
        let table = strata_table();
        assert_eq!(table.len(), 256);
        assert!(table
            .iter()
            .all(|slot| (CLIFF_BASE..=CLIFF_BASE + 3).contains(slot)));
        // The specification's counts (docs/architecture.md quotes them as 73/69/62/52 in
        // a different order): 0x2e..0x31 = 69/62/52/73.
        let mut counts = [0usize; 4];
        for slot in table {
            counts[(slot - CLIFF_BASE) as usize] += 1;
        }
        assert_eq!(counts, [69, 62, 52, 73]);
    }

    #[test]
    fn water_and_roads_survive_the_cliff_pass() {
        // A steep cell is cliff-coloured by the zone + cliff passes; a road slot
        // in the overlay must still win, because the renderer's leaf re-pick
        // tests the road class first (docs/architecture.md rule 4, objects.md rule 2).
        // Water1-5 are skipped by the pass itself.
        let mut data = vec![0i16; 6 * 6];
        for row in 0..6 {
            for col in 0..6 {
                data[row * 6 + col] = (col as i16) * 100;
            }
        }
        let grid = Grid::from_data(4, 4, data).expect("4x4 grid");
        let params = ColorParams {
            cliffs: 1,
            cliff_threshold: 10,
            ..ColorParams::default()
        };
        let plain = compute_with_overlay(&grid, &params, &[]);
        // The slope makes every cell steep, so the cliff pass wins in every
        // cell it visits (`row/col < h/w`: the last working sample row and
        // column keep the zone slot).
        let stride = grid.full_width();
        for row in 0..grid.height() {
            for col in 0..grid.width() {
                assert!(
                    (CLIFF_BASE..=CLIFF_BASE + 3).contains(&plain[row * stride + col]),
                    "cell {row},{col} is not cliff-coloured: {:#04x}",
                    plain[row * stride + col]
                );
            }
        }

        let mut overlay = vec![0u8; stride * grid.full_height()];
        overlay[2 * stride + 2] = 0x58;
        overlay[3 * stride + 1] = 0x33;
        let overlaid = compute_with_overlay(&grid, &params, &overlay);
        assert_eq!(overlaid[2 * stride + 2], 0x58);
        assert_eq!(overlaid[3 * stride + 1], 0x33);
        // The rest of the map is untouched.
        assert_eq!(overlaid[0], plain[0]);
    }

    /// W8: the sea-level edit writes its slots into the colour map and the
    /// cliff pass runs *after* it, skipping only water1-5 — so the G3 sea
    /// probe's steep shore cells became cliff slots
    /// (open-questions-static §2; 345/345 predicted, 0 mismatches).
    #[test]
    fn a_steep_beach_takes_a_cliff_slot_but_flat_beach_and_water_do_not() {
        // A 6x6 working grid (8x8 buffer) with two 200 m walls at sample
        // columns 3-4 and a 200 m step at the buffer's last column. Cells 2, 4
        // and 6 of every row are steep; 0, 1, 3 and 5 are flat.
        let mut data = vec![0i16; 8 * 8];
        for row in 0..8 {
            for col in 0..8 {
                data[row * 8 + col] = if (3..=4).contains(&col) || col == 7 {
                    200
                } else {
                    0
                };
            }
        }
        let grid = Grid::from_data(6, 6, data).expect("6x6 grid");
        let params = ColorParams {
            cliffs: 1,
            cliff_threshold: 10,
            ..ColorParams::default()
        };
        let stride = grid.full_width();
        let mut overlay = vec![0u8; stride * grid.full_height()];
        // A flat beach (cell 0,0), a steep beach (cell 0,2), water1-5 on the
        // steep wall of rows 1-5, a road on the steep cell (1,4), and two more
        // steep beaches on the last *cell* row/column the pass never visits
        // (row 6 = h, col 6 = w).
        overlay[0] = 0x32;
        overlay[2] = 0x32;
        for (row, slot) in (WATER_FIRST..=WATER_LAST).enumerate() {
            overlay[(row + 1) * stride + 2] = slot;
        }
        overlay[stride + 4] = 0x58;
        overlay[6 * stride + 2] = 0x32;
        overlay[stride + 6] = 0x32;

        // The colour pass keeps every overlay slot untouched (kept cells take
        // no jitter draw); the cliff pass runs on that map.
        let zone = color_map_with_overlay(&grid, &params, &overlay);
        assert_eq!(zone[2], 0x32);
        assert_eq!(zone[stride + 2], WATER_FIRST);
        assert_eq!(zone[stride + 4], 0x58);

        let map = compute_with_overlay(&grid, &params, &overlay);
        // Flat beach stays beach.
        assert_eq!(map[0], 0x32);
        // Steep beach becomes a cliff slot.
        assert!(
            (CLIFF_BASE..=CLIFF_BASE + 3).contains(&map[2]),
            "steep beach is {:#04x}",
            map[2]
        );
        // Water1-5 survive the pass on the same steep wall.
        for row in 1..=5 {
            assert_eq!(
                map[row * stride + 2],
                WATER_FIRST + row as u8 - 1,
                "water on row {row}"
            );
        }
        // A road wins (VistaScape re-applies it after the pass).
        assert_eq!(map[stride + 4], 0x58);
        // The pass stops at `row/col < h/w`: the last working sample row and
        // column keep their beach slot (the G3 probe's four cells at 256).
        assert_eq!(map[6 * stride + 2], 0x32);
        assert_eq!(map[stride + 6], 0x32);
    }

    #[test]
    fn kept_overlay_cells_take_no_jitter_draw() {
        // A flat grid on the tree line: the zone of every cell follows the
        // sign of its jitter, so the map shows the draw order.
        let grid = Grid::from_data(16, 16, vec![908i16; 18 * 18]).expect("16x16 grid");
        let params = ColorParams {
            random_seed: 99,
            stored_range: Some([0, 2000]),
            valley_effect: 0,
            ..ColorParams::default()
        };
        let stride = grid.full_width();
        let plain = color_map(&grid, &params);
        let mut overlay = vec![0u8; plain.len()];
        overlay[0] = 0x32;
        let kept = color_map_with_overlay(&grid, &params, &overlay);
        assert_eq!(kept[0], 0x32);
        // Cell n of the overlaid pass takes the draws of cell n-1 of the plain
        // one (row-major over 0..=w, which is the whole row but the border).
        let pass = |map: &[u8]| -> Vec<u8> {
            (0..=grid.height())
                .flat_map(|row| (0..=grid.width()).map(move |col| (row, col)))
                .map(|(row, col)| map[row * stride + col])
                .collect()
        };
        let (a, b) = (pass(&plain), pass(&kept));
        assert_ne!(a[1..], b[1..], "the jitter must show in the map");
        // Same heights everywhere, so cell n's zone is a function of draw n only.
        assert_eq!(a[..a.len() - 1], b[1..]);
        // A non-kept overlay slot still takes its draw; the result is overwritten.
        overlay[0] = 0x44;
        let drawn = color_map_with_overlay(&grid, &params, &overlay);
        assert_eq!(drawn[0], 0x44);
        assert_eq!(pass(&drawn)[1..], a[1..]);
    }

    #[test]
    fn zone_picker_branch_order() {
        // snow_line < tree_line: snow wins over under-tree (docs/architecture.md
        // Improvements 1).
        assert_eq!(zone_slot(600, 0, 1000, 908, 500), SNOW_BASE);
        assert_eq!(zone_slot(100, 0, 1000, 908, 500), UNDER_BASE);
        // Normal order: under-tree, bare, snow.
        assert_eq!(zone_slot(100, 0, 1000, 500, 800), UNDER_BASE);
        assert_eq!(zone_slot(650, 0, 1000, 500, 800), BARE_BASE + 2);
        assert_eq!(zone_slot(900, 0, 1000, 500, 800), SNOW_BASE + 1);
    }

    /// A cone 300 m high at (20, 20), falling 10 m per cell, and its pit.
    fn cone_and_pit() -> (Grid, Grid) {
        let mut cone = Grid::new(40, 40);
        let mut pit = Grid::new(40, 40);
        for row in 0..=40 {
            for col in 0..=40 {
                let radius = (col as i32 - 20).abs().max((row as i32 - 20).abs());
                cone.set(row, col, (300 - 10 * radius).max(0) as i16);
                pit.set(row, col, (10 * radius) as i16);
            }
        }
        (cone, pit)
    }

    #[test]
    fn extreme_ranges_and_lines_wrap_like_the_original() {
        // A stored range spanning all of i32: `max - min` overflowed (debug
        // trap); the renderer's 32-bit `sub` wraps to -1, `>> 7` to -1.
        let (cone, _) = cone_and_pit();
        let params = ColorParams {
            stored_range: Some([i32::MIN, i32::MAX]),
            ..valley_params()
        };
        let map = compute(&cone, &params);
        assert_eq!(map.len(), cone.data().len());
        let params = ColorParams {
            stored_range: Some([i32::MAX, i32::MIN]),
            tree_line: i32::MIN,
            snow_line: i32::MAX,
            cliff_threshold: i32::MAX,
            ..valley_params()
        };
        compute(&cone, &params);
        // The picker's differences and `* 4` wrap; `i32::MIN / -1` no longer
        // panics (a positive `max - snow_line` of -1 is the denominator).
        for (h, d, mn, mx, tree, snow) in [
            (i32::MAX, 0, i32::MIN, i32::MAX, 0, 0),
            (i32::MIN, 0, i32::MIN, i32::MAX, i32::MAX, i32::MAX),
            (0, i32::MIN, i32::MIN, i32::MAX, i32::MIN, i32::MAX),
            (i32::MIN, i32::MAX, 0, 0, i32::MIN, i32::MIN),
            (i32::MAX, 0, 0, i32::MIN + 1, 0, i32::MIN + 2),
        ] {
            let slot = zone_slot_with_valley(h, d, mn, mx, tree, snow);
            assert!(
                (SNOW_BASE..=SNOW_BASE + 3).contains(&slot)
                    || (UNDER_BASE..=UNDER_BASE + 3).contains(&slot)
                    || (BARE_BASE..=BARE_BASE + 3).contains(&slot)
            );
        }
        // The jitter's 32-bit IMULs wrap at an extreme range or dither.
        let mut state = 7u32;
        for _ in 0..64 {
            jitter(i32::MAX, i32::MAX, &mut state);
            jitter(i32::MIN, 100, &mut state);
        }
        assert_eq!(cliff_slot_by_slope(89.0, i32::MAX), CLIFF_BASE + 3);
    }

    fn valley_params() -> ColorParams {
        ColorParams {
            valley_effect: 1,
            valley_width: 200,
            valley_strength: 100,
            grid_dx: 30.0,
            grid_dy: 30.0,
            ..ColorParams::default()
        }
    }

    ///  with the colour pass's third argument (`valley_width`):
    /// `rx = ftol(200/30) = 6`, so all eight window points are 60 m lower on
    /// the cone; `s = 480`, `d = 144`, `t = trunc(144·300/128) = 337`,
    /// `(337·100) >> 11 = 16`. The pit gives the floor of −16.5, i.e. −17.
    #[test]
    fn valley_term_hand_values() {
        let (cone, pit) = cone_and_pit();
        let params = valley_params();
        assert_eq!(valley_term(&cone, 20, 20, &params, 0, 300), 16);
        assert_eq!(valley_term(&pit, 20, 20, &params, 0, 300), -17);
        assert_eq!(
            valley_term(
                &cone,
                20,
                20,
                &ColorParams {
                    valley_effect: 0,
                    ..params.clone()
                },
                0,
                300
            ),
            0
        );
        // `fidiv 0` gives ±inf, which `ftol` turns into 0.
        assert_eq!(
            valley_term(
                &cone,
                20,
                20,
                &ColorParams {
                    valley_width: 0,
                    ..params
                },
                0,
                300
            ),
            0
        );
    }

    /// A constant-slope plane has no valley signal: every window difference
    /// cancels.
    #[test]
    fn valley_term_is_zero_on_a_plane() {
        let mut grid = Grid::new(40, 40);
        for row in 0..=40 {
            for col in 0..=40 {
                grid.set(row, col, (row * 5 + col * 3) as i16);
            }
        }
        assert_eq!(valley_term(&grid, 20, 20, &valley_params(), 0, 320), 0);
    }

    /// The colour pass's `d` shifts only the zone tests: snow reads `h - d`,
    /// under-tree/bare `h + d` (docs/architecture.md rule 1).
    #[test]
    fn the_valley_term_shifts_the_zone_tests() {
        // Bare: h + 100 = 1100 ≥ tree line 1050; without d this is under-tree.
        assert_eq!(
            zone_slot_with_valley(1000, 100, 0, 2000, 1050, 1500),
            BARE_BASE
        );
        assert_eq!(zone_slot(1000, 0, 2000, 1050, 1500), UNDER_BASE + 3);
        // Snow: h - 100 = 1400 is below the snow line 1450; without d it is snow.
        assert_eq!(
            zone_slot_with_valley(1500, 100, 0, 2000, 1050, 1450),
            BARE_BASE + 3
        );
        assert_eq!(zone_slot(1500, 0, 2000, 1050, 1450), SNOW_BASE);
    }

    #[test]
    fn warp_noise_is_stable() {
        // Pinned against the algorithm specification warp_noise().
        assert_eq!(warp_noise(0, 0), 66);
        assert_eq!(warp_noise(3, 7), 109);
        assert_eq!(warp_noise(128, 64), 246);
    }

    #[test]
    fn jitter_matches_the_specification() {
        // Pinned against the algorithm specification jitter() at range 18.
        let mut state = 0u32;
        let values: Vec<i32> = (0..3).map(|_| jitter(18, 100, &mut state)).collect();
        assert_eq!(values, vec![-132, -29, 78]);
        let mut state = 12345u32;
        let values: Vec<i32> = (0..3).map(|_| jitter(18, 100, &mut state)).collect();
        assert_eq!(values, vec![71, -35, -22]);
        // Dither 0 is exactly smooth.
        let mut state = 0u32;
        assert_eq!(jitter(18, 0, &mut state), 0);
    }

    /// C3: the renderer's range globals. A `.V4S` with a settings block is not
    /// rescanned by the loader, so the colour pass that a later colouring
    /// change triggers shades against the *previous* landscape's range
    /// (`stored_range`); a generate or a terrain edit rescans, and the pass
    /// then uses the grid's own range (docs/architecture.md rule 1).
    #[test]
    fn a_stored_range_replaces_the_grid_range_until_an_edit() {
        // A 3x3 working grid (5x5 buffer) flat at 700 m with four probe cells.
        let mut grid = Grid::new(3, 3);
        for row in 0..=3 {
            for col in 0..=3 {
                grid.set(row, col, 700);
            }
        }
        grid.set(0, 0, 300);
        grid.set(0, 2, 950);
        grid.set(1, 0, 1000);
        let params = ColorParams {
            tree_line: 400,
            snow_line: 900,
            dither: 0,
            valley_effect: 0,
            cliffs: 0,
            ..ColorParams::default()
        };
        let stride = grid.full_width();
        let slot = |map: &[u8], row: usize, col: usize| map[row * stride + col];

        // A generate or an edit: the grid's own range 300..1000.
        let real = color_map(&grid, &params);
        assert_eq!(slot(&real, 0, 0), UNDER_BASE); // (300-300)*4/(400-300) = 0
        assert_eq!(slot(&real, 0, 1), BARE_BASE + 2); // (700-400)*4/500 = 2
        assert_eq!(slot(&real, 0, 2), SNOW_BASE + 1); // 3 - (1000-950)*4/100 = 1
        assert_eq!(slot(&real, 1, 0), SNOW_BASE + 3); // 3 - 0 = 3

        // A loaded scene: the loader left 1..240 (the flat placeholder) in the
        // globals, so the same cells band differently.
        let loaded = color_map(
            &grid,
            &ColorParams {
                stored_range: Some([1, 240]),
                ..params.clone()
            },
        );
        assert_eq!(slot(&loaded, 0, 0), UNDER_BASE + 2); // (300-1)*4/399 = 2
        assert_eq!(slot(&loaded, 0, 1), BARE_BASE + 2); // the bare band ignores the range
        assert_eq!(slot(&loaded, 0, 2), SNOW_BASE); // 3 - (-710*4/-660) -> 0
        assert_eq!(slot(&loaded, 1, 0), SNOW_BASE); // 3 - (-760*4/-660) -> 0
        assert_ne!(loaded, real);
    }
}
