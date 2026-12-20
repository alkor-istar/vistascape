//! Tree geometry: the 2D blade fans (docs/architecture.md rule 6) and the 3D
//! fractal branch trees (rule 7).
//!
//! The 2D builders (`frond_triangle`, `oak2d`, `palm2d`, `pine2d`, `cactus2d`,
//! `rosette2d`, `tree2d`) use integer arithmetic (`/` truncates, `//` floors,
//! `>>` is arithmetic). The 3D builders share the same primitives: the oak
//! uses `oak3d`, the palm and cactus-B fronds climb a rachis with a leaf
//! cluster at each node, and the pine grows a three-level side recursion whose
//! terminals carry leaf quads.
//!
//! Two shapes come out of here:
//!
//!  - **Blades** — flat vertical triangles in 1/256 world units, the 2D path's
//!    whole geometry.
//!  - **Meshes** — triangle lists in world metres for the GPU: the 2D blades
//!    (`tree_2d`) and the 3D branches, each segment drawn as a thin quad around
//!    its axis (the renderer uses a camera-facing ribbon or a 12-sided prism;
//!    a fixed quad is the instancing-friendly equivalent).

use super::{is_arm_cactus, position_hash, Stream0};

/// Foliage colour slots (`0x22 + species`).
pub const TREE_SLOT: u8 = 0x22;
/// Bark colour slots (`0x40 + species`).
pub const BARK_SLOT: u8 = 0x40;

/// Every `LEAF_TABLE[idx]`-th terminal branch grows a leaf quad.
const LEAF_TABLE: [i32; 12] = [4, 4, 3, 3, 3, 2, 2, 1, 1, 0, 0, 0];

/// 3D root branch: `length = s * f`, `radius = length / r` (D4 §4).
const ROOT_SHAPE: [(f64, f64); 4] = [(0.9, 48.0), (0.33, 8.0), (0.33, 48.0), (0.1, 12.0)];
/// Cactus-A's root (`0.5 / 16`).
const CACTUS_A_SHAPE: (f64, f64) = (0.5, 16.0);

/// One flat blade: three vertices in 1/256 world units and its material.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Blade {
    pub tri: [[f64; 3]; 3],
    /// True for the foliage slot, false for bark.
    pub foliage: bool,
}

/// One 3D branch segment in world metres.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Segment {
    pub start: [f64; 3],
    pub end: [f64; 3],
    /// Branch radius in metres (`radius = length / Rd`, halved per level), or
    /// a negative value when the builder does not track it (the mesh then
    /// falls back to a length-proportional width).
    pub radius: f64,
    /// True for a segment drawn with the foliage slot: the oak's `depth == 1`
    /// branch swaps its bark/foliage colour fields before
    /// (docs/architecture.md rule 8), so the terminal ribbon is foliage-coloured.
    pub foliage: bool,
}

/// A leaf quad's four corners in world metres.
pub type LeafQuad = [[f64; 3]; 4];

/// A leaf-cluster triangle's three corners in world metres.
pub type LeafTri = [[f64; 3]; 3];

/// The foliage polygons of one 3D tree, in the shape the renderer emits them.
///
/// The two leaf primitives keep their **exact** corners:
///
///  - [`Foliage::quads`] — leaf quads. The quad's side axis is the
///    branch's local X scaled by `0.3·len` after the record's X angle is bumped
///    by 60°, and its corners are `pos + {side, vec, −side, −0.3·vec}`.
///  - [`Foliage::clusters`] — leaf-cluster triangles: a base of
///    `±radius` across the node's local Y and a tip at the node's branch vector.
///
/// `specification` is the leaf quad of the oak and cactus-A **at its exact
/// shape** but rebuilt at the template's pixel size (a sub-pixel leaf would be
/// dropped by the GPU where the renderer's whole-pixel span writer paints it);
/// [`branches_to_mesh`] scales each quad about its centroid so its area is the
/// template's `leaf_size²`, preserving proportions and orientation; area is
/// the ink per leaf. The shade vector travels with it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Foliage {
    pub quads: Vec<(LeafQuad, [f64; 3])>,
    pub clusters: Vec<(LeafTri, [f64; 3])>,
    pub specification: Vec<(LeafQuad, [f64; 3])>,
}

/// The complete geometry of one 3D tree before it becomes a mesh.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Tree3d {
    pub segments: Vec<Segment>,
    pub foliage: Foliage,
}

/// Largest tree size (metres) the 2D blade arithmetic accepts. The drawers
/// build the blade radius from `size` (up to `320·size` for a cactus), grow it
/// by 1.5 at an odd depth and scale it by 1024 for sin/cos, all in i32; a size
/// near `i32::MAX` overflows at the first product. 1024 m is far above any
/// real tree (the largest reference size is 300 m) and keeps those products
/// several times below `i32::MAX`.
pub const MAX_TREE_SIZE: i32 = 1024;

/// The per-tree values the geometry reads (docs/architecture.md rule 5).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Prologue {
    pub sp: u8,
    pub s: i32,
    pub r_a: i32,
    pub r_b: i32,
    pub r_c: i32,
    pub lod: i32,
    /// Blade direction in degrees, 82..=97 (90 = straight up).
    pub ang: i32,
}

/// The 3D shading mode `branches_to_mesh` writes per vertex.
///
/// The renderer shades a 3D branch's **prism** with the face normal
/// (: `(3·n·sun + cell shade)/4`) and its **ribbon** and **leaf
/// quads** with `(2·branch·sun + view·sun)/3`. VistaScape's mesh
/// keeps the vector the shader needs and a mode telling it which formula to
/// evaluate; 2D blades and the billboard carry `SHADE_FLAT`.
pub const SHADE_FLAT: f32 = 0.0;
/// The 12-sided prism (VistaScape's branch quads): the shade vector is the
/// vertex's edge direction across the quad and the uv the octahedral face
/// normal (see `Mesh::quad_prism`).
pub const SHADE_PRISM: f32 = 1.0;
/// The ribbon / leaf quad: the vector is the branch direction.
pub const SHADE_RIBBON: f32 = 2.0;

/// A GPU-ready triangle list: position (3 f32) + colour slot (1 f32) + texture
/// uv (2 f32) + shade vector (3 f32) + shade mode (1 f32) per vertex. Only the
/// textured billboard (rule 6) has a texture uv; the 3D prism quads reuse the
/// slot for their octahedral face normal, everything else carries `(0, 0)`.
/// Only the 3D branch mesh carries a shade vector.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Mesh {
    pub vertices: Vec<f32>,
    pub slots: Vec<f32>,
    pub uvs: Vec<f32>,
    pub normals: Vec<f32>,
    pub modes: Vec<f32>,
    pub indices: Vec<u32>,
}

impl Mesh {
    pub fn vertex_count(&self) -> usize {
        self.slots.len()
    }

    pub fn triangle_count(&self) -> usize {
        self.indices.len() / 3
    }

    fn vertex(&mut self, p: [f64; 3], slot: u8) -> u32 {
        self.vertex_uv(p, slot, [0.0, 0.0])
    }

    fn vertex_uv(&mut self, p: [f64; 3], slot: u8, uv: [f32; 2]) -> u32 {
        self.push(p, slot, uv, [0.0; 3], SHADE_FLAT)
    }

    fn vertex_shaded(&mut self, p: [f64; 3], slot: u8, normal: [f64; 3], mode: f32) -> u32 {
        let normal = [normal[0] as f32, normal[1] as f32, normal[2] as f32];
        self.push(p, slot, [0.0, 0.0], normal, mode)
    }

    fn push(&mut self, p: [f64; 3], slot: u8, uv: [f32; 2], normal: [f32; 3], mode: f32) -> u32 {
        let index = self.slots.len() as u32;
        self.vertices
            .extend([p[0] as f32, p[1] as f32, p[2] as f32]);
        self.slots.push(slot as f32);
        self.uvs.extend(uv);
        self.normals.extend(normal);
        self.modes.push(mode);
        index
    }

    fn triangle(&mut self, a: [f64; 3], b: [f64; 3], c: [f64; 3], slot: u8) {
        let ia = self.vertex(a, slot);
        let ib = self.vertex(b, slot);
        let ic = self.vertex(c, slot);
        self.indices.extend([ia, ib, ic]);
    }

    /// A quad whose four vertices share a shading vector and mode (the 3D
    /// branch and leaf quads: the renderer shades whole faces, not vertices).
    fn quad_shaded(&mut self, corners: [&[f64; 3]; 4], slot: u8, normal: [f64; 3], mode: f32) {
        let a = self.vertex_shaded(*corners[0], slot, normal, mode);
        let b = self.vertex_shaded(*corners[1], slot, normal, mode);
        let c = self.vertex_shaded(*corners[2], slot, normal, mode);
        let d = self.vertex_shaded(*corners[3], slot, normal, mode);
        self.indices.extend([a, b, c, a, c, d]);
    }

    /// A branch quad shaded as the visible half of its prism (`SHADE_PRISM`).
    ///
    /// The corners run `start − w, start + w, end + w, end − w`, `w` being the
    /// quad's unit width direction. Each vertex carries its own edge vector
    /// (`−w` or `+w`) as the shade vector, so the interpolated value is
    /// `s·w` with `s` running −1..1 across the quad, and the uv carries the
    /// face normal octahedral-encoded (constant across the quad). The shader
    /// rebuilds the round prism's normal `s·w + √(1 − s²)·n` from the pair,
    /// turned toward the camera, so a branch has a lit and a shaded side
    /// instead of one flat value across its width.
    fn quad_prism(&mut self, corners: [&[f64; 3]; 4], slot: u8, width: [f64; 3], face: [f64; 3]) {
        let uv = octahedral(face);
        let minus = [-width[0], -width[1], -width[2]];
        let mut push = |p: &[f64; 3], edge: [f64; 3]| {
            let edge = [edge[0] as f32, edge[1] as f32, edge[2] as f32];
            self.push(*p, slot, uv, edge, SHADE_PRISM)
        };
        let a = push(corners[0], minus);
        let b = push(corners[1], width);
        let c = push(corners[2], width);
        let d = push(corners[3], minus);
        self.indices.extend([a, b, c, a, c, d]);
    }

    /// A triangle whose three vertices share a shading vector and mode (the
    ///  leaf cluster).
    fn triangle_shaded(&mut self, corners: [&[f64; 3]; 3], slot: u8, normal: [f64; 3], mode: f32) {
        let a = self.vertex_shaded(*corners[0], slot, normal, mode);
        let b = self.vertex_shaded(*corners[1], slot, normal, mode);
        let c = self.vertex_shaded(*corners[2], slot, normal, mode);
        self.indices.extend([a, b, c]);
    }
}

/// The textured camera-facing billboard (rule 6) — a vertical quad
/// `s` wide and `s` tall with its bottom edge at the tree's base, centred on
/// the cell horizontally.
///
/// It is built in the XZ plane like the blades: the width runs along local x
/// and the height along local z, so the vertex shader only has to yaw it into
/// the camera's horizontal right. The uv's v axis runs down the image (v = 0
/// at the top), which is the texture's own top-down row order.
pub fn billboard(sp: u8, size: f64) -> Mesh {
    let mut mesh = Mesh::default();
    let half = size / 2.0;
    let slot = TREE_SLOT + sp;
    let bottom_left = mesh.vertex_uv([-half, 0.0, 0.0], slot, [0.0, 1.0]);
    let bottom_right = mesh.vertex_uv([half, 0.0, 0.0], slot, [1.0, 1.0]);
    let top_right = mesh.vertex_uv([half, 0.0, size], slot, [1.0, 0.0]);
    let top_left = mesh.vertex_uv([-half, 0.0, size], slot, [0.0, 0.0]);
    mesh.indices.extend([
        bottom_left,
        bottom_right,
        top_right,
        bottom_left,
        top_right,
        top_left,
    ]);
    mesh
}

// --- 2D blades (rule 6) ----------------------------------------------------

/// `round(1024 * sin(a degrees))`.
fn sin1024(a: f64) -> i32 {
    (1024.0 * a.to_radians().sin()).round() as i32
}

/// `cos(a) = sin(a + 90)`.
fn cos1024(a: f64) -> i32 {
    sin1024(a + 90.0)
}

/// C's `%`: the sign follows the dividend (Python's `_irem`).
pub(crate) fn irem(a: i32, b: i32) -> i32 {
    if b == 0 {
        0
    } else {
        a % b
    }
}

/// Python's `//` on integers (floors toward negative infinity).
///
/// `div_euclid` is *not* the same operation: it keeps the remainder
/// non-negative, so it rounds toward zero for a negative divisor
/// (`7.div_euclid(-2) == -3`, but Python's `7 // -2 == -4`). This is the
/// truncating quotient with a one-step correction when the signs differ and
/// the division is inexact. Like `/` (and `div_euclid`) it panics on `b == 0`
/// and on `i32::MIN / -1`; every caller passes a positive constant (`40`).
fn fdiv(a: i32, b: i32) -> i32 {
    let q = a / b;
    if a % b != 0 && (a < 0) != (b < 0) {
        q - 1
    } else {
        q
    }
}

