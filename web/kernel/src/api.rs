//! The wasm-bindgen surface the worker calls.
//!
//! Every export is a thin, typed wrapper around the pure functions in
//! `generation`, `terrain` and `export`: grids cross the boundary as
//! `Int16Array` (`Vec<i16>`), results are returned with their dimensions, and
//! nothing is kept in module state except the cancellation tokens.

use std::cell::RefCell;
use std::collections::HashSet;

use wasm_bindgen::prelude::*;

use crate::generation::{self, rng::Lcg, GenerateParams, ValleyParams};
use crate::grid::Grid;
use crate::progress::{Progress, ProgressSink};
use crate::terrain::{self, tools, Edit};

thread_local! {
    /// Tokens the main thread asked to cancel (`cancel(token)`).
    static CANCELLED_TOKENS: RefCell<HashSet<u32>> = RefCell::new(HashSet::new());
}

/// A grid on its way to JavaScript: working dimensions plus the
/// `(h+2)*(w+2)` sample buffer.
#[wasm_bindgen]
pub struct TerrainGrid {
    width: u32,
    height: u32,
    data: Vec<i16>,
    /// An edit's deposition map (`terrain::EditAux`), empty for every other
    /// result.
    deposition: Vec<u8>,
}

#[wasm_bindgen]
impl TerrainGrid {
    /// Working width (buffer width is `width + 2`).
    #[wasm_bindgen(getter)]
    pub fn width(&self) -> u32 {
        self.width
    }

    /// Working height (buffer height is `height + 2`).
    #[wasm_bindgen(getter)]
    pub fn height(&self) -> u32 {
        self.height
    }

    /// The `(h+2)*(w+2)` int16 samples, row-major — **moved out** of the
    /// handle, leaving it empty.
    ///
    /// This is the accessor the worker reads: a `#[wasm_bindgen(getter)]`
    /// returning `Vec<i16>` has to `clone()` the buffer (wasm-bindgen cannot
    /// hand out the `Vec` it borrows), so every result crossed the boundary
    /// twice — once in the wasm heap, once in the `Int16Array` the generated
    /// glue copies out of it. Taking the `Vec` removes the first copy; the
    /// glue's own copy out of linear memory is unavoidable.
    pub fn take_data(&mut self) -> Vec<i16> {
        std::mem::take(&mut self.data)
    }

    /// The hydraulic erosion's deposition map, one `u8` per buffer sample
    /// (`(h+2)*(w+2)`, `terrain/erosion.rs`) — **moved out** like
    /// [`TerrainGrid::take_data`]. Empty for any other result.
    pub fn take_deposition(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.deposition)
    }
}

impl From<Grid> for TerrainGrid {
    fn from(grid: Grid) -> Self {
        Self {
            width: grid.width() as u32,
            height: grid.height() as u32,
            data: grid.into_data(),
            deposition: Vec::new(),
        }
    }
}

impl From<(Grid, terrain::EditAux)> for TerrainGrid {
    fn from((grid, aux): (Grid, terrain::EditAux)) -> Self {
        Self {
            deposition: aux.deposition.unwrap_or_default(),
            ..Self::from(grid)
        }
    }
}

fn js_error(message: impl Into<String>) -> JsValue {
    JsValue::from_str(&message.into())
}

/// A grid for the terrain tools, which index `w - 1` / `h - 1`, so a zero
/// working dimension is refused here (`Grid::from_data` itself accepts it).
fn grid_from(data: Vec<i16>, width: u32, height: u32) -> Result<Grid, JsValue> {
    if width == 0 || height == 0 {
        return Err(js_error(format!(
            "grid {width}x{height} has a zero dimension"
        )));
    }
    Grid::from_data(width as usize, height as usize, data).map_err(js_error)
}

fn finish(result: Result<Grid, String>) -> Result<TerrainGrid, JsValue> {
    result.map(TerrainGrid::from).map_err(js_error)
}

/// Parse a JSON parameter block.
fn from_json<T: serde::de::DeserializeOwned>(text: &str) -> Result<T, JsValue> {
    serde_json::from_str(text).map_err(|e| js_error(e.to_string()))
}

/// Run a terrain tool with a silent, never-cancelling progress counter of
/// `total` units.
fn without_progress<T>(total: u32, run: impl FnOnce(&mut Progress) -> T) -> T {
    let mut sink = ();
    run(&mut Progress::new(&mut sink, total))
}

/// The document's placed objects, flattened to `[col, row, code]` triples.
fn object_cells(objects: &[i32]) -> Result<Vec<[i32; 3]>, JsValue> {
    let (cells, rest) = objects.as_chunks::<3>();
    if !rest.is_empty() {
        return Err(js_error(format!(
            "objects must be [col, row, code] triples, got {} values",
            objects.len()
        )));
    }
    Ok(cells.to_vec())
}

/// Ask the running operation with this token to stop at its next row.
#[wasm_bindgen]
pub fn cancel(token: u32) {
    CANCELLED_TOKENS.with(|tokens| {
        tokens.borrow_mut().insert(token);
    });
}

/// Forget a token once its operation has finished, so the set cannot grow.
#[wasm_bindgen]
pub fn release_cancel_token(token: u32) {
    CANCELLED_TOKENS.with(|tokens| {
        tokens.borrow_mut().remove(&token);
    });
}

/// Forwards progress to a JavaScript callback (throttled to 2 % steps) and
/// answers `false` when the token has been cancelled.
struct JsProgress {
    token: u32,
    callback: Option<js_sys::Function>,
    last: f32,
}

impl ProgressSink for JsProgress {
    fn report(&mut self, fraction: f32) -> bool {
        if self.token != 0 && CANCELLED_TOKENS.with(|tokens| tokens.borrow().contains(&self.token))
        {
            return false;
        }
        if let Some(callback) = &self.callback {
            if fraction >= 1.0 || fraction - self.last >= 0.02 {
                self.last = fraction;
                let _ = callback.call1(&JsValue::NULL, &JsValue::from_f64(fraction as f64));
            }
        }
        true
    }
}

fn progress_sink(token: u32, callback: Option<js_sys::Function>) -> JsProgress {
    JsProgress {
        token,
        callback,
        last: 0.0,
    }
}

