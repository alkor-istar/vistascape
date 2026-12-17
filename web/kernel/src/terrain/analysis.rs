//! Terrain analysis (Enhanced derived data): flow accumulation, wetness,
//! slope and curvature, packed into the `uTerrainAux` layers the renderer
//! uploads (`web/src/render/terrainAux.ts`).
//!
//! The analysis is **derived** from the final grid (after every edit and the
//! sea level), never stored in a scene: the web side caches it by the grid's
//! state key plus the vertical scale, the sea level and the spacing
//! (`web/src/scene/terrainAnalysis.ts`), and computes it on the kernel's
//! generation lane, cancellable like a long edit.
//!
//! ## Lattice
//!
//! The working samples `0..=w × 0..=h` of the grid's `(h+2)·(w+2)` buffer.
//! Elevations in metres are `sample · vertical_scale`; columns step by
//! `spacing_x`, rows by `spacing_y` (row + 1 is "north", +y).
//!
//! ## Flow
//!
//! 1. **Outlets**: the border ring (rows `0`/`h`, columns `0`/`w`) and, when a
//!    water-slot map is given, every water sample (`0x33..=0x37`). Outlets
//!    receive flow and pass none on.
//! 2. **Priority flood** (Barnes et al. 2014): starting from the outlets, a
//!    min-heap on `(filled elevation, insertion order)` visits every sample
//!    once; a sample's *filled* elevation is `max(own, filled of the sample
//!    that reached it)`, its *parent*. Depressions are thereby filled to their
//!    spill level and every sample drains. A sample at or below the level
//!    being drained joins it through a FIFO queue instead of the heap
//!    (Barnes' "improved" variant), so a flat drains along breadth-first paths
//!    towards its outlet; heap ties pop first-in first-out.
//! 3. **MFD accumulation** (Freeman 1991, exponent 1): in reverse pop order,
//!    each non-outlet sample hands its accumulation (itself = 1 cell plus
//!    everything it received) to its strictly lower neighbours (on the filled
//!    surface), in proportion to `drop / distance`; a sample with none (a
//!    flat or a filled pit) hands all of it to its parent. Every receiver pops
//!    earlier than its donor, so one pass is exact. The exponent is 1 rather
//!    than Freeman's 1.1 because `powf` is not bit-identical across targets.
//!
//! Every cell's unit ends in exactly one outlet, so the outlets' total is the
//! sample count (up to `f32` rounding of the shares).
//!
//! ## Local terms (3×3 fit)
//!
//! Second-order finite differences (Evans–Young) on the raw (unfilled)
//! surface, with the lattice edge clamped: `p = ∂z/∂x`, `q = ∂z/∂y`,
//! `r = ∂²z/∂x²`, `t = ∂²z/∂y²`, `s = ∂²z/∂x∂y`, `g² = p² + q²`.
//! - slope `tan β = g`;
//! - mean curvature `−((1+q²)r − 2pqs + (1+p²)t) / (2(1+g²)^{3/2})`;
//! - profile curvature `−(p²r + 2pqs + q²t) / (g²(1+g²)^{3/2})`;
//! - plan curvature `−(q²r − 2pqs + p²t) / g³`.
//!
//! All three are in 1/m and **positive on convex** ground (domes, ridges),
//! negative on concave ground (bowls, valleys). Profile and plan curvature are
//! 0 where `g² < 1e-12` (no direction).
//!
//! **Wetness** is the topographic wetness index `ln(a / max(tan β, 0.001))`
//! with `a = accumulation · √(spacing_x · spacing_y)` the specific catchment
//! area in metres.
//!
//! ## The packed layers ([`terrain_aux`])
//!
//! [`AUX_LAYERS`] layers of RGBA8, each `(h+2)·(w+2)` texels in the grid's
//! buffer layout (zero on the spare last row and column), layer-major:
//!
//! | layer.channel | content | encoding (byte `b`) |
//! | --- | --- | --- |
//! | 0.R | flow: specific catchment area `a` (m) | `b = clamp(round(8·log2 a), 0, 255)`, `a = 2^(b/8)` |
//! | 0.G | wetness index | `b = clamp(round(8·(twi + 2)), 0, 255)`, `twi = b/8 − 2` |
//! | 0.B | mean curvature κ (1/m) | `signed(κ)` |
//! | 0.A | ambient occlusion | `round(255·ao)` with the horizon bake, else 255 |
//! | 1.R | deposition (m) | `b = clamp(round(32·d), 0, 255)` (erosion map, or the proxy) |
//! | 1.G | water depth | 0, reserved for the water milestone |
//! | 1.B | slope `tan β` | `b = round(255·g/(1+g))`, `g = b/(255 − b)` |
//! | 1.A | profile curvature κ (1/m) | `signed(κ)` |
//! | 2.RGBA | horizon E, NE, N, NW (horizon bake only) | `round(255·sin h)`, `h ≥ 0` |
//! | 3.RGBA | horizon W, SW, S, SE (horizon bake only) | likewise |
//!
//! The horizon bake (Enhanced `terrainAo`, [`terrain_aux_with`], `horizon.rs`)
//! is optional: without it there are two layers and 0.A is 255.
//!
//! `signed(κ) = 128 + round(127·y)`, `y = x/(1+|x|)`, `x = κ/`[`CURVATURE_SCALE`];
//! inverse `κ = CURVATURE_SCALE · y/(1−|y|)`, `y = (b − 128)/127`.
//!
//! Deposition: the hydraulic erosion's map (already in 1/32 m units) when one
//! describes the grid; otherwise the proxy `d = max(0, −κ_mean)/CURVATURE_SCALE
//! · log2(accumulation)/8` metres (concave ground with a catchment).
//!
//! ## Determinism
//!
//! `f32` only, fixed visit and accumulation orders, only `+ − × ÷`, `sqrt`,
//! `floor`/`round` and integer ops (logarithms are a fixed series on the
//! mantissa, [`ln`]), so native and wasm results are bit-identical: the
//! golden hash in `tests` is asserted by `web/tests/unit/terrain-analysis.test.ts`
//! against the wasm kernel too.

