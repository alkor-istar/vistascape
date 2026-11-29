//! The topo-map water tools: Create lake and Create river (D7 §6.1–6.3,
//! verified cell for cell against the renderer by G3,
//! the reference runner).
//!
//! Both tools mark the cells they touch (the renderer writes `0xFF` into the
//! colour map's low byte), then share the post-pass : a bank
//! smoothing that pulls the unmarked neighbours of every marked cell into
//! `[centre, centre+3]`, and a slope-graded water slot (0x33–0x37) for every
//! marked cell.
//!
//!  - **Lake**: a recursive scanline flood from the click through
//!    every 4-connected cell at or below `level`, each set to `level + 1`; the
//!    recursion stops at depth 3401 (`0xd49`).
//!  - **River**: a walker that raises the current cell by 1, moves
//!    to the lowest 4-neighbour (ties broken by the average of ever wider
//!    strips on each tied side, then down, up, right, left), and stops at the
//!    grid edge or at a cell that is already water.
//!
//! The functions work on the grid the user sees (VistaScape's sunk grid) and
//! return the edited heights plus one slot per buffer sample (0 = unmarked);
//! `scene/waterTools.ts` turns the difference into edit-log entries.

use crate::generation::rng::preview_state;
use crate::grid::Grid;
use crate::water::{water_slot, WATER_FIRST, WATER_LAST};

/// The lake flood's recursion limit ( reaching `0xd49`).
pub const LAKE_DEPTH_LIMIT: usize = 0xd49;
/// Safety cap on river walker visits (the renderer loops until Esc).
pub const RIVER_STEP_LIMIT: usize = 4_000_000;

/// What one tool run produced.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WaterToolResult {
    /// The edited `(h+2)*(w+2)` heights.
    pub heights: Vec<i16>,
    /// One slot per buffer sample: 0x33–0x37 for a marked cell, 0 otherwise.
    pub slots: Vec<u8>,
    /// River walker visits (0 for a lake).
    pub steps: usize,
}

fn to_i16(value: i32) -> i16 {
    value as i16
}

/// True for a water slot (0x33–0x37), the walker's stop test.
pub fn is_water_slot(slot: u8) -> bool {
    (WATER_FIRST..=WATER_LAST).contains(&slot)
}

/// One explicit-stack frame of the recursive flood.
struct Frame {
    row: usize,
    left: usize,
    right: usize,
    /// 0: the row above; 1: the row below.
    stage: u8,
    col: usize,
}

/// : the lake flood, recursion emulated with an explicit stack in
/// the renderer's exact visiting order (the in-place writes make the order
/// observable). Marks every filled cell.
pub fn lake_flood(
    data: &mut [i16],
    mark: &mut [bool],
    w: usize,
    h: usize,
    level: i32,
    row: usize,
    col: usize,
) {
    // Input guard, not original behaviour: at `level >= 0x7fff` every int16
    // sample is `<= level` and the fill value `(int16)(level + 1)` is too, so
    // the flood re-enters its own cells without end (and `level + 1`
    // overflows at i32::MAX). Clamp to the highest level whose fill rises
    // above it; every level a lake can actually reach is unchanged.
    let level = level.min(i16::MAX as i32 - 1);
    let stride = w + 2;
    let mut depth = 0usize;
    let mut stack: Vec<Frame> = Vec::new();
    let enter = |data: &mut [i16], mark: &mut [bool], depth: &mut usize, row: usize, col: usize| {
        *depth += 1;
        if *depth >= LAKE_DEPTH_LIMIT {
            *depth -= 1;
            return None;
        }
        let mut left = col;
        while left > 0 && data[row * stride + left - 1] as i32 <= level {
            left -= 1;
        }
        let mut right = col;
        while right < w && data[row * stride + right + 1] as i32 <= level {
            right += 1;
        }
        for c in left..=right {
            data[row * stride + c] = to_i16(level + 1);
            mark[row * stride + c] = true;
        }
        Some(Frame {
            row,
            left,
            right,
            stage: 0,
            col: left,
        })
    };
    if let Some(frame) = enter(data, mark, &mut depth, row, col) {
        stack.push(frame);
    }
    while let Some(top) = stack.last_mut() {
        let (next_row, valid) = if top.stage == 0 {
            (top.row.wrapping_sub(1), top.row > 0)
        } else {
            (top.row + 1, top.row < h)
        };
        if valid && top.col <= top.right {
            let c = top.col;
            top.col += 1;
            if data[next_row * stride + c] as i32 <= level {
                if let Some(frame) = enter(data, mark, &mut depth, next_row, c) {
                    stack.push(frame);
                }
            }
            continue;
        }
        if top.stage == 0 {
            top.stage = 1;
            top.col = top.left;
            continue;
        }
        stack.pop();
        depth -= 1;
    }
}