/// Run one **generation-lane job**: `run` receives a sink that forwards
/// progress to `progress` (throttled) and makes the next `Progress::tick`
/// return `Err(CANCELLED)` once `cancel(token)` was called; the token is
/// released afterwards, whatever the outcome. `token` 0 disables cancellation.
///
/// `generate` and every long-running terrain edit use it. A long edit's export
/// takes `token: u32, progress: Option<js_sys::Function>` as its last two
/// arguments and is a one-liner over `terrain::apply`:
///
/// ```text
/// let grid = grid_from(data, width, height)?;
/// finish(run_job(token, progress, |sink| terrain::apply(&grid, seed, &edit, sink)))
/// ```
///
/// The worker routes the call (`src/kernel/editLanes.ts`); in practice a cancel
/// terminates the lane's worker, and the token check is the in-kernel backstop.
fn run_job<T>(
    token: u32,
    progress: Option<js_sys::Function>,
    run: impl FnOnce(&mut dyn ProgressSink) -> Result<T, String>,
) -> Result<T, String> {
    let mut sink = progress_sink(token, progress);
    let result = run(&mut sink);
    release_cancel_token(token);
    result
}

/// Rule 11, script path: the seed `.SCR` `GenerateFractal`/`RandomSeed` store
/// for a typed argument (32-bit-float round-trip). The Creation screen's seed
/// field stores its integer exactly and does not need this.
#[wasm_bindgen]
pub fn stored_seed(seed: i32) -> i32 {
    generation::parse_seed(seed)
}

/// Generate a fractal grid (driver ). `token` 0 disables
/// cancellation; `progress` is an optional `(fraction: number) => void`.
#[wasm_bindgen]
pub fn generate(
    seed: i32,
    size: u32,
    roughness: i32,
    divisor: u32,
    island: bool,
    token: u32,
    progress: Option<js_sys::Function>,
) -> Result<TerrainGrid, JsValue> {
    let params = GenerateParams {
        seed,
        size: size as usize,
        roughness,
        divisor,
        island,
    };
    finish(run_job(token, progress, |sink| {
        generation::generate_with(&params, sink)
    }))
}

/// Roughen / `.SCR` `Fractalize` (rules 8–9) at the given feature size.
#[wasm_bindgen]
pub fn fractalize(
    data: Vec<i16>,
    width: u32,
    height: u32,
    roughness: i32,
    divisor: u32,
    seed: i32,
) -> Result<TerrainGrid, JsValue> {
    let grid = grid_from(data, width, height)?;
    finish(terrain::apply(
        &grid,
        seed,
        &Edit::Fractalize { roughness, divisor },
        &mut (),
    ))
}

/// Stretch (rule 10) with the current valley parameters.
#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn stretch(
    data: Vec<i16>,
    width: u32,
    height: u32,
    divisor: u32,
    valley_effect: bool,
    valley_width: i32,
    valley_strength: i32,
    cell_x: f64,
    cell_y: f64,
) -> Result<TerrainGrid, JsValue> {
    let grid = grid_from(data, width, height)?;
    let valley = ValleyParams {
        effect: valley_effect,
        width: valley_width,
        strength: valley_strength,
        cell_x,
        cell_y,
    };
    let (mn, mx) = generation::scan_minmax(&grid);
    finish(without_progress(grid.full_height() as u32, |progress| {
        generation::stretch(&grid, divisor, mn, mx, &valley, progress)
    }))
}

/// Smooth.
#[wasm_bindgen]
pub fn smooth(data: Vec<i16>, width: u32, height: u32) -> Result<TerrainGrid, JsValue> {
    let grid = grid_from(data, width, height)?;
    finish(without_progress(grid.height() as u32, |progress| {
        tools::smooth(&grid, progress)
    }))
}

/// Erode, reseeding stream 0 from `seed`.
#[wasm_bindgen]
pub fn erode(
    data: Vec<i16>,
    width: u32,
    height: u32,
    iterations: u32,
    seed: i32,
) -> Result<TerrainGrid, JsValue> {
    let grid = grid_from(data, width, height)?;
    let mut rng = Lcg::new(seed);
    finish(without_progress(iterations.max(1), |progress| {
        tools::erode(&grid, iterations, &mut rng, progress)
    }))
}

/// Enlarge all.
#[wasm_bindgen]
pub fn enlarge_all(
    data: Vec<i16>,
    width: u32,
    height: u32,
    interpolate: bool,
) -> Result<TerrainGrid, JsValue> {
    let grid = grid_from(data, width, height)?;
    finish(without_progress(
        (2 * grid.full_height()) as u32,
        |progress| tools::enlarge_all(&grid, interpolate, progress),
    ))
}

/// Enlarge section.
#[wasm_bindgen]
pub fn enlarge_section(
    data: Vec<i16>,
    width: u32,
    height: u32,
    x: u32,
    y: u32,
    interpolate: bool,
) -> Result<TerrainGrid, JsValue> {
    let grid = grid_from(data, width, height)?;
    finish(without_progress(grid.full_height() as u32, |progress| {
        tools::enlarge_section(&grid, x as usize, y as usize, interpolate, progress)
    }))
}

/// Shrink.
#[wasm_bindgen]
pub fn shrink(
    data: Vec<i16>,
    width: u32,
    height: u32,
    auto_size: bool,
) -> Result<TerrainGrid, JsValue> {
    let grid = grid_from(data, width, height)?;
    finish(without_progress(
        (grid.height() / 2 + 1) as u32,
        |progress| tools::shrink(&grid, auto_size, progress),
    ))
}

/// Raise (0) or Lower (1) at one cursor cell ( / ).
#[wasm_bindgen]
pub fn brush(
    data: Vec<i16>,
    width: u32,
    height: u32,
    kind: u32,
    col: u32,
    row: u32,
) -> Result<TerrainGrid, JsValue> {
    let grid = grid_from(data, width, height)?;
    let kind = tools::BrushKind::from_code(kind).map_err(js_error)?;
    Ok(tools::brush(&grid, kind, col as usize, row as usize).into())
}

/// One Smudge stroke: `cells` is a flat `[col, row, col, row, …]`.
#[wasm_bindgen]
pub fn smudge(
    data: Vec<i16>,
    width: u32,
    height: u32,
    cells: &[u32],
) -> Result<TerrainGrid, JsValue> {
    let grid = grid_from(data, width, height)?;
    let (pairs, rest) = cells.as_chunks::<2>();
    if !rest.is_empty() {
        return Err(js_error("smudge cells must be col/row pairs"));
    }
    let cells: Vec<(usize, usize)> = pairs
        .iter()
        .map(|pair| (pair[0] as usize, pair[1] as usize))
        .collect();
    Ok(tools::smudge(&grid, &cells).into())
}

/// Vertical scale by an explicit factor.
#[wasm_bindgen]
pub fn vertical_scale(
    data: Vec<i16>,
    width: u32,
    height: u32,
    factor: f64,
) -> Result<TerrainGrid, JsValue> {
    let grid = grid_from(data, width, height)?;
    Ok(tools::vertical_scale(&grid, factor).into())
}

/// Add `offset` metres to every height (negative lowers the terrain).
#[wasm_bindgen]
pub fn offset_heights(
    data: Vec<i16>,
    width: u32,
    height: u32,
    offset: i32,
) -> Result<TerrainGrid, JsValue> {
    let grid = grid_from(data, width, height)?;
    Ok(tools::offset_heights(&grid, offset).into())
}

