//! Objects (docs/architecture.md): the house emitter's prologue (rule 3), the
//! box/gabled geometry (rule 4), the per-face shading (rule 5), the texture
//! slots and per-face mip level (rule 6) and the house part of the object shadow
//! stamp (rule 9). The per-colour-slot texture table rule 6 reads is
//! [`crate::textures`] (rule 7, ).
//!
//! A house is a **pure function of its cell centre and colour slot**, like a
//! tree: the prologue reseeds the render RNG from the position hash
//! ([`crate::trees::position_hash`]), so the same cell always yields the same
//! size. Layout and wiring decisions for the renderer:
//!
//! - **Templates.** [`templates`] builds one **unit** house per code (codes
//!   `0x48..=0x4b`, slots `0x44..=0x47`) with `a = b = h = 1` and the gabled
//!   ridge at `1.5`; an instance scales it by `(a, b, h)`
//!   ([`instances`], [`INSTANCE_STRIDE`]). The scale is **not** uniform, so the
//!   renderer must transform the template normals with the inverse transpose
//!   (`n' = normalize(nx/a, ny/b, nz/h)`) rather than by the instance matrix.
//! - **Winding.** The faces are emitted in the renderer's order (`+x, -x, +y,
//!   -y, top`, plus `top2` for the gabled split) and their vertices are
//!   counter-clockwise **when seen from outside** in a right-handed world frame
//!   (`+x` east, `+y` north, `+z` up). A back-face-culling renderer
//!   (`gl.CULL_FACE`, `frontFace(CCW)`, `cullFace(BACK)`) therefore keeps
//!   exactly the faces the renderer draws: its camera-side test (rule 4) drops
//!   the same ones, and the two agree on this convex shape. The bottom is never
//!   emitted, so a house seen from below is open in both.
//! - **UVs.** Rule 6 does not decode the renderer's per-face texture mapping, so
//!   each face maps **its own extent** to `u, v = 0..1`: `u` along the wall's
//!   horizontal axis (or world `x` for the top and the roof quads), `v` upward
//!   (the gable ends over the whole `1.5h`, so the wall top sits at `2/3`) or
//!   along the roof quad's depth for the roof. The face's `v` is **mirrored**
//!   (the renderer reads the TGA rows bottom-up) — measured with a ruler
//!   texture, see [`unit_uv`].
//! - **LOD `focal`/`maxdim`.** [`house_lod`]'s `focal` is  as the
//!   **lens factor** (`focal_mm/16`) and `maxdim` is  as the **frame's
//!   larger dimension** (the Image size's maximum), so the level rises where the
//!   reference's does (docs/architecture.md); the tree LOD's
//!   `TreeParams::focal/maxdim` are a different formula's inputs and are not
//!   reused here.

use crate::grid::Grid;
use crate::trees::{placement_shape, position_hash, Stream0, TreeParams, TREE_SHADOW_BIT};

/// First house object code (house1); the four are `0x48..=0x4b`.
pub const HOUSE_BASE: u8 = 0x48;
/// The colour slots the four house codes map to (rule 1): `code - 4`.
pub const HOUSE_SLOTS: [u8; 4] = [0x44, 0x45, 0x46, 0x47];
/// The codes  stamps a shade-map bit for (rule 9) — note the gaps:
/// the cactus codes `0x24`/`0x3e` and houses 1–3 (`0x48..=0x4a`) are missing,
/// so only house4 (`0x4b`) casts an object shadow among the houses.
pub const OBJECT_STAMP_CODES: [u8; 7] = [0x22, 0x23, 0x25, 0x3c, 0x3d, 0x3f, 0x4b];
/// Floats per template vertex: `x, y, z, nx, ny, nz, face, u, v`.
pub const VERTEX_STRIDE: usize = 9;
/// Floats per instance record: `x, y, z, a, b, h, code, r1, r2, r3`.
pub const INSTANCE_STRIDE: usize = 10;
/// The gabled house's unit ridge height (`3h/2`).
pub const UNIT_RIDGE: f64 = 1.5;

/// The colour slot of a house object code, or `None` for anything else.
pub fn house_slot(code: u8) -> Option<u8> {
    (HOUSE_BASE..=HOUSE_BASE + 3)
        .contains(&code)
        .then(|| code - 4)
}

/// Whether the object code stamps a shade-map shadow bit (rule 9).
pub fn stamps_shadow(code: u8) -> bool {
    OBJECT_STAMP_CODES.contains(&code)
}

/// The faces the emitter draws, in its order (rule 4).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Face {
    PlusX,
    MinusX,
    PlusY,
    MinusY,
    /// The box's top, or the `-y` half of a gabled roof.
    Top,
    /// The `+y` half of a gabled roof.
    Top2,
}

impl Face {
    /// The face's texture-slot offset (rule 6): the ±y walls keep the colour
    /// slot, the ±x walls / gable ends add `0xc`, the top and roof add `0x10`.
    pub fn slot_offset(self) -> u8 {
        match self {
            Face::PlusY | Face::MinusY => 0x00,
            Face::PlusX | Face::MinusX => 0x0c,
            Face::Top | Face::Top2 => 0x10,
        }
    }

    /// The face group the template vertex's `face` attribute carries: 0 = the
    /// ±y walls, 1 = the ±x walls / gable ends, 2 = the top / roof quads. The
    /// renderer adds the template's `code - 4` to pick the table slot.
    pub fn group(self) -> f32 {
        match self {
            Face::PlusY | Face::MinusY => 0.0,
            Face::PlusX | Face::MinusX => 1.0,
            Face::Top | Face::Top2 => 2.0,
        }
    }
}