/// : the river walker. `water` is the colour map's slot per buffer
/// sample *before* the click (only consulted when `stop_at_water`).
#[allow(clippy::too_many_arguments)]
pub fn river_walk(
    data: &mut [i16],
    mark: &mut [bool],
    w: usize,
    h: usize,
    row: usize,
    col: usize,
    stop_at_water: bool,
    water: &[u8],
) -> usize {
    const S: i32 = 0x7fff;
    let stride = w + 2;
    let at = |data: &[i16], r: usize, c: usize| data[r * stride + c] as i32;
    let (mut r, mut c) = (row, col);
    let mut steps = 0usize;
    loop {
        steps += 1;
        if steps > RIVER_STEP_LIMIT {
            return steps;
        }
        if stop_at_water
            && water
                .get(r * stride + c)
                .copied()
                .is_some_and(is_water_slot)
        {
            return steps;
        }
        mark[r * stride + c] = true;
        if r < 2 || h <= r + 1 || c < 2 || w <= c + 1 {
            return steps;
        }
        data[r * stride + c] = to_i16(at(data, r, c) + 1);
        let here = at(data, r, c);
        let dn = if r + 1 < h { at(data, r + 1, c) } else { S };
        let up = if 0 < r - 1 { at(data, r - 1, c) } else { S };
        let rt = if c + 1 < w { at(data, r, c + 1) } else { S };
        let lf = if 0 < c - 1 { at(data, r, c - 1) } else { S };
        if here < dn && here < up && here < rt && here < lf {
            continue;
        }
        let m = here.min(dn).min(up).min(rt).min(lf);
        let (mut fdn, mut fup, mut frt, mut flf) = (dn == m, up == m, rt == m, lf == m);
        let strip_mean = |cells: &mut dyn Iterator<Item = i32>| -> i32 {
            let (mut sum, mut n) = (0i64, 0i64);
            for v in cells {
                sum += v as i64;
                n += 1;
            }
            if n == 0 {
                S
            } else {
                (sum / n) as i32
            }
        };
        let mut k = 1usize;
        while k < w {
            let mut a = [S; 4];
            if fdn && r + k < h {
                let lo = c.saturating_sub(k);
                let hi = (c + k).min(w);
                a[0] = strip_mean(&mut (lo..hi).map(|x| at(data, r + k, x)));
            }
            if fup && r >= k {
                let lo = c.saturating_sub(k);
                let hi = (c + k).min(w);
                a[1] = strip_mean(&mut (lo..hi).map(|x| at(data, r - k, x)));
            }
            // The reference compares the row bound with W but clamps it to H
            // (the walk's other row bounds are `< h`). Without the second
            // clamp a grid wider than it is tall sets `row_hi = r + k > h`
            // and the left/right strips read past the bordered buffer.
            let row_hi = if w < r + k { h } else { (r + k).min(h) };
            if frt && c + k < w {
                let lo = r.saturating_sub(k);
                a[2] = strip_mean(&mut (lo..row_hi).map(|y| at(data, y, c + k)));
            }
            if flf && c >= k {
                let lo = r.saturating_sub(k);
                a[3] = strip_mean(&mut (lo..row_hi).map(|y| at(data, y, c - k)));
            }
            let best = a.iter().copied().min().unwrap_or(S).min(S);
            fdn &= a[0] == best;
            fup &= a[1] == best;
            frt &= a[2] == best;
            flf &= a[3] == best;
            if a.iter().filter(|&&x| x == best).count() < 2 {
                break;
            }
            k += 1;
        }
        if fdn {
            r += 1;
        } else if fup {
            r -= 1;
        } else if frt {
            c += 1;
        } else if flf {
            c -= 1;
        }
    }
}