use std::cmp::Ordering;
use std::collections::{BinaryHeap, VecDeque};

use crate::grid::Grid;
use crate::progress::Progress;

use super::horizon;

/// Layers [`terrain_aux`] fills. Later analyses (horizon angles) append
/// layers after these; the shader indexes `layer · tiles + tile`.
pub const AUX_LAYERS: usize = 2;
/// Layers [`terrain_aux_with`] fills with the horizon bake on.
pub const AUX_LAYERS_WITH_HORIZON: usize = AUX_LAYERS + horizon::HORIZON_LAYERS;
/// The curvature that encodes as `128 ± 63.5` (1/m).
pub const CURVATURE_SCALE: f32 = 0.01;
/// The smallest slope the wetness index divides by.
pub const MIN_WETNESS_SLOPE: f32 = 0.001;
/// Deposition units per metre (the hydraulic erosion's map uses the same).
pub const DEPOSITION_UNITS_PER_METRE: f32 = 32.0;
/// Heap pops (and accumulation steps) per progress tick.
const NODES_PER_TICK: usize = 1 << 16;
/// Rows per progress tick while packing.
const ROWS_PER_TICK: usize = 32;
const WATER_FIRST: u8 = 0x33;
const WATER_LAST: u8 = 0x37;

/// Neighbour offsets `(dc, dr)`, in the fixed order every pass uses.
const NEIGHBOURS: [(isize, isize); 8] = [
    (-1, -1),
    (0, -1),
    (1, -1),
    (-1, 0),
    (1, 0),
    (-1, 1),
    (0, 1),
    (1, 1),
];
const ROOT: u8 = 8;
const UNVISITED: u8 = 255;

/// The analysis inputs besides the grid.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct AnalysisParams {
    /// Cell size in metres along columns (x) and rows (y).
    pub spacing_x: f32,
    pub spacing_y: f32,
    /// The render-time vertical scale: metres per stored unit.
    pub vertical_scale: f32,
}

fn validate(grid: &Grid, params: &AnalysisParams) -> Result<(), String> {
    if grid.width() == 0 || grid.height() == 0 {
        return Err("terrain analysis needs a grid of at least 1x1 cells".to_string());
    }
    for (name, value) in [("x", params.spacing_x), ("y", params.spacing_y)] {
        if !value.is_finite() || value <= 0.0 {
            return Err(format!(
                "terrain analysis spacing {name} must be a positive number of metres"
            ));
        }
    }
    if !params.vertical_scale.is_finite() {
        return Err("terrain analysis vertical scale must be finite".to_string());
    }
    Ok(())
}

/// Natural logarithm from `+ − × ÷` only (bit-identical on every target).
/// `x` must be positive and finite; non-positive input returns `-inf`.
pub fn ln(x: f32) -> f32 {
    if x <= 0.0 || x.is_nan() {
        return f32::NEG_INFINITY;
    }
    if x.is_infinite() {
        return x;
    }
    // Normalise subnormals first.
    let (x, bias) = if x < f32::MIN_POSITIVE {
        (x * 8_388_608.0, -23)
    } else {
        (x, 0)
    };
    let bits = x.to_bits();
    let mut exponent = ((bits >> 23) & 0xff) as i32 - 127 + bias;
    let mut m = f32::from_bits((bits & 0x007f_ffff) | 0x3f80_0000);
    if m > core::f32::consts::SQRT_2 {
        m *= 0.5;
        exponent += 1;
    }
    // ln m = 2·atanh(t), |t| ≤ 0.1716.
    let t = (m - 1.0) / (m + 1.0);
    let t2 = t * t;
    let series = t
        * (2.0
            + t2 * (2.0 / 3.0
                + t2 * (2.0 / 5.0 + t2 * (2.0 / 7.0 + t2 * (2.0 / 9.0 + t2 * (2.0 / 11.0))))));
    series + exponent as f32 * core::f32::consts::LN_2
}

/// `log2(x)` through [`ln`].
pub fn log2(x: f32) -> f32 {
    ln(x) / core::f32::consts::LN_2
}

/// Metres at lattice sample `(r, c)`, clamped to the working area.
fn z_at(grid: &Grid, scale: f32, r: isize, c: isize) -> f32 {
    let r = r.clamp(0, grid.height() as isize) as usize;
    let c = c.clamp(0, grid.width() as isize) as usize;
    grid.get(r, c) as f32 * scale
}