/// The texture-table slot one face of a house samples (rule 6, `code` is the
/// **colour slot** `0x44..=0x47`).
pub fn face_slot(code: u8, face: Face) -> u8 {
    code + face.slot_offset()
}

/// The three slots of a house's texture dialog columns — front (N/S, the ±y
/// walls), side (E/W, the ±x walls and gable ends) and roof (top) — for a
/// **colour slot** `0x44..=0x47` (rule 6). The table entries themselves are
/// [`crate::textures`]' (rule 7); nothing here re-implements them.
pub fn house_texture_slots(code: u8) -> [u8; 3] {
    [code, code + 0x0c, code + 0x10]
}

/// The emitter prologue's draws and sizes (rule 3).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct HouseParams {
    /// The three stream-0 draws, `0..=255` (`step() + 0x80`). `r1`/`r2` pick the
    /// footprint and `r3` the height; all three also jitter the wall colour.
    pub r1: i32,
    pub r2: i32,
    pub r3: i32,
    /// Footprint in metres (`8..=11` cells at 30 m).
    pub sx: i32,
    pub sy: i32,
    /// The height carrier `H` (idiv by 30: `15..=30` for houses 1–2, `31..=46`
    /// for houses 3–4).
    pub height: i32,
}

/// : the per-cell size/height jitter. `x`, `y` are the cell centre's
/// truncated world coordinates (rule 3), `slot` the colour slot.
///
/// The seed is [`crate::trees::position_hash`] of the cell centre, the stream is
/// reseeded (discarding the first draw) and three draws give `r1..r3`; a house
/// is therefore a pure function of its cell.
pub fn house_params(x: i32, y: i32, slot: u8, gx: f64, gy: f64) -> HouseParams {
    let mut rng = Stream0::new(position_hash(x, y));
    // : the reseed's own draw is discarded.
    rng.step();
    let r1 = rng.step() + 0x80;
    let r2 = rng.step() + 0x80;
    let r3 = rng.step() + 0x80;
    let sx = (((r1 & 3) + 8) as f64 * gx / 30.0) as i32;
    let sy = (((r2 & 3) + 8) as f64 * gy / 30.0) as i32;
    let step = gx.max(gy) as i32;
    // The caller picks the mask: houses 1–2 use 0x0f, houses 3–4 0x1f (rule 3).
    let mask = if slot < 0x46 { 0x0f } else { 0x1f };
    let height = (mask + (r3 & 15)).saturating_mul(step) / 30;
    HouseParams {
        r1,
        r2,
        r3,
        sx,
        sy,
        height,
    }
}

/// One house's geometry (rule 4): the half-extents and wall height the drawer
/// takes, plus the prologue's draws.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct HouseGeometry {
    /// The colour slot, `0x44..=0x47`.
    pub slot: u8,
    pub r1: i32,
    pub r2: i32,
    pub r3: i32,
    pub sx: i32,
    pub sy: i32,
    /// `H` of the prologue.
    pub size: i32,
    /// Half the footprint (a box uses the full `sx`/`sy`).
    pub a: i32,
    pub b: i32,
    /// Wall height.
    pub h: i32,
    /// The ridge's z (gabled houses: `z + 3h/2`, truncated).
    pub ridge_z: i32,
    pub gable: bool,
}

/// Rule 4: `(sx, sy, H)` to `(a, b, h)`. The gabled drawer  halves the
/// footprint and the height (ridge at `1.5h`), the box drawer  takes
/// them whole; every division truncates.
pub fn house_geometry(x: i32, y: i32, z: i32, slot: u8, gx: f64, gy: f64) -> HouseGeometry {
    let p = house_params(x, y, slot, gx, gy);
    let gable = slot < 0x46;
    let (a, b, h) = if gable {
        (p.sx / 2, p.sy / 2, p.height / 6)
    } else {
        (p.sx, p.sy, p.height)
    };
    let ridge_z = if gable { z + h * 3 / 2 } else { z + h };
    HouseGeometry {
        slot,
        r1: p.r1,
        r2: p.r2,
        r3: p.r3,
        sx: p.sx,
        sy: p.sy,
        size: p.height,
        a,
        b,
        h,
        ridge_z,
        gable,
    }
}

/// The frame the face lists are built in: the centre, half-extents and wall
/// height, the ridge's absolute z and the shape. [`HouseGeometry`]'s integer
/// form feeds it; [`templates`] uses the unit box.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct HouseBox {
    pub x: f64,
    pub y: f64,
    pub z: f64,
    pub a: f64,
    pub b: f64,
    pub h: f64,
    pub ridge: f64,
    pub gable: bool,
}

impl HouseGeometry {
    /// The world-space frame of this house at `(x, y, z)`.
    pub fn frame(&self, x: i32, y: i32, z: i32) -> HouseBox {
        HouseBox {
            x: x as f64,
            y: y as f64,
            z: z as f64,
            a: self.a as f64,
            b: self.b as f64,
            h: self.h as f64,
            ridge: self.ridge_z as f64,
            gable: self.gable,
        }
    }
}

/// One emitted face: its identity and its vertex list in emission order
/// (rule 4). The bottom is never emitted; a gabled house's ±x faces are
/// 5-point pentagons and its top splits into two roof quads meeting at `y = cy`.
#[derive(Clone, Debug, PartialEq)]
pub struct FacePolygon {
    pub face: Face,
    pub vertices: Vec<[f64; 3]>,
}