///  for one cell corner: the tilt (degrees, truncated) of the plane
/// spanned by `(cell_x, 0, dzx)` and `(0, cell_y, dzy)`, in float32 like the
/// original.
pub fn slope_angle(dzx: i32, dzy: i32, cell_x: f32, cell_y: f32) -> i32 {
    let (ax, ay, az) = (cell_x, 0.0f32, dzx as f32);
    let (bx, by, bz) = (0.0f32, cell_y, dzy as f32);
    let x = ay * bz - az * by;
    let y = az * bx - ax * bz;
    let z = ax * by - ay * bx;
    let n = ((x as f64).powi(2) + (y as f64).powi(2) + (z as f64).powi(2)).sqrt();
    let z = if n > 0.0 { (z as f64 / n) as f32 } else { z };
    ((z as f64).abs().acos() * 57.295_779_513_082_32) as i32
}

/// : bank smoothing around the marked cells, then a slope-graded
/// water slot per marked cell. `state` is the render RNG (water1/water2 pick).
pub fn post_pass(
    data: &mut [i16],
    mark: &[bool],
    w: usize,
    h: usize,
    cell_x: f32,
    cell_y: f32,
    state: &mut u32,
) -> Vec<u8> {
    let stride = w + 2;
    let bank = |data: &mut [i16], r: usize, c: usize, rr: usize, cc: usize| {
        if !mark[rr * stride + cc] {
            let centre = data[r * stride + c] as i32;
            let n = data[rr * stride + cc] as i32;
            data[rr * stride + cc] = to_i16(centre + ((n - centre) & 3));
        }
    };
    for r in 1..=h {
        for c in 1..w {
            if mark[r * stride + c] {
                bank(data, r, c, r - 1, c - 1);
                bank(data, r, c, r - 1, c);
                bank(data, r, c, r - 1, c + 1);
                bank(data, r, c, r, c - 1);
            }
        }
    }
    for r in 0..h {
        for c in 1..w {
            if mark[r * stride + c] {
                bank(data, r, c, r, c + 1);
                bank(data, r, c, r + 1, c);
                bank(data, r, c, r + 1, c + 1);
                bank(data, r, c, r + 1, c - 1);
            }
        }
    }
    let mut slots = vec![0u8; data.len()];
    let g = |r: usize, c: usize| data[r * stride + c] as i32;
    for r in 0..=h {
        for c in 0..=w {
            if !mark[r * stride + c] {
                continue;
            }
            let a1 = slope_angle(
                g(r + 1, c + 1) - g(r + 1, c),
                g(r + 1, c) - g(r, c),
                cell_x,
                cell_y,
            );
            let a2 = slope_angle(
                g(r, c + 1) - g(r, c),
                g(r + 1, c + 1) - g(r, c + 1),
                cell_x,
                cell_y,
            );
            let s1 = water_slot(a1, state);
            let s2 = water_slot(a2, state);
            slots[r * stride + c] = s1.max(s2);
        }
    }
    slots
}