/// The 3×3-fit terms at one sample (module comment, "Local terms").
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Local {
    /// `tan β`.
    pub slope: f32,
    /// Curvatures in 1/m, positive on convex ground.
    pub mean: f32,
    pub profile: f32,
    pub plan: f32,
}

/// The local terms at lattice sample `(row, col)`.
pub fn local_terms(grid: &Grid, params: &AnalysisParams, row: usize, col: usize) -> Local {
    let (r, c) = (row as isize, col as isize);
    let s = params.vertical_scale;
    let z = |dr: isize, dc: isize| z_at(grid, s, r + dr, c + dc);
    let (dx, dy) = (params.spacing_x, params.spacing_y);
    let z0 = z(0, 0);
    let (ze, zw, zn, zs) = (z(0, 1), z(0, -1), z(1, 0), z(-1, 0));
    let p = (ze - zw) / (2.0 * dx);
    let q = (zn - zs) / (2.0 * dy);
    let rr = (ze - 2.0 * z0 + zw) / (dx * dx);
    let tt = (zn - 2.0 * z0 + zs) / (dy * dy);
    let ss = (z(1, 1) - z(1, -1) - z(-1, 1) + z(-1, -1)) / (4.0 * dx * dy);
    let g2 = p * p + q * q;
    let w = 1.0 + g2;
    let w32 = w * w.sqrt();
    let mean = -((1.0 + q * q) * rr - 2.0 * p * q * ss + (1.0 + p * p) * tt) / (2.0 * w32);
    let (profile, plan) = if g2 < 1e-12 {
        (0.0, 0.0)
    } else {
        let g = g2.sqrt();
        (
            -(p * p * rr + 2.0 * p * q * ss + q * q * tt) / (g2 * w32),
            -(q * q * rr - 2.0 * p * q * ss + p * p * tt) / (g2 * g),
        )
    };
    Local {
        slope: g2.sqrt(),
        mean,
        profile,
        plan,
    }
}

/// The flow result over the `(w+1)·(h+1)` lattice (index `row·(w+1) + col`).
#[derive(Clone, Debug, PartialEq)]
pub struct Flow {
    /// Upslope cells draining through each sample, itself included (≥ 1).
    pub accumulation: Vec<f32>,
    /// True for the outlets (border ring and water).
    pub outlet: Vec<bool>,
}

#[derive(Clone, Copy)]
struct Entry {
    key: f32,
    seq: u32,
    index: u32,
}

impl PartialEq for Entry {
    fn eq(&self, other: &Self) -> bool {
        self.cmp(other) == Ordering::Equal
    }
}
impl Eq for Entry {}
impl PartialOrd for Entry {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}
impl Ord for Entry {
    /// Reversed, so `BinaryHeap` pops the lowest key, then the earliest push.
    fn cmp(&self, other: &Self) -> Ordering {
        other
            .key
            .total_cmp(&self.key)
            .then(other.seq.cmp(&self.seq))
    }
}

fn is_water(slot: u8) -> bool {
    (WATER_FIRST..=WATER_LAST).contains(&slot)
}

/// Ticks [`terrain_aux`] (and [`flow`]) report for a `w × h` grid.
pub fn progress_units(w: usize, h: usize) -> u32 {
    let nodes = (w + 1) * (h + 1);
    (2 * nodes.div_ceil(NODES_PER_TICK) + (h + 1).div_ceil(ROWS_PER_TICK)) as u32
}

/// Ticks [`terrain_aux_with`] reports; `horizon` adds the horizon bake's.
pub fn progress_units_with(w: usize, h: usize, horizon: bool) -> u32 {
    progress_units(w, h)
        + if horizon {
            horizon::progress_units(w, h)
        } else {
            0
        }
}

