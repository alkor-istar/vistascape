//! Enhanced Poisson-disk tree placement (`POISSON_TREES`).
//!
//! Classic placement is an independent Bernoulli draw per eligible cell: `p =
//! density / 256`. It is uniform in expectation but clumps — adjacent cells draw
//! independently, so runs of two, three or more trees are common. The Enhanced
//! pass keeps every eligibility rule and the same expected number of trees, but
//! selects a deterministic blue-noise subset: candidates are visited in a fair
//! seeded order and a candidate is kept only when its cell centre is at least
//! its exclusion radius away from every tree already kept. A spatial hash
//! answers the neighbour query in constant time.
//!
//! ## Radius formula
//!
//! For a zone with requested per-cell acceptance probability `p =
//! clamp(density, 0, 256) / 256`, the expected tree intensity is `λ = p /
//! (dx·dy)` trees per m². A cell's exclusion radius is
//!
//! ```text
//! r(p) = POISSON_RADIUS_FACTOR / sqrt(λ)
//!      = POISSON_RADIUS_FACTOR * sqrt(dx·dy / p)
//! ```
//!
//! At the default 30 m cells and density 50 (`p ≈ 0.195`) this is ≈ 30.5 m:
//! just over one cell, so orthogonal neighbours cannot both hold a tree while
//! the requested count is still reached. Densities above ≈ 52 have a radius
//! below one cell — the layer is already dense — and lower densities space the
//! trees further apart. Two kept cells from different zones must be at least
//! `max(r_i, r_j)` apart.
//!
//! ## Coverage
//!
//! Each zone has its own target `round(Σ p_zone)` over its eligible cells, which
//! is the classic Bernoulli pass's expectation. Candidates are accepted in fair seeded order
//! until the target is reached (or no candidate can be added), so the layer's
//! overall density stays close to the classic one while the local pattern is
//! blue noise. User trees and houses keep their cells; user trees also seed the
//! spatial hash so an auto tree cannot be packed against one.

use super::*;

/// The exclusion-radius coefficient in [`radius`].
///
/// This is the only tuning knob: larger values space trees further apart but
/// can make the requested density unreachable on the cell lattice. 0.45 puts
/// one 30 m cell's default 50-density radius at ≈ 30.5 m.
pub const POISSON_RADIUS_FACTOR: f64 = 0.45;

/// Tiny spacing fallback for hostile parameters (`0`, negative, NaN, ∞).
const MIN_SPACING: f64 = 1e-3;
/// Largest spacing the radius and the hash use (keeps world coordinates finite).
const MAX_SPACING: f64 = 1e6;
/// Memory guard for the spatial hash's bucket heads (one `i32` each).
const MAX_BUCKETS: usize = 8 * 1024 * 1024;

/// The exclusion radius in metres for a requested per-zone density.
///
/// `density` is clamped to `0..=256` exactly like the classic acceptance test;
/// a non-positive density has no radius and is never a candidate. Spacing is
/// sanitised so a hostile document cannot produce an infinite hash cell.
pub fn radius(density: i32, dx: f64, dy: f64) -> f64 {
    let p = density.clamp(0, 256) as f64 / 256.0;
    if p <= 0.0 {
        return 0.0;
    }
    POISSON_RADIUS_FACTOR * (sane_spacing(dx) * sane_spacing(dy) / p).sqrt()
}

#[inline]
fn sane_spacing(value: f64) -> f64 {
    if value.is_finite() && value > 0.0 {
        value.clamp(MIN_SPACING, MAX_SPACING)
    } else {
        1.0
    }
}

/// The smallest suitability the ecological radius uses (radius ≤ 4× the zone's).
const MIN_RADIUS_SUITABILITY: f64 = 1.0 / 16.0;

/// The ecological thinning draw: a seeded uniform in `[0, 1)` per cell, from a
/// different stream than [`order_key`] so it is independent of the order.
fn thinning_draw(row: usize, col: usize, seed: u32) -> f64 {
    order_key(row, col, seed ^ 0xEC01_0617) as f64 / 4_294_967_296.0
}

/// The fair candidate order key: a seeded avalanche hash of the cell.
fn order_key(row: usize, col: usize, seed: u32) -> u32 {
    let mut x =
        seed ^ (row as u32).wrapping_mul(0x9E37_79B1) ^ (col as u32).wrapping_mul(0x85EB_CA77);
    x ^= x >> 16;
    x = x.wrapping_mul(0x7FEB_352D);
    x ^= x >> 15;
    x = x.wrapping_mul(0x846C_A68B);
    x ^= x >> 16;
    x
}

/// A bucketed set of kept cells. Bucket size is at least the largest radius,
/// so a 3×3 query covers every possible conflict. `indices` holds the cell
/// index (`row * cols + col`); `radii` is parallel to it.
struct SpatialHash {
    cell: f64,
    dx: f64,
    dy: f64,
    cols: usize,
    width: i64,
    height: i64,
    heads: Vec<i32>,
    next: Vec<i32>,
    indices: Vec<u32>,
    radii: Vec<f64>,
}