/// The faces  (box) /  (gabled) emit, in the emitter's
/// order: `+x, -x, +y, -y, top`, and `top2` for the gabled split.
pub fn face_polygons(b: &HouseBox) -> Vec<FacePolygon> {
    let (x, y, z) = (b.x, b.y, b.z);
    let (a, bb, h) = (b.a, b.b, b.h);
    let top = z + h;
    let mut faces = vec![
        FacePolygon {
            face: Face::PlusX,
            vertices: vec![
                [x + a, y - bb, z],
                [x + a, y + bb, z],
                [x + a, y + bb, top],
                [x + a, y - bb, top],
            ],
        },
        FacePolygon {
            face: Face::MinusX,
            vertices: vec![
                [x - a, y + bb, z],
                [x - a, y - bb, z],
                [x - a, y - bb, top],
                [x - a, y + bb, top],
            ],
        },
        FacePolygon {
            face: Face::PlusY,
            vertices: vec![
                [x + a, y + bb, z],
                [x - a, y + bb, z],
                [x - a, y + bb, top],
                [x + a, y + bb, top],
            ],
        },
        FacePolygon {
            face: Face::MinusY,
            vertices: vec![
                [x - a, y - bb, z],
                [x + a, y - bb, z],
                [x + a, y - bb, top],
                [x - a, y - bb, top],
            ],
        },
        FacePolygon {
            face: Face::Top,
            vertices: vec![
                [x - a, y - bb, top],
                [x + a, y - bb, top],
                [x + a, y + bb, top],
                [x - a, y + bb, top],
            ],
        },
    ];
    if b.gable {
        let ridge = b.ridge;
        faces[0].vertices = vec![
            [x + a, y - bb, z],
            [x + a, y + bb, z],
            [x + a, y + bb, top],
            [x + a, y, ridge],
            [x + a, y - bb, top],
        ];
        faces[1].vertices = vec![
            [x - a, y + bb, z],
            [x - a, y - bb, z],
            [x - a, y - bb, top],
            [x - a, y, ridge],
            [x - a, y + bb, top],
        ];
        faces[4].vertices = vec![
            [x - a, y - bb, top],
            [x + a, y - bb, top],
            [x + a, y, ridge],
            [x - a, y, ridge],
        ];
        faces.push(FacePolygon {
            face: Face::Top2,
            vertices: vec![
                [x + a, y + bb, top],
                [x - a, y + bb, top],
                [x - a, y, ridge],
                [x + a, y, ridge],
            ],
        });
    }
    faces
}

/// A render-ready house template: one unit house (half-extents and wall height
/// 1, ridge `1.5` when gabled) for one object code.
#[derive(Clone, Debug, PartialEq)]
pub struct HouseTemplate {
    /// The object code, `0x48..=0x4b` (the instance's `code` pairs with it).
    pub code: u8,
    pub gable: bool,
    /// `VERTEX_STRIDE` floats per vertex: `x, y, z, nx, ny, nz, face, u, v`.
    pub vertices: Vec<[f32; VERTEX_STRIDE]>,
    pub indices: Vec<u16>,
}

/// The unit shape's outward normal per face. The gabled roof quads are the only
/// slanted ones: their unit slope is `(0, ∓1/2, 1)`.
fn unit_normal(face: Face, gable: bool) -> [f32; 3] {
    match face {
        Face::PlusX => [1.0, 0.0, 0.0],
        Face::MinusX => [-1.0, 0.0, 0.0],
        Face::PlusY => [0.0, 1.0, 0.0],
        Face::MinusY => [0.0, -1.0, 0.0],
        Face::Top if gable => {
            let len = 1.25f32.sqrt();
            [0.0, -0.5 / len, 1.0 / len]
        }
        Face::Top2 => {
            let len = 1.25f32.sqrt();
            [0.0, 0.5 / len, 1.0 / len]
        }
        Face::Top => [0.0, 0.0, 1.0],
    }
}

/// The unit shape's `u, v` for one vertex: each face maps its own extent to
/// `0..1` (see the module doc for the orientation), with `v` counted **from the
/// other edge** — the renderer samples the texture's rows bottom-up.
///
/// The mirror is measured, not assumed (docs/architecture.md): a
/// 4×4-cell ruler texture on house4's roof decodes to `u = +x` with the
/// **inverted** `v` (the reference's correlation 0.946 against 0.74 for the
/// port's orientation, while VistaScape's own render scores 0.955 with its
/// `v = +y`), so a face's v = 0 is the texture's *last* row: the far edge of a
/// top face, the ridge of a gabled roof, the top of a wall. The texture files
/// are TGAs whose rows the renderer reads bottom-up; VistaScape's decoder stores
/// them top-down, so the face uv carries the flip.
fn unit_uv(face: Face, p: [f32; 3], gable: bool) -> [f32; 2] {
    let uv = match face {
        Face::PlusX | Face::MinusX => {
            let height = if gable { UNIT_RIDGE as f32 } else { 1.0 };
            [(p[1] + 1.0) / 2.0, p[2] / height]
        }
        Face::PlusY | Face::MinusY => [(p[0] + 1.0) / 2.0, p[2]],
        Face::Top if gable => [(p[0] + 1.0) / 2.0, p[1] + 1.0],
        Face::Top2 => [(p[0] + 1.0) / 2.0, 1.0 - p[1]],
        Face::Top => [(p[0] + 1.0) / 2.0, (p[1] + 1.0) / 2.0],
    };
    [uv[0], 1.0 - uv[1]]
}