/// Refine (Enhanced): smooth ×2 / ×4 subdivision with shaped detail
/// (`terrain/refine.rs`). A long edit on the generation lane: `token` 0
/// disables cancellation; `progress` is an optional `(fraction) => void`.
#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn refine_terrain(
    data: Vec<i16>,
    width: u32,
    height: u32,
    factor: u32,
    smoothness: f32,
    peak_sharpness: f32,
    detail: f32,
    decay: f32,
    steep: f32,
    ridged: f32,
    spacing: f32,
    seed: i32,
    token: u32,
    progress: Option<js_sys::Function>,
) -> Result<TerrainGrid, JsValue> {
    let grid = grid_from(data, width, height)?;
    let edit = Edit::Refine(terrain::refine::RefineParams {
        factor,
        smoothness,
        peak_sharpness,
        detail,
        decay,
        steep,
        ridged,
        spacing,
    });
    finish(run_job(token, progress, |sink| {
        terrain::apply(&grid, seed, &edit, sink)
    }))
}

/// Thermal (talus) erosion (Enhanced, `terrain/erosion.rs`): `iterations`
/// Jacobi relaxation passes towards `talus_deg`. A long edit on the generation
/// lane: `token` 0 disables cancellation; `progress` is an optional
/// `(fraction) => void`.
#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn thermal_erode(
    data: Vec<i16>,
    width: u32,
    height: u32,
    iterations: u32,
    talus_deg: f32,
    rate: f32,
    spacing: f32,
    token: u32,
    progress: Option<js_sys::Function>,
) -> Result<TerrainGrid, JsValue> {
    let grid = grid_from(data, width, height)?;
    let edit = Edit::ThermalErosion(terrain::erosion::ThermalParams {
        iterations,
        talus_deg,
        rate,
        spacing,
    });
    finish(run_job(token, progress, |sink| {
        terrain::apply(&grid, 0, &edit, sink)
    }))
}

/// Hydraulic (droplet) erosion (Enhanced, `terrain/erosion.rs`), seeded by the
/// scene `seed`: `droplets` per working cell, each walking with `inertia`,
/// sediment `capacity`, erosion `strength`, `deposition` and `evaporation`
/// rates and an erosion brush of `radius` cells. The result also carries the
/// deposition map (`take_deposition`). A long edit on the generation lane:
/// `token` 0 disables cancellation; `progress` is an optional
/// `(fraction) => void`.
#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn hydraulic_erode(
    data: Vec<i16>,
    width: u32,
    height: u32,
    droplets: f32,
    inertia: f32,
    capacity: f32,
    strength: f32,
    deposition: f32,
    evaporation: f32,
    radius: f32,
    spacing: f32,
    seed: i32,
    token: u32,
    progress: Option<js_sys::Function>,
) -> Result<TerrainGrid, JsValue> {
    let grid = grid_from(data, width, height)?;
    let edit = Edit::HydraulicErosion(terrain::erosion::HydraulicParams {
        droplets,
        inertia,
        capacity,
        strength,
        deposition,
        evaporation,
        radius,
        spacing,
    });
    run_job(token, progress, |sink| {
        terrain::apply_with_aux(&grid, seed, &edit, sink)
    })
    .map(TerrainGrid::from)
    .map_err(js_error)
}

/// The terrain analysis (Enhanced derived data, `terrain/analysis.rs`): flow
/// accumulation, wetness, slope and curvature packed into the
/// `analysis::AUX_LAYERS` RGBA8 layers of `uTerrainAux`, each `(h+2)*(w+2)`
/// texels, layer-major. `water` is the sea level's water-slot map (outlets)
/// and `deposition` the hydraulic erosion's map; either may be empty.
/// `horizon` adds the terrain AO (0.A) and the eight horizon angles (layers
/// 2–3, `terrain/horizon.rs`): `analysis::AUX_LAYERS_WITH_HORIZON` layers. A long
/// job on the generation lane: `token` 0 disables cancellation; `progress` is
/// an optional `(fraction) => void`.
#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn terrain_analysis(
    data: Vec<i16>,
    width: u32,
    height: u32,
    spacing_x: f32,
    spacing_y: f32,
    vertical_scale: f32,
    water: &[u8],
    deposition: &[u8],
    horizon: bool,
    token: u32,
    progress: Option<js_sys::Function>,
) -> Result<Vec<u8>, JsValue> {
    let grid = grid_from(data, width, height)?;
    let params = terrain::analysis::AnalysisParams {
        spacing_x,
        spacing_y,
        vertical_scale,
    };
    let total = terrain::analysis::progress_units_with(grid.width(), grid.height(), horizon);
    run_job(token, progress, |sink| {
        terrain::analysis::terrain_aux_with(
            &grid,
            &params,
            water,
            deposition,
            horizon,
            &mut Progress::new(sink, total),
        )
    })
    .map_err(js_error)
}

/// Set explicit elevations: `cells` is a flat `[col, row, height, …]` list
/// (the water tools' carve edit). Out-of-range cells are ignored.
#[wasm_bindgen]
pub fn carve(
    data: Vec<i16>,
    width: u32,
    height: u32,
    cells: &[i32],
) -> Result<TerrainGrid, JsValue> {
    let grid = grid_from(data, width, height)?;
    finish(tools::carve(&grid, cells))
}

/// ASCII Z export.
#[wasm_bindgen]
pub fn export_ascii_z(data: Vec<i16>, width: u32, height: u32) -> Result<String, JsValue> {
    let grid = grid_from(data, width, height)?;
    Ok(crate::export::ascii_z(&grid))
}

/// Surfer 6 ASCII grid export.
#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn export_grd(
    data: Vec<i16>,
    width: u32,
    height: u32,
    cell_x: f64,
    cell_y: f64,
    origin_x: i32,
    origin_y: i32,
) -> Result<String, JsValue> {
    let grid = grid_from(data, width, height)?;
    let opts = crate::export::ExportOptions {
        cell_x,
        cell_y,
        origin_x,
        origin_y,
        ..crate::export::ExportOptions::default()
    };
    Ok(crate::export::grd(&grid, &opts))
}

/// ASCII DXF export.
#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn export_dxf(
    data: Vec<i16>,
    width: u32,
    height: u32,
    cell_x: f64,
    cell_y: f64,
    origin_x: i32,
    origin_y: i32,
    origin_z: i32,
    overlap: bool,
    max_polygons: u32,
) -> Result<String, JsValue> {
    let grid = grid_from(data, width, height)?;
    let opts = crate::export::ExportOptions {
        cell_x,
        cell_y,
        origin_x,
        origin_y,
        origin_z,
        overlap,
        max_polygons,
    };
    Ok(crate::export::dxf(&grid, &opts))
}

