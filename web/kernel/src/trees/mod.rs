//! Trees (docs/architecture.md): placement from the colour map (rules 1–4),
//! the per-tree prologue (rule 5), the 2D/3D geometry (rules 6–7) and the
//! shade stamp (rule 10).
//!
//! VistaScape keeps the trees as a **separate layer** instead of baking them into
//! the colour map's high byte (docs/architecture.md *Improvements*): `placement` returns one
//! object code per cell, the scene document stores it, and the renderer draws
//! from it. The colour map is still the input — only slots `0x38..=0x3b`
//! (under-tree 1–4) are eligible — so the ground colour and the population stay
//! coupled exactly as in the renderer. User-placed trees (`document.objects`,
//! codes `0x3c..=0x3f`) are written into the same map by `placement`, so they
//! share the prologue, the templates and the shade stamp with the auto ones.
//!
//! Everything here is a pure function of its inputs: the RNG streams are
//! reseeded from a position hash before each batch of draws, so a tree is a
//! function of its integer cell centre (rule 1) and the layer is reproducible.

use crate::grid::Grid;

pub mod ecology;
pub mod geometry;
mod poisson;

use geometry::irem;

pub use geometry::{
    Blade, BranchParams, Foliage, LeafQuad, LeafTri, Mesh, Plane, Prologue, Segment, Tree3d,
    MAX_TREE_SIZE,
};

/// First under-tree slot; the four tree zones are `0x38..=0x3b`.
pub const UNDER_BASE: u8 = 0x38;
/// First auto-planted tree object code (palm); the four are `0x22..=0x25`.
pub const TREE_BASE: u8 = 0x22;
/// First user-placed tree object code (palm); the four are `0x3c..=0x3f`
/// (objects.md rule 1: the sweep remaps them by −0x1a and calls the same tree
/// emitter).
pub const USER_TREE_BASE: u8 = 0x3c;
/// The type bits of a zone mask: palm, oak, cactus, pine.
pub const TYPE_BITS: [i32; 4] = [1, 2, 4, 8];
/// The shade-map bit the tree stamp sets (rule 10, ).
pub const TREE_SHADOW_BIT: u16 = 0x200;

/// The render RNG and the per-cell hash live in [`crate::generation::rng`];
/// `Stream0` is its stream-0 owner under the tree/object passes' name.
pub use crate::generation::rng::{lcg, lcg_skip, position_hash, stream2, Lcg as Stream0};

/// The stream-0 state the tree pass  starts from.
///
///  seeds all three streams with the scene's random seed
///, takes three stream-0 draws per cell of
/// `0..=h x 0..=w` whose slot it does not keep
/// ([`crate::coloring::is_kept_slot`]: water/beach, roads), and calls the tree
/// pass at its end, which continues the same stream. `color_map` is the
/// pre-cliff map ([`crate::coloring::zone_map_with_overlay`]); the kept slots
/// survive the pass, so they can be counted after it.
pub fn placement_seed(grid: &Grid, color_map: &[u8], random_seed: i32) -> u32 {
    let stride = grid.full_width();
    let mut draws = 0u64;
    for row in 0..=grid.height() {
        for col in 0..=grid.width() {
            let slot = color_map.get(row * stride + col).copied().unwrap_or(0);
            if !crate::coloring::is_kept_slot(slot) {
                draws += 3;
            }
        }
    }
    lcg_skip(random_seed as u32, draws)
}

/// The species an object code plants: auto-planted `0x22..=0x25` or
/// user-placed `0x3c..=0x3f` (objects.md rule 1). `None` for anything else —
/// houses, roads and empty cells.
pub fn species_of(code: u8) -> Option<u8> {
    if (TREE_BASE..=TREE_BASE + 3).contains(&code) {
        Some(code - TREE_BASE)
    } else if (USER_TREE_BASE..=USER_TREE_BASE + 3).contains(&code) {
        Some(code - USER_TREE_BASE)
    } else {
        None
    }
}

/// : the four type slots of a zone, built from its mask (rule 4).
///
/// The list is **separate state** from the mask: `TreeNone` clears the masks
/// without rebuilding the lists, so the scene document stores it.
pub fn type_list(mask: i32) -> [u8; 4] {
    let bits: Vec<u8> = TYPE_BITS
        .iter()
        .filter(|bit| mask & *bit != 0)
        .map(|bit| *bit as u8)
        .collect();
    match bits.len() {
        0 => [0, 0, 0, 0],
        1 => [bits[0]; 4],
        2 => [bits[0], bits[0], bits[1], bits[1]],
        3 => [bits[0], bits[1], bits[2], bits[2]],
        _ => [1, 2, 4, 8],
    }
}

/// : `i = |step0()| & 3`, then `code = 0x22 + log2(list[i])`.
/// A 0 entry leaves the cell as an under-tree slot and draws no tree.
pub fn pick_type(list: &[u8; 4], rng: &mut Stream0) -> u8 {
    let bit = list[(rng.step().unsigned_abs() & 3) as usize];
    match TYPE_BITS.iter().position(|b| *b as u8 == bit) {
        Some(index) if bit != 0 => TREE_BASE + index as u8,
        _ => 0,
    }
}

/// The scene values the tree passes read (docs/parameters.md §Trees).
#[derive(Clone, Debug, PartialEq, serde::Deserialize)]
#[serde(default)]
pub struct TreeParams {
    /// `Trees`: the master switch.
    pub trees: i32,
    /// `tree_3d`: 0 = the 2D blade fans, 1 = the 3D fractal trees.
    pub tree_3d: i32,
    /// `tree_detail`: −1 low, 0 medium, 1 high, 2 ultra.
    pub tree_detail: i32,
    /// `tree_texture`: 0 = procedural blades, non-zero = textured billboards.
    pub tree_texture: i32,
    /// Per zone (1–4) density. The classic pass reads it as `p = density/256`
    /// per eligible cell; the Enhanced pass reads the same probability as its
    /// expected coverage (`poisson`).
    pub tree_density: [i32; 4],
    /// Per species (palm, oak, cactus, pine) size in metres.
    pub tree_size: [i32; 4],
    /// Per zone type mask (the *list* below is what placement reads).
    pub tree_zone_types: [i32; 4],
    /// Per species leaves switch (3D only).
    pub tree_leaves: [i32; 4],
    /// Per species 3D branch bending.
    pub tree_bend: [i32; 4],
    /// 16 type slots: zone 1–4 × slot 0–3, each a type bit or 0.
    pub zone_lists: [i32; 16],
    /// Cell spacing in metres.
    pub grid_dx: f64,
    pub grid_dy: f64,
    /// The LOD's `focal` — the **lens factor** `focal_mm/16`
    /// (2.0 at 32 mm), not millimetres — and `maxdim` — the
    /// **Image size's larger dimension** (`max(w, h)`, 800 at the default
    /// 800×600, *not* the grid's buffer size). The decoded  step 5
    /// divides by their product (`1600` at the references), and the bend test
    ///  multiplies by it; the house mip level reads the same pair
    /// (docs/architecture.md rule 5, TR11).
    pub focal: f64,
    pub maxdim: f64,
    /// `polygon_size`: the stamp needs 1 (rule 10).
    pub polygon_size: i32,
    /// The scene's random seed (`ColorParams::random_seed`): the colour pass
    /// seeds stream 0 with it and the tree pass continues that stream
    /// ([`placement_seed`]).
    pub random_seed: i32,
    /// The non-destructive vertical scale: placement (the slope test) and the
    /// tree base read the grid the renderer would hold after `VerticalScale`
    /// ([`crate::coloring::scaled_grid`]), like the colour and shade maps.
    pub vertical_scale: f64,
    /// User-placed trees from the document's `objects`, as `[col, row, code]`
    /// with `code` in `0x3c..=0x3f`. `placement` writes them into the map after
    /// the auto pass, so they get the same prologue, templates and shade stamp.
    pub user_trees: Vec<[i32; 3]>,
    /// The document's placed houses as `[col, row]` cells. A house owns the
    /// colour map's high byte (`0x48..=0x4b`, objects.md rule 1), so the auto
    /// pass skips its cell without taking a draw, like a user tree's.
    pub house_cells: Vec<[i32; 2]>,
    /// Enhanced Poisson-disk placement (`POISSON_TREES`). When true the
    /// per-cell Bernoulli draw is replaced by the deterministic blue-noise
    /// selection in [`poisson::place`]; false is the classic pass, byte for
    /// byte.
    pub poisson: bool,
    /// Enhanced ecological placement (`ECOLOGICAL_TREES`). Only read by the
    /// Poisson pass (it needs `poisson`): the per-cell acceptance probability is
    /// multiplied by [`ecology::suitability`]. False leaves the Poisson pass
    /// byte for byte as it was.
    pub ecology: bool,
    /// `tree_ecology`: `[moisture weight, max slope°, aspect bias]`
    /// ([`ecology::EcologyParams`]).
    pub tree_ecology: [f64; 3],
    /// Enhanced visible branch bending (`TREE_BENDING`): more branches split
    /// and the kink is larger. False is the classic split byte for byte.
    pub enhanced_bend: bool,
}

impl Default for TreeParams {
    fn default() -> Self {
        Self {
            trees: 0,
            tree_3d: 0,
            tree_detail: 1,
            tree_texture: 0,
            tree_density: [50, 50, 50, 50],
            tree_size: [35, 25, 20, 60],
            tree_zone_types: [2, 2, 2, 2],
            tree_leaves: [1, 1, 1, 1],
            tree_bend: [50, 100, 50, 75],
            zone_lists: [2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2],
            grid_dx: 30.0,
            grid_dy: 30.0,
            // The renderer's defaults: FocalLength 32 mm → lens factor 2, and
            // the 800×600 Image size's larger dimension.
            focal: 2.0,
            maxdim: 800.0,
            polygon_size: 1,
            vertical_scale: 1.0,
            random_seed: 0,
            user_trees: Vec::new(),
            house_cells: Vec::new(),
            poisson: false,
            ecology: false,
            tree_ecology: ecology::DEFAULT_ECOLOGY,
            enhanced_bend: false,
        }
    }
}

impl TreeParams {
    fn zone_list(&self, zone: usize) -> [u8; 4] {
        let base = zone * 4;
        let mut list = [0u8; 4];
        for (slot, value) in list.iter_mut().enumerate() {
            *value = self.zone_lists[base + slot].clamp(0, 15) as u8;
        }
        list
    }