/// One unit template per house code, in code order (`0x48..=0x4b`).
///
/// The vertices are fanned per face (no sharing: every face has its own flat
/// normal), with the emitter's vertex order preserved so the winding is
/// counter-clockwise from outside.
pub fn templates() -> Vec<HouseTemplate> {
    let mut out = Vec::with_capacity(4);
    for code in HOUSE_BASE..=HOUSE_BASE + 3 {
        let gable = code - 4 < 0x46;
        let unit = HouseBox {
            x: 0.0,
            y: 0.0,
            z: 0.0,
            a: 1.0,
            b: 1.0,
            h: 1.0,
            ridge: UNIT_RIDGE,
            gable,
        };
        let mut vertices = Vec::new();
        let mut indices = Vec::new();
        for polygon in face_polygons(&unit) {
            let normal = unit_normal(polygon.face, gable);
            let base = vertices.len();
            let count = polygon.vertices.len();
            for vertex in &polygon.vertices {
                let p = [vertex[0] as f32, vertex[1] as f32, vertex[2] as f32];
                let uv = unit_uv(polygon.face, p, gable);
                vertices.push([
                    p[0],
                    p[1],
                    p[2],
                    normal[0],
                    normal[1],
                    normal[2],
                    polygon.face.group(),
                    uv[0],
                    uv[1],
                ]);
            }
            for i in 1..count - 1 {
                indices.push(base as u16);
                indices.push((base + i) as u16);
                indices.push((base + i + 1) as u16);
            }
        }
        out.push(HouseTemplate {
            code,
            gable,
            vertices,
            indices,
        });
    }
    out
}

/// Pack templates for the worker boundary.
///
/// Layout (floats): `version (1), count`, then per template
/// `code, gable, vertexCount, indexCount, …vertices (x, y, z, nx, ny, nz, face,
/// u, v)… …indices…`. Indices stay exact as f32 (26 vertices at most).
pub fn pack_templates(templates: &[HouseTemplate]) -> Vec<f32> {
    let mut out = vec![1.0f32, templates.len() as f32];
    for template in templates {
        out.extend([
            template.code as f32,
            if template.gable { 1.0 } else { 0.0 },
            template.vertices.len() as f32,
            template.indices.len() as f32,
        ]);
        for vertex in &template.vertices {
            out.extend_from_slice(vertex);
        }
        out.extend(template.indices.iter().map(|index| *index as f32));
    }
    out
}

/// The scene values the house instance pass reads.
#[derive(Clone, Debug, PartialEq, serde::Deserialize)]
#[serde(default)]
pub struct ObjectParams {
    /// Cell spacing in metres (recorded in the scene's grid header).
    pub grid_dx: f64,
    pub grid_dy: f64,
    /// The non-destructive vertical scale: the house's base is the cell's
    /// four-corner mean of the grid the renderer would hold after
    /// `VerticalScale`, the same bake [`crate::coloring::scaled_grid`] gives the
    /// colour, shade and tree passes (and the renderer's terrain mesh).
    pub vertical_scale: f64,
}

impl Default for ObjectParams {
    fn default() -> Self {
        Self {
            grid_dx: 30.0,
            grid_dy: 30.0,
            vertical_scale: 1.0,
        }
    }
}

/// The instance records (`INSTANCE_STRIDE` floats each): `x, y, z, a, b, h,
/// code, r1, r2, r3` per placed house.
///
/// `objects` is the document's list as `[col, row, code]`; anything but a house
/// code is ignored. `x`/`y` are the **cell centre** (`ftol(col·dx + dx/2)`,
/// rule 3) and `z` the cell's four-corner mean, truncated (the value the object
/// pass hands the emitter). Cells in the buffer's last row/column are dropped —
/// they have no `+1` corner to take the mean from.
pub fn instances(grid: &Grid, objects: &[[i32; 3]], params: &ObjectParams) -> Vec<f32> {
    let grid = &*crate::coloring::scaled_grid(grid, params.vertical_scale);
    let (rows, cols) = placement_shape(grid);
    let mut out = Vec::new();
    for &[col, row, code] in objects {
        let Ok(code) = u8::try_from(code) else {
            continue;
        };
        let Some(slot) = house_slot(code) else {
            continue;
        };
        let (Ok(col), Ok(row)) = (usize::try_from(col), usize::try_from(row)) else {
            continue;
        };
        if row >= rows || col >= cols {
            continue;
        }
        let x = (col as f64 * params.grid_dx + params.grid_dx / 2.0) as i32;
        let y = (row as f64 * params.grid_dy + params.grid_dy / 2.0) as i32;
        let z = (grid.get(row, col) as i32
            + grid.get(row, col + 1) as i32
            + grid.get(row + 1, col) as i32
            + grid.get(row + 1, col + 1) as i32)
            / 4;
        let g = house_geometry(x, y, z, slot, params.grid_dx, params.grid_dy);
        out.extend([
            x as f32,
            y as f32,
            z as f32,
            g.a as f32,
            g.b as f32,
            g.h as f32,
            code as f32,
            g.r1 as f32,
            g.r2 as f32,
            g.r3 as f32,
        ]);
    }
    out
}