impl SpatialHash {
    fn new(cell: f64, rows: usize, cols: usize, dx: f64, dy: f64) -> Self {
        let cell = cell.max(MIN_SPACING);
        let world_w = (cols.max(1) as f64) * dx;
        let world_h = (rows.max(1) as f64) * dy;
        let mut width = ((world_w / cell).ceil() as i64).max(1);
        let mut height = ((world_h / cell).ceil() as i64).max(1);
        // A pathological aspect ratio or a tiny radius must not allocate an
        // unbounded bucket table. Growing the bucket (never shrinking it below
        // the radius) only adds false positives, which the distance test
        // rejects.
        let product = (width as i128) * (height as i128);
        if product > MAX_BUCKETS as i128 {
            let scale = (product as f64 / MAX_BUCKETS as f64).sqrt();
            let grown = cell * scale;
            width = ((world_w / grown).ceil() as i64).max(1);
            height = ((world_h / grown).ceil() as i64).max(1);
            let mut cell = grown;
            while (width as i128) * (height as i128) > MAX_BUCKETS as i128 {
                cell *= 1.1;
                width = ((world_w / cell).ceil() as i64).max(1);
                height = ((world_h / cell).ceil() as i64).max(1);
            }
            return Self::with_cell(cell, width, height, cols, dx, dy);
        }
        Self::with_cell(cell, width, height, cols, dx, dy)
    }

    fn with_cell(cell: f64, width: i64, height: i64, cols: usize, dx: f64, dy: f64) -> Self {
        let buckets = (width as usize).saturating_mul(height as usize);
        Self {
            cell,
            dx,
            dy,
            cols,
            width,
            height,
            heads: vec![-1; buckets],
            next: Vec::new(),
            indices: Vec::new(),
            radii: Vec::new(),
        }
    }

    fn bucket(&self, row: usize, col: usize) -> (i64, i64) {
        let x = col as f64 * self.dx;
        let y = row as f64 * self.dy;
        let hx = (x / self.cell).floor() as i64;
        let hy = (y / self.cell).floor() as i64;
        (hx.clamp(0, self.width - 1), hy.clamp(0, self.height - 1))
    }

    fn conflicts(&self, row: usize, col: usize, radius: f64) -> bool {
        let (hx, hy) = self.bucket(row, col);
        for y in (hy - 1)..=(hy + 1) {
            if y < 0 || y >= self.height {
                continue;
            }
            for x in (hx - 1)..=(hx + 1) {
                if x < 0 || x >= self.width {
                    continue;
                }
                let mut slot = self.heads[(y * self.width + x) as usize];
                while slot >= 0 {
                    let index = slot as usize;
                    let other = self.indices[index] as usize;
                    let orow = other / self.cols;
                    let ocol = other % self.cols;
                    let distance = radius.max(self.radii[index]);
                    let ddx = (col as f64 - ocol as f64) * self.dx;
                    let ddy = (row as f64 - orow as f64) * self.dy;
                    if ddx * ddx + ddy * ddy < distance * distance {
                        return true;
                    }
                    slot = self.next[index];
                }
            }
        }
        false
    }

    fn insert(&mut self, row: usize, col: usize, radius: f64) {
        let index = self.indices.len() as i32;
        self.indices.push((row * self.cols + col) as u32);
        self.radii.push(radius);
        let (hx, hy) = self.bucket(row, col);
        let bucket = (hy * self.width + hx) as usize;
        self.next.push(self.heads[bucket]);
        self.heads[bucket] = index;
    }
}