/// Priority flood plus MFD accumulation (module comment, "Flow"). `water` is
/// a water-slot map in buffer layout, or empty for none.
pub fn flow(
    grid: &Grid,
    params: &AnalysisParams,
    water: &[u8],
    progress: &mut Progress,
) -> Result<Flow, String> {
    validate(grid, params)?;
    let (w, h) = (grid.width(), grid.height());
    let stride = w + 2;
    if !water.is_empty() && water.len() != stride * (h + 2) {
        return Err(format!(
            "water map is {} bytes, expected {}",
            water.len(),
            stride * (h + 2)
        ));
    }
    let cols = w + 1;
    let n = cols * (h + 1);
    let s = params.vertical_scale;
    let (dx, dy) = (params.spacing_x, params.spacing_y);
    let diagonal = (dx * dx + dy * dy).sqrt();
    let distance = |k: usize| -> f32 {
        let (dc, dr) = NEIGHBOURS[k];
        match (dc != 0, dr != 0) {
            (true, true) => diagonal,
            (true, false) => dx,
            _ => dy,
        }
    };

    let mut filled = vec![0.0f32; n];
    let mut parent = vec![UNVISITED; n];
    let mut outlet = vec![false; n];
    let mut order: Vec<u32> = Vec::with_capacity(n);
    let mut heap = BinaryHeap::new();
    let mut seq = 0u32;
    for r in 0..=h {
        for c in 0..=w {
            let border = r == 0 || r == h || c == 0 || c == w;
            if border || (!water.is_empty() && is_water(water[r * stride + c])) {
                let i = r * cols + c;
                outlet[i] = true;
                parent[i] = ROOT;
                filled[i] = grid.get(r, c) as f32 * s;
                heap.push(Entry {
                    key: filled[i],
                    seq,
                    index: i as u32,
                });
                seq = seq.wrapping_add(1);
            }
        }
    }
    // Barnes' improved flood: a neighbour at or below the current key joins
    // the same level (a flat, or a depression being filled) through a FIFO
    // queue, which drains before the heap pops again, so most samples never
    // touch the heap. Keys still pop in non-decreasing order.
    let mut level: VecDeque<u32> = VecDeque::new();
    loop {
        let (key, index) = if let Some(index) = level.pop_front() {
            (filled[index as usize], index)
        } else if let Some(entry) = heap.pop() {
            (entry.key, entry.index)
        } else {
            break;
        };
        let i = index as usize;
        order.push(index);
        if order.len().is_multiple_of(NODES_PER_TICK) {
            progress.tick()?;
        }
        let (r, c) = ((i / cols) as isize, (i % cols) as isize);
        for (k, &(dc, dr)) in NEIGHBOURS.iter().enumerate() {
            let (nr, nc) = (r + dr, c + dc);
            if nr < 0 || nc < 0 || nr > h as isize || nc > w as isize {
                continue;
            }
            let j = nr as usize * cols + nc as usize;
            if parent[j] != UNVISITED {
                continue;
            }
            // The parent lies in the opposite direction from the child.
            parent[j] = 7 - k as u8;
            let own = grid.data()[nr as usize * stride + nc as usize] as f32 * s;
            if own > key {
                filled[j] = own;
                heap.push(Entry {
                    key: own,
                    seq,
                    index: j as u32,
                });
                seq = seq.wrapping_add(1);
            } else {
                filled[j] = key;
                level.push_back(j as u32);
            }
        }
    }
    drop(heap);
    // Pad the tick count to the full flood share.
    for _ in order.len() / NODES_PER_TICK..n.div_ceil(NODES_PER_TICK) {
        progress.tick()?;
    }

    let mut accumulation = vec![1.0f32; n];
    for (step, &index) in order.iter().rev().enumerate() {
        if (step + 1).is_multiple_of(NODES_PER_TICK) {
            progress.tick()?;
        }
        let i = index as usize;
        if outlet[i] {
            continue;
        }
        let (r, c) = ((i / cols) as isize, (i % cols) as isize);
        let here = filled[i];
        let mut weights = [0.0f32; 8];
        let mut total = 0.0f32;
        for (k, &(dc, dr)) in NEIGHBOURS.iter().enumerate() {
            let (nr, nc) = (r + dr, c + dc);
            // Interior samples always have all eight neighbours.
            let j = nr as usize * cols + nc as usize;
            if filled[j] < here {
                weights[k] = (here - filled[j]) / distance(k);
                total += weights[k];
            }
        }
        let a = accumulation[i];
        if total > 0.0 {
            for (k, &(dc, dr)) in NEIGHBOURS.iter().enumerate() {
                if weights[k] > 0.0 {
                    let j = (r + dr) as usize * cols + (c + dc) as usize;
                    accumulation[j] += a * (weights[k] / total);
                }
            }
        } else {
            let (dc, dr) = NEIGHBOURS[parent[i] as usize];
            let j = (r + dr) as usize * cols + (c + dc) as usize;
            accumulation[j] += a;
        }
    }
    for _ in n / NODES_PER_TICK..n.div_ceil(NODES_PER_TICK) {
        progress.tick()?;
    }
    Ok(Flow {
        accumulation,
        outlet,
    })
}

/// The wetness index for an accumulation and a slope (module comment).
pub fn wetness(accumulation: f32, slope: f32, params: &AnalysisParams) -> f32 {
    let cell = (params.spacing_x * params.spacing_y).sqrt();
    let tan = if slope > MIN_WETNESS_SLOPE {
        slope
    } else {
        MIN_WETNESS_SLOPE
    };
    ln(accumulation * cell / tan)
}

fn byte(value: f32) -> u8 {
    value.round().clamp(0.0, 255.0) as u8
}

/// `signed(κ)` of the layer table.
pub fn encode_curvature(kappa: f32) -> u8 {
    let x = kappa / CURVATURE_SCALE;
    let y = x / (1.0 + x.abs());
    byte(128.0 + 127.0 * y)
}

/// `round(255·g/(1+g))`.
pub fn encode_slope(slope: f32) -> u8 {
    byte(255.0 * slope / (1.0 + slope))
}

/// The deposition proxy in metres (module comment).
pub fn deposition_proxy(mean_curvature: f32, accumulation: f32) -> f32 {
    let concave = if mean_curvature < 0.0 {
        -mean_curvature
    } else {
        0.0
    };
    concave / CURVATURE_SCALE * log2(accumulation) / 8.0
}