/// The `(width, height)` in metres one face spans — `fit`'s divisors (rule 6).
///
/// Rule 6 gives the alternation "2b or 2a" / "h or 3h/2" for the walls only; the
/// top and roof faces use their own plan extents: the box top is `2a × 2b`, a
/// gabled roof quad `2a × b` (its depth, not the slope's length).
pub fn face_extents(a: i32, b: i32, h: i32, gable: bool, face: Face) -> (i32, i32) {
    match face {
        Face::PlusX | Face::MinusX => {
            if gable {
                (2 * b, h * 3 / 2)
            } else {
                (2 * b, h)
            }
        }
        Face::PlusY | Face::MinusY => (2 * a, h),
        Face::Top | Face::Top2 => {
            if gable {
                (2 * a, b)
            } else {
                (2 * a, 2 * b)
            }
        }
    }
}

/// One face's mip level (rule 6).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct HouseLod {
    /// The camera distance to the box centre, less the mean half-extent.
    pub d: f64,
    /// `(d / focal) / maxdim`.
    pub t: f64,
    /// `min(tex_w / face width, tex_h / face height)`; 0 without a texture.
    pub fit: f64,
    /// `clamp(ftol(sqrt(t·fit)), 0, 7)`; a textureless slot gives 0.
    pub lod: u8,
}

///  / : the mip level one face samples (rule 6).
///
/// `camera` is in world space, `(x, y, z)` the house's base and `a, b, h` its
/// half-extents and wall height; `tex_w`/`tex_h` the face's table texture size
/// (0 × 0 for an empty slot).
///
/// `focal` is  as the **lens factor** (`focal_mm/16`, the value the
/// `.V4S` header stores in `focal_length`) and `maxdim` is  as the
/// **frame's larger dimension** (the Image size's maximum;  sets it
/// to `max(alloc w, h)`). `t` is then the distance in units of
/// `focal·maxdim` (1600 px at 32 mm and 800×600), and with
/// `fit` = texels per metre `level² = texels per pixel / 2`: level 1 is reached
/// where a face's texture has two texels for every pixel.
///
/// The values are measured, not assumed: a 1-texel checker on house4's roof
/// stays at level 0 at 138 m and is the level-1 grey at 320 m and beyond, i.e.
/// the `0→1` transition is between 239 m and 299 m from the box centre with
/// `fit = 6.4` (`d·fit/focal/maxdim = 1` ⇒ `focal·maxdim ∈ (1530, 1914]`;
/// docs/architecture.md). 2 × 800 = 1600 sits in the window.
#[allow(clippy::too_many_arguments)]
pub fn house_lod(
    camera: [f64; 3],
    x: i32,
    y: i32,
    z: i32,
    a: i32,
    b: i32,
    h: i32,
    focal: f64,
    maxdim: f64,
    tex_w: u32,
    tex_h: u32,
    face_width: i32,
    face_height: i32,
) -> HouseLod {
    let centre = [x as f64, y as f64, z as f64 + h as f64 / 2.0];
    let dx = camera[0] - centre[0];
    let dy = camera[1] - centre[1];
    let dz = camera[2] - centre[2];
    let dist = (dx * dx + dy * dy + dz * dz).sqrt();
    let d = (dist - (a + b + h) as f64 / 3.0).max(0.0);
    let t = (d / focal) / maxdim;
    let fit = if face_width > 0 && face_height > 0 && tex_w > 0 && tex_h > 0 {
        (tex_w as f64 / face_width as f64).min(tex_h as f64 / face_height as f64)
    } else {
        0.0
    };
    let lod = (t * fit).sqrt().trunc().clamp(0.0, 7.0) as u8;
    HouseLod { d, t, fit, lod }
}

/// The  cross term: `clamp(ftol(|n × a| · 256), 0, 255)` (rule 5).
///
/// The six integer arguments of the renderer become doubles, so the arguments
/// the emitter passes (`|n × a| = 900` for the walls and the box top, `1081.66`
/// for the two roof quads) all saturate to 255: **the per-face diffuse term is a
/// constant in every reference case** (objects.md Open 1). Doubles are accepted
/// so the sub-saturation behaviour — the multiplier and the truncation — can be
/// tested. The renderer returns 255 outright when shading is off
/// (`the implementation == 0`); that switch is the caller's.
pub fn shade_n(n: [f64; 3], a: [f64; 3]) -> i32 {
    let cross = [
        n[1] * a[2] - n[2] * a[1],
        n[2] * a[0] - n[0] * a[2],
        n[0] * a[1] - n[1] * a[0],
    ];
    let magnitude = (cross[0] * cross[0] + cross[1] * cross[1] + cross[2] * cross[2]).sqrt();
    (magnitude * 256.0).trunc().clamp(0.0, 255.0) as i32
}

/// The emitter's per-face shade (rule 5): the shade-map self-shadow bit
/// (`0x100`) zeroes the diffuse term, else the face is 3/4 its own shade and 1/4
/// the light term.
pub fn shade_face(shade: i32, n_value: i32) -> i32 {
    if shade & 0x100 != 0 {
        0
    } else {
        (((shade & 0xff) + 3 * n_value) / 4) & 0xff
    }
}