    /// The per-zone lists, falling back to the masks when the document has no
    /// stored lists (an older scene, or a caller that only has the settings).
    pub fn zone_lists(&self) -> [[u8; 4]; 4] {
        let stored: Vec<[u8; 4]> = (0..4).map(|zone| self.zone_list(zone)).collect();
        let any = stored.iter().any(|list| list.iter().any(|v| *v != 0));
        if any {
            [stored[0], stored[1], stored[2], stored[3]]
        } else {
            [
                type_list(self.tree_zone_types[0]),
                type_list(self.tree_zone_types[1]),
                type_list(self.tree_zone_types[2]),
                type_list(self.tree_zone_types[3]),
            ]
        }
    }
}

/// The placement pass's output shape: one code per cell, `(rows, cols)` with
/// `rows = full_height - 1` and `cols = full_width - 1` (the specification's
/// `range(0, ny - step)`).
pub fn placement_shape(grid: &Grid) -> (usize, usize) {
    (grid.full_height() - 1, grid.full_width() - 1)
}

/// : the colour map's "Trees" pass (rule 2), plus the document's
/// user-placed trees.
///
/// `color_map` is the **pre-cliff** colour map with the water/road overlay
/// ([`crate::coloring::zone_map_with_overlay`]): the renderer runs this pass at
/// the end of the colour pass , before the cliff pass , so a
/// steep under-tree cell is still eligible.
///
/// Per eligible cell (slot `0x38..=0x3b`, no object yet, corner span below one
/// cell width): one stream-0 draw gates the tree with `p = density/256`, a
/// second picks the type from the zone's list. The draw is `(r + 128) <
/// density` with `r <= 127`, so the probability saturates at 256. The stream
/// continues from the colour pass ([`placement_seed`]).
///
/// The pass walks rows `0..h` and columns `0..w` (strict, unlike the colour
/// pass's `0..=h`); the output keeps the `(h+1) x (w+1)` shape so a user tree on
/// the last row/column still has a cell. The user-placed trees and the houses
/// own their cell: the renderer only plants where the colour map's high byte is
/// clear (rule 2), and a placement click writes that byte (objects.md rule 1),
/// so such a cell takes no draw. Houses are not written into the result (the
/// house layer draws them).
pub fn placement(grid: &Grid, color_map: &[u8], params: &TreeParams) -> Vec<u8> {
    placement_with_wetness(grid, color_map, params, None)
}

/// [`placement`] with the terrain analysis' wetness layer (one byte per grid
/// buffer sample, `uTerrainAux` 0.G) for the ecological pass. `None`, or a
/// layer of the wrong length, gives the moisture term 1. Only read when both
/// `poisson` and `ecology` are on.
pub fn placement_with_wetness(
    grid: &Grid,
    color_map: &[u8],
    params: &TreeParams,
    wetness: Option<&[u8]>,
) -> Vec<u8> {
    let grid = &*crate::coloring::scaled_grid(grid, params.vertical_scale);
    let (rows, cols) = placement_shape(grid);
    let stride = grid.full_width();
    let mut codes = vec![0u8; rows * cols];
    if params.trees == 0 {
        return codes;
    }
    let occupied = apply_user_trees(&mut codes, rows, cols, params);
    if params.poisson {
        // Enhanced: the same eligibility rules, a deterministic blue-noise
        // subset instead of the independent per-cell draw.
        let suitability = params
            .ecology
            .then(|| ecology::suitability(grid, color_map, params, wetness));
        poisson::place(
            grid,
            color_map,
            params,
            &occupied,
            &mut codes,
            suitability.as_deref(),
        );
        return codes;
    }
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

/// The stored-colour-map variant of [`placement`] (open-questions-static §3):
/// the renderer never re-plants a loaded scene's auto trees while its colour
/// map is current.
///
/// The VP4 loader sets `colours_at` to 1 when the file has a colour map, so the
/// colour pass's test `polygon_size < colours_at` fails even at the render's
/// forced 1 (open-questions-static §3, ) and the file's high bytes
/// `0x22..=0x25` are drawn verbatim — including trees on cells the cliff pass
/// overwrote later, which a re-plant from the stored (post-cliff) slots loses
/// (Yosemite's 144) and any density below 256 re-randomises (Half Moon Bay's
/// 10).
///
/// `stored` is one **auto-tree** code per cell (`(h+1) * (w+1)`, 0 where the
/// file has none). The document's user trees and houses still apply: a user
/// tree is written over its cell and a house owns its cell (the house layer
/// draws it, and the file's high byte can only be one of the two). The codes a
/// user tree or house does not own are copied unchanged; nothing consults the
/// colour map's slots or the RNG. The Vista loader zeroes every high byte
///, so a Vista file with a stored map passes an all-zero
/// `stored` and shows no auto trees.
pub fn placement_stored(grid: &Grid, stored: &[u8], params: &TreeParams) -> Vec<u8> {
    let grid = &*crate::coloring::scaled_grid(grid, params.vertical_scale);
    let (rows, cols) = placement_shape(grid);
    let mut codes = vec![0u8; rows * cols];
    if params.trees == 0 {
        return codes;
    }
    for (index, code) in codes.iter_mut().enumerate() {
        let stored = stored.get(index).copied().unwrap_or(0);
        if (TREE_BASE..=TREE_BASE + 3).contains(&stored) {
            *code = stored;
        }
    }
    // A house owns its colour-map cell; clear it before the user trees are
    // written, so a document that has both at one cell keeps the user tree
    // (the order `placement` writes them in).
    for &[col, row] in &params.house_cells {
        if let Some(index) = cell_index(col, row, rows, cols) {
            codes[index] = 0;
        }
    }
    apply_user_trees(&mut codes, rows, cols, params);
    codes
}

/// The cell index of a `[col, row]` in the placement map, or `None` off it.
fn cell_index(col: i32, row: i32, rows: usize, cols: usize) -> Option<usize> {
    let (col, row) = (usize::try_from(col).ok()?, usize::try_from(row).ok()?);
    (row < rows && col < cols).then_some(row * cols + col)
}

/// The document's user-placed trees (written into their cells) and houses
/// (their cells blocked, but not written: the house layer draws them). Returns
/// the occupied mask the auto pass skips.
fn apply_user_trees(codes: &mut [u8], rows: usize, cols: usize, params: &TreeParams) -> Vec<bool> {
    let mut occupied = vec![false; rows * cols];
    for &[col, row, code] in &params.user_trees {
        let Ok(code) = u8::try_from(code) else {
            continue;
        };
        if species_of(code).is_none() {
            continue;
        }
        if let Some(index) = cell_index(col, row, rows, cols) {
            codes[index] = code;
            occupied[index] = true;
        }
    }
    for &[col, row] in &params.house_cells {
        if let Some(index) = cell_index(col, row, rows, cols) {
            occupied[index] = true;
        }
    }
    occupied
}

///  step 5: `lod = ftol(128 - (dist*625/focal/maxdim)/s')`.
///
/// `focal` is the lens **factor** (, `focal_mm/16`) and `maxdim`
/// the Image size's larger dimension (, `max(w, h)`); the decoded
/// product is 1600 at the references, so a 29 m oak at 1174 m is `lod` 112
/// (the pre-TR11 `32 mm × 258` grid pair gave 124). Lowers the 2D depth
/// (`lod/21`) only beyond ≈1.7 km for that tree; the far trees thin by one
/// level (docs/architecture.md rule 5, Open 7).
pub fn tree_lod(dist: f64, size: i32, focal: f64, maxdim: f64) -> i32 {
    let s = size.max(1) as f64;
    (128.0 - (dist * 625.0 / focal / maxdim) / s) as i32
}

/// The 2D recursion depth: `lod / 21` (rule 5 step 5).
pub fn depth_2d(lod: i32) -> i32 {
    lod.max(0) / 21
}

/// The 3D recursion depth: `clamp(lod/18 + detail, 4, 8)` (rule 7).
pub fn depth_3d(lod: i32, detail: i32) -> i32 {
    (lod / 18 + detail).clamp(4, 8)
}

/// The 3D tree's leaf-table index: `(lod % 18) / 2`, clamped 0..=8.
pub fn leaf_index(lod: i32) -> usize {
    ((lod % 18) / 2).clamp(0, 8) as usize
}

/// The leaf-table index the **palm / cactus-B / pine** entries use
/// (, , ): the same `k = (lod % 18) / 2`, then
/// `k/2 + 4` clamped 0..=8, or `depth*2` when the clamped depth fell below 4.
///
/// The templates are built per depth bucket, so the lod is not known; the
/// reference cameras put the trees at `lod` 126–127, whose `k` is 0/1 and whose
/// index is therefore 4 — `LEAF_TABLE[4] = 3`, a leaf quad on every third pine
/// terminal. `depth` 0 stands for the bucket path (4); a detail-Low tree at
/// `depth < 4` would use `depth*2`.
pub fn foliage_leaf_index(depth: i32) -> usize {
    if depth < 4 {
        (depth * 2).clamp(0, 8) as usize
    } else {
        4
    }
}

/// The per-tree prologue's camera-independent half (rule 5 steps 1–4, 7).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Tree {
    /// Jittered world position, metres.
    pub x: f64,
    pub y: f64,
    pub z: f64,
    /// Jittered size, metres.
    pub size: i32,
    pub species: u8,
    pub r_a: i32,
    pub r_b: i32,
    pub r_c: i32,
    /// Blade direction in degrees (82..=97).
    pub ang: i32,
    /// The un-jittered placement cell (the RenderRange/bbox gate's cell).
    pub col: i32,
    pub row: i32,
}

/// The instance record the renderer consumes: `x, y, z, scale, jA, jB, jC,
/// tilt, species, variant2d, col, row, variant3d`. The species selects the
/// template and the variant fields the 2D / 3D set ([`variant_of`],
/// [`variant_3d_of`]); `col`/`row` are the **un-jittered placement cell**, which
/// the renderer's per-cell RenderRange/bounding-box gate tests (the renderer
/// tests the cell before the code switch, D9 §2, so a tree is culled with its
/// cell; the jitter can cross the recovered cell boundary, so it must ride
/// along).
pub const INSTANCE_STRIDE: usize = 13;

/// How many geometry variants each (species, kind, depth) **2D** template has.
///
/// The renderer grows every tree from its own cell hash (rule 1); VistaScape
/// instances shared templates, so it builds a few real trees per species —
/// each from the prologue of an actual cell — and every tree picks one by its
/// own `rA..rC` ([`variant_of`]). For the cactus the first half of the
/// variants are arm cacti and the rest rosettes, and the 1-in-8 dispatch test
/// picks the half.
///
/// The 2D blade fan varies with `rA` alone (oak, pine up to `rB`; palm and
/// cactus with all three), and a giant near tree shows every blade — TR9(b)
/// measured four variants as not enough at `TreeSize 300`. Sixteen costs
/// 1.6 MB of blade meshes (see `two_d_templates_stay_small` in the tests) and
/// adds a draw call only for a bucket the scene actually fills.
pub const TEMPLATE_VARIANTS_2D: usize = 16;