/// The packed `uTerrainAux` layers (module comment, "The packed layers").
///
/// `water` is the sea level's water-slot map (outlets; empty for none) and
/// `deposition` the hydraulic erosion's map (empty for the proxy), both in
/// the grid's buffer layout.
pub fn terrain_aux(
    grid: &Grid,
    params: &AnalysisParams,
    water: &[u8],
    deposition: &[u8],
    progress: &mut Progress,
) -> Result<Vec<u8>, String> {
    terrain_aux_with(grid, params, water, deposition, false, progress)
}

/// [`terrain_aux`], plus with `horizon` the terrain AO in 0.A and the eight
/// horizon angles in layers 2–3 ([`AUX_LAYERS_WITH_HORIZON`] layers in all;
/// `horizon.rs`). Without it the result is exactly [`terrain_aux`]'s.
pub fn terrain_aux_with(
    grid: &Grid,
    params: &AnalysisParams,
    water: &[u8],
    deposition: &[u8],
    horizon: bool,
    progress: &mut Progress,
) -> Result<Vec<u8>, String> {
    validate(grid, params)?;
    let (w, h) = (grid.width(), grid.height());
    let stride = w + 2;
    let samples = stride * (h + 2);
    if !deposition.is_empty() && deposition.len() != samples {
        return Err(format!(
            "deposition map is {} bytes, expected {samples}",
            deposition.len()
        ));
    }
    let flow = flow(grid, params, water, progress)?;
    let cols = w + 1;
    let layer = samples * 4;
    let layers = if horizon {
        AUX_LAYERS_WITH_HORIZON
    } else {
        AUX_LAYERS
    };
    let mut out = vec![0u8; layer * layers];
    let cell = (params.spacing_x * params.spacing_y).sqrt();
    for r in 0..=h {
        if r % ROWS_PER_TICK == 0 {
            progress.tick()?;
        }
        for c in 0..=w {
            let acc = flow.accumulation[r * cols + c];
            let local = local_terms(grid, params, r, c);
            let b = (r * stride + c) * 4;
            out[b] = byte(8.0 * log2(acc * cell));
            out[b + 1] = byte(8.0 * (wetness(acc, local.slope, params) + 2.0));
            out[b + 2] = encode_curvature(local.mean);
            out[b + 3] = 255;
            let l1 = layer + b;
            out[l1] = if deposition.is_empty() {
                byte(DEPOSITION_UNITS_PER_METRE * deposition_proxy(local.mean, acc))
            } else {
                deposition[r * stride + c]
            };
            out[l1 + 1] = 0;
            out[l1 + 2] = encode_slope(local.slope);
            out[l1 + 3] = encode_curvature(local.profile);
        }
    }
    if horizon {
        let baked = horizon::horizon_bytes(grid, params, progress)?;
        horizon::write_layers(grid, &baked, &mut out, layer, AUX_LAYERS);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::progress::{ProgressSink, CANCELLED};

    fn grid(w: usize, h: usize, value: impl Fn(usize, usize) -> f32) -> Grid {
        let mut g = Grid::new(w, h);
        for r in 0..=h + 1 {
            for c in 0..=w + 1 {
                g.set(r, c, value(r.min(h), c.min(w)).round() as i16);
            }
        }
        g
    }

    fn params() -> AnalysisParams {
        AnalysisParams {
            spacing_x: 30.0,
            spacing_y: 30.0,
            vertical_scale: 1.0,
        }
    }

    fn run_flow(g: &Grid, water: &[u8]) -> Flow {
        let mut sink = ();
        let total = progress_units(g.width(), g.height());
        flow(g, &params(), water, &mut Progress::new(&mut sink, total)).expect("flows")
    }

    fn run_aux(g: &Grid, deposition: &[u8]) -> Vec<u8> {
        let mut sink = ();
        let total = progress_units(g.width(), g.height());
        terrain_aux(
            g,
            &params(),
            &[],
            deposition,
            &mut Progress::new(&mut sink, total),
        )
        .expect("analyses")
    }

    fn outlet_total(f: &Flow) -> f64 {
        f.accumulation
            .iter()
            .zip(&f.outlet)
            .filter(|(_, &o)| o)
            .map(|(&a, _)| a as f64)
            .sum()
    }

    fn fnv1a(bytes: &[u8]) -> u64 {
        let mut hash = 0xcbf2_9ce4_8422_2325u64;
        for &byte in bytes {
            hash ^= byte as u64;
            hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
        }
        hash
    }

    #[test]
    fn ln_matches_the_library_closely() {
        for x in [
            1e-30f32,
            1e-6,
            0.1,
            0.5,
            1.0,
            1.5,
            2.0,
            core::f32::consts::E,
            10.0,
            1e6,
            3e38,
        ] {
            let want = (x as f64).ln();
            assert!(
                ((ln(x) as f64) - want).abs() <= 2e-6 * want.abs().max(1.0),
                "ln({x}) = {} want {want}",
                ln(x)
            );
        }
        assert_eq!(ln(1.0), 0.0);
        assert_eq!(ln(0.0), f32::NEG_INFINITY);
        assert!((log2(1024.0) - 10.0).abs() < 1e-5);
    }

    #[test]
    fn a_tilted_plane_accumulates_linearly_downslope() {
        // Falls towards row h; rows run 0..=32, so interior row r has r - 1
        // upslope interior rows plus itself (row 0 is a border outlet).
        let (w, h) = (128, 32);
        let g = grid(w, h, |r, _| 2000.0 - 20.0 * r as f32);
        let f = run_flow(&g, &[]);
        let cols = w + 1;
        let mid = w / 2;
        for r in 1..h {
            let a = f.accumulation[r * cols + mid];
            assert!((a - r as f32).abs() < 1e-3 * r as f32, "row {r}: {a}");
        }
        // The bottom outlet collects the column above it.
        assert!((f.accumulation[h * cols + mid] - h as f32).abs() < 1e-2);
    }

    #[test]
    fn the_outlets_receive_every_cell() {
        for g in [
            grid(64, 48, |r, c| 1000.0 - 7.0 * r as f32 - 3.0 * c as f32),
            cone(65, 65),
            v_valley(64, 64),
            pit(33, 33),
        ] {
            let f = run_flow(&g, &[]);
            let n = ((g.width() + 1) * (g.height() + 1)) as f64;
            let total = outlet_total(&f);
            assert!((total - n).abs() < 1e-3 * n, "outlets {total} of {n}");
        }
    }

    fn cone(w: usize, h: usize) -> Grid {
        let (cr, cc) = (h as f32 / 2.0, w as f32 / 2.0);
        grid(w, h, |r, c| {
            let d = ((r as f32 - cr).powi(2) + (c as f32 - cc).powi(2)).sqrt();
            3000.0 - 40.0 * d
        })
    }

    fn v_valley(w: usize, h: usize) -> Grid {
        let mid = w as f32 / 2.0;
        grid(w, h, |r, c| {
            500.0 + 30.0 * (c as f32 - mid).abs() + 10.0 * (h - r) as f32
        })
    }

    fn pit(w: usize, h: usize) -> Grid {
        let (cr, cc) = (h as f32 / 2.0, w as f32 / 2.0);
        grid(w, h, |r, c| {
            let d = ((r as f32 - cr).powi(2) + (c as f32 - cc).powi(2)).sqrt();
            // A bowl with a rim: the centre is far below the edges.
            200.0 + 30.0 * d - if d < 4.0 { 300.0 } else { 0.0 }
        })
    }

    #[test]
    fn a_cone_sheds_from_its_apex() {
        let g = cone(65, 65);
        let f = run_flow(&g, &[]);
        let cols = 66;
        // The apex receives nothing; flow grows (diverging) down every ray.
        assert_eq!(f.accumulation[32 * cols + 32], 1.0);
        let mut previous = 0.0;
        for c in 33..65 {
            let a = f.accumulation[32 * cols + c];
            assert!(a >= previous, "column {c}: {a} < {previous}");
            previous = a;
        }
        // Divergent: the flank sample far from the apex drains a narrow wedge.
        assert!(previous < 64.0);
    }

    #[test]
    fn a_v_valley_concentrates_flow_on_its_axis() {
        let (w, h) = (64, 64);
        let g = v_valley(w, h);
        let f = run_flow(&g, &[]);
        let cols = w + 1;
        let axis = w / 2;
        let last = h - 1;
        let on = f.accumulation[last * cols + axis];
        let off = f.accumulation[last * cols + axis - 8];
        assert!(on > 20.0 * off, "axis {on}, flank {off}");
        // Nearly every interior cell above the last row reaches the axis.
        let interior = ((w - 1) * (last - 1)) as f32;
        assert!(on > 0.8 * interior, "axis {on} of {interior}");
    }

    #[test]
    fn a_pit_is_filled_and_drains() {
        let g = pit(33, 33);
        let f = run_flow(&g, &[]);
        assert!(f.accumulation.iter().all(|a| a.is_finite() && *a >= 1.0));
        let aux = run_aux(&g, &[]);
        assert_eq!(aux.len(), 35 * 35 * 4 * AUX_LAYERS);
    }

    #[test]
    fn water_samples_are_outlets() {
        let (w, h) = (32, 32);
        let g = grid(w, h, |r, _| 1000.0 - 10.0 * r as f32);
        let mut water = vec![0u8; (w + 2) * (h + 2)];
        // A sea row across row 16: nothing passes it.
        for c in 0..=w {
            water[16 * (w + 2) + c] = 0x33;
        }
        let f = run_flow(&g, &water);
        assert!(f.outlet[16 * (w + 1) + 16]);
        assert_eq!(f.accumulation[17 * (w + 1) + 16], 1.0);
    }

    #[test]
    fn curvature_signs_on_a_dome_and_a_bowl() {
        let dome = grid(32, 32, |r, c| {
            let (y, x) = (r as f32 - 16.0, c as f32 - 16.0);
            1000.0 - 2.0 * (x * x + y * y)
        });
        let bowl = grid(32, 32, |r, c| {
            let (y, x) = (r as f32 - 16.0, c as f32 - 16.0);
            1000.0 + 2.0 * (x * x + y * y)
        });
        for (r, c) in [(16, 16), (16, 22), (20, 12)] {
            let d = local_terms(&dome, &params(), r, c);
            let b = local_terms(&bowl, &params(), r, c);
            assert!(d.mean > 0.0 && b.mean < 0.0, "mean at {r},{c}: {d:?} {b:?}");
            if (r, c) != (16, 16) {
                assert!(d.profile > 0.0 && b.profile < 0.0, "profile {d:?} {b:?}");
                assert!(d.plan > 0.0 && b.plan < 0.0, "plan {d:?} {b:?}");
            }
        }
        assert!(encode_curvature(local_terms(&dome, &params(), 16, 16).mean) > 128);
        assert!(encode_curvature(local_terms(&bowl, &params(), 16, 16).mean) < 128);
        // A plane has none.
        let plane = grid(8, 8, |r, c| 100.0 + 3.0 * r as f32 + 2.0 * c as f32);
        let p = local_terms(&plane, &params(), 4, 4);
        assert_eq!((p.mean, p.profile, p.plan), (0.0, 0.0, 0.0));
        assert!((p.slope - (13.0f32).sqrt() / 30.0).abs() < 1e-6);
    }

    #[test]
    fn encodings_round_trip() {
        assert_eq!(encode_curvature(0.0), 128);
        assert_eq!(encode_slope(0.0), 0);
        assert_eq!(encode_slope(1.0), 128);
        let b = encode_curvature(CURVATURE_SCALE);
        assert!(b == 191 || b == 192);
        assert_eq!(byte(8.0 * log2(1024.0)), 80);
    }

    #[test]
    fn the_layers_hold_the_documented_channels() {
        let (w, h) = (40, 30);
        let g = v_valley(w, h);
        let aux = run_aux(&g, &[]);
        let stride = w + 2;
        let layer = stride * (h + 2) * 4;
        let at =
            |l: usize, r: usize, c: usize, ch: usize| aux[l * layer + (r * stride + c) * 4 + ch];
        // AO placeholder and the reserved water depth.
        assert_eq!(at(0, 10, 10, 3), 255);
        assert_eq!(at(1, 10, 10, 1), 0);
        // The spare row and column stay zero.
        assert_eq!(at(0, h + 1, 3, 3), 0);
        assert_eq!(at(1, 3, w + 1, 2), 0);
        // The axis is wetter and carries more flow than the flank.
        assert!(at(0, 25, 20, 0) > at(0, 25, 12, 0));
        assert!(at(0, 25, 20, 1) > at(0, 25, 12, 1));
        // The valley floor is concave; the flank is planar.
        assert!(at(0, 25, 20, 2) < 128);
        assert_eq!(at(0, 25, 12, 2), 128);
        // The proxy deposits on the concave axis only.
        assert!(at(1, 25, 20, 0) > 0);
        assert_eq!(at(1, 25, 12, 0), 0);
        // A supplied deposition map replaces the proxy verbatim.
        let mut map = vec![0u8; stride * (h + 2)];
        map[5 * stride + 7] = 77;
        let with = run_aux(&g, &map);
        assert_eq!(with[layer + (5 * stride + 7) * 4], 77);
        assert_eq!(with[layer + (25 * stride + 20) * 4], 0);
    }

    #[test]
    fn it_rejects_bad_inputs() {
        let g = v_valley(8, 8);
        let mut sink = ();
        let bad = AnalysisParams {
            spacing_x: 0.0,
            ..params()
        };
        assert!(terrain_aux(&g, &bad, &[], &[], &mut Progress::new(&mut sink, 1)).is_err());
        assert!(terrain_aux(
            &g,
            &params(),
            &[],
            &[1, 2],
            &mut Progress::new(&mut sink, 1)
        )
        .is_err());
        assert!(terrain_aux(
            &g,
            &params(),
            &[0; 3],
            &[],
            &mut Progress::new(&mut sink, 1)
        )
        .is_err());
    }

    struct CancelAfter(u32);
    impl ProgressSink for CancelAfter {
        fn report(&mut self, _fraction: f32) -> bool {
            self.0 = self.0.saturating_sub(1);
            self.0 > 0
        }
    }

    #[test]
    fn it_reports_progress_and_cancels() {
        let g = v_valley(300, 300);
        let total = progress_units(300, 300);
        let mut counter = CancelAfter(u32::MAX);
        terrain_aux(
            &g,
            &params(),
            &[],
            &[],
            &mut Progress::new(&mut counter, total),
        )
        .unwrap();
        assert_eq!(u32::MAX - counter.0, total);
        let mut cancel = CancelAfter(2);
        let err = terrain_aux(
            &g,
            &params(),
            &[],
            &[],
            &mut Progress::new(&mut cancel, total),
        )
        .unwrap_err();
        assert_eq!(err, CANCELLED);
    }

    /// The cross-target parity case: `web/tests/unit/terrain-analysis.test.ts`
    /// builds the same input and asserts the same digest over the wasm result.
    const GOLDEN_AUX: &str = "f109fb963a980a1e";

    pub(super) fn golden_input() -> Grid {
        let mut g = Grid::new(128, 128);
        for r in 0..=129 {
            for c in 0..=129 {
                let (rr, cc) = (r.min(128) as i32, c.min(128) as i32);
                let ridge = 1800 - 40 * (rr - 64).abs() - 15 * (cc - 40).abs();
                g.set(r, c, (ridge.max(0) + (rr * 7 + cc * 13) % 41 * 3) as i16);
            }
        }
        g
    }

    #[test]
    fn it_is_deterministic_and_matches_the_golden_hash() {
        let g = golden_input();
        let p = AnalysisParams {
            spacing_x: 30.0,
            spacing_y: 25.0,
            vertical_scale: 1.5,
        };
        let mut sink = ();
        let run = |sink: &mut ()| {
            terrain_aux(
                &g,
                &p,
                &[],
                &[],
                &mut Progress::new(sink, progress_units(128, 128)),
            )
            .unwrap()
        };
        let a = run(&mut sink);
        assert_eq!(a, run(&mut sink));
        assert_eq!(format!("{:016x}", fnv1a(&a)), GOLDEN_AUX);
    }

    /// The horizon variant of the parity case (same input and parameters).
    const GOLDEN_AUX_HORIZON: &str = "1ce31edfe14fef0b";

    fn run_aux_horizon(g: &Grid, p: &AnalysisParams) -> Vec<u8> {
        let mut sink = ();
        let total = progress_units_with(g.width(), g.height(), true);
        terrain_aux_with(g, p, &[], &[], true, &mut Progress::new(&mut sink, total)).unwrap()
    }

    #[test]
    fn the_horizon_bake_adds_ao_and_two_layers_and_matches_the_golden_hash() {
        let g = golden_input();
        let p = AnalysisParams {
            spacing_x: 30.0,
            spacing_y: 25.0,
            vertical_scale: 1.5,
        };
        let plain = {
            let mut sink = ();
            terrain_aux(
                &g,
                &p,
                &[],
                &[],
                &mut Progress::new(&mut sink, progress_units(128, 128)),
            )
            .unwrap()
        };
        let with = run_aux_horizon(&g, &p);
        assert_eq!(with, run_aux_horizon(&g, &p));
        let layer = 130 * 130 * 4;
        assert_eq!(with.len(), layer * AUX_LAYERS_WITH_HORIZON);
        // Everything but 0.A is the plain analysis.
        for (i, (&a, &b)) in plain.iter().zip(&with).enumerate() {
            if i < layer && i % 4 == 3 {
                continue;
            }
            assert_eq!(a, b, "byte {i}");
        }
        // The ridge crest (row 64) sees open sky; the foot of the ridge is
        // occluded towards it.
        let ao = |r: usize, c: usize| with[(r * 130 + c) * 4 + 3];
        assert!(ao(64, 40) > ao(10, 40), "{} {}", ao(64, 40), ao(10, 40));
        // Looking north (direction 2, layer 2.B) from the south foot the
        // ridge rises; looking south (direction 6, layer 3.B) it does not.
        let north = with[2 * layer + (10 * 130 + 40) * 4 + 2];
        let south = with[3 * layer + (10 * 130 + 40) * 4 + 2];
        assert!(north > south + 20, "north {north}, south {south}");
        assert_eq!(format!("{:016x}", fnv1a(&with)), GOLDEN_AUX_HORIZON);
    }

    #[test]
    fn the_horizon_bake_reports_progress_and_cancels() {
        let g = v_valley(300, 300);
        let total = progress_units_with(300, 300, true);
        assert!(total > progress_units(300, 300));
        let mut counter = CancelAfter(u32::MAX);
        terrain_aux_with(
            &g,
            &params(),
            &[],
            &[],
            true,
            &mut Progress::new(&mut counter, total),
        )
        .unwrap();
        assert_eq!(u32::MAX - counter.0, total);
        // Cancelled inside the march (after the flow and the packing).
        let mut cancel = CancelAfter(total - 1);
        let err = terrain_aux_with(
            &g,
            &params(),
            &[],
            &[],
            true,
            &mut Progress::new(&mut cancel, total),
        )
        .unwrap_err();
        assert_eq!(err, CANCELLED);
    }

    #[test]
    #[ignore = "timing: cargo test --release --lib horizon_timing -- --ignored --nocapture"]
    fn horizon_timing() {
        for n in [1024usize, 2048, 4096] {
            let source = crate::generation::GenerateParams {
                seed: 12345,
                size: n,
                roughness: 100,
                divisor: 1,
                island: false,
            };
            let g = crate::generation::generate_with(&source, &mut ()).unwrap();
            let start = std::time::Instant::now();
            let mut sink = ();
            let baked = horizon::horizon_bytes(
                &g,
                &params(),
                &mut Progress::new(&mut sink, horizon::progress_units(n, n)),
            )
            .unwrap();
            println!(
                "{n}²: {:.3} s (stride {})",
                start.elapsed().as_secs_f64(),
                baked.step
            );
        }
    }

    #[test]
    #[ignore = "timing: cargo test --release --lib analysis_timing -- --ignored --nocapture"]
    fn analysis_timing() {
        for n in [256usize, 1024, 2048] {
            let source = crate::generation::GenerateParams {
                seed: 12345,
                size: n,
                roughness: 100,
                divisor: 1,
                island: false,
            };
            let g = crate::generation::generate_with(&source, &mut ()).unwrap();
            let start = std::time::Instant::now();
            run_aux(&g, &[]);
            println!("{n}²: {:.3} s", start.elapsed().as_secs_f64());
        }
    }
}