/// The surface colour map (docs/architecture.md rules 1–2): one slot byte
/// per buffer sample, after the cliff pass. `params` is a JSON
/// [`crate::coloring::ColorParams`]. `overlay` is the sea-level edit's
/// water/beach slots (`crate::water::apply_sea_level`), or empty for none; its
/// beach slots go through the cliff pass (a steep beach becomes a cliff slot)
/// while water1-5 and the road slots keep theirs — the renderer's ordering.
#[wasm_bindgen]
pub fn color_map(
    data: Vec<i16>,
    width: u32,
    height: u32,
    params: &str,
    overlay: &[u8],
) -> Result<Vec<u8>, JsValue> {
    let grid = grid_from(data, width, height)?;
    let params: crate::coloring::ColorParams = from_json(params)?;
    check_sample_bytes(&grid, overlay, "color overlay").map_err(js_error)?;
    Ok(crate::coloring::compute_with_overlay(
        &grid, &params, overlay,
    ))
}

/// The shade map (docs/architecture.md rule 3): `shade | (shadowed << 8)`
/// per buffer sample. `params` is a JSON [`crate::shading::ShadeParams`].
///
/// `tree_codes` (the placement map, empty for none) and `tree_params` (a JSON
/// [`crate::trees::TreeParams`]) add the tree shade stamp — bit `0x200` on
/// every planted cell's corners (docs/architecture.md rule 10). `objects` is
/// the document's placed objects flattened to `[col, row, code]` triples (the
/// same shape [`house_instances`] takes); the house part of the stamp
/// (docs/architecture.md rule 9) runs after the tree one.
#[wasm_bindgen]
pub fn shade_map(
    data: Vec<i16>,
    width: u32,
    height: u32,
    params: &str,
    tree_codes: &[u8],
    tree_params: &str,
    objects: &[i32],
) -> Result<Vec<u16>, JsValue> {
    let grid = grid_from(data, width, height)?;
    let params: crate::shading::ShadeParams = from_json(params)?;
    let cells = object_cells(objects)?;
    if !tree_codes.is_empty() {
        check_tree_codes(&grid, tree_codes)?;
    }
    let mut shade = crate::shading::shade_map(&grid, &params);
    let trees: Option<crate::trees::TreeParams> = if tree_codes.is_empty() && objects.is_empty() {
        None
    } else {
        Some(from_json(tree_params)?)
    };
    if let Some(trees) = &trees {
        // The stamp's sun argument is the shade map's own unit sun vector
        // (rule 9's `light_x`/`light_y`), derived from the same parameters the
        // normals use.  shifts both the tree and house4 samples by it
        // (TR13), so both stamps take the same vector.
        let sun = crate::shading::sun_vector(params.sun_azimuth, params.sun_declination);
        if !tree_codes.is_empty() {
            crate::trees::stamp_shadow(&grid, tree_codes, &mut shade, sun, trees);
        }
        crate::objects::stamp_house_shadow(&grid, &cells, &mut shade, sun, trees);
    }
    Ok(shade)
}

/// The tree placement map (docs/architecture.md rule 2): one object code per
/// cell (`0` = none, `0x22..=0x25` = an auto-planted palm/oak/cactus/pine,
/// `0x3c..=0x3f` = a user-placed one), `(h+1) * (w+1)` bytes. The document's
/// user-placed trees and houses arrive in `params` (`user_trees`,
/// `house_cells`).
///
/// The pass reads the **pre-cliff** colour map (it runs before the cliff pass
/// in the renderer). With `color_params` (a JSON
/// [`crate::coloring::ColorParams`]) the kernel builds that map itself from the
/// grid and `overlay` (the water/road slots, empty for none) and ignores
/// `color_map`; with an empty `color_params` it reads `color_map` as given (an
/// imported file's own colour map, which has no pre-cliff form).
///
/// `stored_codes`, when not empty, is the auto-tree map the loaded file's
/// colour map stored (`(h+1) * (w+1)` codes, `0` for none): the renderer draws
/// those verbatim and never re-plants while the map is current
/// (open-questions-static §3, [`crate::trees::placement_stored`]). It takes the
/// place of both `color_map` and `color_params`; the document's user trees and
/// houses still apply.
#[allow(clippy::too_many_arguments)]
#[wasm_bindgen]
pub fn tree_placement(
    data: Vec<i16>,
    width: u32,
    height: u32,
    color_map: &[u8],
    params: &str,
    color_params: &str,
    overlay: &[u8],
    stored_codes: &[u8],
    wetness: &[u8],
) -> Result<Vec<u8>, JsValue> {
    let grid = grid_from(data, width, height)?;
    let params: crate::trees::TreeParams = from_json(params)?;
    check_sample_bytes(&grid, overlay, "tree overlay").map_err(js_error)?;
    // The ecological pass's wetness layer (`uTerrainAux` 0.G); empty = none.
    check_sample_bytes(&grid, wetness, "tree wetness").map_err(js_error)?;
    let wetness = (!wetness.is_empty()).then_some(wetness);
    if !stored_codes.is_empty() {
        check_tree_codes(&grid, stored_codes)?;
        return Ok(crate::trees::placement_stored(&grid, stored_codes, &params));
    }
    if color_params.is_empty() {
        return Ok(crate::trees::placement_with_wetness(
            &grid, color_map, &params, wetness,
        ));
    }
    let color: crate::coloring::ColorParams = from_json(color_params)?;
    let zone = crate::coloring::zone_map_with_overlay(&grid, &color, overlay);
    Ok(crate::trees::placement_with_wetness(
        &grid, &zone, &params, wetness,
    ))
}

/// An error unless `bytes` is empty (the "none" sentinel) or one byte per grid
/// buffer sample. The colour overlay and the river's water slice used to be
/// dropped silently when their length was stale after Enlarge/Shrink (a wrong
/// render with no error, unlike `tree_codes`); empty still means "none".
fn check_sample_bytes(grid: &Grid, bytes: &[u8], what: &str) -> Result<(), String> {
    let expected = grid.data().len();
    if bytes.is_empty() || bytes.len() == expected {
        Ok(())
    } else {
        Err(format!(
            "{what} must be empty or {expected} bytes, got {}",
            bytes.len()
        ))
    }
}

/// An error unless `codes` is a placement map for `grid` (`(h+1) * (w+1)`
/// bytes): the tree passes index it by cell, so a stale map would trap the
/// worker instead of failing the call.
fn check_tree_codes(grid: &Grid, codes: &[u8]) -> Result<(), JsValue> {
    let (rows, cols) = crate::trees::placement_shape(grid);
    if codes.len() == rows * cols {
        Ok(())
    } else {
        Err(js_error(format!(
            "tree codes must be {rows} x {cols} = {} bytes, got {}",
            rows * cols,
            codes.len()
        )))
    }
}