/// How many geometry variants each **3D** template has. Kept at four: a depth-8
/// oak is ~60 k branches and the deep buckets already keep only one variant per
/// half ([`has_3d_variant`]), so a larger set would multiply the 3D template
/// memory without a visible gain.
pub const TEMPLATE_VARIANTS_3D: usize = 4;

/// D4 §2 step 10: a cactus is an arm cactus when `(rA+rB+rC) & 0x15 == 0`.
pub fn is_arm_cactus(r_a: i32, r_b: i32, r_c: i32) -> bool {
    (r_a.wrapping_add(r_b).wrapping_add(r_c) & 0x15) == 0
}

/// The 2D template variant a tree draws with (see [`TEMPLATE_VARIANTS_2D`]).
///
/// The bits are the prologue's own draws, independent of the colour jitter
/// (`& 7`) and the tilt (`& 0xf` of the sum).
pub fn variant_of(species: u8, r_a: i32, r_b: i32, r_c: i32) -> u8 {
    let half = TEMPLATE_VARIANTS_2D / 2;
    if species == 2 {
        let sub = ((r_b >> 5) & (half as i32 - 1)) as usize;
        let base = if is_arm_cactus(r_a, r_b, r_c) {
            0
        } else {
            half
        };
        (base + sub) as u8
    } else {
        (((r_a >> 4) ^ (r_c >> 6)) & (TEMPLATE_VARIANTS_2D as i32 - 1)) as u8
    }
}

/// The 3D template variant a tree draws with (see [`TEMPLATE_VARIANTS_3D`]).
///
/// Same bits as [`variant_of`] narrowed to the 3D set, so the two selections
/// stay coupled: an arm cactus keeps an arm template and a rosette a rosette.
pub fn variant_3d_of(species: u8, r_a: i32, r_b: i32, r_c: i32) -> u8 {
    let half = TEMPLATE_VARIANTS_3D / 2;
    if species == 2 {
        let sub = ((r_b >> 5) & (half as i32 - 1)) as usize;
        let base = if is_arm_cactus(r_a, r_b, r_c) {
            0
        } else {
            half
        };
        (base + sub) as u8
    } else {
        (((r_a >> 4) ^ (r_c >> 6)) & (TEMPLATE_VARIANTS_3D as i32 - 1)) as u8
    }
}

/// The prologue of every planted cell (rule 5), as flat instance records.
///
/// `s0 = H(x, y)` with `x, y` the truncated integer world coordinates of the
/// cell centre, one discarded draw, then six draws paired into `rA`, `rB`,
/// `rC`. The size is jittered by `(rA+rB+rC) % (s/4)` when `s >= 4`; the
/// position by `rA % jx` / `rB % jy` with `jx = max(1, ftol(cell_dx/2.5))`.
///
/// The scale is relative to the species' configured size, so the renderer can
/// instance one template per (species, depth) and scale it per tree.
pub fn trees(grid: &Grid, codes: &[u8], params: &TreeParams) -> Vec<Tree> {
    let grid = &*crate::coloring::scaled_grid(grid, params.vertical_scale);
    let (rows, cols) = placement_shape(grid);
    let mut out = Vec::new();
    for row in 0..rows {
        for col in 0..cols {
            let code = codes[row * cols + col];
            if species_of(code).is_none() {
                continue;
            }
            out.push(tree_at(grid, row, col, code, params));
        }
    }
    out
}

/// The most extra trees one cell can gain (density 256·(1 + n) and above).
pub const MAX_EXTRA_TREES: usize = 15;

/// Enhanced multi-tree cells (Poisson placement only). Density saturates at
/// 256 for the one-tree-per-cell map, but a zone density above 256 means
/// `density / 256` trees per cell on average: every planted auto tree there
/// gains `floor(d/256 - 1)` extra trees, plus one more with the fractional
/// probability. Each extra is a deterministic function of the cell and the
/// random seed (own position anywhere in the cell, own species from the zone's
/// list, own size jitter), so it needs no storage and the placement map is
/// unchanged. `color_map` is the same zone map the placement read.
pub fn extra_trees(
    grid: &Grid,
    color_map: &[u8],
    codes: &[u8],
    params: &TreeParams,
) -> Vec<Tree> {
    let mut out = Vec::new();
    if params.trees == 0 || !params.poisson || params.tree_density.iter().all(|d| *d <= 256) {
        return out;
    }
    let grid = &*crate::coloring::scaled_grid(grid, params.vertical_scale);
    let (rows, cols) = placement_shape(grid);
    if codes.len() != rows * cols {
        return out;
    }
    let stride = grid.full_width();
    let lists = params.zone_lists();
    let seed = placement_seed(grid, color_map, params.random_seed);
    for row in 0..rows {
        for col in 0..cols {
            let code = codes[row * cols + col];
            if !(TREE_BASE..=TREE_BASE + 3).contains(&code) {
                continue;
            }
            let slot = color_map.get(row * stride + col).copied().unwrap_or(0);
            if !(UNDER_BASE..=UNDER_BASE + 3).contains(&slot) {
                continue;
            }
            let zone = (slot - UNDER_BASE) as usize;
            let density = params.tree_density[zone];
            if density <= 256 {
                continue;
            }
            let extra = (f64::from(density) / 256.0 - 1.0).min(MAX_EXTRA_TREES as f64);
            let mut rng = Stream0::new(position_hash(
                (col as i32).wrapping_mul(7919) ^ seed as i32,
                (row as i32).wrapping_mul(104_729) ^ 0x5EED,
            ));
            let whole = extra.floor() as usize;
            let frac = extra - whole as f64;
            let bonus = usize::from(f64::from(rng.step() & 0xFF) / 256.0 < frac);
            for k in 1..=whole + bonus {
                let extra_code = match pick_type(&lists[zone], &mut rng) {
                    0 => code,
                    picked => picked,
                };
                out.push(extra_tree_at(grid, row, col, extra_code, params, k as i32));
            }
        }
    }
    out
}

/// One extra tree of a cell: [`tree_at`]'s prologue seeded from a shifted
/// point, then moved to a position spread over the whole cell.
fn extra_tree_at(
    grid: &Grid,
    row: usize,
    col: usize,
    code: u8,
    params: &TreeParams,
    k: i32,
) -> Tree {
    let mut tree = tree_at(grid, row, col, code, params);
    let x0 = (col as f64 * params.grid_dx + params.grid_dx / 2.0) as i32;
    let y0 = (row as f64 * params.grid_dy + params.grid_dy / 2.0) as i32;
    let (r_a, r_b, r_c) = cell_draws(
        x0.wrapping_add(k.wrapping_mul(1013)),
        y0.wrapping_add(k.wrapping_mul(7919)),
    );
    tree.r_a = r_a;
    tree.r_b = r_b;
    tree.r_c = r_c;
    tree.ang = ((r_a.wrapping_add(r_b).wrapping_add(r_c)) & 0xF) + 0x52;
    let sp = tree.species as usize;
    let mut size = params.tree_size[sp].clamp(1, MAX_TREE_SIZE);
    if size >= 4 {
        size += irem(r_a.wrapping_add(r_b).wrapping_add(r_c), size / 4);
    }
    tree.size = size.min(MAX_TREE_SIZE);
    let fx = f64::from(r_a & 0xFFF) / 4096.0;
    let fy = f64::from(r_b & 0xFFF) / 4096.0;
    tree.x = col as f64 * params.grid_dx + fx * params.grid_dx;
    tree.y = row as f64 * params.grid_dy + fy * params.grid_dy;
    let (h00, h10) = (grid.get(row, col) as f64, grid.get(row, col + 1) as f64);
    let (h01, h11) = (grid.get(row + 1, col) as f64, grid.get(row + 1, col + 1) as f64);
    tree.z = (h00 * (1.0 - fx) + h10 * fx) * (1.0 - fy) + (h01 * (1.0 - fx) + h11 * fx) * fy;
    tree
}

/// The prologue's `(rA, rB, rC)` for the cell centre `(x, y)`: reseed stream 0
/// from `H(x, y)`, discard one draw, then pair six draws (rule 5).
fn cell_draws(x: i32, y: i32) -> (i32, i32, i32) {
    let mut rng = Stream0::new(position_hash(x, y));
    rng.step();
    let mut pair = || (rng.step() << 8) ^ rng.step();
    let r_a = pair();
    let r_b = pair();
    let r_c = pair();
    (r_a, r_b, r_c)
}

/// The prologue of one planted cell (`code` is its object code, `0x22..=0x25` or
/// `0x3c..=0x3f`; a non-tree code falls back to species 0, and `trees` filters
/// those out before calling).
pub fn tree_at(grid: &Grid, row: usize, col: usize, code: u8, params: &TreeParams) -> Tree {
    let sp = species_of(code).unwrap_or(0) as usize;
    let jx = ((params.grid_dx / 2.5) as i32).max(1);
    let jy = ((params.grid_dy / 2.5) as i32).max(1);
    let x0 = (col as f64 * params.grid_dx + params.grid_dx / 2.0) as i32;
    let y0 = (row as f64 * params.grid_dy + params.grid_dy / 2.0) as i32;
    let h00 = grid.get(row, col) as f64;
    let h10 = grid.get(row, col + 1) as f64;
    let h01 = grid.get(row + 1, col) as f64;
    let h11 = grid.get(row + 1, col + 1) as f64;
    let (r_a, r_b, r_c) = cell_draws(x0, y0);
    // A size below 1 (a script or an old document) would build an inverted
    // or empty tree; the UI clamps the fields to >= 1 as well. The upper bound
    // keeps the jitter and the 2D blade arithmetic (geometry::MAX_TREE_SIZE)
    // inside i32.
    let mut size = params.tree_size[sp].clamp(1, MAX_TREE_SIZE);
    if size >= 4 {
        size += irem(r_a.wrapping_add(r_b).wrapping_add(r_c), size / 4);
    }
    let size = size.min(MAX_TREE_SIZE);
    // The cell centre is an f64 product that saturates into i32; the jitter
    // addition must not overflow it at an out-of-range grid spacing.
    let x = x0.saturating_add(irem(r_a, jx)) as f64;
    let y = y0.saturating_add(irem(r_b, jy)) as f64;
    // The renderer passes the cell mean `(h00+h01+h10+h11)/4` as the base
    // (D4 §1) and draws the tree inside the painter's sweep, where a ±11 m
    // jitter on a slope does not show. Against a z-buffered terrain mesh a
    // tree at the mean floats or sinks, so VistaScape samples the cell's
    // bilinear surface at the jittered position instead (|jitter| < half a
    // cell, so the point stays inside the cell).
    let fx = ((x - col as f64 * params.grid_dx) / params.grid_dx).clamp(0.0, 1.0);
    let fy = ((y - row as f64 * params.grid_dy) / params.grid_dy).clamp(0.0, 1.0);
    let z = (h00 * (1.0 - fx) + h10 * fx) * (1.0 - fy) + (h01 * (1.0 - fx) + h11 * fx) * fy;
    Tree {
        x,
        y,
        z,
        size,
        species: sp as u8,
        r_a,
        r_b,
        r_c,
        ang: ((r_a.wrapping_add(r_b).wrapping_add(r_c)) & 0xF) + 0x52,
        col: col as i32,
        row: row as i32,
    }
}