/// The plane the renderer picks for a tree at cell centre `(x, y)` seen from
/// `(cam_x, cam_y)` (both truncated toward zero, like `ftol`).
pub fn blade_plane(cam_x: f64, cam_y: f64, x: f64, y: f64) -> Plane {
    let adx = ((cam_x - x) as i64).abs();
    let ady = ((cam_y - y) as i64).abs();
    if adx < ady {
        Plane::Xz
    } else {
        Plane::Yz
    }
}

/// Wrap an angle into `0..=360` the way the algorithm specification does.
fn wrap360(mut a: i32) -> i32 {
    while a < 0 {
        a += 360;
    }
    while a > 360 {
        a -= 360;
    }
    a
}

/// One flat blade of length `R` and half-width `m`.
pub fn frond_triangle(
    x: i32,
    y: i32,
    z: i32,
    r: i32,
    ang: i32,
    m: i32,
    plane: Plane,
) -> [[f64; 3]; 3] {
    let r = if r == 0 { 1 } else { r };
    let a = wrap360(ang);
    let c = (cos1024(a as f64) * r) >> 10;
    let s = (sin1024(a as f64) * r) >> 10;
    // `dx = m*S/R`, `dz = m*C/R`: C's truncating division (D4 §3, docs/architecture.md
    // rule 6). Rust's `/` on i32 truncates toward zero like C's.
    let dx = ((m as i64 * s as i64) / r as i64) as i32;
    let dz = ((m as i64 * c as i64) / r as i64) as i32;
    match plane {
        Plane::Xz => [
            [(x - dx) as f64, y as f64, (z + dz) as f64],
            [(x + c) as f64, y as f64, (z + s) as f64],
            [(x + dx) as f64, y as f64, (z - dz) as f64],
        ],
        Plane::Yz => [
            [x as f64, (y - dx) as f64, (z + dz) as f64],
            [x as f64, (y + c) as f64, (z + s) as f64],
            [x as f64, (y + dx) as f64, (z - dz) as f64],
        ],
    }
}

/// 's **second** blade: a triangle from the arm's base to its tip
/// with the wide end at the tip — the tapered cactus arm that the first
/// [`frond_triangle`] does not cover.
///
/// The renderer emits it right after the first blade with
/// `v1 = (x + C − dx/2, y, z + S + dz/2)`, `v2 = (x, y, z)`,
/// `v3 = (x + C + dx/2, y, z + S − dz/2)` (the YZ drawer swaps X and Y).
fn arm_triangle(x: i32, y: i32, z: i32, r: i32, ang: i32, m: i32, plane: Plane) -> [[f64; 3]; 3] {
    let r = if r == 0 { 1 } else { r };
    let a = wrap360(ang);
    let c = (cos1024(a as f64) * r) >> 10;
    let s = (sin1024(a as f64) * r) >> 10;
    let dx = ((m as i64 * s as i64) / r as i64) as i32;
    let dz = ((m as i64 * c as i64) / r as i64) as i32;
    match plane {
        Plane::Xz => [
            [(x + c - dx / 2) as f64, y as f64, (z + s + dz / 2) as f64],
            [x as f64, y as f64, z as f64],
            [(x + c + dx / 2) as f64, y as f64, (z + s - dz / 2) as f64],
        ],
        Plane::Yz => [
            [x as f64, (y + c - dx / 2) as f64, (z + s + dz / 2) as f64],
            [x as f64, y as f64, z as f64],
            [x as f64, (y + c + dx / 2) as f64, (z + s - dz / 2) as f64],
        ],
    }
}

/// The blade plane (D4 §2 step 6 and the dispatch table): the renderer draws
/// the **XZ** variant when `adx < ady` (`adx = |ftol(camX - x)|`, `ady =
/// |ftol(camY - y)|` against the un-jittered cell centre), i.e. when the
/// camera looks mostly along Y, so the blade faces it; otherwise the **YZ**
/// variant. The YZ drawers are copies of the XZ ones with X and Y exchanged
/// throughout, recursion offsets included, so a YZ tree is its XZ tree with
/// the X and Y axes swapped.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Plane {
    Xz,
    Yz,
}

/// The 2D oak — a binary tree of flat blades, leaf level `d < 3`.
///
/// Several parameters are only passed through to the recursion, so the
/// signature carries the full positional context of the recursion.
#[allow(clippy::only_used_in_recursion, clippy::too_many_arguments)]
fn oak2d(
    x: i32,
    y: i32,
    z: i32,
    r: i32,
    ang: i32,
    d: i32,
    seed: i32,
    rng: &mut Stream0,
    plane: Plane,
    out: &mut Vec<Blade>,
) {
    let m = (r / 24).max(8);
    out.push(Blade {
        tri: frond_triangle(x, y, z, r, ang, m, plane),
        foliage: d < 3,
    });
    if d <= 0 {
        return;
    }
    let a = wrap360(ang);
    let c = (cos1024(a as f64) * r) >> 10;
    let s = (sin1024(a as f64) * r) >> 10;
    let s1 = rng.seed(seed.wrapping_add(0x7B) as u32);
    if irem(s1, 6) != 0 {
        let j = rng.step();
        let e = irem(rng.seed(s1.wrapping_add(0x28E) as u32), 6) + 12;
        oak2d(
            x + fdiv(c * e, 40),
            y,
            z + fdiv(s * e, 40),
            r * 3 / 4,
            a + 0x23 + irem(j, 10),
            d - 1,
            s1,
            rng,
            plane,
            out,
        );
    }
    let s2 = rng.seed(s1.wrapping_add(0xEA) as u32);
    if irem(s2, 6) != 0 {
        let j = rng.step();
        let e = irem(rng.seed(s2.wrapping_add(0x21F) as u32), 6) + 12;
        oak2d(
            x + fdiv(c * e, 40),
            y,
            z + fdiv(s * e, 40),
            r * 3 / 4,
            a - 0x23 - irem(j, 10),
            d - 1,
            s2,
            rng,
            plane,
            out,
        );
    }
}

/// One trunk blade plus a crown of blades at the tip.
#[allow(clippy::only_used_in_recursion, clippy::too_many_arguments)]
fn palm2d(
    x: i32,
    y: i32,
    z: i32,
    r: i32,
    ang: i32,
    d: i32,
    h1: i32,
    h2: i32,
    h3: i32,
    rng: &mut Stream0,
    plane: Plane,
    out: &mut Vec<Blade>,
) {
    let m = (r / 32).max(16);
    out.push(Blade {
        tri: frond_triangle(x, y, z, r, ang, m, plane),
        foliage: d == 0,
    });
    if d <= 0 {
        return;
    }
    let a = wrap360(ang);
    let c = (cos1024(a as f64) * r) >> 10;
    let s = (sin1024(a as f64) * r) >> 10;
    let mut i = 1;
    while i < 0x169 {
        if ((h1 ^ h2 ^ h3 ^ i) & 3) != 0 {
            palm2d(
                x + c,
                y,
                z + s,
                r / 4,
                a + i + ((h1 + h2 + h3 + i) & 0xF),
                0,
                h1 ^ h2,
                h2 ^ h3,
                h3 ^ h1,
                rng,
                plane,
                out,
            );
        }
        i += 0xF + 4 * d;
    }
}

/// A blade with five chained sub-blades.
///
/// Each child reseeds stream 0 from `H(previous d1, previous d2)` (the first
/// from the entered `k1, k2`), discards the seed's draw and takes **three**
/// draws `d1, d2, d3`: `d1 & 7` gates the child and the angle noise is `d1`
/// for the first child, `d2` for the second, `d3` for the third and the
/// entered **radius** `r & 0x1f` for the fourth; the shoot keeps
/// the parent angle. The colour words `h1..h3` of the renderer are dropped:
/// VistaScape colours by slot.
#[allow(clippy::only_used_in_recursion, clippy::too_many_arguments)]
fn pine2d(
    x: i32,
    y: i32,
    z: i32,
    r: i32,
    ang: i32,
    d: i32,
    k1: i32,
    k2: i32,
    rng: &mut Stream0,
    plane: Plane,
    out: &mut Vec<Blade>,
) {
    let m = (r / 32).max(8);
    out.push(Blade {
        tri: frond_triangle(x, y, z, r, ang, m, plane),
        foliage: d < 2,
    });
    if d <= 0 {
        return;
    }
    let a = wrap360(ang);
    let c = (cos1024(a as f64) * r) >> 10;
    let s = (sin1024(a as f64) * r) >> 10;
    // (numerator, denominator, turn sign, radius divisor, angle-noise source)
    let kids = [
        (3, 16, 1, 2, 0),
        (3, 16, 1, 2, 1),
        (1, 2, -1, 8, 2),
        (1, 2, -1, 8, 3),
        (5, 8, 0, 8, 4),
    ];
    let (mut s1, mut s2) = (k1, k2);
    for (num, den, turn, rdiv, noise_src) in kids {
        // Re-seed the stream from this child's two noise slots, then draw the
        // three values used by this branch and its children.
        rng.seed(position_hash(s1, s2) as u32);
        let d1 = rng.step();
        let d2 = rng.step();
        let d3 = rng.step();
        (s1, s2) = (d1, d2);
        if (d1 & 7) == 0 {
            continue;
        }
        // C's truncating division (`(3C + ((3C >> 31) & 0xf)) >> 4`).
        let px = x + (c * num) / den;
        let pz = z + (s * num) / den;
        let rr = if rdiv != 8 { r / rdiv } else { (r * 3) / 8 };
        let noise = match noise_src {
            0 => d1,
            1 => d2,
            2 => d3,
            3 => r,
            _ => 0,
        } & 0x1F;
        let aa = if turn == 0 {
            a
        } else {
            a + turn * (0x2D + noise)
        };
        pine2d(px, y, pz, rr, aa, d - 1, d1, d2, rng, plane, out);
    }
}

///  (arm) /  (rosette): the 2D cactus.
///
/// Every arm draws **two** blades (the tapered tip triangle above), and every
/// sub-arm is gated by `(step0() & 3) != 0` after stream 0 is reseeded from
/// `H(h1, h2)` — the parent's draws do not feed the children's angles.
#[allow(clippy::only_used_in_recursion, clippy::too_many_arguments)]
fn cactus2d(
    x: i32,
    y: i32,
    z: i32,
    r: i32,
    ang: i32,
    d: i32,
    h1: i32,
    h2: i32,
    _h3: i32,
    rng: &mut Stream0,
    plane: Plane,
    out: &mut Vec<Blade>,
) {
    let m = (r / 16).max(10);
    out.push(Blade {
        tri: frond_triangle(x, y, z, r, ang, m, plane),
        foliage: true,
    });
    out.push(Blade {
        tri: arm_triangle(x, y, z, r, ang, m, plane),
        foliage: true,
    });
    if d <= 0 {
        return;
    }
    let a = wrap360(ang);
    let c = (cos1024(a as f64) * r) >> 10;
    let s = (sin1024(a as f64) * r) >> 10;
    if (d & 1) != 0 {
        let seed = position_hash(h1, h2);
        rng.seed(seed as u32);
        let u1 = rng.step();
        let u6 = rng.step();
        let u7 = rng.step();
        if (u1 & 3) != 0 {
            cactus2d(
                x + c,
                y,
                z + s,
                r * 3 / 2,
                ((u1 + u6 + u7) & 7) + 0x56,
                d - 1,
                u1 ^ u6,
                u6 ^ u7,
                u7 ^ u1,
                rng,
                plane,
                out,
            );
        }
    } else {
        // The first arm takes its angle from `H(h1, h2)`; the second one
        // reseeds from the first arm's own draws (`H(u1, u6)`).
        let seed = position_hash(h1, h2);
        rng.seed(seed as u32);
        let u1 = rng.step();
        let u6 = rng.step();
        let u7 = rng.step();
        if (u1 & 3) != 0 {
            cactus2d(
                x + c / 2,
                y,
                z + s / 2,
                r / 5,
                (((u6 - u1) - u7) & 0x1F) + 0x1E,
                d - 1,
                u1 ^ u6,
                u6 ^ u7,
                u7 ^ u1,
                rng,
                plane,
                out,
            );
        }
        let seed = position_hash(u1, u6);
        rng.seed(seed as u32);
        let u1 = rng.step();
        let u6 = rng.step();
        let u7 = rng.step();
        if (u1 & 3) != 0 {
            cactus2d(
                x + c / 2,
                y,
                z + s / 2,
                r / 5,
                0x96 - (((u1 - u6) + u7) & 0x1F),
                d - 1,
                u1 ^ u6,
                u6 ^ u7,
                u7 ^ u1,
                rng,
                plane,
                out,
            );
        }
    }
}