/// The per-tree prologue (rule 5) as instance records: `x, y, z, scale,
/// jitterA, jitterB, jitterC, yaw, species, variant` per planted tree (auto or
/// user-placed).
#[wasm_bindgen]
pub fn tree_instances(
    data: Vec<i16>,
    width: u32,
    height: u32,
    codes: &[u8],
    params: &str,
) -> Result<Vec<f32>, JsValue> {
    let grid = grid_from(data, width, height)?;
    check_tree_codes(&grid, codes)?;
    let params: crate::trees::TreeParams = from_json(params)?;
    let trees = crate::trees::trees(&grid, codes, &params);
    Ok(crate::trees::instances(&trees, &params))
}

/// The extra instance records of multi-tree cells (zone density above 256,
/// Poisson placement only; see `crate::trees::extra_trees`), in the same layout
/// as [`tree_instances`]. `color_map`/`color_params`/`overlay` resolve the zone
/// map exactly as [`tree_placement`] does; `codes` is that placement's map.
#[allow(clippy::too_many_arguments)]
#[wasm_bindgen]
pub fn tree_extra_instances(
    data: Vec<i16>,
    width: u32,
    height: u32,
    color_map: &[u8],
    codes: &[u8],
    params: &str,
    color_params: &str,
    overlay: &[u8],
) -> Result<Vec<f32>, JsValue> {
    let grid = grid_from(data, width, height)?;
    check_tree_codes(&grid, codes)?;
    check_sample_bytes(&grid, overlay, "tree overlay").map_err(js_error)?;
    let params: crate::trees::TreeParams = from_json(params)?;
    let trees = if color_params.is_empty() {
        crate::trees::extra_trees(&grid, color_map, codes, &params)
    } else {
        let color: crate::coloring::ColorParams = from_json(color_params)?;
        let zone = crate::coloring::zone_map_with_overlay(&grid, &color, overlay);
        crate::trees::extra_trees(&grid, &zone, codes, &params)
    };
    Ok(crate::trees::instances(&trees, &params))
}

/// The mesh templates (rules 6–7) packed for the renderer: `version, count`,
/// then per template `species, depth, vertexCount, indexCount`, the vertices
/// (`x, y, z, slot`) and the indices. See `crate::trees::pack_templates`.
#[wasm_bindgen]
pub fn tree_templates(params: &str) -> Result<Vec<f32>, JsValue> {
    let params: crate::trees::TreeParams = from_json(params)?;
    Ok(crate::trees::pack_templates(&crate::trees::templates(
        &params,
    )))
}

/// The packed house templates (docs/architecture.md rule 4): `version,
/// count`, then per code `code, gable, vertexCount, indexCount`, the vertices
/// (`x, y, z, nx, ny, nz, face, u, v`) and the indices. One unit house per code
/// `0x48..=0x4b`; see `crate::objects::pack_templates`.
#[wasm_bindgen]
pub fn house_templates() -> Vec<f32> {
    crate::objects::pack_templates(&crate::objects::templates())
}

/// The house instances (rule 3/4) as records of `x, y, z, a, b, h, code, r1,
/// r2, r3` floats per placed house. `objects` is the document's list flattened
/// to `[col, row, code]` triples (wasm-bindgen has no fixed-size array
/// parameter); `params` is a JSON [`crate::objects::ObjectParams`].
#[wasm_bindgen]
pub fn house_instances(
    data: Vec<i16>,
    width: u32,
    height: u32,
    objects: &[i32],
    params: &str,
) -> Result<Vec<f32>, JsValue> {
    let grid = grid_from(data, width, height)?;
    let params: crate::objects::ObjectParams = from_json(params)?;
    let cells = object_cells(objects)?;
    Ok(crate::objects::instances(&grid, &cells, &params))
}

/// The sea-level edit's result: the shifted heights plus the water/beach slots
/// (docs/architecture.md rule 6).
#[wasm_bindgen]
pub struct SeaLevelGrid {
    heights: Vec<i16>,
    slots: Vec<u8>,
}

#[wasm_bindgen]
impl SeaLevelGrid {
    /// The `(h+2)*(w+2)` int16 samples, shifted down by the sea level, moved
    /// out of the handle (see [`TerrainGrid::take_data`]).
    pub fn take_heights(&mut self) -> Vec<i16> {
        std::mem::take(&mut self.heights)
    }

    /// One slot byte per buffer sample (0 on land), moved out of the handle.
    pub fn take_slots(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.slots)
    }
}

/// Apply a sea level to the grid: flatten below the level, mark
/// the shore and the depth-graded water slots, shift the buffer down and force
/// the beach to height 1. `seed` seeds the shore jitter's RNG.
#[wasm_bindgen]
pub fn sea_level(
    data: Vec<i16>,
    width: u32,
    height: u32,
    sea: i32,
    seed: u32,
) -> Result<SeaLevelGrid, JsValue> {
    let grid = grid_from(data, width, height)?;
    let result = crate::water::apply_sea_level(&grid, sea, seed);
    Ok(SeaLevelGrid {
        heights: result.heights,
        slots: result.slots,
    })
}

/// A water tool's result (D7 §6): the edited heights plus one slot per buffer
/// sample (0x33–0x37 where the tool marked the cell, 0 elsewhere).
#[wasm_bindgen]
pub struct WaterToolGrid {
    heights: Vec<i16>,
    slots: Vec<u8>,
    steps: u32,
}

#[wasm_bindgen]
impl WaterToolGrid {
    /// The edited `(h+2)*(w+2)` int16 samples, moved out of the handle (see
    /// [`TerrainGrid::take_data`]).
    pub fn take_heights(&mut self) -> Vec<i16> {
        std::mem::take(&mut self.heights)
    }

    /// One slot byte per buffer sample (0 where the tool left the cell alone),
    /// moved out of the handle.
    pub fn take_slots(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.slots)
    }

    /// River walker visits (0 for a lake).
    #[wasm_bindgen(getter)]
    pub fn steps(&self) -> u32 {
        self.steps
    }
}

impl From<crate::water_tools::WaterToolResult> for WaterToolGrid {
    fn from(result: crate::water_tools::WaterToolResult) -> Self {
        Self {
            heights: result.heights,
            slots: result.slots,
            steps: result.steps.min(u32::MAX as usize) as u32,
        }
    }
}