/// The instance records (`INSTANCE_STRIDE` floats each) for the renderer.
pub fn instances(trees: &[Tree], params: &TreeParams) -> Vec<f32> {
    let mut out = Vec::with_capacity(trees.len() * INSTANCE_STRIDE);
    for tree in trees {
        let base = params.tree_size[tree.species as usize].max(1) as f64;
        out.extend([
            tree.x as f32,
            tree.y as f32,
            tree.z as f32,
            (tree.size as f64 / base) as f32,
            ((tree.r_a & 7) - 4) as f32,
            ((tree.r_b & 7) - 4) as f32,
            ((tree.r_c & 7) - 4) as f32,
            (tree.ang - 90) as f32,
            tree.species as f32,
            variant_of(tree.species, tree.r_a, tree.r_b, tree.r_c) as f32,
            // The un-jittered placement cell: the renderer's RenderRange/bbox
            // gate (R6). The jitter can cross the recovered floor, so the cell
            // cannot be re-derived from `x`/`y`.
            tree.col as f32,
            tree.row as f32,
            variant_3d_of(tree.species, tree.r_a, tree.r_b, tree.r_c) as f32,
        ]);
    }
    out
}

/// The object codes  stamps the shade map for: the auto trees
/// `0x22, 0x23, 0x25`, the user trees `0x3c, 0x3d, 0x3f` and the house `0x4b`.
///
/// **`0x24` (cactus) and `0x3e` (user cactus) are missing** from the renderer's
/// test (–: `cmp $0x22/$0x23/$0x25`, `$0x3c/$0x3d/$0x3f`,
/// `$0x4b`), so a cactus cell is never stamped and a cactus scene changes only
/// its own tiny blades. That omission is why `cactus-all-2d` changes 1 656 px
/// in the reference against 72 708 for the oak at the same cells
/// (the test notes, docs/architecture.md rule 10).
pub const STAMP_CODES: [u8; 7] = [0x22, 0x23, 0x25, 0x3c, 0x3d, 0x3f, 0x4b];

/// : the tree shade stamp (rule 10).
///
/// Sets bit `0x200` on the shade map for every planted cell of a [`STAMP_CODES`]
/// species, when `polygon_size == 1` and trees are on — **regardless of
/// `ShadowsOn`** (the renderer's bug, reproduced in Classic mode). Cactus cells
/// are skipped: the renderer's code list never names `0x24`.
///
/// One sample per tree at `the implementation(col + dx, row + dy)` with
/// `dx = (ftol(sun_x * 256) < 0)` and `dy = (ftol(sun_y * 256) < 0)` (the
/// `the implementation/0c` globals are the sun vector scaled by 256), i.e. one cell
/// east/north when the sun is west/south, never −1.  stamps the tree
/// codes and house4 in **one loop** with the same `(bx, by)`, and O3 measured
/// the shift on house4 (west sun → `col + 1`, east sun → `col + 0`), so the
/// tree stamp takes it too (TR13; open-questions-static §6). The same
/// `(step_col, step_row)` and in-range test as
/// [`crate::objects::stamp_house_shadow`].
///
/// `sun` is the shade map's unit vector toward the sun
/// ([`crate::shading::sun_vector`]). the render fixtures uses the startup
/// default sun −90°/45°, whose `dx = dy = 0`, so its darkened mask
/// cross-correlates with the own-corner stamp at `(0, 0)` — 513 px per tree,
/// four half-cell triangles (`o = 32`, `shade -= 24`; docs/architecture.md rule 8) at a
/// mode ratio of ~0.85. Scenes whose sun has `sun_x < 0` or `sun_y < 0` move
/// the sample by one cell (Yosemite's −105°/52° gives `dy = 1`).
pub fn stamp_shadow(
    grid: &Grid,
    codes: &[u8],
    shade: &mut [u16],
    sun: [f64; 3],
    params: &TreeParams,
) {
    if params.trees == 0 || params.polygon_size != 1 {
        return;
    }
    let (rows, cols) = placement_shape(grid);
    let stride = grid.full_width();
    let step_col = i32::from(sun[0] < 0.0);
    let step_row = i32::from(sun[1] < 0.0);
    for row in 0..rows {
        for col in 0..cols {
            let code = codes[row * cols + col];
            if !STAMP_CODES.contains(&code) {
                continue;
            }
            let (col, row) = (col as i32 + step_col, row as i32 + step_row);
            let (Ok(col), Ok(row)) = (usize::try_from(col), usize::try_from(row)) else {
                continue;
            };
            if row >= rows || col >= cols {
                continue;
            }
            if let Some(value) = shade.get_mut(row * stride + col) {
                *value |= TREE_SHADOW_BIT;
            }
        }
    }
}

/// One mesh template: a species at one LOD depth, built once and instanced.
#[derive(Clone, Debug, PartialEq)]
pub struct Template {
    pub species: u8,
    /// The 2D recursion depth, or the 3D depth (5 values, 4..=8); 0 for the
    /// billboard, which has one template per species.
    pub depth: u8,
    /// 0 = the 2D blade fan, 1 = the 3D branch tree, 2 = the textured billboard
    /// (`KIND_BILLBOARD`, rule 6). The 2D set always exists (it is the preview's
    /// impostor in 3D mode), so the kind is part of the template's identity.
    pub kind: u8,
    /// The geometry variant, `0..TEMPLATE_VARIANTS_2D` for the blade fan and
    /// `0..TEMPLATE_VARIANTS_3D` for the 3D set ([`variant_of`], [`variant_3d_of`]).
    pub variant: u8,
    pub mesh: Mesh,
}

/// The textured billboard's template kind (rule 6).
pub const KIND_BILLBOARD: u8 = 2;

/// The 2D depth buckets the renderer can ask for (rule 5 step 5: `lod/21`).
pub const DEPTHS_2D: usize = 7;
/// The 3D depth buckets (rule 7: `clamp(lod/18 + detail, 4, 8)`).
pub const DEPTHS_3D: [u8; 5] = [4, 5, 6, 7, 8];

/// The projected tree height each 3D depth bucket is used at, in pixels: the
/// renderer's size cap (`treeDepth` in `render/trees.ts`) picks the bucket from
/// the projected height, so this is the bucket's typical size.
const DEPTH_PX: [(u8, f64); 5] = [(4, 6.0), (5, 12.0), (6, 24.0), (7, 48.0), (8, 96.0)];

/// How many leaf quads a 3D template keeps.
const LEAF_BUDGET: usize = 1200;
/// Leaf quads are drawn at 2.5x the bucket's one-pixel size: a GPU drops the
/// sub-pixel triangles the renderer's whole-pixel span writer still paints,
/// and the reference's crowns read as solid foliage (fill 0.80).
const LEAF_PX_SCALE: f64 = 2.5;

/// The projected height a depth bucket is drawn at.
fn depth_px(depth: u8) -> f64 {
    DEPTH_PX
        .iter()
        .find(|(bucket, _)| *bucket == depth)
        .map(|(_, px)| *px)
        .unwrap_or(100.0)
}

/// The `(rA, rB, rC)` of each 2D template variant of a species.
///
/// Each is the prologue of a real cell (`H(x, y)` of the cell centres along
/// the first row of a 30 m grid), taken in order and filtered so that variant
/// `v` is one [`variant_of`] maps to `v`: for the cactus that splits the arm
/// and rosette shapes, and every template is a tree the renderer would draw
/// at some cell.
pub fn variant_seeds(species: u8) -> [(i32, i32, i32); TEMPLATE_VARIANTS_2D] {
    collect_variant_seeds(species, variant_of)
}

/// The `(rA, rB, rC)` of each 3D template variant (see [`variant_3d_of`]).
pub fn variant_seeds_3d(species: u8) -> [(i32, i32, i32); TEMPLATE_VARIANTS_3D] {
    collect_variant_seeds(species, variant_3d_of)
}

/// The first real cell prologue for every value of `variant` (the cell scan is
/// the same for both sets; only the selector differs).
fn collect_variant_seeds<const N: usize>(
    species: u8,
    variant: impl Fn(u8, i32, i32, i32) -> u8,
) -> [(i32, i32, i32); N] {
    let mut out = [(0, 0, 0); N];
    let mut found = [false; N];
    let mut col = 0i32;
    while found.iter().any(|f| !f) && col < 1_000_000 {
        let x = col * 30 + 15;
        let r = cell_draws(x, 15);
        let v = variant(species, r.0, r.1, r.2) as usize;
        if v < N && !found[v] {
            found[v] = true;
            out[v] = r;
        }
        col += 1;
    }
    out
}

/// The deepest 3D buckets keep only the first variant of each half (one
/// tree and, for the cactus, one arm cactus): a depth-8 oak is ~60 k
/// branches, the buckets are only drawn for the few nearest trees, and four
/// copies of them made the template set ~60 MB. The renderer falls back to
/// [`fallback_variant`] when a variant is missing.
pub fn has_3d_variant(depth: u8, variant: usize) -> bool {
    depth <= 6 || variant == fallback_variant(variant as u8) as usize
}

/// The variant a missing deep 3D template falls back to: the first of its
/// half, so an arm cactus stays an arm cactus.
pub fn fallback_variant(variant: u8) -> u8 {
    let half = (TEMPLATE_VARIANTS_3D / 2) as u8;
    variant - variant % half
}