/// The cactus rosette — palm blades over the upward half plane.
///
/// The loop step is `0xf + lod*4` with the 2D LOD ( divides the LOD
/// by 21 before dispatch), so a near tree gets 4–5 blades of `R/8`; that is
/// why a rosette (7 cacti in 8) is only a few pixels wide — the "3 %" of
/// docs/architecture.md Open 1 is the rest of the story: the missing shade stamp
/// ([`super::STAMP_CODES`]).
#[allow(clippy::too_many_arguments)]
fn rosette2d(
    x: i32,
    y: i32,
    z: i32,
    r: i32,
    lod: i32,
    h1: i32,
    h2: i32,
    h3: i32,
    rng: &mut Stream0,
    plane: Plane,
    out: &mut Vec<Blade>,
) {
    let mut i = 0;
    while i < 0xB5 {
        if ((h1 ^ h2 ^ h3 ^ i) & 3) != 0 {
            palm2d(
                x,
                y,
                z,
                r / 8,
                i + ((h1 + h2 + h3 + i) & 0xF),
                0,
                h1 ^ h2,
                h2 ^ h3,
                h3 ^ h1,
                rng,
                plane,
                out,
            );
        }
        i += 0xF + 4 * lod;
    }
}

///  step 10 with `tree_3d == 0`: the blade list of one tree, in the
/// specification's 1/256 world units centred on the origin.
pub fn blades_2d(prm: &Prologue, plane: Plane) -> Vec<Blade> {
    let mut out = blades_2d_xz(prm);
    if plane == Plane::Yz {
        for blade in &mut out {
            for v in &mut blade.tri {
                v.swap(0, 1);
            }
        }
    }
    out
}

/// The XZ-plane blade list (the YZ one is its X/Y swap, see [`Plane`]).
fn blades_2d_xz(prm: &Prologue) -> Vec<Blade> {
    let plane = Plane::Xz;
    let mut out = Vec::new();
    let mut rng = Stream0::new(0);
    // Clamp here as well as at the document boundary: the 1/256 blade
    // arithmetic below overflows i32 for an out-of-range `s` (the caller and
    // the document normally cap at MAX_TREE_SIZE).
    let (s, lod, ang) = (prm.s.clamp(1, MAX_TREE_SIZE), prm.lod, prm.ang);
    let lod2d = lod.max(0) / 21;
    match prm.sp {
        0 => palm2d(
            0,
            0,
            0,
            (s * 0x700) >> 3,
            ang,
            2,
            prm.r_a,
            prm.r_b,
            prm.r_c,
            &mut rng,
            plane,
            &mut out,
        ),
        1 => oak2d(
            0,
            0,
            0,
            (s << 11) / 10,
            ang,
            lod2d,
            prm.r_a,
            &mut rng,
            plane,
            &mut out,
        ),
        2 => {
            // The local LOD is already divided by 21 before dispatch, so the
            // arm drawer's own clamp to 4 and the rosette's `0xf + 4*lod` step
            // both see `lod/21` (rule 6).
            //
            // D4 §2 step 10's `(rA+rB+rC) & 0x15 == 0` is the renderer's
            // 32-bit wrapping ADD; sharing `is_arm_cactus` with `variant_of`
            // keeps the two from panicking on overflow (debug) or disagreeing
            // (release).
            if is_arm_cactus(prm.r_a, prm.r_b, prm.r_c) {
                cactus2d(
                    0,
                    0,
                    0,
                    (s * 0xA00) >> 3,
                    ang,
                    lod2d.min(4),
                    prm.r_a,
                    prm.r_b,
                    prm.r_c,
                    &mut rng,
                    plane,
                    &mut out,
                );
            } else {
                rosette2d(
                    0,
                    0,
                    0,
                    s << 8,
                    lod2d,
                    prm.r_a,
                    prm.r_b,
                    prm.r_c,
                    &mut rng,
                    plane,
                    &mut out,
                );
            }
        }
        _ => pine2d(
            0,
            0,
            0,
            s << 8,
            ang,
            lod2d.clamp(1, 3),
            prm.r_a,
            prm.r_b,
            &mut rng,
            plane,
            &mut out,
        ),
    }
    out
}

/// A tree's 2D blades as a GPU mesh in world metres.
///
/// The specification builds the blades in 1/256 units about the origin (the
/// original passes the drawers camera-scaled coordinates, which leaves the
/// projection unchanged); dividing by 256 puts them back in metres.
pub fn tree_2d(prm: &Prologue, plane: Plane) -> Mesh {
    let mut mesh = Mesh::default();
    for blade in blades_2d(prm, plane) {
        let slot = if blade.foliage {
            TREE_SLOT + prm.sp
        } else {
            BARK_SLOT + prm.sp
        };
        let [a, b, c] = blade
            .tri
            .map(|v| [v[0] / 256.0, v[1] / 256.0, v[2] / 256.0]);
        mesh.triangle(a, b, c, slot);
    }
    mesh
}

// --- 3D fractal trees (rule 7) ---------------------------------------------

/// Apply the X, Y and Z plane rotations in degrees, in that order.
fn rot(vec: [f64; 3], ang: [f64; 3]) -> [f64; 3] {
    let (mut x, mut y, mut z) = (vec[0], vec[1], vec[2]);
    for (axis, a) in ang.iter().enumerate() {
        // `(a / 57.2957795 * 57.2957795).to_radians()` is kept verbatim: the
        // round trip is not exactly `a` in floating point, and the branch
        // lists are compared bit for bit.
        let r = (a / 57.2957795 * 57.2957795).to_radians();
        let (c, s) = (r.cos(), r.sin());
        match axis {
            0 => (y, z) = (y * c - z * s, y * s + z * c),
            1 => (x, z) = (x * c + z * s, -x * s + z * c),
            _ => (x, y) = (x * c - y * s, x * s + y * c),
        }
    }
    [x, y, z]
}

/// Enhanced bend: the projected length that still splits, in px.
const ENHANCED_BEND_MIN_PX: f64 = 4.0;
/// Enhanced bend: the kink divisor (the classic one is 200 000).
const ENHANCED_BEND_DIVISOR: f64 = 40_000.0;

/// Split a branch in two halves with a random kink.
///
/// Only when the projected length clears 16 px and the split counter is
/// `<= 5`; the kink is `(r1, r2, r3) * bend * |vec| / 200000`, where each `r`
/// is one stream draw in `[-128, 127]`. Bend 0 leaves the halves collinear.
#[allow(clippy::too_many_arguments)]
fn bend_split(
    pos: [f64; 3],
    vec: [f64; 3],
    bend: i32,
    enhanced: bool,
    rng: &mut Stream0,
    nesting: i32,
    out: &mut Vec<Segment>,
    dist: f64,
    focal: f64,
    maxdim: f64,
) {
    bend_split_r(
        pos, vec, -1.0, bend, enhanced, rng, nesting, out, dist, focal, maxdim,
    );
}

/// [`bend_split`] with the branch's radius carried onto its segments.
#[allow(clippy::too_many_arguments)]
fn bend_split_r(
    pos: [f64; 3],
    vec: [f64; 3],
    radius: f64,
    bend: i32,
    enhanced: bool,
    rng: &mut Stream0,
    nesting: i32,
    out: &mut Vec<Segment>,
    dist: f64,
    focal: f64,
    maxdim: f64,
) {
    let length = (vec[0] * vec[0] + vec[1] * vec[1] + vec[2] * vec[2]).sqrt();
    if length <= 0.0 {
        return;
    }
    // Enhanced (`TREE_BENDING`): shorter branches split too (4 px instead of
    // 16) and the kink is 5x larger, so the slider is visible; the classic
    // values reproduce the legacy renderer.
    let (min_px, divisor) = if enhanced {
        (ENHANCED_BEND_MIN_PX, ENHANCED_BEND_DIVISOR)
    } else {
        (16.0, 200_000.0)
    };
    if branch_px(length, dist, focal, maxdim) >= min_px && nesting <= 5 {
        let a = bend as f64 * length / divisor;
        let kink = [
            rng.step() as f64 * a,
            rng.step() as f64 * a,
            rng.step() as f64 * a,
        ];
        let mid = [
            pos[0] + vec[0] / 2.0 + kink[0],
            pos[1] + vec[1] / 2.0 + kink[1],
            pos[2] + vec[2] / 2.0 + kink[2],
        ];
        out.push(Segment {
            start: pos,
            end: mid,
            radius,
            foliage: false,
        });
        out.push(Segment {
            start: mid,
            end: [pos[0] + vec[0], pos[1] + vec[1], pos[2] + vec[2]],
            radius,
            foliage: false,
        });
        return;
    }
    out.push(Segment {
        start: pos,
        end: [pos[0] + vec[0], pos[1] + vec[1], pos[2] + vec[2]],
        radius,
        foliage: false,
    });
}

/// The projected branch length test, `|vec| * focal * maxdim / dist`.
///
/// `focal` is the lens factor `focal_mm/16` and `maxdim` the render
/// target's larger dimension — the same pair the house mip level uses,
/// 2 × 800 = 1600 by default, not the older `32 mm × grid` 8256.
pub fn branch_px(length: f64, dist: f64, focal: f64, maxdim: f64) -> f64 {
    length * focal * maxdim / dist.max(1e-9)
}

/// The 3D tree parameters the recursion reads.
#[derive(Clone, Copy, Debug)]
pub struct BranchParams {
    pub bend: i32,
    /// Enhanced `TREE_BENDING`: visible bending (see `bend_split_r`).
    pub enhanced_bend: bool,
    pub leaves: bool,
    pub focal: f64,
    pub maxdim: f64,
    pub dist: f64,
    /// `(lod % 18) / 2`, clamped 0..=8 — the leaf-table index.
    pub leaf_index: usize,
}

/// The 3D oak — five children per branch, leaf quads at terminals.
///
/// `depth` = `clamp(lod/18 + detail, 4, 8)`. Children spawn at
/// `(0,0), (0,±45), (±45,0)` degrees with a length factor near 0.75 and half
/// the radius, skipped when the reseeded draw is a multiple of 7. Terminals
/// grow the exact leaf kite when leaves are on — every
/// `LEAF_TABLE[idx]`-th one, after `len *= 0.66` (double , not the
/// pine's doubling).
#[allow(clippy::too_many_arguments)]
pub fn oak_3d(
    seed: i32,
    size: i32,
    depth: i32,
    params: &BranchParams,
) -> (Vec<Segment>, Vec<(LeafQuad, [f64; 3])>) {
    let mut segments = Vec::new();
    let mut leaves = Vec::new();
    let mut rng = Stream0::new(0);
    let l0 = size as f64 * ROOT_SHAPE[1].0;
    let leaf_step = LEAF_TABLE[params.leaf_index.min(11)];
    let mut counter = 0i32;

    #[allow(clippy::too_many_arguments)]
    fn recurse(
        pos: [f64; 3],
        ang: [f64; 3],
        length: f64,
        radius: f64,
        d: i32,
        sd: i32,
        nesting: i32,
        params: &BranchParams,
        rng: &mut Stream0,
        segments: &mut Vec<Segment>,
        leaves: &mut Vec<(LeafQuad, [f64; 3])>,
        leaf_step: i32,
        counter: &mut i32,
    ) {
        let vec = rot([0.0, 0.0, length], ang);
        let end = [pos[0] + vec[0], pos[1] + vec[1], pos[2] + vec[2]];
        if d == 0 {
            *counter += 1;
            if params.leaves && leaf_step != 0 && *counter % leaf_step == 0 {
                //  depth 0: `len *= 0.66` (double ) then the
                // same  quad the pine's terminals grow.
                leaves.push(oak_leaf_quad(pos, ang, length, radius));
            }
            //  depth 0 draws the leaf quad only; the terminal branch
            // itself is not emitted.
            return;
        }
        if d == 1 {
            //  depth 1 swaps the bark and foliage colour fields and
            // draws the half branch as a foliage ribbon, gated by
            // `tree_leaves`. With leaves off the half branch is not drawn at
            // all, which is why `leaves-off-3d` is a bare skeleton.
            if params.leaves {
                let first = segments.len();
                let half = [vec[0] / 2.0, vec[1] / 2.0, vec[2] / 2.0];
                bend_split_r(
                    pos,
                    half,
                    radius,
                    params.bend,
                    params.enhanced_bend,
                    rng,
                    nesting,
                    segments,
                    params.dist,
                    params.focal,
                    params.maxdim,
                );
                for segment in &mut segments[first..] {
                    segment.foliage = true;
                }
            }
            let half = [vec[0] / 2.0, vec[1] / 2.0, vec[2] / 2.0];
            recurse(
                [pos[0] + half[0], pos[1] + half[1], pos[2] + half[2]],
                ang,
                length / 2.0,
                radius / 2.0,
                0,
                sd.wrapping_add(0x3039),
                nesting + 1,
                params,
                rng,
                segments,
                leaves,
                leaf_step,
                counter,
            );
            return;
        }
        let scale = (64.0 - nesting as f64) / 64.0;
        const ANGLES: [(f64, f64); 5] = [
            (0.0, 0.0),
            (0.0, 45.0),
            (0.0, -45.0),
            (45.0, 0.0),
            (-45.0, 0.0),
        ];
        const CHILD_SEEDS: [i32; 5] = [0xD431, 0xFF98, 0x12AFF, 0x15666, 0x181CD];
        const SKIP_SEEDS: [i32; 5] = [0x3039, 0x5BA0, 0x8707, 0xB26E, 0xDDD5];
        const NEST_SEEDS: [i32; 5] = [0x16462, 0x141A9, 0x11EF0, 0xFC37, 0xD97E];
        for (k, (da, db)) in ANGLES.iter().enumerate() {
            let cs = sd.wrapping_add(CHILD_SEEDS[k]);
            let r1 = rng.seed(cs.wrapping_add(0x3355) as u32);
            let r2 = rng.step();
            let r3 = rng.step();
            let r4 = rng.step();
            if irem(rng.seed(sd.wrapping_sub(SKIP_SEEDS[k]) as u32), 7) == 0 {
                continue;
            }
            let f = (0xC0 + (r1 & 0x1F) - 16) as f64 / 256.0;
            let cl = length * scale * f;
            let cang = [
                ang[0] + da - 16.0 + (r2 & 0x1F) as f64,
                ang[1] + db - 16.0 + (r3 & 0x1F) as f64,
                ang[2] - 32.0 + (r4 & 0x3F) as f64,
            ];
            recurse(
                end,
                cang,
                cl,
                radius / 2.0,
                d - 1,
                sd.wrapping_add(NEST_SEEDS[k]),
                nesting + 1,
                params,
                rng,
                segments,
                leaves,
                leaf_step,
                counter,
            );
        }
        bend_split_r(
            pos,
            vec,
            radius,
            params.bend,
            params.enhanced_bend,
            rng,
            nesting,
            segments,
            params.dist,
            params.focal,
            params.maxdim,
        );
    }

    recurse(
        [0.0, 0.0, 0.0],
        [0.0, 0.0, 0.0],
        l0,
        l0 / ROOT_SHAPE[1].1,
        depth,
        seed,
        1,
        params,
        &mut rng,
        &mut segments,
        &mut leaves,
        leaf_step,
        &mut counter,
    );
    (segments, leaves)
}