/// Create lake (, D7 §6.1/6.3): flood from `(col, row)` at `level`.
#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn make_lake(
    data: Vec<i16>,
    width: u32,
    height: u32,
    col: u32,
    row: u32,
    level: i32,
    cell_x: f32,
    cell_y: f32,
    seed: u32,
) -> Result<WaterToolGrid, JsValue> {
    let grid = grid_from(data, width, height)?;
    Ok(crate::water_tools::make_lake(
        &grid,
        col as usize,
        row as usize,
        level,
        (cell_x, cell_y),
        seed,
    )
    .into())
}

/// Create river (, D7 §6.2/6.3): walk from `(col, row)`. `water`
/// is the current slot per buffer sample (empty: no water).
#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn make_river(
    data: Vec<i16>,
    width: u32,
    height: u32,
    water: &[u8],
    col: u32,
    row: u32,
    cell_x: f32,
    cell_y: f32,
    seed: u32,
) -> Result<WaterToolGrid, JsValue> {
    let grid = grid_from(data, width, height)?;
    check_sample_bytes(&grid, water, "river water").map_err(js_error)?;
    Ok(crate::water_tools::make_river(
        &grid,
        water,
        col as usize,
        row as usize,
        (cell_x, cell_y),
        seed,
    )
    .into())
}

/// The wave height at every buffer sample, row-major
/// `(h+2)*(w+2)` float32. `params` is a JSON [`crate::water::WaveParams`]; the
/// peak source is the grid's own highest sample unless the params pin it.
#[wasm_bindgen]
pub fn wave_heights(
    data: Vec<i16>,
    width: u32,
    height: u32,
    params: &str,
) -> Result<Vec<f32>, JsValue> {
    let grid = grid_from(data, width, height)?;
    let params: crate::water::WaveParams = from_json(params)?;
    let scan = crate::water::min_max_peak(&grid);
    let peak = (
        params.peak_col.unwrap_or(scan.peak_col),
        params.peak_row.unwrap_or(scan.peak_row),
    );
    let constants = crate::water::wave_constants(&params, peak);
    Ok(crate::water::wave_heights(
        &grid,
        &constants,
        params.cell_x,
        params.cell_y,
    ))
}

/// The 256-entry strata pattern table, for the shader's texture.
#[wasm_bindgen]
pub fn strata_pattern() -> Vec<u8> {
    crate::coloring::strata_table().to_vec()
}

/// The 10 000-entry star table (docs/architecture.md rule 5): 10 bytes per
/// star — `x, y, z` i16 LE, a pad byte, then `r, g, b`.
#[wasm_bindgen]
pub fn star_map(seed: u32) -> Vec<u8> {
    crate::atmosphere::star_map(seed)
}

/// The physical sky's precomputed tables (`crate::sky`): the transmittance
/// table (`transmittance_width × transmittance_height`) then the
/// multi-scattering table (`multi_scatter_size²`), RGBA binary16 texels.
/// `atmosphere` is the scene's `atmosphere` setting `[Rayleigh scale, Mie
/// density, Mie g, ozone scale, ground albedo]`. Sizes are clamped to
/// 2..=1024 so a hostile caller cannot allocate without bound.
#[wasm_bindgen]
pub fn sky_luts(
    atmosphere: &[f32],
    transmittance_width: u32,
    transmittance_height: u32,
    multi_scatter_size: u32,
) -> Vec<u16> {
    let size = |v: u32| (v as usize).clamp(2, 1024);
    crate::sky::sky_luts(
        &crate::sky::AtmosphereParams::from_slice(atmosphere),
        size(transmittance_width),
        size(transmittance_height),
        size(multi_scatter_size).min(128),
    )
}

/// One FFT ocean tile (`crate::ocean`, Enhanced `fftWaves`): `params` is
/// `[size, tile_m, wind_speed, fetch_km, direction_deg, amplitude,
/// choppiness, time_s]` (clamped; the size is a power of two, 8..=512). The
/// result is three interleaved two-channel planes of `size²` texels:
/// `(slope_x, slope_y)`, `(height, jacobian)`, `(disp_x, disp_y)`.
#[wasm_bindgen]
pub fn ocean_tile(params: &[f64], seed: u32) -> Vec<f32> {
    let params = crate::ocean::OceanParams::from_slice(params, seed);
    crate::ocean::pack_tile(&crate::ocean::ocean_tile(&params))
}

/// The 256-entry cloud density → colour table (rule 7.1), as `R, G, B, A`.
#[wasm_bindgen]
pub fn cloud_table(
    coverage: i32,
    sharpness: i32,
    edge_brightness: i32,
    r: u8,
    g: u8,
    b: u8,
) -> Vec<u8> {
    crate::atmosphere::cloud_table(coverage, sharpness, edge_brightness, [r, g, b])
}

/// The volumetric clouds' tileable 3D noise (`crate::cloud_noise`, Enhanced
/// `volumetricClouds`): `size³` RGBA8 voxels, x fastest.
#[wasm_bindgen]
pub fn cloud_noise(size: u32, seed: u32) -> Vec<u8> {
    crate::cloud_noise::cloud_noise(size as usize, seed)
}

/// A generated cloud density bitmap (rule 7.7), 256 × 256 bytes row-major.
#[wasm_bindgen]
pub fn cloud_pattern(size: i32, seed: u32) -> Vec<u8> {
    crate::atmosphere::cloud_pattern(size, seed)
}

/// The Cloud Texture dialog's *Landscape -> Cloud* conversion (,
/// docs/architecture.md rule 7.5): the height grid resampled into a
/// 256 × 256 density bitmap against the stored range globals
/// (/).
#[wasm_bindgen]
pub fn cloud_from_landscape(
    data: Vec<i16>,
    width: u32,
    height: u32,
    min_elev: i32,
    max_elev: i32,
) -> Result<Vec<u8>, JsValue> {
    let grid = grid_from(data, width, height)?;
    Ok(crate::atmosphere::cloud_from_landscape(
        &grid, min_elev, max_elev,
    ))
}

/// Decode a `.CLD` cloud pattern (an 8-bit 256 × 256 PCX) to its density
/// bitmap (docs/formats/cld.md).
#[wasm_bindgen]
pub fn parse_cld(data: &[u8]) -> Result<Vec<u8>, JsValue> {
    crate::formats::CloudPattern::parse(data)
        .map(|pattern| pattern.image.pixels)
        .map_err(js_error)
}

/// Encode a 256 × 256 density bitmap back to `.CLD` bytes.
#[wasm_bindgen]
pub fn write_cld(pixels: &[u8]) -> Result<Vec<u8>, JsValue> {
    crate::formats::CloudPattern::from_pixels(pixels)
        .and_then(|pattern| pattern.to_bytes())
        .map_err(js_error)
}

/// A modern height-data import on its way to JavaScript: the working grid plus
/// its scene metadata (spacing, origin, range, warnings) as JSON.
#[wasm_bindgen]
pub struct ParsedHeightGrid {
    width: u32,
    height: u32,
    data: Vec<i16>,
    meta: String,
}