/// Run one tool from `(col, row)`: `walk` marks and edits the cells and
/// returns its step count, then the post-pass grades the marked cells. A click
/// outside the working area changes nothing.
///
/// `seed` is the scene's `random_seed`. The post-pass  never reseeds
/// stream 0, so it starts from the shaded Preview's redraw state,
/// `LCG^50700(random_seed)` (`LCG^25350` below 64 samples) — docs/architecture.md open
/// question 4, open-questions-static §10.
fn run_tool(
    grid: &Grid,
    col: usize,
    row: usize,
    cell: (f32, f32),
    seed: u32,
    walk: impl FnOnce(&mut [i16], &mut [bool]) -> usize,
) -> WaterToolResult {
    let (w, h) = (grid.width(), grid.height());
    let mut data = grid.data().to_vec();
    if col > w || row > h {
        return WaterToolResult {
            slots: vec![0; data.len()],
            heights: data,
            steps: 0,
        };
    }
    let mut mark = vec![false; data.len()];
    let steps = walk(&mut data, &mut mark);
    let mut state = preview_state(seed as i32, w, h);
    let slots = post_pass(&mut data, &mark, w, h, cell.0, cell.1, &mut state);
    WaterToolResult {
        heights: data,
        slots,
        steps,
    }
}

/// Create lake: flood from `(col, row)` at `level`, then the
/// post-pass. A click outside the working area changes nothing.
pub fn make_lake(
    grid: &Grid,
    col: usize,
    row: usize,
    level: i32,
    cell: (f32, f32),
    seed: u32,
) -> WaterToolResult {
    let (w, h) = (grid.width(), grid.height());
    run_tool(grid, col, row, cell, seed, |data, mark| {
        lake_flood(data, mark, w, h, level, row, col);
        0
    })
}