/// One 3D branch record ('s 17-float struct, geometry only): the
/// start position, the three rotation angles in degrees, the rotated branch
/// vector `[9..11]`, the length `[12]` and the radius `[13]`.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Branch3 {
    pos: [f64; 3],
    ang: [f64; 3],
    vec: [f64; 3],
    len: f64,
    radius: f64,
}

impl Branch3 {
    fn new(pos: [f64; 3], ang: [f64; 3], len: f64, radius: f64) -> Self {
        let vec = rot([0.0, 0.0, len], ang);
        Self {
            pos,
            ang,
            vec,
            len,
            radius,
        }
    }

    /// Recompute the branch vector from the angles and length.
    fn recompute(&mut self) {
        self.vec = rot([0.0, 0.0, self.len], self.ang);
    }

    /// A copy of this branch's start, one branch vector further on (every child
    /// constructor does `pos = parent.pos + parent.vec`).
    fn at_end(&self) -> [f64; 3] {
        [
            self.pos[0] + self.vec[0],
            self.pos[1] + self.vec[1],
            self.pos[2] + self.vec[2],
        ]
    }
}

///  /  / : the root record of a 3D tree — the
/// axis (0,0,1) scaled by `s·f`, its radius `len / rd`, and the entry's angle
/// jitter (`(r&7)-4`, `(r&7)-4`, `(r&31)-16` from the tree's seed).
fn root_branch(seed: i32, size: i32, f: f64, rd: f64, rng: &mut Stream0) -> Branch3 {
    let a0 = (rng.seed(seed.wrapping_add(0x89841) as u32) & 7) - 4;
    let a1 = (rng.seed(seed.wrapping_add(0x1920f) as u32) & 7) - 4;
    let a2 = (rng.seed(seed.wrapping_add(0xaa921) as u32) & 0x1F) - 16;
    let len = size as f64 * f;
    Branch3::new(
        [0.0, 0.0, 0.0],
        [a0 as f64, a1 as f64, a2 as f64],
        len,
        len / rd,
    )
}

/// Draw a branch as the ribbon / split prism does (VistaScape's
/// [`bend_split`]). `bend` is the species' prism taper argument, which VistaScape
/// does not model geometrically (it tapers nothing); the split itself is the
/// same for every 3D drawer.
fn draw_branch(
    node: &Branch3,
    bend: i32,
    params: &BranchParams,
    rng: &mut Stream0,
    out: &mut Tree3d,
) {
    bend_split_r(
        node.pos,
        node.vec,
        node.radius,
        bend,
        params.enhanced_bend,
        rng,
        1,
        &mut out.segments,
        params.dist,
        params.focal,
        params.maxdim,
    );
}

/// One leaf-cluster triangle at a frond node.
///
/// The record's radius scales the node's local **Y** axis (`(0,1,0)·radius`);
/// the triangle is `pos + {side, vec, −side}`, so its base spans `2·radius` and
/// its tip is the node's branch vector — for a frond leaf that vector is
/// `2000/256` of the rachis segment, i.e. a long thin leaf. It is shaded by
/// the branch direction, the ribbon formula.
fn leaf_cluster(node: &Branch3) -> (LeafTri, [f64; 3]) {
    let side = rot([0.0, node.radius, 0.0], node.ang);
    let p = node.pos;
    let v = node.vec;
    (
        [
            [p[0] + side[0], p[1] + side[1], p[2] + side[2]],
            [p[0] + v[0], p[1] + v[1], p[2] + v[2]],
            [p[0] - side[0], p[1] - side[1], p[2] - side[2]],
        ],
        v,
    )
}

/// Depth 0: the oak's terminal leaf quad is a kite on a branch shortened to
/// `0.66·len` (a double, unlike the pine's doubling).
fn oak_leaf_quad(pos: [f64; 3], ang: [f64; 3], length: f64, radius: f64) -> (LeafQuad, [f64; 3]) {
    leaf_quad(&Branch3::new(pos, ang, length * 0.66, radius))
}

/// The leaf quad of a terminal branch (the pine's leaves).
///
/// The record's X angle is bumped by 60°, then the quad's side axis is the
/// branch's local X scaled by `0.3·len`; the corners are
/// `pos + {side, vec, −side, −0.3·vec}`. The caller has already doubled the
/// terminal's length. Shaded by the branch direction.
fn leaf_quad(node: &Branch3) -> (LeafQuad, [f64; 3]) {
    let mut branch = *node;
    branch.ang[0] += 60.0;
    branch.recompute();
    let side = rot([branch.len * 0.3, 0.0, 0.0], branch.ang);
    let p = branch.pos;
    let v = branch.vec;
    let corner = |s: [f64; 3], along: f64| {
        [
            p[0] + s[0] + v[0] * along,
            p[1] + s[1] + v[1] * along,
            p[2] + s[2] + v[2] * along,
        ]
    };
    let neg = [-side[0], -side[1], -side[2]];
    (
        [
            corner(side, 0.0),
            corner([0.0, 0.0, 0.0], 1.0),
            corner(neg, 0.0),
            corner([0.0, 0.0, 0.0], -0.3),
        ],
        v,
    )
}

/// A palm / cactus-B frond branch. `f` is the length numerator over
/// 256, the radius is `parent.len / 16`, and the angles are
/// `(r%31, a1 + r%15, yaw + r%31)` added to the parent's.
fn frond_child(
    parent: &Branch3,
    seed: i32,
    f: i32,
    a1: i32,
    yaw: i32,
    rng: &mut Stream0,
) -> Branch3 {
    let mut child = *parent;
    child.pos = parent.at_end();
    child.len = f as f64 * parent.len / 256.0;
    child.radius = parent.len / 16.0;
    child.ang[0] += irem(rng.seed(seed.wrapping_add(0x20D38) as u32), 0x1F) as f64;
    child.ang[1] += (a1 + irem(rng.seed(seed.wrapping_add(0x9CDAC) as u32), 0x0F)) as f64;
    child.ang[2] += (yaw + irem(rng.seed(seed.wrapping_add(0xCE777) as u32), 0x1F)) as f64;
    child.recompute();
    child
}

/// A palm / cactus-B trunk continuation. The radius is inherited from the
/// parent, the length is `f/256` of the parent's, and the angle noise is
/// `(r%3, r%3, r%31)`.
fn trunk_child(parent: &Branch3, seed: i32, f: i32, rng: &mut Stream0) -> Branch3 {
    let mut child = *parent;
    child.pos = parent.at_end();
    child.len = f as f64 * parent.len / 256.0;
    child.ang[0] += irem(rng.seed(seed.wrapping_add(0xD3DD) as u32), 3) as f64;
    child.ang[1] += irem(rng.seed(seed.wrapping_add(0x12C66) as u32), 3) as f64;
    child.ang[2] += irem(rng.seed(seed.wrapping_add(0x830C) as u32), 0x1F) as f64;
    child.recompute();
    child
}

/// A frond's side leaf. The length is `2000/256` of the node's, the
/// radius `node.len / 2`, the angles `(pitch + r%7, r%15, r%7)`.
fn leaf_child(parent: &Branch3, seed: i32, pitch: i32, rng: &mut Stream0) -> Branch3 {
    let mut child = *parent;
    child.pos = parent.at_end();
    child.len = 2000.0 * parent.len / 256.0;
    child.radius = parent.len / 2.0;
    child.ang[0] += (pitch + irem(rng.seed(seed.wrapping_add(0x148B98) as u32), 7)) as f64;
    child.ang[1] += irem(rng.seed(seed.wrapping_add(0x620738) as u32), 0x0F) as f64;
    child.ang[2] += irem(rng.seed(seed.wrapping_add(0x810AC1) as u32), 7) as f64;
    child.recompute();
    child
}

/// The frond's rachis continuation: length `250/256` of the node's,
/// radius `node.len / 16`, angles `(r%31, 2 + r%15, r%31)`.
fn rachis_child(parent: &Branch3, seed: i32, rng: &mut Stream0) -> Branch3 {
    let mut child = *parent;
    child.pos = parent.at_end();
    child.len = 250.0 * parent.len / 256.0;
    child.radius = parent.len / 16.0;
    child.ang[0] += irem(rng.seed(seed.wrapping_add(0x148B98) as u32), 0x1F) as f64;
    child.ang[1] += (2 + irem(rng.seed(seed.wrapping_add(0x620738) as u32), 0x0F)) as f64;
    child.ang[2] += irem(rng.seed(seed.wrapping_add(0x810AC1) as u32), 0x1F) as f64;
    child.recompute();
    child
}

/// The two palm-like builders' differences:  (palm) and
/// (cactus-B).
#[derive(Clone, Copy)]
struct PalmKind {
    /// The top frond length numerator: palm `24/depth`, cactus-B `48/depth`.
    frond_div: i32,
    /// The frond sub-depth: palm `depth*3 + 20`, cactus-B `depth*2 + 10`.
    sub_scale: i32,
    /// The frond pitch: palm `depth*15 + 10`, cactus-B `depth*9 + 10`.
    pitch_scale: i32,
    /// Cactus-B divides the root vector by 32 and never draws the
    /// root (its draw loop has no parent case).
    cactus_b: bool,
}

const PALM: PalmKind = PalmKind {
    frond_div: 0x18,
    sub_scale: 3,
    pitch_scale: 15,
    cactus_b: false,
};

const CACTUS_B: PalmKind = PalmKind {
    frond_div: 0x30,
    sub_scale: 2,
    pitch_scale: 9,
    cactus_b: true,
};

///  / : the palm-like 3D tree — a root branch drawn as a
/// ribbon/prism and, at every level, six fronds plus a trunk continuation.
///
/// Each frond is a  rachis: at every node a pair of leaf clusters at
/// ±90° pitch and a continuation one sub-depth down, with the rachis node
/// itself drawn as a ribbon/prism. The leaf clusters are the big pinnate palm
/// leaves (`2000/256` of a rachis segment long).
pub fn palm_3d(
    seed: i32,
    size: i32,
    depth: i32,
    shape: (f64, f64),
    params: &BranchParams,
) -> Tree3d {
    palm_like(seed, size, depth, shape, PALM, params)
}

/// The palm-like cactus (7 cacti in 8). Same recursion, a longer
/// frond factor, a shallower frond, and no root ribbon.
pub fn cactus_b_3d(seed: i32, size: i32, depth: i32, params: &BranchParams) -> Tree3d {
    palm_like(seed, size, depth, ROOT_SHAPE[2], CACTUS_B, params)
}

/// Frond gates and seeds: the six fronds are drawn with 15/16
/// probability, then their recursion uses its own seed.
const FROND_GATE: [i32; 6] = [-0x1E240, -0x39447, -0x5464E, -0x6F855, -0x8AA52, -0xA5BF5];
const FROND_SEED: [i32; 6] = [0xDEBD5, 0xC909C, 0xB3563, 0x9DA2A, 0x87EF1, 0x1E61A];
const FROND_CHILD_SEED: [i32; 6] = [0x3DECF, 0x20553, 0x9D1C4, 0xCDE04, 0x6AF5B, 0x6AF5B];

fn palm_like(
    seed: i32,
    size: i32,
    depth: i32,
    shape: (f64, f64),
    kind: PalmKind,
    params: &BranchParams,
) -> Tree3d {
    let mut tree = Tree3d::default();
    let mut rng = Stream0::new(0);
    let mut root = root_branch(seed, size, shape.0, shape.1, &mut rng);
    palm_level(&mut root, seed, depth, 0, kind, params, &mut rng, &mut tree);
    tree
}