/// The Poisson-disk placement pass. `occupied` is the classic pass's mask
/// (user trees written, houses blocked); `codes` already contains the user
/// codes at their cells.
pub(super) fn place(
    grid: &Grid,
    color_map: &[u8],
    params: &TreeParams,
    occupied: &[bool],
    codes: &mut [u8],
    suitability: Option<&[f64]>,
) {
    let (rows, cols) = placement_shape(grid);
    let suitability = suitability.filter(|s| s.len() == rows * cols);
    if rows == 0 || cols == 0 || codes.len() != rows * cols {
        return;
    }
    let stride = grid.full_width();
    let dx = sane_spacing(params.grid_dx);
    let dy = sane_spacing(params.grid_dy);
    let mut radii = [0.0f64; 4];
    let mut probabilities = [0.0f64; 4];
    for zone in 0..4 {
        let density = params.tree_density[zone].clamp(0, 256);
        probabilities[zone] = density as f64 / 256.0;
        radii[zone] = radius(density, params.grid_dx, params.grid_dy);
    }
    let largest_radius = radii.iter().copied().fold(0.0f64, f64::max);
    if largest_radius <= 0.0 {
        return;
    }

    let seed = placement_seed(grid, color_map, params.random_seed);
    // Every eligible cell, plus the classic pass's expected total.
    let mut candidates: Vec<u32> = Vec::new();
    let mut expected = [0.0f64; 4];
    for row in 0..grid.height() {
        for col in 0..grid.width() {
            let index = row * cols + col;
            if occupied.get(index).copied().unwrap_or(false) {
                continue;
            }
            let slot = color_map.get(row * stride + col).copied().unwrap_or(0);
            if !(UNDER_BASE..=UNDER_BASE + 3).contains(&slot) {
                continue;
            }
            let h00 = grid.get(row, col) as i32;
            let h10 = grid.get(row, col + 1) as i32;
            let h01 = grid.get(row + 1, col) as i32;
            let h11 = grid.get(row + 1, col + 1) as i32;
            let slope = h00.max(h10).max(h01).max(h11) - h00.min(h10).min(h01).min(h11);
            // Keep the classic form (`<` with NaN/negative spacing yielding
            // false), not a `>=` negation: the two differ for NaN.
            let slope_ok = (slope as f64) < params.grid_dx;
            if !slope_ok {
                continue;
            }
            let zone = (slot - UNDER_BASE) as usize;
            let p = probabilities[zone];
            if p <= 0.0 {
                continue;
            }
            // Ecological placement: thin the candidates by the suitability (a
            // seeded per-cell draw, independent of the fair order). A survivor
            // keeps its full `p`, so the zone's target is `p·Σs` in
            // expectation: density × the mean suitability. A suitability of
            // exactly 1 keeps every cell.
            if let Some(suitability) = suitability {
                let s = suitability[index];
                if s < 1.0 && (s.is_nan() || s <= 0.0 || thinning_draw(row, col, seed) >= s) {
                    continue;
                }
            }
            candidates.push(index as u32);
            expected[zone] += p;
        }
    }
    // Per-zone targets: each zone reaches its own `round(Σ p_zone)` so a
    // density-128 zone stays sparser than a density-256 one.
    let mut available = [0usize; 4];
    let zone_of = |index: usize| -> usize {
        let slot = color_map
            .get((index / cols) * stride + index % cols)
            .copied()
            .unwrap_or(0);
        (slot - UNDER_BASE) as usize
    };
    for &index in &candidates {
        available[zone_of(index as usize)] += 1;
    }
    let mut target = [0usize; 4];
    for zone in 0..4 {
        target[zone] = (expected[zone].round() as usize).min(available[zone]);
    }
    if target.iter().all(|&t| t == 0) {
        return;
    }

    // Fair order: a seeded hash per cell, ties broken by the cell index.
    candidates.sort_unstable_by_key(|&index| {
        let index = index as usize;
        (order_key(index / cols, index % cols, seed), index as u32)
    });

    // Minimum exclusion: at high density the formula radius falls below one
    // cell, which used to switch the spacing test off entirely. Keep at least
    // an orthogonal-neighbour exclusion (just over the smaller spacing).
    let lattice = dx.min(dy) * 1.0001;
    let mut eff = radii;
    for zone in 0..4 {
        if probabilities[zone] > 0.0 {
            eff[zone] = eff[zone].max(lattice);
        }
    }
    let mut hash_radius = eff.iter().copied().fold(0.0f64, f64::max);
    // Ecological placement: a cell's radius follows its own intensity `p·s`
    // (so sparse ground is also wider spaced). Suitability below
    // `MIN_RADIUS_SUITABILITY` is floored there, which bounds the radius at
    // 4× the zone's and keeps the hash buckets small.
    let cell_radius = |index: usize, zone: usize| -> f64 {
        match suitability {
            Some(suitability) if suitability[index] < 1.0 => {
                let s = suitability[index].max(MIN_RADIUS_SUITABILITY);
                let p = probabilities[zone] * s;
                (POISSON_RADIUS_FACTOR * (dx * dy / p).sqrt()).max(lattice)
            }
            _ => eff[zone],
        }
    };
    if suitability.is_some() {
        for &index in &candidates {
            let index = index as usize;
            hash_radius = hash_radius.max(cell_radius(index, zone_of(index)));
        }
    }

    let mut accepted: Vec<u32> = Vec::with_capacity(target.iter().sum());
    let mut taken = vec![false; rows * cols];
    let mut count = [0usize; 4];
    let mut hash = SpatialHash::new(hash_radius, rows, cols, dx, dy);
    // Fixed user trees constrain the auto pass too. Their cell's slot, when it
    // has one, gives the same radius the auto pass would use there; a user
    // tree on a non-forest slot uses the densest zone's radius so it does not
    // reserve an arbitrary amount of ground.
    let fallback_radius = eff
        .iter()
        .copied()
        .filter(|r| *r > 0.0)
        .fold(f64::INFINITY, f64::min);
    for &[col, row, code] in &params.user_trees {
        let Ok(code) = u8::try_from(code) else {
            continue;
        };
        if species_of(code).is_none() {
            continue;
        }
        let Ok(col) = usize::try_from(col) else {
            continue;
        };
        let Ok(row) = usize::try_from(row) else {
            continue;
        };
        if row >= rows || col >= cols {
            continue;
        }
        let slot = color_map.get(row * stride + col).copied().unwrap_or(0);
        let radius = if (UNDER_BASE..=UNDER_BASE + 3).contains(&slot) {
            eff[(slot - UNDER_BASE) as usize]
        } else {
            fallback_radius
        };
        hash.insert(row, col, radius);
        taken[row * cols + col] = true;
    }
    for &index in &candidates {
        if count.iter().zip(&target).all(|(c, t)| c >= t) {
            break;
        }
        let index = index as usize;
        let zone = zone_of(index);
        if count[zone] >= target[zone] {
            continue;
        }
        let radius = cell_radius(index, zone);
        if hash.conflicts(index / cols, index % cols, radius) {
            continue;
        }
        hash.insert(index / cols, index % cols, radius);
        taken[index] = true;
        count[zone] += 1;
        accepted.push(index as u32);
    }
    // Above p ≈ 0.36 the exclusion cannot reach the target (random sequential
    // adsorption on the lattice jams there). Relax gradually, still in fair
    // order: pass k accepts a cell with fewer than k orthogonal neighbours, so
    // the remainder is spread as evenly as the density allows.
    for limit in 1..=5usize {
        if count.iter().zip(&target).all(|(c, t)| c >= t) {
            break;
        }
        for &index in &candidates {
            let index = index as usize;
            let zone = zone_of(index);
            if taken[index] || count[zone] >= target[zone] {
                continue;
            }
            let (row, col) = (index / cols, index % cols);
            let mut near = 0usize;
            if row > 0 && taken[index - cols] {
                near += 1;
            }
            if row + 1 < rows && taken[index + cols] {
                near += 1;
            }
            if col > 0 && taken[index - 1] {
                near += 1;
            }
            if col + 1 < cols && taken[index + 1] {
                near += 1;
            }
            if near >= limit {
                continue;
            }
            taken[index] = true;
            count[zone] += 1;
            accepted.push(index as u32);
        }
    }

    // Species/type selection stays the classic one: the zone's list, one
    // stream draw per accepted cell, in row-major order so the result does not
    // depend on the candidate hashing.
    accepted.sort_unstable();
    let list = params.zone_lists();
    let mut rng = Stream0::new(seed as i32);
    for index in accepted {
        let index = index as usize;
        let row = index / cols;
        let col = index % cols;
        let slot = color_map.get(row * stride + col).copied().unwrap_or(0);
        let zone = (slot - UNDER_BASE) as usize;
        codes[index] = pick_type(&list[zone], &mut rng);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::trees::{
        apply_user_trees, pick_type, placement, placement_seed, placement_shape, placement_stored,
        Stream0, TreeParams, TREE_BASE, USER_TREE_BASE,
    };

    fn flat(color: u8, width: usize, height: usize) -> Vec<u8> {
        vec![color; (width + 2) * (height + 2)]
    }

    fn params(seed: i32, density: i32) -> TreeParams {
        TreeParams {
            trees: 1,
            tree_density: [density; 4],
            random_seed: seed,
            ..TreeParams::default()
        }
    }

    fn auto_cells(codes: &[u8], cols: usize) -> Vec<(usize, usize)> {
        codes
            .iter()
            .enumerate()
            .filter(|(_, code)| (TREE_BASE..=TREE_BASE + 3).contains(code))
            .map(|(index, _)| (index / cols, index % cols))
            .collect()
    }

    fn squared_distance(a: (usize, usize), b: (usize, usize), dx: f64, dy: f64) -> f64 {
        let ddx = (a.1 as f64 - b.1 as f64) * dx;
        let ddy = (a.0 as f64 - b.0 as f64) * dy;
        ddx * ddx + ddy * ddy
    }

    /// The pre-Enhanced placement loop, kept verbatim as the flag-off oracle.
    fn classic_reference(grid: &Grid, color_map: &[u8], params: &TreeParams) -> Vec<u8> {
        let grid = &*crate::coloring::scaled_grid(grid, params.vertical_scale);
        let (rows, cols) = placement_shape(grid);
        let stride = grid.full_width();
        let mut codes = vec![0u8; rows * cols];
        if params.trees == 0 {
            return codes;
        }
        let occupied = apply_user_trees(&mut codes, rows, cols, params);
        let lists = params.zone_lists();
        let mut rng = Stream0::new(placement_seed(grid, color_map, params.random_seed) as i32);
        for row in 0..grid.height() {
            for col in 0..grid.width() {
                if occupied[row * cols + col] {
                    continue;
                }
                let slot = color_map.get(row * stride + col).copied().unwrap_or(0);
                if !(UNDER_BASE..=UNDER_BASE + 3).contains(&slot) {
                    continue;
                }
                let h00 = grid.get(row, col) as i32;
                let h10 = grid.get(row, col + 1) as i32;
                let h01 = grid.get(row + 1, col) as i32;
                let h11 = grid.get(row + 1, col + 1) as i32;
                let slope = h00.max(h10).max(h01).max(h11) - h00.min(h10).min(h01).min(h11);
                let density = params.tree_density[(slot - UNDER_BASE) as usize];
                if (rng.step() + 128) < density && (slope as f64) < params.grid_dx {
                    let zone = (slot - UNDER_BASE) as usize;
                    codes[row * cols + col] = pick_type(&lists[zone], &mut rng);
                }
            }
        }
        codes
    }

    #[test]
    fn the_radius_formula_matches_the_documented_numbers() {
        // Default spacing and density 50: just over one 30 m cell.
        assert!((30.4..30.7).contains(&radius(50, 30.0, 30.0)));
        // Density 256 is the saturation radius: 0.45 * one cell.
        assert!((radius(256, 30.0, 30.0) - 13.5).abs() < 1e-9);
        // Empty and hostile densities have no exclusion radius.
        for density in [i32::MIN, -1, 0] {
            assert_eq!(radius(density, 30.0, 30.0), 0.0);
        }
        // Non-square spacing uses the geometric mean of the two cell sides.
        let expected = 0.45 * (60.0_f64 * 30.0 / (50.0 / 256.0)).sqrt();
        assert!((radius(50, 60.0, 30.0) - expected).abs() < 1e-9);
        // Hostile spacing is sanitised rather than turned into ∞/NaN.
        for (dx, dy) in [
            (0.0, 0.0),
            (-1.0, 30.0),
            (f64::NAN, 30.0),
            (f64::INFINITY, 30.0),
        ] {
            assert!(radius(50, dx, dy).is_finite());
        }
    }

    #[test]
    fn the_same_seed_and_params_are_deterministic() {
        let grid = Grid::new(64, 64);
        let color = flat(UNDER_BASE, 64, 64);
        let params = TreeParams {
            poisson: true,
            ..params(77, 50)
        };
        let a = placement(&grid, &color, &params);
        let b = placement(&grid, &color, &params);
        assert_eq!(a, b);
        assert!(!auto_cells(&a, placement_shape(&grid).1).is_empty());
    }

    #[test]
    fn different_seeds_change_the_blue_noise_set() {
        let grid = Grid::new(64, 64);
        let color = flat(UNDER_BASE, 64, 64);
        let a = placement(
            &grid,
            &color,
            &TreeParams {
                poisson: true,
                ..params(77, 50)
            },
        );
        let b = placement(
            &grid,
            &color,
            &TreeParams {
                poisson: true,
                ..params(78, 50)
            },
        );
        assert_ne!(a, b);
        // The override is still an approximate density match, not a different
        // regime.
        let count = |codes: &[u8]| auto_cells(codes, placement_shape(&grid).1).len();
        let (ca, cb) = (count(&a), count(&b));
        let expected = 64.0 * 64.0 * 50.0 / 256.0;
        assert!((ca as f64 - expected).abs() < expected * 0.05);
        assert!((cb as f64 - expected).abs() < expected * 0.05);
    }

    #[test]
    fn the_minimum_spacing_is_enforced_for_square_and_variable_cells() {
        for (dx, dy) in [(30.0, 30.0), (30.0, 45.0), (20.0, 60.0)] {
            let grid = Grid::new(48, 48);
            let color = flat(UNDER_BASE, 48, 48);
            let params = TreeParams {
                poisson: true,
                grid_dx: dx,
                grid_dy: dy,
                ..params(99, 50)
            };
            let codes = placement(&grid, &color, &params);
            let (_, cols) = placement_shape(&grid);
            let cells = auto_cells(&codes, cols);
            assert!(cells.len() > 8);
            let r = radius(50, dx, dy);
            for (index, &a) in cells.iter().enumerate() {
                for &b in &cells[index + 1..] {
                    let distance = squared_distance(a, b, dx, dy).sqrt();
                    assert!(
                        distance + 1e-9 >= r,
                        "cells {a:?} and {b:?} are {distance} m apart, radius {r} m"
                    );
                }
            }
            // The classic pass has no hard core: with the same seed it does
            // leave at least one pair closer than the Enhanced radius.
            let classic = placement(
                &grid,
                &color,
                &TreeParams {
                    poisson: false,
                    ..params
                },
            );
            let classic_cells = auto_cells(&classic, cols);
            let closest = classic_cells
                .iter()
                .enumerate()
                .flat_map(|(index, &a)| {
                    classic_cells[index + 1..]
                        .iter()
                        .map(move |&b| squared_distance(a, b, dx, dy))
                })
                .fold(f64::INFINITY, f64::min)
                .sqrt();
            assert!(closest < r, "classic closest {closest} m vs radius {r} m");
        }
    }

    #[test]
    fn density_stays_in_the_classic_band() {
        let grid = Grid::new(96, 96);
        let color = flat(UNDER_BASE, 96, 96);
        let (_, cols) = placement_shape(&grid);
        let cells = (96 * 96) as f64;
        for density in [8, 16, 32, 50, 64, 128, 200, 256] {
            let classic = placement(
                &grid,
                &color,
                &TreeParams {
                    trees: 1,
                    tree_density: [density; 4],
                    random_seed: 1234,
                    ..TreeParams::default()
                },
            );
            let poisson = placement(
                &grid,
                &color,
                &TreeParams {
                    poisson: true,
                    trees: 1,
                    tree_density: [density; 4],
                    random_seed: 1234,
                    ..TreeParams::default()
                },
            );
            let classic_count = auto_cells(&classic, cols).len() as f64;
            let poisson_count = auto_cells(&poisson, cols).len() as f64;
            let expected = cells * density as f64 / 256.0;
            assert!(
                (poisson_count - expected).abs() <= expected * 0.02 + 1.0,
                "density {density}: expected ≈{expected}, got {poisson_count}"
            );
            assert!(
                (poisson_count - classic_count).abs() <= classic_count * 0.1 + 2.0,
                "density {density}: classic {classic_count}, poisson {poisson_count}"
            );
        }
    }

    fn two_zone_counts(poisson: bool, a: i32, b: i32, seed: i32) -> (usize, usize) {
        let grid = Grid::new(100, 100);
        let stride = grid.full_width();
        let mut color = flat(UNDER_BASE, 100, 100);
        for row in 0..grid.height() {
            for col in 50..grid.width() {
                color[row * stride + col] = UNDER_BASE + 1;
            }
        }
        let params = TreeParams {
            poisson,
            trees: 1,
            tree_density: [a, b, 0, 0],
            random_seed: seed,
            ..TreeParams::default()
        };
        let codes = placement(&grid, &color, &params);
        let (_, cols) = placement_shape(&grid);
        let cells = auto_cells(&codes, cols);
        let left = cells.iter().filter(|c| c.1 < 50).count();
        (left, cells.len() - left)
    }

    #[test]
    fn each_zone_reaches_its_own_density() {
        for (a, b) in [(256, 128), (256, 13), (100, 40), (40, 200)] {
            let (left, right) = two_zone_counts(true, a, b, 77);
            for (got, density) in [(left, a), (right, b)] {
                let expected = 5000.0 * density as f64 / 256.0;
                assert!(
                    (got as f64 - expected).abs() <= expected * 0.05 + 2.0,
                    "densities ({a},{b}): expected ≈{expected}, got {got}"
                );
            }
            assert_eq!(
                two_zone_counts(true, a, b, 77),
                two_zone_counts(true, a, b, 77),
                "deterministic"
            );
        }
    }

    #[test]
    fn high_density_keeps_fewer_adjacent_pairs_than_classic() {
        let grid = Grid::new(100, 100);
        let color = flat(UNDER_BASE, 100, 100);
        let (_, cols) = placement_shape(&grid);
        let adjacent = |poisson: bool, density: i32| {
            let codes = placement(
                &grid,
                &color,
                &TreeParams {
                    poisson,
                    trees: 1,
                    tree_density: [density; 4],
                    random_seed: 9,
                    ..TreeParams::default()
                },
            );
            let cells = auto_cells(&codes, cols);
            let set: std::collections::HashSet<_> = cells.iter().copied().collect();
            let pairs = cells
                .iter()
                .filter(|&&(r, c)| set.contains(&(r + 1, c)))
                .count()
                + cells
                    .iter()
                    .filter(|&&(r, c)| set.contains(&(r, c + 1)))
                    .count();
            (cells.len(), pairs)
        };
        for density in [64, 90, 128] {
            let (_, classic) = adjacent(false, density);
            let (count, enhanced) = adjacent(true, density);
            let expected = 10_000.0 * density as f64 / 256.0;
            assert!((count as f64 - expected).abs() <= expected * 0.02 + 1.0);
            assert!(
                enhanced * 2 < classic,
                "density {density}: classic {classic} pairs, enhanced {enhanced}"
            );
        }
        // Below the lattice jamming limit there are none at all.
        assert_eq!(adjacent(true, 60).1, 0);
    }

    #[test]
    fn user_trees_and_houses_keep_their_cells() {
        let grid = Grid::new(40, 40);
        let color = flat(UNDER_BASE, 40, 40);
        let (rows, cols) = placement_shape(&grid);
        let params = TreeParams {
            poisson: true,
            user_trees: vec![
                [5, 5, USER_TREE_BASE as i32 + 1],
                [7, 31, USER_TREE_BASE as i32 + 3],
                [rows as i32 + 9, 2, USER_TREE_BASE as i32],
                [-2, 4, USER_TREE_BASE as i32],
            ],
            house_cells: vec![[10, 10], [cols as i32 + 4, 7]],
            ..params(5, 50)
        };
        let codes = placement(&grid, &color, &params);
        assert_eq!(codes[5 * cols + 5], USER_TREE_BASE + 1);
        assert_eq!(codes[31 * cols + 7], USER_TREE_BASE + 3);
        assert_eq!(codes[10 * cols + 10], 0, "a house owns its cell");
        assert!(!auto_cells(&codes, cols).is_empty());
        // No auto tree is packed against a user tree either: the fixed tree
        // seeds the same exclusion radius.
        let r = radius(50, params.grid_dx, params.grid_dy);
        for (row, col) in auto_cells(&codes, cols) {
            for (user_row, user_col) in [(5, 5), (31, 7)] {
                assert!(
                    squared_distance((row, col), (user_row, user_col), 30.0, 30.0) >= r * r - 1e-6
                );
            }
        }
        // The user trees are not lost when the layer is off.
        let off = TreeParams { trees: 0, ..params };
        assert!(placement(&grid, &color, &off).iter().all(|code| *code == 0));
    }

    #[test]
    fn the_stored_code_path_ignores_poisson() {
        let grid = Grid::new(12, 12);
        let (rows, cols) = placement_shape(&grid);
        let mut stored = vec![0u8; rows * cols];
        stored[2 * cols + 3] = TREE_BASE + 3;
        stored[6 * cols + 7] = TREE_BASE + 1;
        let params = TreeParams {
            trees: 1,
            poisson: true,
            tree_density: [0; 4],
            ..TreeParams::default()
        };
        assert_eq!(placement_stored(&grid, &stored, &params), stored);
    }

    #[test]
    fn flag_off_is_byte_identical_to_the_classic_pass() {
        for seed in [0, 42, -7] {
            for density in [0, 25, 50, 128, 256, 1000] {
                let grid = Grid::new(18, 15);
                let mut color = flat(UNDER_BASE, 18, 15);
                for (index, slot) in color.iter_mut().enumerate() {
                    *slot = UNDER_BASE + (index % 4) as u8;
                }
                let params = TreeParams {
                    trees: 1,
                    tree_density: [density; 4],
                    random_seed: seed,
                    user_trees: vec![[3, 4, USER_TREE_BASE as i32 + 2]],
                    house_cells: vec![[8, 8]],
                    poisson: false,
                    ..TreeParams::default()
                };
                assert_eq!(
                    placement(&grid, &color, &params),
                    classic_reference(&grid, &color, &params),
                    "seed {seed}, density {density}"
                );
            }
        }
    }

    #[test]
    fn empty_tiny_and_short_inputs_do_not_trap() {
        for (width, height) in [(0, 0), (0, 5), (5, 0), (1, 1), (2, 2)] {
            let grid = Grid::new(width, height);
            let color = flat(UNDER_BASE, width, height);
            let params = TreeParams {
                poisson: true,
                ..params(3, 256)
            };
            let (rows, cols) = placement_shape(&grid);
            let codes = placement(&grid, &color, &params);
            assert_eq!(codes.len(), rows * cols);
        }
        // A short colour map is read as empty rather than trapping.
        let grid = Grid::new(6, 6);
        let params = TreeParams {
            poisson: true,
            ..params(3, 50)
        };
        assert!(placement(&grid, &[], &params).iter().all(|code| *code == 0));
    }

    #[test]
    fn zones_species_and_non_forest_slots_follow_the_classic_rules() {
        let grid = {
            let mut grid = Grid::new(16, 12);
            // A cliff spike makes its own cell and its three neighbours
            // ineligible through the classic slope test.
            grid.set(6, 6, 1_000);
            grid
        };
        let stride = grid.full_width();
        let mut color = flat(UNDER_BASE, 16, 12);
        for row in 0..grid.height() {
            for col in 0..grid.width() {
                color[row * stride + col] = UNDER_BASE + (col % 4) as u8;
            }
        }
        // A road and a water cell are not under-tree slots.
        color[2 * stride + 2] = 0x58;
        color[9 * stride + 9] = 0x33;
        let mut lists = [0i32; 16];
        // Zone 0 palm, zone 1 oak, zone 2 cactus; zone 3 has density 0.
        for (zone, bit) in [1, 2, 4].into_iter().enumerate() {
            for slot in 0..4 {
                lists[zone * 4 + slot] = bit;
            }
        }
        let params = TreeParams {
            poisson: true,
            trees: 1,
            tree_density: [256, 256, 256, 0],
            zone_lists: lists,
            ..TreeParams::default()
        };
        let codes = placement(&grid, &color, &params);
        let (_, cols) = placement_shape(&grid);
        assert_eq!(codes[2 * cols + 2], 0, "road");
        assert_eq!(codes[9 * cols + 9], 0, "water");
        assert_eq!(codes[6 * cols + 6], 0, "cliff spike");
        for (index, code) in codes.iter().enumerate() {
            if !(TREE_BASE..=TREE_BASE + 3).contains(code) {
                continue;
            }
            let zone = (index % cols) % 4;
            assert!(zone < 3, "zone 3 has density 0");
            assert_eq!(*code, TREE_BASE + zone as u8);
        }
        // The far field still has trees, so the exclusions above are local.
        assert!(!auto_cells(&codes, cols).is_empty());
    }

    #[test]
    fn hostile_parameters_do_not_trap_or_hang() {
        let grid = Grid::new(8, 8);
        let color = flat(UNDER_BASE, 8, 8);
        for density in [i32::MIN, -1, 0, i32::MAX] {
            for (dx, dy) in [
                (0.0, 0.0),
                (-5.0, 30.0),
                (f64::NAN, 30.0),
                (f64::INFINITY, 30.0),
                (1e-12, 1e12),
            ] {
                let params = TreeParams {
                    poisson: true,
                    user_trees: vec![[i32::MAX, i32::MIN, USER_TREE_BASE as i32], [2, 2, 0x48]],
                    house_cells: vec![[i32::MAX, 0], [4, 4]],
                    ..TreeParams {
                        trees: 1,
                        tree_density: [density; 4],
                        grid_dx: dx,
                        grid_dy: dy,
                        ..TreeParams::default()
                    }
                };
                let (rows, cols) = placement_shape(&grid);
                let codes = placement(&grid, &color, &params);
                assert_eq!(codes.len(), rows * cols);
            }
        }
    }

    // --- ecological placement (ECOLOGICAL_TREES) -----------------------------

    /// A mixed-zone, rolling test landscape with a user tree and a house.
    fn ecology_fixture() -> (Grid, Vec<u8>) {
        let (w, h) = (40usize, 36usize);
        let mut grid = Grid::new(w, h);
        for row in 0..h + 2 {
            for col in 0..w + 2 {
                let x = col as f64 / 6.0;
                let y = row as f64 / 5.0;
                let z = 40.0 * (x.sin() * y.cos()) + 2.0 * row as f64;
                grid.set(row, col, z.round() as i16);
            }
        }
        let mut color = flat(UNDER_BASE, w, h);
        for (index, slot) in color.iter_mut().enumerate() {
            *slot = UNDER_BASE + ((index / 7) % 4) as u8;
            if index % 37 == 0 {
                *slot = 0x10; // a non-forest slot
            }
        }
        (grid, color)
    }

    #[test]
    fn suitability_one_everywhere_reproduces_the_poisson_result_exactly() {
        let (grid, color) = ecology_fixture();
        for seed in [0, 42, -7] {
            for density in [10, 50, 128, 256] {
                let params = TreeParams {
                    poisson: true,
                    user_trees: vec![[3, 4, USER_TREE_BASE as i32 + 1]],
                    house_cells: vec![[9, 9]],
                    ..params(seed, density)
                };
                let (rows, cols) = placement_shape(&grid);
                let mut reference = vec![0u8; rows * cols];
                let occupied = apply_user_trees(&mut reference, rows, cols, &params);
                let mut ones = reference.clone();
                place(&grid, &color, &params, &occupied, &mut reference, None);
                let suitability = vec![1.0f64; rows * cols];
                place(
                    &grid,
                    &color,
                    &params,
                    &occupied,
                    &mut ones,
                    Some(&suitability),
                );
                assert_eq!(ones, reference, "seed {seed}, density {density}");
                // And the public path with the flag off is the same Poisson set.
                assert_eq!(placement(&grid, &color, &params), reference);
            }
        }
    }

    #[test]
    fn ecology_flag_off_leaves_the_poisson_pass_unchanged() {
        let (grid, color) = ecology_fixture();
        let base = TreeParams {
            poisson: true,
            ..params(5, 80)
        };
        let ecology_off = TreeParams {
            tree_ecology: [1.0, 10.0, -1.0],
            ..base.clone()
        };
        let wet = vec![0u8; grid.data().len()];
        assert_eq!(
            crate::trees::placement_with_wetness(&grid, &color, &ecology_off, Some(&wet)),
            placement(&grid, &color, &base)
        );
    }

    #[test]
    fn zero_wetness_on_a_dry_ridge_lowers_the_count() {
        // A ridge along x = mid: everything is forest and gently sloped.
        let (w, h) = (48usize, 40usize);
        let mut grid = Grid::new(w, h);
        for row in 0..h + 2 {
            for col in 0..w + 2 {
                let d = (col as i32 - (w / 2) as i32).abs();
                grid.set(row, col, (200 - 6 * d) as i16);
            }
        }
        let color = flat(UNDER_BASE, w, h);
        let params = TreeParams {
            poisson: true,
            ecology: true,
            tree_ecology: [0.8, 90.0, 0.0],
            ..params(11, 100)
        };
        let count = |wetness: &[u8]| {
            auto_cells(
                &crate::trees::placement_with_wetness(&grid, &color, &params, Some(wetness)),
                w + 1,
            )
            .len()
        };
        let wet = vec![140u8; grid.data().len()]; // twi 15.5: saturated
        let dry = vec![0u8; grid.data().len()]; // twi −2: bone dry
        let wet_count = count(&wet);
        let dry_count = count(&dry);
        assert!(wet_count > 0);
        assert!(
            (dry_count as f64) < 0.5 * wet_count as f64,
            "dry {dry_count} vs wet {wet_count}"
        );
    }

    #[test]
    fn ecological_count_follows_density_times_mean_suitability() {
        let (w, h) = (60usize, 60usize);
        let grid = Grid::new(w, h);
        let color = flat(UNDER_BASE, w, h);
        let p = params(3, 64);
        let (rows, cols) = placement_shape(&grid);
        // Half the map at suitability 0.25, half at 1.
        let suitability: Vec<f64> = (0..rows * cols)
            .map(|i| if (i % cols) < w / 2 { 0.25 } else { 1.0 })
            .collect();
        let params = TreeParams { poisson: true, ..p };
        let mut codes = vec![0u8; rows * cols];
        let occupied = apply_user_trees(&mut codes, rows, cols, &params);
        place(
            &grid,
            &color,
            &params,
            &occupied,
            &mut codes,
            Some(&suitability),
        );
        let cells = auto_cells(&codes, cols);
        let left = cells.iter().filter(|(_, c)| *c < w / 2).count() as f64;
        let right = cells.iter().filter(|(_, c)| *c >= w / 2).count() as f64;
        // Expected: 0.25·(64/256)·1800 ≈ 112 on the left, 450 on the right.
        assert!(left > 60.0 && left < 170.0, "left {left} right {right}");
        assert!(right > 380.0 && right < 520.0, "left {left} right {right}");
    }

    #[test]
    fn ecological_placement_is_deterministic_and_seeded() {
        let (grid, color) = ecology_fixture();
        let params = TreeParams {
            poisson: true,
            ecology: true,
            ..params(9, 120)
        };
        let wetness: Vec<u8> = (0..grid.data().len())
            .map(|i| (i * 7 % 120) as u8)
            .collect();
        let a = crate::trees::placement_with_wetness(&grid, &color, &params, Some(&wetness));
        let b = crate::trees::placement_with_wetness(&grid, &color, &params, Some(&wetness));
        assert_eq!(a, b);
        let other = TreeParams {
            random_seed: 10,
            ..params.clone()
        };
        assert_ne!(
            a,
            crate::trees::placement_with_wetness(&grid, &color, &other, Some(&wetness))
        );
        // Stale-length wetness is ignored (moisture term 1), not a trap.
        let short = vec![0u8; 3];
        let without = crate::trees::placement_with_wetness(&grid, &color, &params, None);
        assert_eq!(
            crate::trees::placement_with_wetness(&grid, &color, &params, Some(&short)),
            without
        );
    }
}