/// Create river: walk from `(col, row)` (stopping at existing
/// water unless the click itself is on water), then the post-pass. `water` is
/// the current slot per buffer sample (empty = no water anywhere).
pub fn make_river(
    grid: &Grid,
    water: &[u8],
    col: usize,
    row: usize,
    cell: (f32, f32),
    seed: u32,
) -> WaterToolResult {
    let (w, h) = (grid.width(), grid.height());
    // The wasm-facing `col`/`row` are u32 words: multiplying a huge one by the
    // stride overflows a 32-bit usize (debug trap). A wrapped index is simply
    // not a valid sample, so it reads as "no water".
    let on_water = row
        .checked_mul(w + 2)
        .and_then(|index| index.checked_add(col))
        .and_then(|index| water.get(index))
        .copied()
        .is_some_and(is_water_slot);
    run_tool(grid, col, row, cell, seed, |data, mark| {
        river_walk(data, mark, w, h, row, col, !on_water, water)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bowl(w: usize, h: usize) -> Grid {
        let mut grid = Grid::new(w, h);
        for r in 0..h + 2 {
            for c in 0..w + 2 {
                let dr = r as i32 - (h as i32) / 2;
                let dc = c as i32 - (w as i32) / 2;
                grid.set(r, c, (100 + dr * dr + dc * dc) as i16);
            }
        }
        grid
    }

    #[test]
    fn a_lake_at_or_above_the_int16_top_is_clamped() {
        // `level + 1` overflowed at i32::MAX (debug trap); and at any level
        // >= 0x7fff the int16 fill stayed `<= level`, so the flood never
        // ended. The level clamps to 0x7ffe: the whole bowl floods to 0x7fff.
        let grid = bowl(8, 8);
        for level in [i32::MAX, 0x7fff, 0x7ffe] {
            let result = make_lake(&grid, 4, 4, level, (30.0, 30.0), 1);
            assert_ne!(result.slots[4 * 10 + 4], 0);
            assert_eq!(result.heights[4 * 10 + 4], 0x7fff);
        }
    }

    #[test]
    fn a_lake_floods_flat_at_level_plus_one() {
        let grid = bowl(32, 32);
        let result = make_lake(&grid, 16, 16, 120, (30.0, 30.0), 1);
        let stride = 34;
        let marked: Vec<usize> = (0..result.slots.len())
            .filter(|&i| result.slots[i] != 0)
            .collect();
        assert!(!marked.is_empty());
        for &i in &marked {
            assert_eq!(result.heights[i], 121, "cell {i}");
            assert!(is_water_slot(result.slots[i]));
            // Everything flooded was at or below the level.
            assert!(grid.data()[i] <= 120);
        }
        // The click cell is part of the lake; a rim cell is not.
        assert_ne!(result.slots[16 * stride + 16], 0);
        assert_eq!(result.slots[16 * stride + 30], 0);
    }

    #[test]
    fn a_river_raises_its_cells_and_stops_at_water() {
        // A ramp falling towards row 0, with water along row 3.
        let (w, h) = (16usize, 16usize);
        let mut grid = Grid::new(w, h);
        for r in 0..h + 2 {
            for c in 0..w + 2 {
                grid.set(
                    r,
                    c,
                    (r * 10 + (c as i32 - 8).unsigned_abs() as usize) as i16,
                );
            }
        }
        let stride = w + 2;
        let mut water = vec![0u8; (w + 2) * (h + 2)];
        for c in 0..stride {
            water[3 * stride + c] = 0x33;
        }
        let result = make_river(&grid, &water, 8, 12, (30.0, 30.0), 7);
        // It walks straight down the valley line to row 4 and stops before row 3.
        for r in 4..=12 {
            assert_ne!(result.slots[r * stride + 8], 0, "row {r}");
        }
        assert_eq!(result.slots[3 * stride + 8], 0);
        assert!(result.steps >= 9);
    }

    fn assert_sane(result: &WaterToolResult, width: usize, height: usize) {
        let stride = width + 2;
        assert_eq!(result.heights.len(), stride * (height + 2));
        assert_eq!(result.slots.len(), result.heights.len());
        assert!(result.steps > 0, "the walk visited no cell");
        for (index, &slot) in result.slots.iter().enumerate() {
            assert!(
                slot == 0 || is_water_slot(slot),
                "cell {index} has slot {slot:#x}"
            );
        }
    }

    #[test]
    fn a_river_on_a_wide_flat_grid_walks_inside_the_buffer() {
        // 100 wide, 10 tall: `r + k` reaches past row h while `w` is still
        // larger, which used to index the left/right strips out of bounds
        // ("len 1224, index 1282" on the review's repro).
        let grid = Grid::new(100, 10);
        let result = make_river(&grid, &[], 50, 5, (30.0, 30.0), 1);
        assert_sane(&result, 100, 10);
        // Flat ground with no water: the walker raises the cells it visits.
        assert!(result.slots.iter().any(|&slot| slot != 0));
    }

    #[test]
    fn a_river_on_a_wide_rough_grid_walks_inside_the_buffer() {
        let (w, h) = (21usize, 10usize);
        let mut grid = Grid::new(w, h);
        for r in 0..h + 2 {
            for c in 0..w + 2 {
                grid.set(r, c, ((r * 31 + c * 17) % 200) as i16);
            }
        }
        let result = make_river(&grid, &[], 10, 5, (30.0, 30.0), 3);
        assert_sane(&result, w, h);
        // The click cell is the first one the walker marks and grades.
        assert_ne!(result.slots[5 * (w + 2) + 10], 0);
    }

    #[test]
    fn a_river_click_with_a_wrapping_index_changes_nothing() {
        // `make_river` indexes `row * (w + 2) + col` to read the click's water
        // slot; out-of-range wasm arguments must not overflow it.
        let grid = Grid::new(8, 8);
        let result = make_river(&grid, &[], usize::MAX, usize::MAX, (30.0, 30.0), 1);
        assert_eq!(result.steps, 0);
        assert_eq!(result.heights, grid.data());
        assert_eq!(result.slots.len(), grid.data().len());
        assert!(result.slots.iter().all(|&slot| slot == 0));
    }

    #[test]
    fn the_flat_angle_is_zero_and_a_45_degree_ramp_is_45() {
        assert_eq!(slope_angle(0, 0, 30.0, 30.0), 0);
        assert_eq!(slope_angle(30, 0, 30.0, 30.0), 45);
        assert_eq!(slope_angle(52, 0, 30.0, 30.0), 60);
        assert_eq!(slope_angle(11, 3, 30.0, 30.0), 20);
    }
}