#[allow(clippy::too_many_arguments)]
fn palm_level(
    node: &mut Branch3,
    seed: i32,
    depth: i32,
    nesting: i32,
    kind: PalmKind,
    params: &BranchParams,
    rng: &mut Stream0,
    out: &mut Tree3d,
) {
    if depth == 0 {
        return;
    }
    let nesting = nesting + 1;
    let first = nesting == 1;
    if kind.cactus_b && first {
        // The fronds attach to a stub a thirty-second of the root
        // vector long, and the root itself is never drawn.
        for axis in &mut node.vec {
            *axis /= 32.0;
        }
    }
    let frond_f = if first { kind.frond_div / depth } else { 0x100 };
    let pitch = depth * kind.pitch_scale + 10;
    let sub_depth = depth * kind.sub_scale + 10;
    let mut fronds = [Branch3::new([0.0; 3], [0.0; 3], 0.0, 0.0); 6];
    for (k, frond) in fronds.iter_mut().enumerate() {
        *frond = frond_child(
            node,
            seed.wrapping_add(FROND_CHILD_SEED[k]),
            frond_f,
            pitch,
            60 * k as i32,
            rng,
        );
    }
    let trunk_f = if first { frond_f } else { 0xF0 };
    let mut trunk = trunk_child(node, seed.wrapping_add(0x849F3), trunk_f, rng);
    for (k, frond) in fronds.iter().enumerate() {
        if rng.seed(seed.wrapping_add(FROND_GATE[k]) as u32) & 0xF != 0 {
            frond_level(
                frond,
                seed.wrapping_add(FROND_SEED[k]),
                sub_depth,
                params,
                rng,
                out,
            );
        }
    }
    palm_level(
        &mut trunk,
        seed.wrapping_add(0x20553),
        depth - 1,
        nesting,
        kind,
        params,
        rng,
        out,
    );
    if first && !kind.cactus_b {
        draw_branch(node, 0x78, params, rng, out);
    }
}

/// The frond rachis. Each node spawns two leaf clusters at ±90°
/// pitch (each 7/8, leaves permitting) and a continuation at 250/256 length;
/// the node itself is drawn as a ribbon / split prism (taper 120).
fn frond_level(
    node: &Branch3,
    seed: i32,
    depth: i32,
    params: &BranchParams,
    rng: &mut Stream0,
    out: &mut Tree3d,
) {
    if depth == 0 {
        return;
    }
    let up = leaf_child(node, seed.wrapping_add(0x1D026), 90, rng);
    let down = leaf_child(node, seed.wrapping_add(0xBCDF6), -90, rng);
    let next = rachis_child(node, seed.wrapping_add(0x84B85), rng);
    if params.leaves {
        if rng.seed(seed.wrapping_sub(0x1E240) as u32) & 7 != 0 {
            out.foliage.clusters.push(leaf_cluster(&up));
        }
        if rng.seed(seed.wrapping_sub(0x39447) as u32) & 7 != 0 {
            out.foliage.clusters.push(leaf_cluster(&down));
        }
    }
    draw_branch(node, 0x78, params, rng, out);
    frond_level(
        &next,
        seed.wrapping_add(0xE0301),
        depth - 1,
        params,
        rng,
        out,
    );
}

///  (cactus-A): eight arms plus a top shoot, depth up to 16.
pub fn cactus_a_3d(
    _seed: i32,
    size: i32,
    depth: i32,
    params: &BranchParams,
) -> (Vec<Segment>, Vec<(LeafQuad, [f64; 3])>) {
    let mut segments = Vec::new();
    let mut leaves = Vec::new();
    let mut rng = Stream0::new(0);
    let l0 = size as f64 * CACTUS_A_SHAPE.0;
    let leaf_step = LEAF_TABLE[params.leaf_index.min(11)];
    let mut counter = 0i32;
    let levels = depth.clamp(1, 16);
    let mut origin = [0.0f64, 0.0, 0.0];
    let mut length = l0;
    for level in 0..levels {
        let vec = rot([0.0, 0.0, length], [0.0, 0.0, 0.0]);
        let end = [origin[0] + vec[0], origin[1] + vec[1], origin[2] + vec[2]];
        bend_split(
            origin,
            vec,
            params.bend,
            params.enhanced_bend,
            &mut rng,
            level + 1,
            &mut segments,
            params.dist,
            params.focal,
            params.maxdim,
        );
        for k in 0..8 {
            let pitch = 55.0 + (rng.step() & 0x1F) as f64;
            let yaw = 45.0 * k as f64;
            let arm_len = length * 0.6;
            let arm = rot([0.0, 0.0, arm_len], [pitch, yaw, 0.0]);
            let arm_end = [end[0] + arm[0], end[1] + arm[1], end[2] + arm[2]];
            bend_split(
                end,
                arm,
                params.bend,
                params.enhanced_bend,
                &mut rng,
                level + 2,
                &mut segments,
                params.dist,
                params.focal,
                params.maxdim,
            );
            counter += 1;
            if params.leaves && leaf_step != 0 && counter % leaf_step == 0 {
                leaves.push(arm_leaf_quad(arm_end, arm, arm_len * 0.15));
            }
        }
        origin = end;
        length *= 0.8;
    }
    (segments, leaves)
}

/// A pine side branch. Length `(f + r%31 − 16)·parent.len/256`
/// (`f = 150`), radius `0.8·parent.radius` (`8/10`), angles
/// `(pitch + r%25, yaw + r%25, roll + r%45)`.
fn side_child(
    parent: &Branch3,
    seed: i32,
    f: i32,
    pitch: i32,
    yaw: i32,
    roll: i32,
    rng: &mut Stream0,
) -> Branch3 {
    let mut child = *parent;
    child.pos = parent.at_end();
    let n = (rng.seed(seed.wrapping_add(0x3355) as u32) & 0x1F) - 16;
    child.len = (f + n) as f64 * parent.len / 256.0;
    child.radius = parent.radius * 8.0 / 10.0;
    child.ang[0] += (pitch + irem(rng.seed(seed.wrapping_add(0x1B207) as u32), 0x19)) as f64;
    child.ang[1] += (yaw + irem(rng.seed(seed.wrapping_add(0x3640E) as u32), 0x19)) as f64;
    child.ang[2] += (roll + irem(rng.seed(seed.wrapping_add(0x51615) as u32), 0x2D)) as f64;
    child.recompute();
    child
}

/// The pine trunk continuation. Length `(f + r%31 − 16)·len/256`
/// (`f = 255 − 4·nesting`), radius `0.75·parent.radius`, roll `r%180` — the
/// pitch and yaw noises are always zero in the renderer (both draws are
/// `& 0x80000000` then clamped to 0), so this reproduces that.
fn trunk_child_upper(parent: &Branch3, seed: i32, f: i32, rng: &mut Stream0) -> Branch3 {
    let mut child = *parent;
    child.pos = parent.at_end();
    let n = (rng.seed(seed.wrapping_add(0x3355) as u32) & 0x1F) - 16;
    child.len = (f + n) as f64 * parent.len / 256.0;
    child.radius = parent.radius * 75.0 / 100.0;
    child.ang[2] += irem(rng.seed(seed.wrapping_add(0x8235) as u32), 0xB4) as f64;
    child.recompute();
    child
}

const SIDE_SEED: [i32; 6] = [0x3DECF, 0x20553, 0x9D1C4, 0xCDE04, 0x6AF5B, 0x6AF5B];
const SIDE_GATE: [i32; 6] = [-0x1E240, -0x39447, -0x5464E, -0x6F855, -0x8AA52, -0xA5BF5];
const SIDE_RECURSE: [i32; 6] = [0xDEBD5, 0xC909C, 0xB3563, 0x9DA2A, 0x87EF1, 0x1E61A];

/// The pine side branches' own child seeds, gates and recursion seeds
///.
const SIDE_KID_SEED: [i32; 3] = [0x1D026, 0xBCDF6, 0x84B85];
const SIDE_KID_GATE: [i32; 3] = [-0x1E240, -0x39447, -0x5464E];
const SIDE_KID_RECURSE: [i32; 3] = [0xDEBD5, 0xC909C, 0xE0301];

///  / : the 3D pine.
///
/// The trunk is a chain of `depth·3` continuations, each carrying six side
/// branches at 65°; every side branch is a **3-ary** recursion
/// whose terminals grow the  leaf quad every `table[idx]`-th time
/// after doubling the terminal's length; that is what makes the crown a cone
/// rather than a sparse star.
pub fn pine_3d(seed: i32, size: i32, depth: i32, params: &BranchParams) -> Tree3d {
    let mut tree = Tree3d::default();
    let mut rng = Stream0::new(0);
    let root = root_branch(seed, size, ROOT_SHAPE[3].0, ROOT_SHAPE[3].1, &mut rng);
    let mut counter = 0i32;
    pine_level(
        &root,
        seed,
        depth * 3,
        0,
        params,
        &mut rng,
        &mut counter,
        &mut tree,
    );
    tree
}

#[allow(clippy::too_many_arguments)]
fn pine_level(
    node: &Branch3,
    seed: i32,
    depth: i32,
    nesting: i32,
    params: &BranchParams,
    rng: &mut Stream0,
    counter: &mut i32,
    out: &mut Tree3d,
) {
    if depth == 0 {
        return;
    }
    let nesting = nesting + 1;
    // The local depth is `max(depth-1, 2)`; the side recursion depth is a
    // third of it.
    let side_depth = (depth - 1).max(2) / 3;
    let mut sides = [Branch3::new([0.0; 3], [0.0; 3], 0.0, 0.0); 6];
    for (k, side) in sides.iter_mut().enumerate() {
        *side = side_child(
            node,
            seed.wrapping_add(SIDE_SEED[k]),
            0x96,
            0,
            0x41,
            60 * k as i32,
            rng,
        );
    }
    let trunk_f = 0xFF - 4 * nesting;
    let trunk = trunk_child_upper(node, seed.wrapping_add(0x849F3), trunk_f, rng);
    for (k, side) in sides.iter().enumerate() {
        if rng.seed(seed.wrapping_add(SIDE_GATE[k]) as u32) & 0xF != 0 {
            pine_side(
                side,
                seed.wrapping_add(SIDE_RECURSE[k]),
                side_depth,
                params,
                rng,
                counter,
                out,
            );
        }
    }
    pine_level(
        &trunk,
        seed.wrapping_add(0x20553),
        depth - 1,
        nesting,
        params,
        rng,
        counter,
        out,
    );
    draw_branch(node, 0xC0, params, rng, out);
}

/// A pine side branch. `n > 0` spawns three sub-branches at
/// ±60°/0 (each 7/8) and draws itself; `n == 0` is a terminal that draws no
/// branch, only — every `table[idx]`-th, leaves permitting — a  quad
/// on a branch whose length is doubled.
#[allow(clippy::too_many_arguments)]
fn pine_side(
    node: &Branch3,
    seed: i32,
    n: i32,
    params: &BranchParams,
    rng: &mut Stream0,
    counter: &mut i32,
    out: &mut Tree3d,
) {
    if n == 0 {
        *counter += 1;
        let step = LEAF_TABLE[params.leaf_index.min(11)];
        if params.leaves && step != 0 && *counter % step == 0 {
            let mut terminal = *node;
            terminal.len *= 2.0;
            terminal.recompute();
            out.foliage.quads.push(leaf_quad(&terminal));
        }
        return;
    }
    const PITCH: [i32; 3] = [60, -60, 0];
    let mut kids = [Branch3::new([0.0; 3], [0.0; 3], 0.0, 0.0); 3];
    for (k, kid) in kids.iter_mut().enumerate() {
        *kid = side_child(
            node,
            seed.wrapping_add(SIDE_KID_SEED[k]),
            0xB4,
            PITCH[k],
            0,
            0,
            rng,
        );
    }
    for (k, kid) in kids.iter().enumerate() {
        if rng.seed(seed.wrapping_add(SIDE_KID_GATE[k]) as u32) & 7 != 0 {
            pine_side(
                kid,
                seed.wrapping_add(SIDE_KID_RECURSE[k]),
                n - 1,
                params,
                rng,
                counter,
                out,
            );
        }
    }
    draw_branch(node, 0xDC, params, rng, out);
}

/// A leaf quad at the end of `vec`, `half` across the branch (cactus-A's
/// quad: `2·half` wide and `0.6·len` long, oriented along the arm).
fn arm_leaf_quad(end: [f64; 3], vec: [f64; 3], half: f64) -> (LeafQuad, [f64; 3]) {
    let side_raw = [-vec[2], 0.0, vec[0]];
    let n = (side_raw[0] * side_raw[0] + side_raw[2] * side_raw[2]).sqrt();
    let side = if n > 1e-9 {
        [side_raw[0] / n * half, 0.0, side_raw[2] / n * half]
    } else {
        [half, 0.0, 0.0]
    };
    let along = [vec[0] * 0.3, vec[1] * 0.3, vec[2] * 0.3];
    let corner = |a: f64, b: f64| {
        [
            end[0] + side[0] * a + along[0] * b,
            end[1] + side[1] * a + along[1] * b,
            end[2] + side[2] * a + along[2] * b,
        ]
    };
    (
        [
            corner(-1.0, -1.0),
            corner(1.0, -1.0),
            corner(1.0, 1.0),
            corner(-1.0, 1.0),
        ],
        vec,
    )
}