#[wasm_bindgen]
impl ParsedHeightGrid {
    /// Working width (the imported source stores `width + 2` samples).
    #[wasm_bindgen(getter)]
    pub fn width(&self) -> u32 {
        self.width
    }

    /// Working height.
    #[wasm_bindgen(getter)]
    pub fn height(&self) -> u32 {
        self.height
    }

    /// The `(height+2)*(width+2)` int16 buffer, row-major, moved out of the
    /// handle (see [`TerrainGrid::take_data`]).
    pub fn take_data(&mut self) -> Vec<i16> {
        std::mem::take(&mut self.data)
    }

    /// JSON: `min`, `max`, `cellX`, `cellY`, `originX`, `originY`, `name`,
    /// `format`, `warnings`, `nodata`.
    #[wasm_bindgen(getter)]
    pub fn meta(&self) -> String {
        self.meta.clone()
    }
}

fn height_import_result(import: crate::formats::heightdata::HeightImport) -> ParsedHeightGrid {
    let meta = serde_json::json!({
        "min": import.min,
        "max": import.max,
        "cellX": import.cell_x,
        "cellY": import.cell_y,
        "originX": import.origin_x,
        "originY": import.origin_y,
        "name": import.name,
        "format": import.format,
        "warnings": import.warnings,
        "nodata": import.nodata,
    })
    .to_string();
    ParsedHeightGrid {
        width: import.grid.width() as u32,
        height: import.grid.height() as u32,
        data: import.grid.into_data(),
        meta,
    }
}

/// Parse an ESRI ASCII grid or USGS ASCII DEM (`format` = `esri-ascii` /
/// `usgs-ascii`) into the `imported` grid the scene source carries
/// (docs/formats/dem.md § Modern height-data import).
#[wasm_bindgen]
pub fn parse_height_data(data: &[u8], format: &str) -> Result<ParsedHeightGrid, JsValue> {
    crate::formats::heightdata::parse_height_data(data, format)
        .map(height_import_result)
        .map_err(js_error)
}

/// Turn float height samples (metres, row 0 = south) into the `imported` grid.
/// The 16-bit PNG and GeoTIFF decoders call this after their own parsing.
#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn height_grid_from_values(
    values: Vec<f32>,
    width: u32,
    height: u32,
    cell_x: f64,
    cell_y: f64,
    origin_x: f64,
    origin_y: f64,
) -> Result<ParsedHeightGrid, JsValue> {
    crate::formats::heightdata::height_grid_from_values(
        values,
        width as usize,
        height as usize,
        cell_x,
        cell_y,
        origin_x,
        origin_y,
    )
    .map(height_import_result)
    .map_err(js_error)
}

/// Parse the 256-entry texture table at the start of `data` (the `.V4S`
/// "objects" section) into JSON: one object per colour slot with `flag`,
/// `deform`, `name` and the nine `levels` (`width`, `height`, `size`,
/// `offset`). Entries whose name is empty are cleared, as the renderer's
/// loader does (docs/architecture.md rule 1).
#[wasm_bindgen]
pub fn parse_texture_table(data: &[u8]) -> Result<String, JsValue> {
    let entries = crate::textures::parse_texture_table(data).map_err(js_error)?;
    serde_json::to_string(&entries).map_err(|e| js_error(e.to_string()))
}

/// A decoded texture image: RGBA8, top-down, `width * height * 4` bytes.
#[wasm_bindgen]
pub struct DecodedImage {
    width: u32,
    height: u32,
    pixels: Vec<u8>,
}

#[wasm_bindgen]
impl DecodedImage {
    #[wasm_bindgen(getter)]
    pub fn width(&self) -> u32 {
        self.width
    }

    #[wasm_bindgen(getter)]
    pub fn height(&self) -> u32 {
        self.height
    }

    /// The RGBA8 pixels, moved out of the handle (see
    /// [`TerrainGrid::take_data`]).
    pub fn take_pixels(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.pixels)
    }
}

impl From<crate::formats::image::ImageRgba> for DecodedImage {
    fn from(image: crate::formats::image::ImageRgba) -> Self {
        Self {
            width: image.width as u32,
            height: image.height as u32,
            pixels: image.pixels,
        }
    }
}

/// Decode a texture image by extension (`bmp`, `tga`, `pcx`). PNG/JPEG/WebP are
/// the browser's job (`createImageBitmap`); see `crate::formats::image`.
#[wasm_bindgen]
pub fn decode_texture_image(data: &[u8], ext: &str) -> Result<DecodedImage, JsValue> {
    crate::formats::image::decode(data, ext)
        .map(DecodedImage::from)
        .map_err(js_error)
}

/// The nine-level mip chain of an RGBA8 image (, the alpha-weighted
/// 2×2 box): the widths, the heights and the levels' pixels concatenated.
#[wasm_bindgen]
pub struct TextureMips {
    widths: Vec<u32>,
    heights: Vec<u32>,
    pixels: Vec<u8>,
}

#[wasm_bindgen]
impl TextureMips {
    fn from_levels(levels: Vec<crate::textures::MipLevel>) -> Self {
        Self {
            widths: levels.iter().map(|l| l.width as u32).collect(),
            heights: levels.iter().map(|l| l.height as u32).collect(),
            pixels: levels.into_iter().flat_map(|l| l.pixels).collect(),
        }
    }

    /// The nine level widths, moved out of the handle (see
    /// [`TerrainGrid::take_data`]).
    pub fn take_widths(&mut self) -> Vec<u32> {
        std::mem::take(&mut self.widths)
    }

    /// The nine level heights, moved out of the handle.
    pub fn take_heights(&mut self) -> Vec<u32> {
        std::mem::take(&mut self.heights)
    }

    /// The levels' RGBA8 pixels, level 0 first, moved out of the handle.
    pub fn take_pixels(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.pixels)
    }
}

/// Build the mip chain of a `width × height` RGBA8 image.
#[wasm_bindgen]
pub fn texture_mips(data: &[u8], width: u32, height: u32) -> Result<TextureMips, JsValue> {
    let (w, h) = (width as usize, height as usize);
    let len = crate::formats::image::rgba_len(w, h)
        .map_err(|e| js_error(format!("texture_mips: {e}")))?;
    if data.len() != len {
        return Err(js_error(format!(
            "texture_mips needs {w}x{h} RGBA8 ({len} bytes), got {} bytes",
            data.len()
        )));
    }
    Ok(TextureMips::from_levels(crate::textures::build_mip_chain(
        data, w, h,
    )))
}