/// Build every mesh template for the current parameters.
///
/// 2D: `DEPTHS_2D` buckets per species (the blades' recursion depth). 3D:
/// `DEPTHS_3D` per species. With `tree_texture` on, one textured billboard per
/// species (rule 6) — the renderer draws it only for the species whose 2D
/// texture actually resolved, and only in 2D mode. The templates are built at
/// the species' configured size with the blade angle at 90°, so an instance
/// only needs a scale and a yaw (the per-tree `ang − 90`).
pub fn templates(params: &TreeParams) -> Vec<Template> {
    let mut out = Vec::new();
    for sp in 0..4u8 {
        let size = params.tree_size[sp as usize].clamp(1, MAX_TREE_SIZE);
        let seeds = variant_seeds(sp);
        // The 2D set is always built: it is the whole geometry in 2D mode and
        // the preview's impostor set in 3D mode. It is built in the XZ plane;
        // the renderer swaps X and Y per instance for the YZ variant.
        for depth in 0..DEPTHS_2D {
            for (variant, (r_a, r_b, r_c)) in seeds.iter().copied().enumerate() {
                let prm = Prologue {
                    sp,
                    s: size,
                    r_a,
                    r_b,
                    r_c,
                    lod: depth as i32 * 21,
                    ang: 90,
                };
                out.push(Template {
                    species: sp,
                    depth: depth as u8,
                    kind: 0,
                    variant: variant as u8,
                    mesh: geometry::tree_2d(&prm, Plane::Xz),
                });
            }
        }
        // Rule 6: `tree_texture` replaces the blades with the textured
        // billboard. One per species (the size is the species' own), and the
        // blade set stays as the fallback for a species with no texture.
        if params.tree_texture != 0 {
            out.push(Template {
                species: sp,
                depth: 0,
                kind: KIND_BILLBOARD,
                variant: 0,
                mesh: geometry::billboard(sp, size as f64),
            });
        }
        if params.tree_3d != 0 {
            let seeds_3d = variant_seeds_3d(sp);
            let branch = BranchParams {
                bend: params.tree_bend[sp as usize],
                enhanced_bend: params.enhanced_bend,
                leaves: params.tree_leaves[sp as usize] != 0,
                focal: params.focal,
                maxdim: params.maxdim,
                // The bend test's distance term: the templates are built for
                // the near field, where splitting matters; a distant tree's
                // branches are under 16 px anyway.
                dist: 400.0,
                // The oak's leaf-table index (docs/architecture.md rule 7). The palm,
                // cactus-B and pine entries derive their own from the lod
                // (`foliage_leaf_index`); the palm's clusters are not gated.
                leaf_index: if sp == 1 { 6 } else { foliage_leaf_index(0) },
            };
            for (depth, (variant, (r_a, r_b, r_c))) in DEPTHS_3D
                .iter()
                .flat_map(|depth| {
                    seeds_3d
                        .iter()
                        .copied()
                        .enumerate()
                        .map(move |v| (*depth, v))
                })
                .filter(|(depth, (variant, _))| has_3d_variant(*depth, *variant))
            {
                let arm = is_arm_cactus(r_a, r_b, r_c);
                let tree = geometry::tree_3d(sp, r_a, arm, size, depth as i32, &branch);
                // The oak's specification quads are rebuilt at about a pixel at the
                // bucket's typical tree height and thinned to a fixed budget.
                //
                // The renderer's span writer fills whole pixels, so a
                // sub-pixel leaf quad still paints one; a GPU drops it. At
                // depth 7 the oak grows ~5500 quads, which at a pixel each
                // would fill ten crowns, so the count is capped. The result
                // matches the reference's ~354 foliage px per crown, and the
                // decoded  kite keeps a `leaf_size²` ink per leaf
                // while using the branch's local-X side axis (docs/architecture.md rule 7,
                // row TR5).
                // The palm's clusters and the pine's decoded quads are their
                // real size, so the budget only guards the deep pine bucket.
                let px = depth_px(depth);
                let mut foliage = tree.foliage;
                foliage.specification = geometry::thin_faces(&foliage.specification, LEAF_BUDGET);
                foliage.quads = geometry::thin_faces(&foliage.quads, LEAF_BUDGET);
                foliage.clusters = geometry::thin_faces(&foliage.clusters, LEAF_BUDGET);
                out.push(Template {
                    species: sp,
                    depth,
                    kind: 1,
                    variant: variant as u8,
                    mesh: geometry::branches_to_mesh(
                        sp,
                        &tree.segments,
                        &foliage,
                        size as f64 * LEAF_PX_SCALE / px,
                    ),
                });
            }
        }
    }
    out
}