///  steps 2–4, houses only: OR bit `0x200` into the shade-map cell
/// in front of the sun from every placed house whose code is in
/// [`OBJECT_STAMP_CODES`] (today only house4, `0x4b`).
///
/// `sun` is the shade map's unit vector *toward* the sun
/// ([`crate::shading::sun_vector`]). The renderer's expression is reproduced
/// verbatim — `col + (sun.x < 0)`, `row + (sun.y < 0)`, i.e. `col −
/// sign(sun.x)` — because whether its `light_x` was already negated is not
/// decoded; with the sun vector this codebase holds, that is the cell the
/// shadow **falls on** (objects.md calls it "toward the light"). The gate is the
/// **Trees** flag and `polygon_size == 1` (objects.md rule 9), not `ShadowsOn`.
///
///  stamps the tree codes and house4 in one loop with the same
/// `(col + (sun.x < 0), row + (sun.y < 0))`; the tree half is
/// [`crate::trees::stamp_shadow`], which takes the same step and in-range test
/// (TR13), so this function is the house part alone. The renderer's clear of
/// bit `0x200` over the whole shade map is not reproduced here: it would erase
/// the tree stamps. The stamp is additive to a shade map that already carries
/// the tree bits.
///
/// The bit's effect (the leaf's `o = 96` term, docs/architecture.md rule 8) is the
/// shading pass's; the stamp itself is unverified against a render
/// (objects.md Open 2).
pub fn stamp_house_shadow(
    grid: &Grid,
    objects: &[[i32; 3]],
    shade: &mut [u16],
    sun: [f64; 3],
    trees: &TreeParams,
) {
    if trees.trees == 0 || trees.polygon_size != 1 {
        return;
    }
    let (rows, cols) = placement_shape(grid);
    let stride = grid.full_width();
    let step_col = i32::from(sun[0] < 0.0);
    let step_row = i32::from(sun[1] < 0.0);
    for &[col, row, code] in objects {
        let Ok(code) = u8::try_from(code) else {
            continue;
        };
        if house_slot(code).is_none() || !stamps_shadow(code) {
            continue;
        }
        let (col, row) = (col + step_col, row + step_row);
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_house_codes_map_to_their_colour_slots() {
        for (code, slot) in (HOUSE_BASE..=HOUSE_BASE + 3).zip(HOUSE_SLOTS) {
            assert_eq!(house_slot(code), Some(slot));
        }
        assert_eq!(house_slot(0x47 - 1), None);
        assert_eq!(house_slot(0x4c), None);
        assert_eq!(house_slot(0x3c), None);
    }

    #[test]
    fn a_huge_cell_spacing_does_not_overflow_the_house_height() {
        // `step = ftol(grid_dx)` saturates into i32; `(mask + r3&15) * step`
        // used to overflow at an out-of-range cell spacing.
        for g in [1e12, 1e300, f64::MAX] {
            let house = house_params(10, 20, 0x44, g, g);
            assert!(house.height >= 0);
            assert!(house.sx >= 0 && house.sy >= 0);
        }
    }

    #[test]
    fn the_stamp_codes_keep_the_original_gaps() {
        assert_eq!(
            OBJECT_STAMP_CODES,
            [0x22, 0x23, 0x25, 0x3c, 0x3d, 0x3f, 0x4b]
        );
        for code in [0x24, 0x3e, 0x48, 0x49, 0x4a] {
            assert!(!stamps_shadow(code), "{code:#04x} must not stamp");
        }
        for code in OBJECT_STAMP_CODES {
            assert!(stamps_shadow(code), "{code:#04x} must stamp");
        }
        // Among the houses only house4 does.
        let stamped: Vec<u8> = HOUSE_SLOTS
            .iter()
            .map(|slot| slot + 4)
            .filter(|code| stamps_shadow(*code))
            .collect();
        assert_eq!(stamped, vec![0x4b]);
    }

    #[test]
    fn the_face_slots_follow_the_three_dialog_columns() {
        for slot in HOUSE_SLOTS {
            assert_eq!(house_texture_slots(slot), [slot, slot + 0xc, slot + 0x10]);
        }
        assert_eq!(face_slot(0x44, Face::PlusY), 0x44);
        assert_eq!(face_slot(0x44, Face::MinusY), 0x44);
        assert_eq!(face_slot(0x44, Face::PlusX), 0x50);
        assert_eq!(face_slot(0x44, Face::MinusX), 0x50);
        assert_eq!(face_slot(0x44, Face::Top), 0x54);
        assert_eq!(face_slot(0x44, Face::Top2), 0x54);
    }

    #[test]
    fn the_unit_templates_have_the_emitter_face_order() {
        let list = templates();
        assert_eq!(list.len(), 4);
        for (index, template) in list.iter().enumerate() {
            assert_eq!(template.code, HOUSE_BASE + index as u8);
            // Gabled house1/2: 5 + 5 + 4 + 4 + 4 + 4 vertices = 14 triangles;
            // box house3/4: 5 quads = 20 vertices, 10 triangles.
            if template.gable {
                assert_eq!(template.vertices.len(), 26);
                assert_eq!(template.indices.len(), 14 * 3);
            } else {
                assert_eq!(template.vertices.len(), 20);
                assert_eq!(template.indices.len(), 10 * 3);
            }
        }
    }

    #[test]
    fn the_template_triangles_face_outward() {
        for template in templates() {
            for triangle in template.indices.chunks(3) {
                let p = |i: usize| -> [f64; 3] {
                    let v = template.vertices[triangle[i] as usize];
                    [v[0] as f64, v[1] as f64, v[2] as f64]
                };
                let (p0, p1, p2) = (p(0), p(1), p(2));
                let e1 = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]];
                let e2 = [p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2]];
                let normal = [
                    e1[1] * e2[2] - e1[2] * e2[1],
                    e1[2] * e2[0] - e1[0] * e2[2],
                    e1[0] * e2[1] - e1[1] * e2[0],
                ];
                let vertex = template.vertices[triangle[0] as usize];
                let flat = [vertex[3] as f64, vertex[4] as f64, vertex[5] as f64];
                let dot = normal[0] * flat[0] + normal[1] * flat[1] + normal[2] * flat[2];
                assert!(
                    dot > 0.0,
                    "code {:#04x}: a triangle winds against its normal",
                    template.code
                );
            }
        }
    }

    #[test]
    fn the_template_uvs_span_the_unit_square() {
        for template in templates() {
            for vertex in &template.vertices {
                for uv in [vertex[7], vertex[8]] {
                    assert!(
                        (0.0..=1.0).contains(&uv),
                        "code {:#04x}: uv {uv} is outside 0..1",
                        template.code
                    );
                }
            }
        }
    }

    #[test]
    fn packed_templates_round_trip_the_header() {
        let list = templates();
        let packed = pack_templates(&list);
        assert_eq!(packed[0], 1.0);
        assert_eq!(packed[1] as usize, list.len());
        let mut offset = 2;
        for template in &list {
            assert_eq!(packed[offset] as u8, template.code);
            assert_eq!(packed[offset + 1] == 1.0, template.gable);
            assert_eq!(packed[offset + 2] as usize, template.vertices.len());
            assert_eq!(packed[offset + 3] as usize, template.indices.len());
            let vertices = offset + 4;
            assert_eq!(packed[vertices], template.vertices[0][0]);
            let indices = vertices + template.vertices.len() * VERTEX_STRIDE;
            assert_eq!(packed[indices], template.indices[0] as f32);
            offset = indices + template.indices.len();
        }
        assert_eq!(offset, packed.len());
    }

    #[test]
    fn the_shade_term_saturates_like_the_emitter() {
        // The emitter's six pairs (rule 5): the walls and the box top give 900,
        // the roof quads (30, 0, 0) × (0, 30, ±20) give 1081.66.
        assert_eq!(shade_n([0.0, 30.0, 0.0], [0.0, 0.0, 30.0]), 255);
        assert_eq!(shade_n([0.0, -30.0, 0.0], [0.0, 0.0, 30.0]), 255);
        assert_eq!(shade_n([-30.0, 0.0, 0.0], [0.0, 0.0, 30.0]), 255);
        assert_eq!(shade_n([30.0, 0.0, 0.0], [0.0, 0.0, 30.0]), 255);
        assert_eq!(shade_n([30.0, 0.0, 0.0], [0.0, 30.0, 0.0]), 255);
        assert_eq!(shade_n([30.0, 0.0, 0.0], [0.0, 30.0, 20.0]), 255);
        assert_eq!(shade_n([30.0, 0.0, 0.0], [0.0, 30.0, -20.0]), 255);
        // Parallel vectors, and the sub-saturation path of the multiplier.
        assert_eq!(shade_n([1.0, 2.0, 3.0], [2.0, 4.0, 6.0]), 0);
        assert_eq!(shade_n([1.0, 0.0, 0.0], [0.0, 0.0005, 0.0]), 0);
        assert_eq!(shade_n([1.0, 0.0, 0.0], [0.0, 0.00390625, 0.0]), 1);
    }

    #[test]
    fn the_face_shade_blends_the_light_term() {
        assert_eq!(shade_face(200, 255), 241);
        assert_eq!(shade_face(200, 0), 50);
        // The self-shadow bit zeroes the diffuse term.
        assert_eq!(shade_face(0x1b7, 255), 0);
    }

    #[test]
    fn the_lod_is_truncated_and_capped() {
        // Far away the level saturates at 7; close up it is 0.
        let far = house_lod(
            [0.0, 0.0, 0.0],
            10000,
            10000,
            0,
            5,
            5,
            3,
            2.0,
            800.0,
            1024,
            1024,
            10,
            3,
        );
        assert_eq!(far.lod, 7);
        let near = house_lod([0.0, 0.0, 0.0], 0, 0, 0, 5, 5, 3, 2.0, 800.0, 1, 1, 10, 3);
        assert_eq!(near.lod, 0);
        // A textureless slot is level 0 whatever the distance.
        let empty = house_lod(
            [0.0, 0.0, 0.0],
            10000,
            10000,
            0,
            5,
            5,
            3,
            2.0,
            800.0,
            0,
            0,
            10,
            3,
        );
        assert_eq!(empty.fit, 0.0);
        assert_eq!(empty.lod, 0);
    }

    /// The probe's read-out (docs/architecture.md): house4's roof
    /// (`Brick.tga`, 128², the box top `2a × 2b` = 18 × 20 m) samples level 1 at
    /// the shipped `house4-near` camera and level 0 at 138 m — the `0→1`
    /// transition is between those distances, which fixes `focal·maxdim` at the
    /// lens factor × the frame's larger dimension (2 × 800), not `32 mm × the
    /// grid` (8256, which keeps every roof at level 0).
    #[test]
    fn the_roof_lod_turns_over_at_the_measured_distance() {
        let lod_at = |camera: [f64; 3]| {
            house_lod(
                camera, 4845, 3315, 1226, 9, 10, 43, 2.0, 800.0, 128, 128, 18, 20,
            )
        };
        let shipped = lod_at([4830.0, 2800.0, 1450.0]);
        assert_eq!(shipped.fit, 6.4);
        assert_eq!(shipped.lod, 1, "the shipped house4 camera is level 1");
        // 138 m from the box centre (¼ of the shipped 554 m on the same ray).
        let near = lod_at([4841.0, 3186.0, 1298.0]);
        assert_eq!(near.lod, 0, "138 m is still level 0");
        // The transition measured between 260 m and 320 m of camera distance.
        let before = lod_at([4838.0, 3073.0, 1342.0]); // 260 m
        let after = lod_at([4836.0, 3017.0, 1364.0]); // 320 m
        assert_eq!(before.lod, 0);
        assert_eq!(after.lod, 1);
        // A 32 mm × grid product would leave both at level 0.
        let old = house_lod(
            [4830.0, 2800.0, 1450.0],
            4845,
            3315,
            1226,
            9,
            10,
            43,
            32.0,
            258.0,
            128,
            128,
            18,
            20,
        );
        assert_eq!(old.lod, 0);
    }

    /// The measured v mirror ([`unit_uv`]): a face's `v` starts at the texture's
    /// *last* row. The box top's far edge (`y = +b`) is `v = 0`; the gabled roof
    /// quad's ridge is `v = 0` and its eave `v = 1`; a wall's top is `v = 0`.
    #[test]
    fn the_face_uvs_mirror_v() {
        let templates = templates();
        let top = &templates[3]; // house4: the box top is the last face
        let top_vertices: Vec<&[f32; VERTEX_STRIDE]> = top
            .vertices
            .iter()
            .filter(|vertex| vertex[6] == 2.0)
            .collect();
        assert_eq!(top_vertices.len(), 4);
        for vertex in &top_vertices {
            // Faces are wound from -y to +y: the vertex at y = -1 has v = 1.
            assert_eq!(vertex[8], if vertex[1] < 0.0 { 1.0 } else { 0.0 });
        }
        let roof = &templates[0]; // house1: gabled, Top (-y half) + Top2 (+y half)
        for vertex in &roof.vertices {
            if vertex[6] != 2.0 {
                continue;
            }
            // The ridge is y = 0, the eave y = ±1; v = 0 at the ridge.
            if vertex[1] == 0.0 {
                assert_eq!(vertex[8], 0.0, "the ridge is v = 0");
            } else {
                assert_eq!(vertex[8], 1.0, "the eave is v = 1");
            }
        }
        // A wall maps the base to v = 1 and the top to v = 0.
        for vertex in &templates[3].vertices {
            if vertex[6] == 0.0 {
                assert_eq!(vertex[8], if vertex[2] == 0.0 { 1.0 } else { 0.0 });
            }
        }
    }

    #[test]
    fn house_instances_keep_the_house_cells() {
        let mut grid = Grid::new(4, 4);
        for row in 0..=4 {
            for col in 0..=4 {
                grid.set(row, col, (row * 10 + col) as i16);
            }
        }
        // The tree code and the buffer's last cell (no `+1` corner) are skipped.
        let objects = vec![[1, 1, 0x48], [2, 2, 0x4b], [3, 3, 0x3c], [5, 5, 0x47]];
        let params = ObjectParams::default();
        let packed = instances(&grid, &objects, &params);
        assert_eq!(packed.len(), 2 * INSTANCE_STRIDE);
        // Cell (1, 1): x = 1·30 + 15, y = 45, z = (11 + 12 + 21 + 22)/4 = 16.
        assert_eq!(&packed[0..3], &[45.0, 45.0, 16.0]);
        assert_eq!(packed[6], 0x48 as f32);
        assert_eq!(packed[INSTANCE_STRIDE + 6], 0x4b as f32);
        // The vertical scale bakes into z like the tree and colour passes.
        let scaled = instances(
            &grid,
            &objects[0..1],
            &ObjectParams {
                grid_dx: 30.0,
                grid_dy: 30.0,
                vertical_scale: 2.0,
            },
        );
        assert_eq!(scaled[2], 33.0);
    }

    #[test]
    fn the_house_stamp_marks_one_cell_along_the_light() {
        let grid = Grid::new(8, 8);
        let shade = vec![0u16; grid.full_width() * grid.full_height()];
        let trees = TreeParams {
            trees: 1,
            ..TreeParams::default()
        };
        // Light from +x/-y: the mark lands one column back and one row forward.
        let sun = [1.0, -1.0, 0.5];
        let mut map = shade.clone();
        stamp_house_shadow(&grid, &[[2, 2, 0x4b]], &mut map, sun, &trees);
        let stride = grid.full_width();
        assert_eq!(map[3 * stride + 2], TREE_SHADOW_BIT);
        assert_eq!(map.iter().filter(|value| **value != 0).count(), 1);
        // Houses 1-3 are not in the stamp list.
        let mut none = shade.clone();
        stamp_house_shadow(
            &grid,
            &[[2, 2, 0x48], [2, 2, 0x49], [2, 2, 0x4a]],
            &mut none,
            sun,
            &trees,
        );
        assert!(none.iter().all(|value| *value == 0));
        // Light from -x/+y: the other diagonal.
        let mut other = shade.clone();
        stamp_house_shadow(&grid, &[[2, 2, 0x4b]], &mut other, [-1.0, 1.0, 0.5], &trees);
        assert_eq!(other[2 * stride + 3], TREE_SHADOW_BIT);
        // Trees off, or a polygon size above 1: no stamp at all.
        let mut off = shade.clone();
        stamp_house_shadow(
            &grid,
            &[[2, 2, 0x4b]],
            &mut off,
            sun,
            &TreeParams::default(),
        );
        assert!(off.iter().all(|value| *value == 0));
        let mut coarse = shade;
        stamp_house_shadow(
            &grid,
            &[[2, 2, 0x4b]],
            &mut coarse,
            sun,
            &TreeParams {
                trees: 1,
                polygon_size: 2,
                ..TreeParams::default()
            },
        );
        assert!(coarse.iter().all(|value| *value == 0));
    }
}