/// Decode one slot's embedded pixels from a `.V4S` "objects" section: the
/// 256 × 0x194 texture table at the start, then one `w·h·6`-byte blob per
/// embedded slot in slot order (docs/formats/v4s.md §Textures section).
/// Returns the nine-level chain, so level 0 is the first `w·h·4` bytes.
///
/// `section_start` is the file offset the section was read from (the header's
/// `ofs_objects`): an entry's level-0 record holds the blob's **file** offset,
/// so the offset of *this* slot's blob inside `data` is only known once the
/// section's own position is subtracted. 0 is right for a section that starts
/// at the beginning of `data` (a table a test built, whose pointers are
/// section-relative).
#[wasm_bindgen]
pub fn decode_texture_blob(
    data: &[u8],
    slot: u32,
    section_start: u32,
) -> Result<TextureMips, JsValue> {
    let levels = crate::textures::decode_section_blob(data, slot as usize, section_start)
        .map_err(js_error)?;
    Ok(TextureMips::from_levels(levels))
}

/// The path-expansion parameters [`expand_path`] reads: `{"nodes": [...],
/// "settings": {...}, "cellX": 30, "cellY": 30}` (docs/architecture.md
/// rules 1–2; see [`crate::path::PathNode`] and [`crate::path::PathSettings`]).
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExpandPathParams {
    nodes: Vec<crate::path::PathNode>,
    #[serde(default)]
    settings: crate::path::PathSettings,
    #[serde(alias = "cell_x")]
    cell_x: f64,
    #[serde(alias = "cell_y")]
    cell_y: f64,
}

/// Expand the camera path into one point per animation frame
/// (docs/architecture.md rules 3–10).
///
/// `params_json` is `{"nodes": [PathNode, …], "settings": PathSettings,
/// "cellX": 30, "cellY": 30}`; a missing `settings` uses the renderer's Jet
/// preset. `data`/`width`/`height` are the terrain buffer in the kernel's
/// `(h+2)×(w+2)` layout, used by ground paths and the air "avoid terrain" pass
/// (the app always passes it).
///
/// Returns **12 float32 per point**, interleaved:
///
/// | offset | field |
/// | --- | --- |
/// | 0, 1, 2 | `x`, `y`, `z` (camera world position, metres) |
/// | 3 | `bank` (degrees) |
/// | 4 | `heading` (degrees, `[0, 360)`) |
/// | 5 | `pitch` (degrees) |
/// | 6, 7, 8 | `targetX`, `targetY`, `targetZ` |
/// | 9 | `hasTarget` (1.0 or 0.0) |
/// | 10 | `segment` (the index of the node that starts the segment) |
/// | 11 | reserved, always 0.0 (keeps the stride a multiple of four DWORDs) |
///
/// Fewer than 4 nodes → an empty array; the point count is capped at 9999.
#[wasm_bindgen]
pub fn expand_path(
    params_json: &str,
    data: Vec<i16>,
    width: u32,
    height: u32,
) -> Result<Vec<f32>, JsValue> {
    let params: ExpandPathParams = from_json(params_json)?;
    // An air path ignores the terrain and passes a 0x0 (2x2 border-only) grid.
    let grid = Grid::from_data(width as usize, height as usize, data).map_err(js_error)?;
    let points = crate::path::expand(
        &params.nodes,
        &params.settings,
        Some(&grid),
        params.cell_x,
        params.cell_y,
    );
    let mut out = Vec::with_capacity(points.len() * 12);
    for point in &points {
        out.extend_from_slice(&[
            point.x,
            point.y,
            point.z,
            point.bank,
            point.heading,
            point.pitch,
            point.target_x,
            point.target_y,
            point.target_z,
            if point.has_target { 1.0 } else { 0.0 },
            point.segment as f32,
            0.0,
        ]);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The wasm result handles hand their buffers out by `mem::take`, so a
    /// result crosses the boundary once (the generated glue's copy out of
    /// linear memory) instead of twice (a Rust `clone()` plus that copy). A
    /// second take on the same handle is empty — the worker reads each field
    /// once, then frees the handle.
    /// The generation-lane job wrapper: a cancelled token stops the job at its
    /// next tick with `CANCELLED`, and the token is released afterwards, so
    /// the next job under the same token runs.
    #[test]
    fn run_job_cancels_at_the_next_tick_and_releases_the_token() {
        let ticks = |sink: &mut dyn ProgressSink| -> Result<u32, String> {
            let mut progress = Progress::new(sink, 3);
            for _ in 0..3 {
                progress.tick()?;
            }
            Ok(3)
        };
        assert_eq!(run_job(41, None, ticks), Ok(3));

        cancel(41);
        assert_eq!(
            run_job(41, None, ticks),
            Err(crate::progress::CANCELLED.to_string())
        );
        assert!(CANCELLED_TOKENS.with(|tokens| tokens.borrow().is_empty()));
        assert_eq!(run_job(41, None, ticks), Ok(3));

        // Token 0 is never cancelled.
        cancel(0);
        assert_eq!(run_job(0, None, ticks), Ok(3));
    }

    #[test]
    fn take_data_moves_the_samples_out_once() {
        let samples: Vec<i16> = (0..16).collect();
        let mut grid = TerrainGrid::from(Grid::from_data(2, 2, samples.clone()).unwrap());
        assert_eq!(grid.width(), 2);
        assert_eq!(grid.height(), 2);
        assert_eq!(grid.take_data(), samples);
        assert!(grid.take_data().is_empty());
        // The dimensions stay readable after the buffer is gone.
        assert_eq!(grid.width(), 2);
    }

    #[test]
    fn a_sample_sized_buffer_is_empty_or_exact() {
        let grid = Grid::new(4, 3);
        let expected = grid.data().len();
        assert_eq!(expected, 6 * 5);
        assert!(check_sample_bytes(&grid, &[], "overlay").is_ok());
        assert!(check_sample_bytes(&grid, &vec![0; expected], "overlay").is_ok());
        let short = check_sample_bytes(&grid, &vec![0; expected - 1], "overlay").unwrap_err();
        assert!(short.contains("30 bytes"), "{short}");
        assert!(check_sample_bytes(&grid, &vec![0; expected + 1], "overlay").is_err());
        // The message names the buffer, so a stale overlay is diagnosable.
        let named = check_sample_bytes(&grid, &[0u8], "river water").unwrap_err();
        assert!(named.starts_with("river water"), "{named}");
    }

    #[test]
    fn take_pixels_moves_the_mip_buffers_out() {
        let mut mips = TextureMips {
            widths: vec![4, 2, 1],
            heights: vec![4, 2, 1],
            pixels: vec![1, 2, 3],
        };
        assert_eq!(mips.take_widths(), vec![4, 2, 1]);
        assert_eq!(mips.take_heights(), vec![4, 2, 1]);
        assert_eq!(mips.take_pixels(), vec![1, 2, 3]);
        assert!(mips.take_pixels().is_empty());
    }
}