/// The 3D tree of one species, dispatched like //….
///
/// `seed` is the tree's `rA`; `arm` is the cactus dispatch test
/// `(rA+rB+rC) & 0x15 == 0` (D4 §2 step 10, 1 in 8), ignored for the other
/// species.
pub fn tree_3d(
    sp: u8,
    seed: i32,
    arm: bool,
    size: i32,
    depth: i32,
    params: &BranchParams,
) -> Tree3d {
    match sp {
        0 => palm_3d(seed, size, depth, ROOT_SHAPE[0], params),
        1 => {
            let (segments, specification) = oak_3d(seed, size, depth, params);
            Tree3d {
                segments,
                foliage: Foliage {
                    specification,
                    ..Foliage::default()
                },
            }
        }
        2 => {
            if arm {
                let (segments, specification) = cactus_a_3d(seed, size, depth, params);
                Tree3d {
                    segments,
                    foliage: Foliage {
                        specification,
                        ..Foliage::default()
                    },
                }
            } else {
                cactus_b_3d(seed, size, depth, params)
            }
        }
        _ => pine_3d(seed, size, depth, params),
    }
}

/// A 3D cross product (the mesh builder's face normals).
fn cross3(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

/// The octahedral encoding of a unit vector (two floats in −1..1), the form
/// a prism quad's face normal travels in through the uv slot.
pub fn octahedral(n: [f64; 3]) -> [f32; 2] {
    let l1 = n[0].abs() + n[1].abs() + n[2].abs();
    if l1 <= 0.0 {
        return [0.0, 0.0];
    }
    let (x, y, z) = (n[0] / l1, n[1] / l1, n[2] / l1);
    let sign = |v: f64| if v < 0.0 { -1.0 } else { 1.0 };
    let (u, v) = if z < 0.0 {
        ((1.0 - y.abs()) * sign(x), (1.0 - x.abs()) * sign(y))
    } else {
        (x, y)
    };
    [u as f32, v as f32]
}

/// A normalised vector, or `None` for a degenerate one.
fn normalize(v: [f64; 3]) -> Option<[f64; 3]> {
    let length = (v[0] * v[0] + v[1] * v[1] + v[2] * v[2]).sqrt();
    (length > 1e-12).then(|| [v[0] / length, v[1] / length, v[2] / length])
}

/// Turn the branch and foliage lists into a GPU mesh (world metres).
///
/// The renderer draws each branch as a camera-facing ribbon or a
/// 12-sided prism, so a branch is never seen edge-on. A static
/// template cannot face the camera, so each branch is two crossed quads
/// around its axis: one flat quad would vanish whenever the view ran along its
/// plane. Only the major limbs (at least 1/8 of the longest
/// segment) get the second quad: the deep twigs are sub-pixel at any distance
/// their depth bucket is drawn at, and crossing them doubled the deep oak
/// templates for nothing visible.
///
/// The foliage is emitted at its natural size: the pine's quads and
/// the palm's  clusters use their exact corners, while the oak's and
/// cactus-A's specification quads are rebuilt at `leaf_size²` area (docs/architecture.md rule
/// 7, row TR5).
pub fn branches_to_mesh(sp: u8, segments: &[Segment], leaves: &Foliage, leaf_size: f64) -> Mesh {
    let mut mesh = Mesh::default();
    let bark = BARK_SLOT + sp;
    let foliage = TREE_SLOT + sp;
    let seg_len = |s: &Segment| {
        let d = [
            s.end[0] - s.start[0],
            s.end[1] - s.start[1],
            s.end[2] - s.start[2],
        ];
        (d[0] * d[0] + d[1] * d[1] + d[2] * d[2]).sqrt()
    };
    let longest = segments.iter().map(seg_len).fold(0.0f64, f64::max);
    let major = longest / 8.0;
    for segment in segments {
        let axis = [
            segment.end[0] - segment.start[0],
            segment.end[1] - segment.start[1],
            segment.end[2] - segment.start[2],
        ];
        let length = (axis[0] * axis[0] + axis[1] * axis[1] + axis[2] * axis[2]).sqrt();
        if length <= 0.0 {
            continue;
        }
        let slot = if segment.foliage { foliage } else { bark };
        // A perpendicular frame: pick the world axis least aligned with the
        // branch, then normalise the cross product.
        let least = if axis[0].abs() <= axis[1].abs() && axis[0].abs() <= axis[2].abs() {
            [1.0, 0.0, 0.0]
        } else if axis[1].abs() <= axis[2].abs() {
            [0.0, 1.0, 0.0]
        } else {
            [0.0, 0.0, 1.0]
        };
        let side = cross3(axis, least);
        let n = (side[0] * side[0] + side[1] * side[1] + side[2] * side[2]).sqrt();
        if n <= 0.0 {
            continue;
        }
        // The ribbon is camera-facing with `±radius` at the base and
        // `±0.6·radius` at the tip (the side axis times `6/10`), so a branch
        // tapers from `2·radius` wide to `1.2·radius` wide.
        let base = if segment.radius > 0.0 {
            segment.radius.max(0.02)
        } else {
            (length * 0.12).max(0.02)
        };
        let tip = base * 0.6;
        let side = [side[0] / n, side[1] / n, side[2] / n];
        let a = [
            segment.start[0] - side[0] * base,
            segment.start[1] - side[1] * base,
            segment.start[2] - side[2] * base,
        ];
        let b = [
            segment.start[0] + side[0] * base,
            segment.start[1] + side[1] * base,
            segment.start[2] + side[2] * base,
        ];
        let c = [
            segment.end[0] + side[0] * tip,
            segment.end[1] + side[1] * tip,
            segment.end[2] + side[2] * tip,
        ];
        let d = [
            segment.end[0] - side[0] * tip,
            segment.end[1] - side[1] * tip,
            segment.end[2] - side[2] * tip,
        ];
        // The quad's face normal (either sign: the shader turns it toward the
        // camera, the way the renderer culls the prism's back half) and its
        // width axis: the shader rebuilds the prism's round normal across the
        // quad from the pair (`Mesh::quad_prism`).
        let normal = normalize(cross3(side, axis)).unwrap_or([0.0, 0.0, 1.0]);
        mesh.quad_prism([&a, &b, &c, &d], slot, side, normal);
        // The second quad, rotated 90° about the axis: `axis × side`.
        let mut cross = cross3(axis, side);
        let nc = (cross[0] * cross[0] + cross[1] * cross[1] + cross[2] * cross[2]).sqrt();
        if nc > 0.0 && length >= major {
            cross = [cross[0] / nc, cross[1] / nc, cross[2] / nc];
            let corner = |p: &[f64; 3], sign: f64, width: f64| {
                [
                    p[0] + cross[0] * width * sign,
                    p[1] + cross[1] * width * sign,
                    p[2] + cross[2] * width * sign,
                ]
            };
            let (e, f, g, h) = (
                corner(&segment.start, -1.0, base),
                corner(&segment.start, 1.0, base),
                corner(&segment.end, 1.0, tip),
                corner(&segment.end, -1.0, tip),
            );
            let normal = normalize(cross3(cross, axis)).unwrap_or([0.0, 0.0, 1.0]);
            mesh.quad_prism([&e, &f, &g, &h], slot, cross, normal);
        }
    }
    // The oak's kite and cactus-A's arm quad are real-size at the terminal
    // branch, which at depth 7 is sub-pixel; the CPU renderer's span writer
    // still paints them, a GPU drops them. Each is scaled about its own
    // centroid so its **area** is `leaf_size²`, preserving proportions and
    // orientation. Area (`leaf_size²` ink per leaf) is the invariant: a thin
    // kite scaled by its longest radius would paint much less of the red
    // crown. The shade vector is the branch direction.
    for (quad, branch) in &leaves.specification {
        let centre = [
            (quad[0][0] + quad[1][0] + quad[2][0] + quad[3][0]) / 4.0,
            (quad[0][1] + quad[1][1] + quad[2][1] + quad[3][1]) / 4.0,
            (quad[0][2] + quad[1][2] + quad[2][2] + quad[3][2]) / 4.0,
        ];
        let edge = |a: &[f64; 3], b: &[f64; 3]| [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
        let tri_area = |a: &[f64; 3], b: &[f64; 3], c: &[f64; 3]| {
            let n = cross3(edge(a, b), edge(a, c));
            0.5 * (n[0] * n[0] + n[1] * n[1] + n[2] * n[2]).sqrt()
        };
        let area = tri_area(&quad[0], &quad[1], &quad[2]) + tri_area(&quad[0], &quad[2], &quad[3]);
        if area <= 1e-18 {
            continue;
        }
        let scale = leaf_size / area.sqrt();
        let corner = |c: &[f64; 3]| {
            [
                centre[0] + (c[0] - centre[0]) * scale,
                centre[1] + (c[1] - centre[1]) * scale,
                centre[2] + (c[2] - centre[2]) * scale,
            ]
        };
        let corners = [
            corner(&quad[0]),
            corner(&quad[1]),
            corner(&quad[2]),
            corner(&quad[3]),
        ];
        mesh.quad_shaded(
            [&corners[0], &corners[1], &corners[2], &corners[3]],
            foliage,
            *branch,
            SHADE_RIBBON,
        );
    }
    // The pine's leaf quads, already at their exact corners.
    for (quad, branch) in &leaves.quads {
        mesh.quad_shaded(
            [&quad[0], &quad[1], &quad[2], &quad[3]],
            foliage,
            *branch,
            SHADE_RIBBON,
        );
    }
    // The palm / cactus-B leaf clusters, a triangle per frond node.
    for (tri, branch) in &leaves.clusters {
        mesh.triangle_shaded([&tri[0], &tri[1], &tri[2]], foliage, *branch, SHADE_RIBBON);
    }
    mesh
}

/// Keep every `ceil(count / budget)`-th entry of a leaf list, so a deep template
/// does not carry thousands of sub-pixel leaves (see `trees::templates`).
pub fn thin_faces<T: Copy>(faces: &[T], budget: usize) -> Vec<T> {
    if faces.len() <= budget {
        return faces.to_vec();
    }
    let stride = faces.len().div_ceil(budget);
    faces.iter().step_by(stride).copied().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn prologue(sp: u8, s: i32, lod: i32) -> Prologue {
        Prologue {
            sp,
            s,
            r_a: 8473,
            r_b: -1234,
            r_c: 5678,
            lod,
            ang: 86,
        }
    }

    #[test]
    fn extreme_sizes_are_clamped_in_the_blade_drawers() {
        // The blade radius is a multiple of `s` (up to 320·s for a cactus) and
        // `frond_triangle` multiplies it by itself, so an unbounded `s` used
        // to overflow i32.
        for sp in 0..4u8 {
            for s in [i32::MIN, -1, 0, i32::MAX - 1, i32::MAX] {
                let blades = blades_2d(&prologue(sp, s, 124), Plane::Xz);
                assert!(!blades.is_empty(), "sp {sp} s {s}");
                assert!(
                    blades
                        .iter()
                        .all(|b| b.tri.iter().flatten().all(|v| v.is_finite())),
                    "sp {sp} s {s}"
                );
            }
        }
    }

    #[test]
    fn blades_are_deterministic_and_species_specific() {
        let a = blades_2d(&prologue(1, 25, 124), Plane::Xz);
        let b = blades_2d(&prologue(1, 25, 124), Plane::Xz);
        assert_eq!(a, b);
        assert!(!a.is_empty());
        let palm = blades_2d(&prologue(0, 35, 124), Plane::Xz);
        assert_ne!(a.len(), palm.len());
    }

    #[test]
    fn the_two_planes_swap_the_y_and_z_axes() {
        let xz = blades_2d(&prologue(1, 25, 124), Plane::Xz);
        let yz = blades_2d(&prologue(1, 25, 124), Plane::Yz);
        assert_eq!(xz.len(), yz.len());
        // The XZ tree lies in y = 0; the YZ tree is the same tree with X and
        // Y exchanged (recursion offsets included), so it lies in x = 0.
        assert!(xz.iter().all(|b| b.tri.iter().all(|v| v[1] == 0.0)));
        assert!(yz.iter().all(|b| b.tri.iter().all(|v| v[0] == 0.0)));
        for (a, b) in xz.iter().zip(&yz) {
            for (p, q) in a.tri.iter().zip(&b.tri) {
                assert_eq!([p[1], p[0], p[2]], *q);
            }
        }
    }

    #[test]
    fn the_plane_faces_the_camera() {
        // Camera due south of the tree (looking along +Y): adx < ady -> XZ.
        assert_eq!(blade_plane(100.0, -900.0, 105.0, 15.0), Plane::Xz);
        // Camera due west (looking along +X): YZ.
        assert_eq!(blade_plane(-900.0, 15.0, 105.0, 15.0), Plane::Yz);
        // A tie goes to YZ (`adx < ady` is strict).
        assert_eq!(blade_plane(0.0, 0.0, 10.0, 10.0), Plane::Yz);
    }

    #[test]
    fn a_vertical_blade_has_its_full_width() {
        // T1: `dx = m*S/R` (division), so a straight-up blade (S = R) is
        // `2m` wide at the base; the remainder version gave 0.
        let tri = frond_triangle(0, 0, 0, 5120, 90, 213, Plane::Xz);
        assert_eq!(tri[0], [-213.0, 0.0, 0.0]);
        assert_eq!(tri[2], [213.0, 0.0, 0.0]);
        assert_eq!(tri[1], [0.0, 0.0, 5120.0]);
        // At 82° the half-width stays about m (not 22x it).
        let tri = frond_triangle(0, 0, 0, 5120, 82, 213, Plane::Xz);
        assert!((tri[2][0] - 211.0).abs() <= 1.0, "{:?}", tri);
    }

    #[test]
    fn branches_are_crossed_quads() {
        let segment = Segment {
            start: [0.0, 0.0, 0.0],
            end: [0.0, 0.0, 2.0],
            radius: -1.0,
            foliage: false,
        };
        let mesh = branches_to_mesh(1, &[segment], &Foliage::default(), 0.1);
        // Two quads = four triangles, spanning both X and Y.
        assert_eq!(mesh.triangle_count(), 4);
        let xs: Vec<f32> = mesh.vertices.chunks(3).map(|v| v[0]).collect();
        let ys: Vec<f32> = mesh.vertices.chunks(3).map(|v| v[1]).collect();
        assert!(xs.iter().any(|x| x.abs() > 0.0));
        assert!(ys.iter().any(|y| y.abs() > 0.0));
    }

    /// The shader's `octDecode`, for the round-trip checks.
    fn decode_octahedral(e: [f64; 2]) -> [f64; 3] {
        let mut v = [e[0], e[1], 1.0 - e[0].abs() - e[1].abs()];
        if v[2] < 0.0 {
            let sign = |x: f64| if x < 0.0 { -1.0 } else { 1.0 };
            let (x, y) = (v[0], v[1]);
            v[0] = (1.0 - y.abs()) * sign(x);
            v[1] = (1.0 - x.abs()) * sign(y);
        }
        normalize(v).unwrap()
    }

    #[test]
    fn the_octahedral_encoding_round_trips() {
        for n in [
            [0.0, 0.0, 1.0],
            [0.0, 0.0, -1.0],
            [1.0, 0.0, 0.0],
            [0.0, -1.0, 0.0],
            [0.6, -0.48, 0.64],
            [-0.36, 0.48, -0.8],
        ] {
            let uv = octahedral(n);
            let back = decode_octahedral([uv[0] as f64, uv[1] as f64]);
            for k in 0..3 {
                assert!((back[k] - n[k]).abs() < 1e-6, "{:?} -> {:?}", n, back);
            }
        }
    }

    #[test]
    fn branches_and_leaves_carry_their_shade_vectors() {
        //  shades a prism face by its normal;  shades a
        // leaf/ribbon by its branch direction. The mesh must carry both.
        let segment = Segment {
            start: [0.0, 0.0, 0.0],
            end: [0.0, 0.0, 2.0],
            radius: -1.0,
            foliage: false,
        };
        // The leaf quad's `along` axis (corner 0 -> 3) is its branch direction.
        let leaf: LeafQuad = [
            [1.0, 1.0, 0.0],
            [2.0, 1.0, 0.0],
            [2.0, 1.0, 1.0],
            [1.0, 1.0, 1.0],
        ];
        let foliage = Foliage {
            specification: vec![(leaf, [0.0, 0.0, 1.0])],
            ..Foliage::default()
        };
        let mesh = branches_to_mesh(1, &[segment], &foliage, 0.2);
        let count = mesh.vertex_count();
        assert_eq!(mesh.normals.len(), count * 3);
        assert_eq!(mesh.modes.len(), count);
        // Two branch quads (the segment is a major limb) then the leaf quad.
        assert_eq!(count, 12);
        for quad in 0..2 {
            let edge = |vertex: usize| {
                let n = &mesh.normals[vertex * 3..vertex * 3 + 3];
                [n[0] as f64, n[1] as f64, n[2] as f64]
            };
            let first = quad * 4;
            for vertex in first..first + 4 {
                assert_eq!(mesh.modes[vertex], SHADE_PRISM);
                let n = edge(vertex);
                // The edge vector: perpendicular to the +z axis and normalised.
                assert!(n[2].abs() < 1e-6, "{:?}", n);
                let len = (n[0] * n[0] + n[1] * n[1] + n[2] * n[2]).sqrt();
                assert!((len - 1.0).abs() < 1e-6, "{:?}", n);
                // The uv decodes to the face normal: unit, perpendicular to the
                // axis and to the width.
                let uv = &mesh.uvs[vertex * 2..vertex * 2 + 2];
                let face = decode_octahedral([uv[0] as f64, uv[1] as f64]);
                assert!(face[2].abs() < 1e-6, "{:?}", face);
                assert!(
                    (face[0] * n[0] + face[1] * n[1]).abs() < 1e-6,
                    "{:?} {:?}",
                    face,
                    n
                );
            }
            // −w, +w, +w, −w: the interpolated edge vector runs −w..+w across.
            let (a, b, c, d) = (
                edge(first),
                edge(first + 1),
                edge(first + 2),
                edge(first + 3),
            );
            for k in 0..3 {
                assert!((a[k] + b[k]).abs() < 1e-6 && (b[k] - c[k]).abs() < 1e-6);
                assert!((a[k] - d[k]).abs() < 1e-6);
            }
        }
        for vertex in 8..12 {
            assert_eq!(mesh.modes[vertex], SHADE_RIBBON);
            let n = &mesh.normals[vertex * 3..vertex * 3 + 3];
            assert!((n[0] - 0.0).abs() < 1e-6, "{:?}", n);
            assert!((n[1] - 0.0).abs() < 1e-6, "{:?}", n);
            assert!((n[2] - 1.0).abs() < 1e-6, "{:?}", n);
        }
    }

    #[test]
    fn oak_terminals_are_foliage_ribbons_only_with_leaves() {
        // Depth 1 draws a foliage-coloured half branch and depth 0
        // draws only its leaf quad; with leaves off neither is emitted.
        let params = |leaves: bool| BranchParams {
            bend: 100,
            enhanced_bend: false,
            leaves,
            focal: 2.0,
            maxdim: 800.0,
            dist: 400.0,
            leaf_index: 6,
        };
        let (with, leaves) = oak_3d(8473, 25, 6, &params(true));
        assert!(!leaves.is_empty());
        assert!(with.iter().any(|segment| segment.foliage));
        let (without, none) = oak_3d(8473, 25, 6, &params(false));
        assert!(none.is_empty());
        assert!(!without.iter().any(|segment| segment.foliage));
        assert!(without.len() < with.len());
    }

    #[test]
    fn the_oak_3d_grows_more_branches_with_depth() {
        let params = |depth_leaf: usize| BranchParams {
            bend: 100,
            enhanced_bend: false,
            leaves: true,
            focal: 2.0,
            maxdim: 800.0,
            dist: 400.0,
            leaf_index: depth_leaf,
        };
        let (b4, l4) = oak_3d(8473, 25, 4, &params(6));
        let (b6, l6) = oak_3d(8473, 25, 6, &params(6));
        assert!(!b4.is_empty() && !l4.is_empty());
        assert!(b6.len() > b4.len() && l6.len() > l4.len());
    }

    #[test]
    fn bend_zero_keeps_the_halves_collinear() {
        let params = BranchParams {
            bend: 0,
            enhanced_bend: false,
            leaves: false,
            focal: 2.0,
            maxdim: 800.0,
            dist: 400.0,
            leaf_index: 0,
        };
        let (segments, _) = oak_3d(8473, 25, 5, &params);
        // With the LOD pair at 400 m the 8.25 m root is 33 px, so the
        // split path runs (the pre-TR11 32 mm × 258 pair hid this at 2.5 km).
        assert!(segments.len() > 1, "the split path must run");
        // With bend 0 every split is collinear, so each segment's direction is
        // parallel to its parent's; the longest segment must be axis-aligned
        // with the root (which points +z).
        let longest = segments
            .iter()
            .max_by(|a, b| {
                let la = (a.end[2] - a.start[2]).abs();
                let lb = (b.end[2] - b.start[2]).abs();
                la.partial_cmp(&lb).unwrap()
            })
            .unwrap();
        assert!(longest.end[2] > longest.start[2]);
    }

    #[test]
    fn enhanced_bend_moves_the_branches_and_scales_with_the_slider() {
        let spread = |bend: i32, enhanced: bool| {
            let p = BranchParams {
                bend,
                enhanced_bend: enhanced,
                leaves: true,
                focal: 2.0,
                maxdim: 800.0,
                dist: 400.0,
                leaf_index: 6,
            };
            let (segments, _) = oak_3d(8473, 25, 6, &p);
            segments
                .iter()
                .map(|g| g.end[0].abs() + g.end[1].abs())
                .sum::<f64>()
        };
        // Classic: the slider barely moves anything (legacy behaviour).
        let classic = (spread(100, false) - spread(0, false)).abs();
        // Enhanced: the same slider range changes the crown far more.
        let enhanced = (spread(100, true) - spread(0, true)).abs();
        assert!(enhanced > classic * 20.0, "{enhanced} vs {classic}");
        assert!(spread(100, true) != spread(50, true));
    }

    fn branch_params(leaves: bool, leaf_index: usize) -> BranchParams {
        BranchParams {
            bend: 50,
            enhanced_bend: false,
            leaves,
            focal: 2.0,
            maxdim: 800.0,
            dist: 400.0,
            leaf_index,
        }
    }

    #[test]
    fn the_bend_test_uses_the_lens_factor_and_image_size() {
        // Px = |vec| · F · maxdim / dist, with F = 2 and maxdim =
        // 800 at the refs. At 400 m the split threshold (16 px) is a 4 m
        // branch; the pre-TR11 32 × 258 pair put it at 0.78 m, so a 1 m branch
        // split that the renderer leaves whole.
        assert_eq!(branch_px(8.25, 400.0, 2.0, 800.0), 33.0);
        assert!(branch_px(4.0, 400.0, 2.0, 800.0) >= 16.0);
        assert!(branch_px(1.0, 400.0, 2.0, 800.0) < 16.0);
        // Regression: the old pair clears the threshold for the 1 m branch.
        assert!(branch_px(1.0, 400.0, 32.0, 258.0) >= 16.0);
        // The split depends on the Image size: a 2.5 m branch at 400 m is below
        // the threshold at 800 px and above it at 1600 px.
        assert!(branch_px(2.5, 400.0, 2.0, 800.0) < 16.0);
        assert!(branch_px(2.5, 400.0, 2.0, 1600.0) >= 16.0);
        // ...and on the lens: halving the focal halves the projected length.
        assert_eq!(
            branch_px(8.25, 400.0, 1.0, 800.0) * 2.0,
            branch_px(8.25, 400.0, 2.0, 800.0)
        );
    }

    /// The part counts of the two 3D builders (TR2), per depth bucket.
    ///
    /// Seed 8473 with each species' default size (35/25/20/60), leaves on, at
    /// the template builder's near distance (400 m) and the LOD pair
    /// (F = 2, maxdim = 800 — TR11; the counts were re-measured after the pair
    /// change, and only the pine's and oak's split counts move). The palm's
    /// clusters are the  rachis leaves (2 per drawn frond node, 7/8
    /// each), the pine's quads the  terminal quads (every third
    /// terminal). The oak and cactus-A specification rows are the specification's
    /// output — the fixture (`tests/m7_trees.rs`, `branches3d.json`) pins the
    /// oak exactly.
    #[test]
    fn palm_and_pine_part_counts_are_decoded() {
        let params = branch_params(true, 4);
        // (species, size, depth) -> (segments, quads, clusters)
        let expected = [
            ((0, 35, 4), (422, 0, 739)),
            ((0, 35, 5), (559, 0, 970)),
            ((0, 35, 6), (711, 0, 1232)),
            ((0, 35, 7), (891, 0, 1551)),
            ((0, 35, 8), (1089, 0, 1895)),
            ((2, 20, 4), (360, 0, 633)),
            ((2, 20, 5), (468, 0, 817)),
            ((2, 20, 6), (586, 0, 1023)),
            ((2, 20, 7), (726, 0, 1268)),
            ((2, 20, 8), (878, 0, 1528)),
            ((3, 60, 4), (288, 175, 0)),
            ((3, 60, 5), (817, 473, 0)),
            ((3, 60, 6), (2240, 1269, 0)),
            ((3, 60, 7), (6052, 3404, 0)),
            ((3, 60, 8), (16268, 9177, 0)),
            // The oak (its leaves are the algorithm specification path).
            ((1, 25, 5), (439, 0, 0)),
        ];
        for ((sp, size, depth), (segments, quads, clusters)) in expected {
            let tree = tree_3d(sp, 8473, false, size, depth, &params);
            let label = format!("species {sp} depth {depth}");
            assert_eq!(tree.segments.len(), segments, "{label} segments");
            assert_eq!(tree.foliage.quads.len(), quads, "{label} leaf quads");
            assert_eq!(
                tree.foliage.clusters.len(),
                clusters,
                "{label} leaf clusters"
            );
        }
    }

    #[test]
    fn the_palm_leaf_cluster_is_the_decoded_triangle() {
        // Base `±radius` across the node's local Y, tip at the
        // node's branch vector.
        let node = Branch3::new([1.0, 2.0, 3.0], [0.0, 0.0, 0.0], 1.0, 0.5);
        let (tri, branch) = leaf_cluster(&node);
        assert_eq!(tri[0], [1.0, 2.5, 3.0]);
        assert_eq!(tri[1], [1.0, 2.0, 4.0]);
        assert_eq!(tri[2], [1.0, 1.5, 3.0]);
        assert_eq!(branch, [0.0, 0.0, 1.0]);
    }

    #[test]
    fn the_pine_leaf_quad_is_the_decoded_kite() {
        // The X angle is bumped 60°, the side axis is the local X
        // scaled by 0.3·len, and the corners are `{+side, +vec, −side, −0.3·vec}`.
        let node = Branch3::new([0.0, 0.0, 0.0], [0.0, 0.0, 0.0], 2.0, 0.1);
        let (quad, branch) = leaf_quad(&node);
        let s = (3.0f64).sqrt();
        let close = |a: [f64; 3], b: [f64; 3]| (0..3).all(|i| (a[i] - b[i]).abs() < 1e-12);
        assert!(close(quad[0], [0.6, 0.0, 0.0]), "{:?}", quad[0]);
        assert!(close(quad[1], [0.0, -s, 1.0]), "{:?}", quad[1]);
        assert!(close(quad[2], [-0.6, 0.0, 0.0]), "{:?}", quad[2]);
        assert!(close(quad[3], [0.0, 0.3 * s, -0.3]), "{:?}", quad[3]);
        assert!(close(branch, [0.0, -s, 1.0]), "{:?}", branch);
    }

    #[test]
    fn the_oak_terminal_quad_is_the_kite_at_0_66_len() {
        //  depth 0: `len *= 0.66` (double ) before the
        //  kite, unlike the pine's doubling.
        let node = Branch3::new([1.0, 2.0, 3.0], [10.0, 20.0, 30.0], 2.0, 0.1);
        let expected = leaf_quad(&Branch3::new(node.pos, node.ang, 2.0 * 0.66, 0.1));
        let (quad, branch) = oak_leaf_quad(node.pos, node.ang, 2.0, 0.1);
        assert_eq!(quad, expected.0);
        assert_eq!(branch, expected.1);
    }

    #[test]
    fn branch_ribbons_taper_from_2_radius_to_1_2_radius() {
        // The ribbon is `±radius` at the base and `±0.6·radius`
        // at the tip (`6/10`, /).
        let segment = Segment {
            start: [0.0, 0.0, 0.0],
            end: [0.0, 0.0, 4.0],
            radius: 1.0,
            foliage: false,
        };
        let mesh = branches_to_mesh(3, &[segment], &Foliage::default(), 0.1);
        // The segment is the longest, so both crossed quads are drawn. The
        // first spans local Y, the second local X.
        let at = |index: usize, axis: usize| mesh.vertices[index * 3 + axis];
        let close = |a: f32, b: f32| (a - b).abs() < 1e-6;
        // Widths, independent of the frame's sign: `2·radius` then `1.2·radius`.
        let y = [at(0, 1), at(1, 1), at(2, 1), at(3, 1)];
        assert!(close(y[0].abs(), 1.0) && close(y[1].abs(), 1.0), "{y:?}");
        assert!(close(y[2].abs(), 0.6) && close(y[3].abs(), 0.6), "{y:?}");
        let x = [at(4, 0), at(5, 0), at(6, 0), at(7, 0)];
        assert!(close(x[0].abs(), 1.0) && close(x[1].abs(), 1.0), "{x:?}");
        assert!(close(x[2].abs(), 0.6) && close(x[3].abs(), 0.6), "{x:?}");
    }

    #[test]
    fn the_2d_pine_chain_is_decoded() {
        // Each of the five children reseeds from
        // `H(previous d1, previous d2)` and takes three draws; `d1 & 7` gates
        // it, and the angle noise is `d1`, `d2`, `d3`, the entered `r & 0x1f`
        // and none, in order. `(1, 2)` passes every gate.
        let (x, y, z, r, ang) = (0, 0, 0, 512, 90);
        let (k1, k2) = (1, 2);
        let mut rng = Stream0::new(0);
        let mut out = Vec::new();
        pine2d(x, y, z, r, ang, 1, k1, k2, &mut rng, Plane::Xz, &mut out);
        let a = wrap360(ang);
        let c = (cos1024(a as f64) * r) >> 10;
        let s = (sin1024(a as f64) * r) >> 10;
        let kids = [
            (3, 16, 1, 2, 0),
            (3, 16, 1, 2, 1),
            (1, 2, -1, 8, 2),
            (1, 2, -1, 8, 3),
            (5, 8, 0, 8, 4),
        ];
        let mut expected = vec![frond_triangle(x, y, z, r, ang, (r / 32).max(8), Plane::Xz)];
        let (mut s1, mut s2) = (k1, k2);
        for (num, den, turn, rdiv, src) in kids {
            let mut stream = Stream0::new(0);
            stream.seed(position_hash(s1, s2) as u32);
            let d1 = stream.step();
            let d2 = stream.step();
            let d3 = stream.step();
            (s1, s2) = (d1, d2);
            if (d1 & 7) == 0 {
                continue;
            }
            let px = x + (c * num) / den;
            let pz = z + (s * num) / den;
            let rr = if rdiv != 8 { r / rdiv } else { (r * 3) / 8 };
            let noise = match src {
                0 => d1,
                1 => d2,
                2 => d3,
                3 => r,
                _ => 0,
            } & 0x1F;
            let aa = if turn == 0 {
                a
            } else {
                a + turn * (0x2D + noise)
            };
            expected.push(frond_triangle(
                px,
                y,
                pz,
                rr,
                aa,
                (rr / 32).max(8),
                Plane::Xz,
            ));
        }
        assert_eq!(expected.len(), 6, "all five children pass their gates");
        assert_eq!(out.len(), expected.len());
        for (blade, tri) in out.iter().zip(expected.iter()) {
            assert_eq!(&blade.tri, tri);
        }
    }

    #[test]
    fn the_pine_terminals_need_leaves_but_its_branches_do_not() {
        let on = tree_3d(3, 8473, false, 60, 6, &branch_params(true, 4));
        let off = tree_3d(3, 8473, false, 60, 6, &branch_params(false, 4));
        assert!(!on.foliage.quads.is_empty());
        assert!(off.foliage.quads.is_empty());
        // A terminal draw no branch, so the skeleton is the same; only the
        // leaf quads and their doubled terminals disappear.
        assert_eq!(on.segments.len(), off.segments.len());
    }

    #[test]
    fn the_palm_frond_leaves_are_long_thin_triangles() {
        // A  leaf is `2000/256 ≈ 7.8` times its rachis segment long
        // and one segment wide, which is what makes the palm a pinnate crown
        // rather than a stub.
        let tree = tree_3d(0, 8473, false, 35, 6, &branch_params(true, 4));
        let dist = |a: [f64; 3], b: [f64; 3]| {
            ((a[0] - b[0]).powi(2) + (a[1] - b[1]).powi(2) + (a[2] - b[2]).powi(2)).sqrt()
        };
        for (tri, _) in &tree.foliage.clusters {
            let mid = [
                (tri[0][0] + tri[2][0]) / 2.0,
                (tri[0][1] + tri[2][1]) / 2.0,
                (tri[0][2] + tri[2][2]) / 2.0,
            ];
            let width = dist(tri[0], tri[2]);
            let tip = dist(tri[1], mid);
            assert!(width > 0.0 && tip / width > 4.0, "{:?}", tri);
        }
    }

    #[test]
    fn meshes_are_triangle_lists_with_a_slot_per_vertex() {
        let mesh = tree_2d(&prologue(1, 25, 124), Plane::Xz);
        assert_eq!(mesh.indices.len() % 3, 0);
        assert_eq!(mesh.vertices.len(), mesh.slots.len() * 3);
        // The oak's crown is the foliage slot, its trunk the bark slot.
        assert!(mesh.slots.contains(&(TREE_SLOT as f32 + 1.0)));
        assert!(mesh.slots.contains(&(BARK_SLOT as f32 + 1.0)));
    }

    #[test]
    fn the_cactus_dispatch_test_wraps_like_is_arm_cactus() {
        // D4 §2 step 10 is a 32-bit wrapping ADD in the renderer. A plain add
        // panics on overflow in debug and wraps in release, where it can then
        // disagree with `variant_of`. `is_arm_cactus` is the shared test, so
        // edge values must neither panic nor differ from the wrapping result.
        for (r_a, r_b, r_c) in [
            (i32::MAX, 1, 0),
            (i32::MIN, -1, 0),
            (i32::MIN, i32::MIN, i32::MIN),
            (i32::MAX, i32::MAX, i32::MAX),
            (i32::MAX, i32::MAX, i32::MIN),
            (i32::MAX, -1, 1),
            (i32::MIN, 1, -1),
        ] {
            let wrapped = r_a.wrapping_add(r_b).wrapping_add(r_c);
            assert_eq!(
                crate::trees::is_arm_cactus(r_a, r_b, r_c),
                (wrapped & 0x15) == 0,
                "{r_a} + {r_b} + {r_c}"
            );
        }
        // `i32::MAX + 1` wraps to `i32::MIN`, whose low bits are clear.
        assert!(crate::trees::is_arm_cactus(i32::MAX, 1, 0));
    }

    /// An sp = 2 blade list built by the drawer `is_arm_cactus` names: the
    /// expected side of the dispatch check (`blades_2d` is the code under
    /// test, so it cannot compute its own expectation).
    fn expected_cactus_blades(r_a: i32, r_b: i32, r_c: i32) -> Vec<Blade> {
        let mut rng = Stream0::new(0);
        let mut out = Vec::new();
        if crate::trees::is_arm_cactus(r_a, r_b, r_c) {
            cactus2d(
                0,
                0,
                0,
                (25 * 0xA00) >> 3,
                86,
                4,
                r_a,
                r_b,
                r_c,
                &mut rng,
                Plane::Xz,
                &mut out,
            );
        } else {
            rosette2d(
                0,
                0,
                0,
                25 << 8,
                5,
                r_a,
                r_b,
                r_c,
                &mut rng,
                Plane::Xz,
                &mut out,
            );
        }
        out
    }

    #[test]
    fn blades_2d_dispatches_with_the_wrapping_cactus_test() {
        // sp = 2 picks the arm cactus or the rosette; the choice must be
        // `is_arm_cactus`'s wrapping test. The extreme triples that overflow
        // the sum but land on the arm drawer are safe end to end; the rosette's
        // own angle-noise adds (`h1 + h2 + h3 + i`) are a separate plain sum,
        // so the remaining triples stay clear of them.
        let mut triples = vec![
            (8473, -1234, 5678),
            (0, 0, 0),
            (i32::MAX, 1, 0),
            (i32::MIN, i32::MIN, i32::MIN),
            (999_999_999, -500_000_000, 500_000_000),
            (-999_999_999, 500_000_000, -500_000_000),
        ];
        // A few deterministic random sign combinations.
        let mut rng = Stream0::new(0x1234);
        for _ in 0..32 {
            triples.push((
                rng.step() * 5_000_000,
                rng.step() * 5_000_000,
                rng.step() * 5_000_000,
            ));
        }
        for (r_a, r_b, r_c) in triples {
            let prm = Prologue {
                sp: 2,
                s: 25,
                r_a,
                r_b,
                r_c,
                lod: 124,
                ang: 86,
            };
            let blades = blades_2d(&prm, Plane::Xz);
            assert!(!blades.is_empty(), "{r_a} {r_b} {r_c}");
            assert_eq!(
                blades,
                expected_cactus_blades(r_a, r_b, r_c),
                "{r_a} {r_b} {r_c}"
            );
        }
    }

    #[test]
    fn fdiv_floors_all_four_sign_combinations() {
        // Python: 7 // -2 == -4, -7 // -2 == 3, 7 // 2 == 3, -7 // 2 == -4.
        assert_eq!(fdiv(7, -2), -4);
        assert_eq!(fdiv(-7, -2), 3);
        assert_eq!(fdiv(7, 2), 3);
        assert_eq!(fdiv(-7, 2), -4);
        // Exact divisions are the plain quotient whatever the signs.
        assert_eq!(fdiv(8, -2), -4);
        assert_eq!(fdiv(-8, -2), 4);
        assert_eq!(fdiv(8, 2), 4);
        assert_eq!(fdiv(-8, 2), -4);
        // `div_euclid` would give -3 for `7 / -2`; make the regression explicit.
        assert_ne!(fdiv(7, -2), 7_i32.div_euclid(-2));
    }

    #[test]
    fn fdiv_matches_pythons_floor_division_sweep() {
        // Python's `//` is floor division; compare against `a // b` for the
        // same sweep:
        for a in -9..=9 {
            for b in (-3..=-1).chain(1..=3) {
                let python = (a as f32 / b as f32).floor() as i32;
                assert_eq!(fdiv(a, b), python, "{a} // {b}");
            }
        }
    }
}