/// Pack templates for the worker boundary.
///
/// Layout (floats): `version (4), count`, then per template
/// `species, depth, kind, variant, vertexCount, indexCount, …vertices (x, y,
/// z, slot, u, v, nx, ny, nz, mode)… …indices…`. Indices stay exact as f32
/// below 2^24 vertices. `mode` is the 3D shade formula (`SHADE_FLAT` for the
/// 2D blades and the billboard, `SHADE_PRISM` / `SHADE_RIBBON` for the 3D
/// branches and leaf quads — `geometry::SHADE_*`).
pub fn pack_templates(templates: &[Template]) -> Vec<f32> {
    let mut out = vec![4.0f32, templates.len() as f32];
    for template in templates {
        out.extend([
            template.species as f32,
            template.depth as f32,
            template.kind as f32,
            template.variant as f32,
            template.mesh.vertex_count() as f32,
            template.mesh.indices.len() as f32,
        ]);
        let count = template.mesh.vertex_count();
        for index in 0..count {
            out.push(template.mesh.vertices[index * 3]);
            out.push(template.mesh.vertices[index * 3 + 1]);
            out.push(template.mesh.vertices[index * 3 + 2]);
            out.push(template.mesh.slots[index]);
            out.push(template.mesh.uvs[index * 2]);
            out.push(template.mesh.uvs[index * 2 + 1]);
            out.push(template.mesh.normals[index * 3]);
            out.push(template.mesh.normals[index * 3 + 1]);
            out.push(template.mesh.normals[index * 3 + 2]);
            out.push(template.mesh.modes[index]);
        }
        out.extend(template.mesh.indices.iter().map(|i| *i as f32));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_lcg_matches_the_reference_stream() {
        // the implementation: ((s>>16)&0xff) - 128 of s*the implementation6d + 0x3039. Seeded with
        // 0 the first draw is 0x3039's high byte, so -128.
        let mut rng = Stream0::new(0);
        assert_eq!(rng.step(), -128);
        // The next state is 0x3039 * the implementation6d + 0x3039 (wrapping).
        let next = 0x3039u32.wrapping_mul(0x41C6_4E6D).wrapping_add(0x3039);
        assert_eq!(rng.step(), (((next >> 16) & 0xFF) as i32) - 128);
    }

    #[test]
    fn a_huge_cell_spacing_does_not_overflow_the_tree_position() {
        // `x0`/`y0` are f64 products saturated into i32; the jitter addition
        // used to overflow at a ~1e12 m cell spacing.
        let grid = Grid::new(8, 8);
        let params = TreeParams {
            grid_dx: 1e12,
            grid_dy: 1e12,
            ..TreeParams::default()
        };
        for (row, col) in [(4, 4), (7, 7), (0, 0)] {
            let tree = tree_at(&grid, row, col, TREE_BASE, &params);
            assert!(tree.x.is_finite() && tree.y.is_finite() && tree.z.is_finite());
        }
    }

    #[test]
    fn extreme_tree_sizes_are_clamped_before_the_blade_arithmetic() {
        // A scene/script word near i32::MAX used to overflow the size jitter
        // and the 2D blade products (debug trap; release wrapped).
        let grid = Grid::new(8, 8);
        for size in [i32::MIN, i32::MAX - 1, i32::MAX] {
            let params = TreeParams {
                tree_size: [size; 4],
                ..TreeParams::default()
            };
            let tree = tree_at(&grid, 4, 4, TREE_BASE, &params);
            assert!((1..=MAX_TREE_SIZE).contains(&tree.size), "size {size}");
            let list = templates(&params);
            assert!(!list.is_empty());
            assert!(list
                .iter()
                .all(|t| t.mesh.vertices.iter().all(|v| v.is_finite())));
        }
    }

    #[test]
    fn the_position_hash_is_symmetric_in_its_inputs() {
        assert_eq!(position_hash(30, 60), position_hash(30, 60));
        assert_ne!(position_hash(30, 60), position_hash(60, 30));
        // Zero is replaced by the two magic values, so H(0, 0) == H(0x7b, 0xea)
        // only through the substitution: check it does not panic and differs
        // from a plain zero divide.
        assert_ne!(position_hash(0, 0), 0);
    }

    #[test]
    fn the_zone_type_list_follows_the_mask() {
        assert_eq!(type_list(0), [0, 0, 0, 0]);
        assert_eq!(type_list(2), [2, 2, 2, 2]);
        assert_eq!(type_list(1 | 8), [1, 1, 8, 8]);
        assert_eq!(type_list(1 | 2 | 4), [1, 2, 4, 4]);
        assert_eq!(type_list(15), [1, 2, 4, 8]);
    }

    #[test]
    fn pick_type_returns_a_code_or_zero() {
        let mut rng = Stream0::new(0);
        let list = [2u8, 2, 2, 2];
        for _ in 0..32 {
            assert_eq!(pick_type(&list, &mut rng), TREE_BASE + 1);
        }
        let empty = [0u8; 4];
        assert_eq!(pick_type(&empty, &mut rng), 0);
    }

    #[test]
    fn density_saturates_at_256() {
        let grid = Grid::new(8, 8);
        let color_map = vec![UNDER_BASE; grid.full_width() * grid.full_height()];
        let mut params = TreeParams {
            trees: 1,
            tree_density: [256, 256, 256, 256],
            ..TreeParams::default()
        };
        let full = placement(&grid, &color_map, &params)
            .iter()
            .filter(|c| **c != 0)
            .count();
        params.tree_density = [1000, 1000, 1000, 1000];
        let over = placement(&grid, &color_map, &params)
            .iter()
            .filter(|c| **c != 0)
            .count();
        assert_eq!(full, over);
        params.tree_density = [0, 0, 0, 0];
        assert_eq!(
            placement(&grid, &color_map, &params)
                .iter()
                .filter(|c| **c != 0)
                .count(),
            0
        );
    }

    #[test]
    fn density_above_256_adds_extra_trees_in_poisson_mode() {
        let grid = Grid::new(8, 8);
        let color_map = vec![UNDER_BASE; grid.full_width() * grid.full_height()];
        let mut params = TreeParams {
            trees: 1,
            poisson: true,
            tree_density: [256; 4],
            ..TreeParams::default()
        };
        let codes = placement(&grid, &color_map, &params);
        let planted = codes.iter().filter(|c| **c != 0).count();
        assert!(planted > 0);
        assert!(extra_trees(&grid, &color_map, &codes, &params).is_empty());
        params.tree_density = [512; 4];
        // Same map, one extra tree per planted cell, inside its cell.
        assert_eq!(placement(&grid, &color_map, &params), codes);
        let extra = extra_trees(&grid, &color_map, &codes, &params);
        assert_eq!(extra.len(), planted);
        assert_eq!(extra, extra_trees(&grid, &color_map, &codes, &params));
        for tree in &extra {
            let (c, r) = (tree.col as f64, tree.row as f64);
            assert!(tree.x >= c * params.grid_dx && tree.x <= (c + 1.0) * params.grid_dx);
            assert!(tree.y >= r * params.grid_dy && tree.y <= (r + 1.0) * params.grid_dy);
        }
        params.poisson = false;
        assert!(extra_trees(&grid, &color_map, &codes, &params).is_empty());
    }

    #[test]
    fn roads_and_water_are_never_planted_on() {
        // A road cell's slot is its low byte (0x58..=0x5b) and water is
        // 0x32..=0x37; only under-tree slots 0x38..=0x3b are eligible, so a
        // tree can never stand on a road (objects.md rule 2, docs/architecture.md rule 2).
        let grid = Grid::new(8, 8);
        let stride = grid.full_width();
        let mut color_map = vec![UNDER_BASE; stride * grid.full_height()];
        color_map[3 * stride + 3] = 0x58;
        color_map[4 * stride + 4] = 0x5b;
        color_map[5 * stride + 5] = 0x33;
        let params = TreeParams {
            trees: 1,
            tree_density: [256, 256, 256, 256],
            ..TreeParams::default()
        };
        let codes = placement(&grid, &color_map, &params);
        let (_, cols) = placement_shape(&grid);
        assert_eq!(codes[3 * cols + 3], 0);
        assert_eq!(codes[4 * cols + 4], 0);
        assert_eq!(codes[5 * cols + 5], 0);
        // Its neighbours are planted, so the slot is what excludes the cells.
        assert_ne!(codes[3 * cols + 4], 0);
        assert_ne!(codes[4 * cols + 3], 0);
    }

    #[test]
    fn trees_are_off_when_the_flag_is_clear() {
        let grid = Grid::new(8, 8);
        let color_map = vec![UNDER_BASE; grid.full_width() * grid.full_height()];
        let params = TreeParams {
            trees: 0,
            tree_density: [256, 256, 256, 256],
            ..TreeParams::default()
        };
        assert!(placement(&grid, &color_map, &params)
            .iter()
            .all(|c| *c == 0));
    }

    #[test]
    fn the_prologue_is_a_pure_function_of_the_cell() {
        let grid = Grid::new(8, 8);
        let (rows, cols) = placement_shape(&grid);
        let mut codes = vec![0u8; rows * cols];
        codes[3 * cols + 4] = TREE_BASE + 1;
        let params = TreeParams::default();
        let a = trees(&grid, &codes, &params);
        let b = trees(&grid, &codes, &params);
        assert_eq!(a, b);
        assert_eq!(a.len(), 1);
        // The size is jittered into (s − s/4, s + s/4).
        let size = a[0].size;
        assert!(size > 25 - 25 / 4 && size < 25 + 25 / 4);
        assert_eq!(a[0].species, 1);
        assert!((82..=97).contains(&a[0].ang));
    }

    #[test]
    fn species_covers_auto_and_user_codes() {
        assert_eq!(species_of(TREE_BASE), Some(0));
        assert_eq!(species_of(TREE_BASE + 3), Some(3));
        assert_eq!(species_of(USER_TREE_BASE), Some(0));
        assert_eq!(species_of(USER_TREE_BASE + 3), Some(3));
        // Houses, roads, under-tree slots and empty cells are not trees.
        for code in [0, UNDER_BASE, 0x26, 0x3b, 0x40, 0x48, 0x4b, 0x58] {
            assert_eq!(species_of(code), None, "code {code:#04x}");
        }
    }

    #[test]
    fn a_user_placed_tree_shares_the_auto_prologue_and_stamp() {
        let grid = Grid::new(8, 8);
        let (_, cols) = placement_shape(&grid);
        // No under-tree slot anywhere: only the user tree is planted.
        let color_map = vec![0u8; grid.full_width() * grid.full_height()];
        let params = TreeParams {
            trees: 1,
            tree_density: [256; 4],
            user_trees: vec![[4, 3, USER_TREE_BASE as i32 + 1]],
            ..TreeParams::default()
        };
        let codes = placement(&grid, &color_map, &params);
        assert_eq!(codes[3 * cols + 4], USER_TREE_BASE + 1);
        assert_eq!(codes.iter().filter(|code| **code != 0).count(), 1);
        let list = trees(&grid, &codes, &params);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].species, 1);
        // The same cell as an auto-planted oak: one prologue, so one tree.
        assert_eq!(list[0], tree_at(&grid, 3, 4, TREE_BASE + 1, &params));
        // The stamp marks the user tree's cell like an auto tree's (sun to the
        // east and north: `dx = dy = 0`).
        let mut shade = vec![0u16; grid.full_width() * grid.full_height()];
        stamp_shadow(&grid, &codes, &mut shade, [1.0, 1.0, 0.5], &params);
        assert_eq!(shade[3 * grid.full_width() + 4], TREE_SHADOW_BIT);
        assert_eq!(shade.iter().filter(|value| **value != 0).count(), 1);
        // User trees need the Trees switch, like the renderer's 0x3c..0x3f.
        let off = TreeParams {
            trees: 0,
            ..params.clone()
        };
        assert!(placement(&grid, &color_map, &off)
            .iter()
            .all(|code| *code == 0));
    }

    #[test]
    fn a_mixed_layer_keeps_the_user_tree_and_plants_around_it() {
        let grid = Grid::new(8, 8);
        let (rows, cols) = placement_shape(&grid);
        let color_map = vec![UNDER_BASE; grid.full_width() * grid.full_height()];
        let params = TreeParams {
            trees: 1,
            tree_density: [256; 4],
            // A pine plus three entries that are not tree cells: a house code,
            // a cell past the map and a negative column.
            user_trees: vec![
                [2, 5, USER_TREE_BASE as i32 + 3],
                [0, 0, 0x48],
                [rows as i32 + 4, 0, USER_TREE_BASE as i32],
                [-1, 0, USER_TREE_BASE as i32],
            ],
            ..TreeParams::default()
        };
        let codes = placement(&grid, &color_map, &params);
        assert_eq!(codes[5 * cols + 2], USER_TREE_BASE + 3);
        // Every other cell of the auto pass's `0..h x 0..w` is auto-planted
        // (density 256, zone list oak); the last row/column is not walked.
        let auto = grid.height() * grid.width();
        assert_eq!(
            codes
                .iter()
                .filter(|code| (TREE_BASE..=TREE_BASE + 3).contains(*code))
                .count(),
            auto - 1
        );
        assert!(codes[(rows - 1) * cols..].iter().all(|code| *code == 0));
        assert!((0..rows).all(|row| codes[row * cols + cols - 1] == 0));
        let list = trees(&grid, &codes, &params);
        assert_eq!(list.len(), auto);
        let pine = tree_at(&grid, 5, 2, USER_TREE_BASE + 3, &params);
        assert_eq!(list.iter().filter(|tree| **tree == pine).count(), 1);
        assert_eq!(
            list.iter().filter(|tree| tree.species == 1).count(),
            auto - 1
        );
    }

    #[test]
    fn the_stamp_marks_one_sample_per_tree() {
        let grid = Grid::new(4, 4);
        let (rows, cols) = placement_shape(&grid);
        let mut codes = vec![0u8; rows * cols];
        codes[cols + 2] = TREE_BASE;
        let mut shade = vec![0u16; grid.full_width() * grid.full_height()];
        let params = TreeParams {
            trees: 1,
            ..TreeParams::default()
        };
        stamp_shadow(&grid, &codes, &mut shade, [1.0, 1.0, 0.5], &params);
        let stride = grid.full_width();
        assert_eq!(shade[stride + 2], TREE_SHADOW_BIT);
        assert_eq!(shade[2 * stride + 3], 0);
        assert_eq!(shade[0], 0);
        // Trees off: no stamp at all.
        let mut clean = vec![0u16; grid.full_width() * grid.full_height()];
        stamp_shadow(
            &grid,
            &codes,
            &mut clean,
            [1.0, 1.0, 0.5],
            &TreeParams::default(),
        );
        assert!(clean.iter().all(|v| *v == 0));
    }

    #[test]
    fn the_stamp_follows_the_suns_one_cell_shift() {
        //  stamps trees and house4 in one loop with the same
        // `(col + (sun_x<0), row + (sun_y<0))` (open-questions-static §6).
        let grid = Grid::new(8, 8);
        let (_, cols) = placement_shape(&grid);
        let stride = grid.full_width();
        let mut codes = vec![0u8; (grid.full_height() - 1) * cols];
        codes[3 * cols + 4] = TREE_BASE + 1;
        let params = TreeParams {
            trees: 1,
            ..TreeParams::default()
        };
        let stamped = |sun: [f64; 3]| {
            let mut shade = vec![0u16; stride * grid.full_height()];
            stamp_shadow(&grid, &codes, &mut shade, sun, &params);
            let marked: Vec<usize> = shade
                .iter()
                .enumerate()
                .filter(|(_, value)| **value & TREE_SHADOW_BIT != 0)
                .map(|(index, _)| index)
                .collect();
            assert_eq!(marked.len(), 1, "one sample per tree");
            marked[0]
        };
        // No shift: sun east (+x) and north (+y).
        assert_eq!(stamped([1.0, 1.0, 0.5]), 3 * stride + 4);
        // West sun: one column east.
        assert_eq!(stamped([-1.0, 1.0, 0.5]), 3 * stride + 5);
        // South sun (`sun_y < 0`): one row forward. Yosemite's −105°/52°.
        assert_eq!(stamped([1.0, -1.0, 0.5]), 4 * stride + 4);
        // Both: the diagonal, like `stamp_house_shadow`.
        assert_eq!(stamped([-1.0, -1.0, 0.5]), 4 * stride + 5);
        // The shifted cell at the map's edge is dropped, not wrapped.
        let mut edge = vec![0u8; (grid.full_height() - 1) * cols];
        edge[3 * cols + (cols - 1)] = TREE_BASE + 1;
        let mut shade = vec![0u16; stride * grid.full_height()];
        stamp_shadow(&grid, &edge, &mut shade, [-1.0, -1.0, 0.5], &params);
        assert!(shade.iter().all(|value| *value == 0));
    }

    #[test]
    fn stored_codes_are_drawn_verbatim_and_replant_only_without_a_map() {
        let grid = Grid::new(8, 8);
        let (rows, cols) = placement_shape(&grid);
        // The stored map: a pine on a cell a replant would not pick (its low
        // byte is a cliff slot), an oak, a house cell, and a stale user-tree
        // code the document no longer has.
        let stored = {
            let mut codes = vec![0u8; rows * cols];
            codes[2 * cols + 1] = TREE_BASE + 3;
            codes[4 * cols + 4] = TREE_BASE + 1;
            codes[5 * cols + 5] = TREE_BASE + 2;
            codes[6 * cols + 6] = USER_TREE_BASE;
            codes
        };
        let params = TreeParams {
            trees: 1,
            // A density of 0 would plant nothing from the slots.
            tree_density: [0; 4],
            house_cells: vec![[5, 5]],
            ..TreeParams::default()
        };
        let codes = placement_stored(&grid, &stored, &params);
        assert_eq!(codes[2 * cols + 1], TREE_BASE + 3);
        assert_eq!(codes[4 * cols + 4], TREE_BASE + 1);
        assert_eq!(codes[5 * cols + 5], 0, "a house owns its cell");
        assert_eq!(codes[6 * cols + 6], 0, "only auto codes come from the file");
        assert_eq!(codes.iter().filter(|code| **code != 0).count(), 2);
        // The replant from the same (post-cliff) slots has no map to read the
        // codes from: density 0 plants nothing, and the verbatim codes are the
        // whole difference.
        let color_map = vec![0u8; grid.full_width() * grid.full_height()];
        assert!(placement(&grid, &color_map, &params)
            .iter()
            .all(|code| *code == 0));
        // The document's user trees and houses still apply.
        let with_objects = TreeParams {
            user_trees: vec![[0, 1, USER_TREE_BASE as i32 + 1]],
            house_cells: vec![[1, 2]],
            ..params.clone()
        };
        let owned = placement_stored(&grid, &stored, &with_objects);
        assert_eq!(owned[cols], USER_TREE_BASE + 1);
        assert_eq!(owned[2 * cols + 1], 0, "a house clears the stored tree");
        // Trees off draws none of the stored codes (Alcatraz's 10 475).
        assert!(placement_stored(&grid, &stored, &TreeParams::default())
            .iter()
            .all(|code| *code == 0));
        // A short stored map is treated as empty rather than trapping.
        assert!(placement_stored(&grid, &stored[..3], &params)
            .iter()
            .all(|code| *code == 0));
    }

    #[test]
    fn the_depth_mapping_matches_the_doc() {
        assert_eq!(depth_2d(124), 5);
        assert_eq!(depth_3d(124, -1), 5);
        assert_eq!(depth_3d(124, 0), 6);
        assert_eq!(depth_3d(124, 1), 7);
        assert_eq!(depth_3d(124, 2), 8);
        assert_eq!(depth_3d(0, -1), 4);
        assert_eq!(depth_3d(400, 2), 8);
        assert_eq!(leaf_index(124), 8);
        assert_eq!(leaf_index(18), 0);
        assert_eq!(leaf_index(20), 1);
        // The palm / cactus-B / pine entries halve that index and add 4
        //: the reference cameras' lod 126-127 gives k = 0/1 -> 4.
        assert_eq!(foliage_leaf_index(4), 4);
        assert_eq!(foliage_leaf_index(8), 4);
        assert_eq!(foliage_leaf_index(3), 6);
    }

    #[test]
    fn the_lod_uses_the_lens_factor_and_image_size() {
        //  step 5 with the decoded globals: F = 2.0 (32 mm) and
        // maxdim = 800 (the refs' 800×600 Image size) — product 1600. A 29 m
        // oak at 1174 m is lod 112 (static §1/§4); VistaScape's pre-TR11 pair
        // (32 mm × the grid's 258) gives 124.
        assert_eq!(tree_lod(1174.0, 29, 2.0, 800.0), 112);
        // The old pair is the regression: 32 × 258 = 8256, 5.16× larger.
        assert_eq!(tree_lod(1174.0, 29, 32.0, 258.0), 124);
        assert_ne!(
            tree_lod(1174.0, 29, 2.0, 800.0),
            tree_lod(1174.0, 29, 32.0, 258.0)
        );
        // The product is 1600 at the references, and the lod follows the
        // Image size and the lens (TR11: it is not a fixed grid constant).
        assert_eq!(2.0 * 800.0, 1600.0);
        assert_eq!(tree_lod(1174.0, 29, 2.0, 1024.0), 115);
        assert_eq!(tree_lod(1174.0, 29, 2.0, 600.0), 106);
        assert_eq!(tree_lod(1174.0, 29, 4.0, 800.0), 120);
    }

    #[test]
    fn the_defaults_are_the_lens_factor_and_the_image_size() {
        let params = TreeParams::default();
        // The `.V4S` default FocalLength is 32 mm (factor 2) and the default
        // Image size is 800×600, so the decoded pair is 2 × 800.
        assert_eq!(params.focal, 2.0);
        assert_eq!(params.maxdim, 800.0);
        assert_eq!(params.focal * params.maxdim, 1600.0);
        // The pre-TR11 value (32 mm × the 256² grid's 258) must not come back.
        assert_ne!(params.focal * params.maxdim, 32.0 * 258.0);
    }

    #[test]
    fn the_lod_falls_with_distance() {
        let near = tree_lod(900.0, 25, 2.0, 800.0);
        let far = tree_lod(2600.0, 25, 2.0, 800.0);
        assert!(near > far);
    }

    #[test]
    fn templates_cover_every_species_and_depth() {
        let flat = TreeParams::default();
        let list = templates(&flat);
        assert_eq!(list.len(), 4 * DEPTHS_2D * TEMPLATE_VARIANTS_2D);
        let three = TreeParams {
            tree_3d: 1,
            ..TreeParams::default()
        };
        let list3 = templates(&three);
        // The 2D impostor set plus the 3D set.
        let deep = DEPTHS_3D.iter().filter(|d| **d > 6).count();
        assert_eq!(
            list3.len(),
            4 * (DEPTHS_2D * TEMPLATE_VARIANTS_2D
                + (DEPTHS_3D.len() - deep) * TEMPLATE_VARIANTS_3D
                + deep * 2)
        );
        // Every missing deep variant has its fallback.
        for t in list3.iter().filter(|t| t.kind == 1) {
            assert!(list3.iter().any(|u| u.kind == 1
                && u.species == t.species
                && u.depth == t.depth
                && u.variant == fallback_variant(t.variant)));
        }
        assert!(list3.iter().all(|t| !t.mesh.indices.is_empty()));
    }

    #[test]
    fn packed_templates_round_trip_the_header() {
        let list = templates(&TreeParams::default());
        let packed = pack_templates(&list);
        assert_eq!(packed[0], 4.0);
        assert_eq!(packed[1] as usize, list.len());
        let mut offset = 2;
        for template in &list {
            assert_eq!(packed[offset] as u8, template.species);
            assert_eq!(packed[offset + 1] as u8, template.depth);
            assert_eq!(packed[offset + 2] as u8, template.kind);
            assert_eq!(packed[offset + 3] as u8, template.variant);
            assert_eq!(packed[offset + 4] as usize, template.mesh.vertex_count());
            assert_eq!(packed[offset + 5] as usize, template.mesh.indices.len());
            offset += 6 + template.mesh.vertex_count() * 10 + template.mesh.indices.len();
        }
        assert_eq!(offset, packed.len());
    }

    #[test]
    fn tree_texture_builds_one_billboard_per_species() {
        let params = TreeParams {
            tree_texture: 2,
            ..TreeParams::default()
        };
        let list = templates(&params);
        let boards: Vec<&Template> = list.iter().filter(|t| t.kind == KIND_BILLBOARD).collect();
        assert_eq!(boards.len(), 4);
        for (sp, board) in boards.iter().enumerate() {
            assert_eq!(board.species as usize, sp);
            assert_eq!((board.depth, board.variant), (0, 0));
            // One quad: four vertices, two triangles, the foliage slot.
            let mesh = &board.mesh;
            assert_eq!(mesh.vertex_count(), 4);
            assert_eq!(mesh.triangle_count(), 2);
            assert!(mesh.slots.iter().all(|slot| *slot == (0x22 + sp) as f32));
            // `s'` wide and tall, bottom edge at the base (rule 6).
            let size = params.tree_size[sp] as f32;
            let xs = mesh.vertices.chunks(3).map(|v| v[0]).collect::<Vec<f32>>();
            let zs = mesh.vertices.chunks(3).map(|v| v[2]).collect::<Vec<f32>>();
            assert_eq!(xs.iter().cloned().fold(f32::MIN, f32::max), size / 2.0);
            assert_eq!(xs.iter().cloned().fold(f32::MAX, f32::min), -size / 2.0);
            assert_eq!(zs.iter().cloned().fold(f32::MIN, f32::max), size);
            assert_eq!(zs.iter().cloned().fold(f32::MAX, f32::min), 0.0);
            // The uv corners are the four unit-square corners, v = 0 at the top.
            let uvs = mesh.uvs.chunks(2).collect::<Vec<&[f32]>>();
            assert_eq!(uvs.len(), 4);
            assert!(uvs
                .iter()
                .all(|uv| (uv[0] == 0.0 || uv[0] == 1.0) && (uv[1] == 0.0 || uv[1] == 1.0)));
            for (index, uv) in uvs.iter().enumerate() {
                let top = zs[index] == size;
                assert_eq!(uv[1] == 0.0, top, "vertex {index}");
            }
        }
        // The blade set is still there as the fallback, and the 3D set ignores
        // the flag (rule 6: the billboard path is 2D-only).
        assert_eq!(
            list.iter().filter(|t| t.kind == 0).count(),
            4 * DEPTHS_2D * TEMPLATE_VARIANTS_2D
        );
        assert!(list.iter().all(|t| t.kind != 1));
        let three = TreeParams {
            tree_3d: 1,
            ..params.clone()
        };
        assert!(templates(&three).iter().any(|t| t.kind == 1));
        // Off: no billboard at all.
        assert!(templates(&TreeParams::default())
            .iter()
            .all(|t| t.kind != KIND_BILLBOARD));
    }

    #[test]
    fn variants_follow_the_cell_hash() {
        // Every variant of every species is reachable, and the cactus halves
        // follow the 1-in-8 arm test.
        for sp in 0..4u8 {
            let seeds = variant_seeds(sp);
            for (v, (a, b, c)) in seeds.iter().copied().enumerate() {
                assert_eq!(variant_of(sp, a, b, c) as usize, v, "species {sp}");
            }
            // The 3D set is a strict narrowing of the same bits, so an arm
            // cactus stays an arm and a rosette a rosette.
            let seeds3 = variant_seeds_3d(sp);
            for (v, (a, b, c)) in seeds3.iter().copied().enumerate() {
                assert_eq!(variant_3d_of(sp, a, b, c) as usize, v, "3D species {sp}");
                assert!(v < TEMPLATE_VARIANTS_3D);
                if sp == 2 {
                    assert_eq!(is_arm_cactus(a, b, c), v < TEMPLATE_VARIANTS_3D / 2);
                } else {
                    // Non-cactus: the 3D selector is the 2D selector's low bits.
                    assert_eq!(variant_3d_of(sp, a, b, c), variant_of(sp, a, b, c) & 3);
                }
            }
        }
        let half = TEMPLATE_VARIANTS_2D / 2;
        for (v, (a, b, c)) in variant_seeds(2).iter().copied().enumerate() {
            assert_eq!(is_arm_cactus(a, b, c), v < half);
        }
        // Over a real grid, about one cactus in eight is an arm cactus and
        // neighbouring trees do not all share one variant.
        let grid = Grid::new(64, 64);
        let (rows, cols) = placement_shape(&grid);
        let codes = vec![TREE_BASE + 2; rows * cols];
        let list = trees(&grid, &codes, &TreeParams::default());
        let arms = list
            .iter()
            .filter(|t| is_arm_cactus(t.r_a, t.r_b, t.r_c))
            .count();
        let ratio = arms as f64 / list.len() as f64;
        assert!((0.08..0.18).contains(&ratio), "arm ratio {ratio}");
        let records = instances(&list, &TreeParams::default());
        let mut seen = [0usize; TEMPLATE_VARIANTS_2D];
        for record in records.chunks(INSTANCE_STRIDE) {
            seen[record[9] as usize] += 1;
        }
        assert!(seen.iter().all(|n| *n > 0), "{seen:?}");
    }

    #[test]
    fn two_d_templates_stay_small() {
        // TR9(b): sixteen 2D variants per (species, depth) replaced four. The
        // 2D set is built for every render (it is the 3D mode's impostor too),
        // so its packed size has to stay a few MB, not the 3D set's tens.
        let floats = |list: &[Template], kind: u8| -> usize {
            list.iter()
                .filter(|t| t.kind == kind)
                .map(|t| t.mesh.vertex_count() * 10 + t.mesh.indices.len())
                .sum()
        };
        let default = templates(&TreeParams::default());
        let big = templates(&TreeParams {
            tree_size: [300, 300, 300, 300],
            ..TreeParams::default()
        });
        let (d2, b2) = (floats(&default, 0), floats(&big, 0));
        println!("2D template floats: default {d2}, size 300 {b2}");
        assert_eq!(
            default.iter().filter(|t| t.kind == 0).count(),
            4 * DEPTHS_2D * TEMPLATE_VARIANTS_2D
        );
        // ~1.6 MB at the default size (the blade count does not depend on the
        // configured size; the instance scales it).
        assert!(d2 < 1_000_000, "default 2D set {d2} floats");
        assert!(b2 < 3_000_000, "size-300 2D set {b2} floats");
        // The 3D set did not grow: still four variants per bucket.
        let three = templates(&TreeParams {
            tree_3d: 1,
            ..TreeParams::default()
        });
        println!("3D template floats: {}", floats(&three, 1));
        assert_eq!(
            three.iter().filter(|t| t.kind == 1).count(),
            4 * (DEPTHS_3D.len() * TEMPLATE_VARIANTS_3D - 2 * (TEMPLATE_VARIANTS_3D / 2))
        );
    }

    #[test]
    fn placement_and_the_base_read_the_vertically_scaled_grid() {
        // 20 m per cell passes the slope test (< 30 m); doubled it fails.
        let mut grid = Grid::new(8, 8);
        for row in 0..grid.full_height() {
            for col in 0..grid.full_width() {
                grid.set(row, col, (col * 20) as i16);
            }
        }
        let color_map = vec![UNDER_BASE; grid.full_width() * grid.full_height()];
        let mut params = TreeParams {
            trees: 1,
            tree_density: [256, 256, 256, 256],
            ..TreeParams::default()
        };
        let flat = placement(&grid, &color_map, &params);
        let (_, cols) = placement_shape(&grid);
        assert!(
            (0..grid.height()).all(|row| (0..grid.width()).all(|col| flat[row * cols + col] != 0))
        );
        let base = trees(&grid, &flat, &params);
        params.vertical_scale = 2.0;
        assert!(placement(&grid, &color_map, &params)
            .iter()
            .all(|c| *c == 0));
        let scaled = trees(&grid, &flat, &params);
        for (a, b) in base.iter().zip(&scaled) {
            assert!((b.z - 2.0 * a.z).abs() < 1e-9);
        }
    }

    #[test]
    fn the_base_sits_on_the_cell_surface() {
        // A ramp rising 1 m per metre along X: the base follows the jittered
        // x, not the cell mean.
        let mut grid = Grid::new(8, 8);
        for row in 0..grid.full_height() {
            for col in 0..grid.full_width() {
                grid.set(row, col, (col * 30) as i16);
            }
        }
        let (rows, cols) = placement_shape(&grid);
        let codes = vec![TREE_BASE + 1; rows * cols];
        for tree in trees(&grid, &codes, &TreeParams::default()) {
            assert!((tree.z - tree.x).abs() < 1e-9, "{tree:?}");
        }
    }

    #[test]
    fn the_instance_record_carries_the_unjittered_cell() {
        // R6: the renderer's RenderRange/bbox gate tests the placement cell, and
        // the jitter can cross the recovered floor, so the cell rides in the
        // record (floats 10 and 11; float 12 is the 3D template variant).
        assert_eq!(INSTANCE_STRIDE, 13);
        let mut grid = Grid::new(6, 5);
        for row in 0..grid.full_height() {
            for col in 0..grid.full_width() {
                grid.set(row, col, (col * 3 + row * 5) as i16);
            }
        }
        let (rows, cols) = placement_shape(&grid);
        let mut codes = vec![TREE_BASE + 1; rows * cols];
        codes[0] = 0; // cell (0,0) stays empty
        let list = trees(&grid, &codes, &TreeParams::default());
        let records = instances(&list, &TreeParams::default());
        assert_eq!(records.len(), list.len() * INSTANCE_STRIDE);
        for (index, tree) in list.iter().enumerate() {
            let base = index * INSTANCE_STRIDE;
            assert_eq!(records[base + 10], tree.col as f32);
            assert_eq!(records[base + 11], tree.row as f32);
            // The cell is the one whose centre the jitter moves around: the
            // jitter is `rA % max(1, ftol(dx/2.5))` (12 at 30 m), so the tree
            // stays within the cell.
            let cx = tree.col as f64 * 30.0 + 15.0;
            let cy = tree.row as f64 * 30.0 + 15.0;
            assert!((tree.x - cx).abs() < 15.0, "{tree:?}");
            assert!((tree.y - cy).abs() < 15.0, "{tree:?}");
        }
        // The first record really is cell (1,0): an explicit, readable anchor.
        assert_eq!((list[0].col, list[0].row), (1, 0));
    }

    #[test]
    fn lcg_skip_matches_stepping() {
        for seed in [0u32, 1, 0x1234, 0xFFFF_FFFF] {
            let mut state = seed;
            for k in 0..200u64 {
                assert_eq!(lcg_skip(seed, k), state, "seed {seed:#x} k {k}");
                state = lcg(state);
            }
        }
    }

    #[test]
    fn placement_continues_the_colour_pass_stream() {
        // the implementation seeds stream 0 with the random seed and takes three draws
        // per 0..=h x 0..=w cell it does not keep; water/beach and roads are
        // kept (no draw).
        let grid = Grid::new(4, 3);
        let stride = grid.full_width();
        let mut map = vec![UNDER_BASE; stride * grid.full_height()];
        let cells = (grid.height() as u64 + 1) * (grid.width() as u64 + 1);
        assert_eq!(placement_seed(&grid, &map, 77), lcg_skip(77, 3 * cells));
        map[0] = 0x33;
        map[stride + 1] = 0x32;
        map[2 * stride + 2] = 0x5b;
        // A border cell is outside the pass and changes nothing.
        map[(grid.height() + 1) * stride] = 0x34;
        assert_eq!(
            placement_seed(&grid, &map, 77),
            lcg_skip(77, 3 * (cells - 3))
        );
        // The seed reaches the result: density 128 plants a different set.
        let map = vec![UNDER_BASE; stride * grid.full_height()];
        let mut params = TreeParams {
            trees: 1,
            tree_density: [128; 4],
            ..TreeParams::default()
        };
        let a = placement(&grid, &map, &params);
        params.random_seed = 12345;
        let b = placement(&grid, &map, &params);
        assert_ne!(a, b);
    }

    #[test]
    fn a_house_blocks_its_cell_without_a_draw() {
        let grid = Grid::new(8, 8);
        let (_, cols) = placement_shape(&grid);
        let color_map = vec![UNDER_BASE; grid.full_width() * grid.full_height()];
        let mut params = TreeParams {
            trees: 1,
            tree_density: [128; 4],
            ..TreeParams::default()
        };
        let free = placement(&grid, &color_map, &params);
        params.house_cells = vec![[3, 2]];
        let housed = placement(&grid, &color_map, &params);
        assert_eq!(housed[2 * cols + 3], 0);
        // No draw is taken for the house cell, so the cells after it see the
        // draws the house cell would have taken: the layer differs from the
        // free one by more than the house cell (density 128).
        let differ = free
            .iter()
            .zip(&housed)
            .enumerate()
            .filter(|(index, (a, b))| *index != 2 * cols + 3 && a != b)
            .count();
        assert!(differ > 0);
        // Cells before the house are untouched.
        assert_eq!(free[..2 * cols + 3], housed[..2 * cols + 3]);
    }
}
