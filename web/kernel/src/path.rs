//! Path expansion: the camera path's control nodes → one point per frame.
//!
//! docs/architecture.md rules 3–10; the format is
//! the algorithm specification (it reproduces all 809 reference points in
//! the render fixtures). Every stored field is float32 and every
//! intermediate is computed in f64 and rounded once per store, exactly where
//! the algorithm specification calls `F32()` — that is what makes the numbers agree with the
//! application's own dump to its 4 decimals.
//!
//! Entry point: [`expand`]. The expansion is a pure function of the node list,
//! the settings block and (for ground paths) the elevation grid; it keeps no
//! state, so a port can re-expand on every edit instead of baking 9999 points
//! at edit time like the renderer.
//!
//! Spline type 2 (uniform Catmull-Rom, through the nodes) is a **port
//! extension**: the renderer only has the Bezier (0) and B-spline (everything
//! else, the default 1) cases, so a `.V4S` saved with 2 loads as a B-spline in
//! VistaScape.

use serde::{Deserialize, Serialize};

use crate::grid::Grid;

/// `F32()` in the algorithm specification: round a double to the stored float32.
fn f32c(v: f64) -> f32 {
    v as f32
}

// Constants, constant table. The ones the
// original loads as 4-byte floats (3000, 600, 6, 4, 50, 3, 180, 90, 270, 360)
// are all exact in float32, so double literals are identical here.
const K_DEG: f64 = 180.0 / std::f64::consts::PI; // the implementation f64
const C_2_8: f64 = 2.8; // the implementation f64
const C_3: f64 = 3.0; // the implementation f64
const C_6: f64 = 6.0; // the implementation f64
const C_M3: f64 = -3.0; // the implementation f64
const C_4: f64 = 4.0; // the implementation f64
const F_3000: f64 = 3000.0; // the implementation f32
const F_600: f64 = 600.0; // the implementation f32
const F_6: f64 = 6.0; // the implementation f32
const F_4: f64 = 4.0; // the implementation f32
const F_50: f64 = 50.0; // the implementation f32
const F_3: f64 = 3.0; // the implementation f32
const F_180: f64 = 180.0; // the implementation f32
const F_90: f64 = 90.0; // the implementation f32
const F_270: f64 = 270.0; // the implementation f32
const F_360: f64 = 360.0; // the implementation f32
const MIN_SPEED: f64 = 10.0; // the implementation f64, cm/frame floor in the spline
const MAX_POINTS: usize = 9999; // the implementation, the filter's hard cap
/// Bound on the smoothing pass count. The renderer runs `smooth`, `smooth/2`
/// and `2·smooth` passes with no cap, so a scene word near `i32::MAX`
/// overflows the `2·smooth` loop (debug) or hangs the worker (release). Every
/// filter has converged long before this, so the value is far outside the
/// application's range without changing any real path.
const MAX_SMOOTH: i32 = 1000;
const PI: f64 = std::f64::consts::PI; // the implementation f64, the avoid pass's cosine bump
const K_0_9: f64 = 0.9; // the implementation f64, the avoid pass's clearance fraction
/// 's stagnation limit: 25 iterations with an unchanged `ftol` of the
/// lowest height above ground.
const AVOID_ITERATIONS: i32 = 25;
/// 's initial "lowest height above ground" (float32 `32000.0`).
const AVOID_MIN: f32 = 32000.0;

/// One path control node (0x28 bytes at ; docs/formats/v4s.md §Path).
///
/// JSON uses camelCase (`targetX`, `targetState`, …); the snake_case spelling
/// is accepted as an alias for every multi-word field.
#[derive(Clone, Debug, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PathNode {
    /// World x, metres.
    pub x: f64,
    /// World y, metres.
    pub y: f64,
    /// Altitude, metres.
    pub z: f64,
    /// Target x — meaningless unless `target_state == 1`.
    #[serde(alias = "target_x")]
    pub target_x: f64,
    /// Target y.
    #[serde(alias = "target_y")]
    pub target_y: f64,
    /// Target altitude.
    #[serde(alias = "target_z")]
    pub target_z: f64,
    /// Per-node speed, **cm per frame** (initialised from the global speed).
    pub speed: f64,
    /// Target flag: 0 none, 1 set, 2 = un-set (the Unset tool keeps the xyz).
    #[serde(alias = "target_state")]
    pub target_state: i32,
    /// Signed frame count of a full 360° roll (+ = clockwise).
    pub roll: i32,
    /// No reader (0x24); kept so a document round-trips through `.V4S`.
    #[serde(alias = "roll_aux")]
    pub roll_aux: i32,
}

/// The path settings block (0x50 bytes, ; docs/architecture.md
/// rule 2). The defaults are the renderer's startup **Jet** preset.
///
/// JSON uses camelCase (`closedRuntime`, `pitchOn`, `pathType`, …); snake_case
/// aliases are accepted. `count`, `closed_runtime`, `node_height` and `zoom`
/// have no reader on the evaluation path: `avoid` only gates the air "avoid
/// terrain" pass, and `node_height`/`zoom` are display-only.
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PathSettings {
    /// Node count (+0x00). Informational: the node slice is the authority.
    pub count: usize,
    /// "Avoid terrain" for air paths (+0x04), no UI control.
    pub avoid: i32,
    /// Runtime copy of `closed` (+0x08), refreshed by every regeneration.
    #[serde(alias = "closed_runtime")]
    pub closed_runtime: i32,
    /// Spline type (+0x10): 0 = Bezier, 1 = B-spline (default), 2 = Catmull-Rom.
    ///
    /// **2 is a port extension** (docs/architecture.md §5): the renderer
    /// reads any non-zero value as the B-spline, so a `.V4S` saved with 2 loads
    /// as a B-spline in VistaScape, and a VistaScape document never contains it.
    pub spline: i32,
    /// Closed loop (+0x14).
    pub closed: i32,
    /// Vehicle (+0x20): 2 = air (default), 3 = ground.
    #[serde(rename = "type", alias = "path_type")]
    pub path_type: i32,
    /// Pitch on (+0x28).
    #[serde(alias = "pitch_on")]
    pub pitch_on: i32,
    /// Global speed, cm per frame (+0x30); the Bezier path reads only this.
    pub speed: f64,
    /// Bank coefficient (+0x34).
    pub bank: f64,
    /// Node height for air paths (+0x38), no evaluation reader.
    #[serde(alias = "node_height")]
    pub node_height: f64,
    /// Smoothness (+0x40): 1× headings/banks, ½× altitudes/pitches, 2× banks.
    pub smooth: i32,
    /// Extra pitch, degrees (+0x44).
    #[serde(alias = "extra_pitch")]
    pub extra_pitch: f64,
    /// Clearance, metres (+0x48): ground height and the air terrain check.
    pub clearance: f64,
    /// Display zoom (+0x4c).
    pub zoom: f64,
}

impl Default for PathSettings {
    fn default() -> Self {
        Self {
            count: 0,
            avoid: 0,
            closed_runtime: 0,
            spline: 1,
            closed: 0,
            path_type: 2,
            pitch_on: 1,
            speed: 3000.0,
            bank: 10.0,
            node_height: 100.0,
            smooth: 20,
            extra_pitch: 0.0,
            clearance: 30.0,
            zoom: 1.0,
        }
    }
}

/// One expanded point (0x30 bytes at ): one per animation frame.
#[derive(Clone, Copy, Debug, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PathPoint {
    /// Camera world x, metres.
    pub x: f32,
    /// Camera world y, metres.
    pub y: f32,
    /// Camera altitude, metres.
    pub z: f32,
    /// Bank, degrees.
    pub bank: f32,
    /// Heading, degrees `[0, 360)`.
    pub heading: f32,
    /// Pitch, degrees (smoothed) or the extra pitch when pitch is off.
    pub pitch: f32,
    /// Look-at target x (only meaningful when [`Self::has_target`]).
    #[serde(alias = "target_x")]
    pub target_x: f32,
    /// Look-at target y.
    #[serde(alias = "target_y")]
    pub target_y: f32,
    /// Look-at target z.
    #[serde(alias = "target_z")]
    pub target_z: f32,
    /// Whether this frame looks at a target rather than along the flight path.
    #[serde(alias = "has_target")]
    pub has_target: bool,
    /// The index of the node that **starts** the segment (the segment's n1).
    pub segment: i32,
}

/// The working point: the stored fields plus the target flag and segment tag.
#[derive(Clone, Copy, Debug, Default)]
struct Work {
    x: f32,
    y: f32,
    z: f32,
    bank: f32,
    heading: f32,
    pitch: f32,
    tx: f32,
    ty: f32,
    tz: f32,
    has: i32,
    seg: i32,
}

/// : degrees of `atan2(y, x)` in `[0, 360)`, float32 at every store.
///
/// The special case at `x == 0` is the renderer's, including `(0, 0) → 90`.
pub fn ang(x: f64, y: f64) -> f64 {
    if x == 0.0 {
        return f32c(if y < 0.0 { F_270 } else { F_90 }) as f64;
    }
    let f = f32c(y / x) as f64;
    let mut a;
    if x <= 0.0 {
        a = if y <= 0.0 {
            f32c(f.atan() * K_DEG) as f64
        } else {
            f32c(-(-f).atan() * K_DEG) as f64
        };
        a = f32c(F_180 + a) as f64;
    } else {
        a = if y <= 0.0 {
            f32c(-(-f).atan() * K_DEG) as f64
        } else {
            f32c(f.atan() * K_DEG) as f64
        };
    }
    if a < 0.0 {
        a = f32c(a + F_360) as f64;
    }
    a
}

/// : normalise, with the squared length rounded to float32 first.
pub fn norm2(v: [f64; 3]) -> [f64; 3] {
    let s = f32c(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]) as f64;
    let n = if s > 0.0 { f32c(s.sqrt()) as f64 } else { 1.0 };
    [
        f32c(v[0] / n) as f64,
        f32c(v[1] / n) as f64,
        f32c(v[2] / n) as f64,
    ]
}

/// : the ground height at `(x, y)` — the **max of the 5-cell cross**
/// (centre, N, S, W, E) of the raw int16 grid, at the cell
/// `(ftol(x / cell_x), ftol(y / cell_y))` with `ftol` truncating toward zero.
///
/// Out-of-range cells answer 0 (the specification's fallback). The grid is the
/// kernel's `(h+2) × (w+2)` buffer and the bounds are `0 ..= width()`,
/// `0 ..= height()`.
pub fn terrain_at(grid: &Grid, cell_x: f64, cell_y: f64, x: f64, y: f64) -> i32 {
    let i = (x / cell_x) as i64;
    let j = (y / cell_y) as i64;
    let w = grid.width() as i64;
    let h = grid.height() as i64;
    if i < 0 || j < 0 || i > w || j > h {
        return 0;
    }
    let (col, row) = (i as usize, j as usize);
    let mut v = i32::from(grid.get(row, col));
    for (r, c) in [(j - 1, i), (j + 1, i), (j, i - 1), (j, i + 1)] {
        if (0..=h).contains(&r) && (0..=w).contains(&c) {
            v = v.max(i32::from(grid.get(r as usize, c as usize)));
        }
    }
    v
}

fn dist3(a: [f64; 3], b: [f64; 3]) -> f64 {
    let dx = a[0] - b[0];
    let dy = a[1] - b[1];
    let dz = a[2] - b[2];
    (dx * dx + dy * dy + dz * dz).sqrt()
}

/// Uniform Catmull-Rom sample of the segment n1→n2 at `t`, in x, y and z:
///
/// ```text
/// P(t) = 0.5·(2n1 + (−n0+n2)·t + (2n0−5n1+4n2−n3)·t² + (−n0+3n1−3n2+n3)·t³)
/// ```
///
/// `P(0) = n1` and `P(1) = n2` exactly, so the curve passes through the nodes
/// (the reason VistaScape adds this mode). Intermediate arithmetic is f64 and
/// each stored component is rounded to float32 once, like the rest of the file.
/// This is a **port extension** — see [`Builder::catmull_rom`].
fn catmull_rom_point(n: &[[f64; 3]; 4], t: f64) -> [f64; 3] {
    let mut v = [0.0; 3];
    for (k, value) in v.iter_mut().enumerate() {
        let (a0, a1, a2, a3) = (n[0][k], n[1][k], n[2][k], n[3][k]);
        *value = f32c(
            0.5 * (a1 * 2.0
                + (a2 - a0) * t
                + (a0 * 2.0 - a1 * 5.0 + a2 * 4.0 - a3) * t * t
                + (a1 * 3.0 - a0 - a2 * 3.0 + a3) * t * t * t),
        ) as f64;
    }
    v
}

/// The min-distance frame filter state.
#[derive(Default)]
struct Builder {
    p: Vec<Work>,
}

impl Builder {
    /// The float32 `t += dt` step of the sampling loops, or `None` when the
    /// loop must stop early: the filter is full (every later sample would be
    /// dropped, so stopping changes no output), or `dt` is below one float32
    /// ulp of `t` and the sum rounds back to `t`. The renderer spins forever
    /// in that case (speed 1 cm/frame on a Bezier segment over ~16.8 km); the
    /// port stops instead. Any `dt` that advances `t` keeps the renderer's
    /// exact sample sequence.
    fn advance(&self, t: f64, dt: f64) -> Option<f64> {
        if self.p.len() >= MAX_POINTS {
            return None;
        }
        let next = f32c(t + dt) as f64;
        (next > t).then_some(next)
    }

    /// : the first point is always kept; afterwards a sample is kept
    /// only when it is `>= min_dist` from the last kept point. At 9999 points
    /// the filter silently stops storing (the renderer's hard cap).
    fn store(&mut self, x: f64, y: f64, z: f64, min_dist: f64) {
        let (x, y, z) = (f32c(x), f32c(y), f32c(z));
        if let Some(q) = self.p.last() {
            if self.p.len() >= MAX_POINTS {
                return;
            }
            let dx = f64::from(x) - f64::from(q.x);
            let dy = f64::from(y) - f64::from(q.y);
            let dz = f64::from(z) - f64::from(q.z);
            let d = (dx * dx + dy * dy + dz * dz).sqrt();
            let keep = min_dist <= d; // false for NaN, like the renderer's test
            if !keep {
                return;
            }
        }
        self.p.push(Work {
            x,
            y,
            z,
            ..Work::default()
        });
    }

    /// The B-spline's sampling density and the min-distance filter (rule 4),
    /// shared with VistaScape's Catmull-Rom mode so the two produce comparable
    /// frame counts for the same nodes:
    ///
    /// ```text
    /// Lest = |n1−n0|/3 + |n2−n1| + |n3−n2|/3              # 3D, f32 rounded
    /// spd  = max(speed, 10)                               # cm/frame, per node
    /// N    = Lest · 600 / min(spd1, spd2)                 # samples per segment
    /// dt   = 1/N;  t += dt while t <= 1                   # float32 accumulation
    /// minDist(t) = ((spd2 − spd1)·t + spd1) / 100         # metres, per sample
    /// ```
    ///
    /// `curve(t)` evaluates one sample of the segment; every stored field is
    /// float32 (the curve rounds at its stores, the filter rounds again).
    fn sample_density(
        &mut self,
        n: [[f64; 3]; 4],
        speeds: [f64; 2],
        curve: impl Fn(f64) -> [f64; 3],
    ) {
        let d3 = dist3(n[1], n[0]);
        let d4 = dist3(n[2], n[1]);
        let d5 = dist3(n[3], n[2]);
        let length = f32c(d5 / C_3 + (f32c(d4) as f64 + f32c(d3 / C_3) as f64)) as f64;
        let s1 = speeds[0].max(MIN_SPEED);
        let s2 = speeds[1].max(MIN_SPEED);
        let count = f32c(length * F_600 / s1.min(s2)) as f64;
        let dt = f32c(1.0 / count) as f64;
        let mut t = 0.0;
        while t <= 1.0 {
            let v = curve(t);
            let min_dist = f32c(((s2 - s1) * t + s1) / 100.0) as f64;
            self.store(v[0], v[1], v[2], min_dist);
            match self.advance(t, dt) {
                Some(next) => t = next,
                None => break,
            }
        }
    }

    ///  → : uniform cubic B-spline, `t` in `[0, 1]`.
    ///
    /// `n` is nodes n0..n3; `speeds` their per-node speeds in cm/frame (the
    /// spline uses n1's and n2's, with the 10 cm/frame floor).
    fn bspline(&mut self, n: [[f64; 3]; 4], speeds: [f64; 2]) {
        self.sample_density(n, speeds, |t| {
            let mut v = [0.0; 3];
            for (k, value) in v.iter_mut().enumerate() {
                let (a0, a1, a2, a3) = (n[0][k], n[1][k], n[2][k], n[3][k]);
                *value = f32c(
                    (t * (a2 * C_3 + a0 * C_M3)
                        + t * t * (a2 * C_3 + (a0 * C_3 - a1 * C_6))
                        + t * t * t * ((a1 * C_3 - a0) - a2 * C_3 + a3)
                        + a1 * C_4
                        + a0
                        + a2)
                        / F_6,
                ) as f64;
            }
            v
        });
    }

    /// Uniform Catmull-Rom through n1..n2 — a **port extension**, not the
    /// expected behaviour.
    ///
    /// The renderer's spline dispatcher ( →  / )
    /// has only the Bezier (0) and B-spline (everything else) cases; spline
    /// type 2 is new here so a path can pass through the nodes the user placed
    /// (docs/architecture.md Improvements). It reuses the B-spline's
    /// sampling density and filter (rule 4), so the frame counts of the two
    /// modes are comparable for the same nodes and speeds.
    fn catmull_rom(&mut self, n: [[f64; 3]; 4], speeds: [f64; 2]) {
        self.sample_density(n, speeds, |t| catmull_rom_point(&n, t));
    }

    ///  → : cubic Bezier through n1..n2, global speed.
    fn bezier(&mut self, n: [[f64; 3]; 4], speed: f64) {
        let length = f32c(dist3(n[2], n[1])) as f64;
        let mut a = [0.0; 3];
        for k in 0..3 {
            a[k] = f32c(n[2][k] - n[0][k]) as f64;
        }
        let la = f32c((a[0] * a[0] + a[1] * a[1] + a[2] * a[2]).sqrt()) as f64;
        let mut c1 = [0.0; 3];
        for k in 0..3 {
            c1[k] = f32c((a[k] * length) / la / C_2_8 + n[1][k]) as f64;
        }
        let mut b = [0.0; 3];
        for k in 0..3 {
            b[k] = f32c(n[3][k] - n[1][k]) as f64;
        }
        let lb = f32c((b[0] * b[0] + b[1] * b[1] + b[2] * b[2]).sqrt()) as f64;
        let mut c2 = [0.0; 3];
        for k in 0..3 {
            c2[k] = f32c(n[2][k] - (b[k] * length) / lb / C_2_8) as f64;
        }
        let count = f32c((length / F_3) * F_3000 / speed) as f64;
        let min_dist = f32c(speed / 100.0) as f64;
        let mut dt = f32c(1.0 / count) as f64;
        if dt <= 0.0 {
            dt = 0.001;
        }
        let mut ca = [0.0; 3];
        let mut cb = [0.0; 3];
        let mut cc = [0.0; 3];
        for k in 0..3 {
            ca[k] = f32c((c1[k] - n[1][k]) * C_3) as f64;
            cb[k] = f32c((c2[k] - c1[k]) * C_3 - ca[k]) as f64;
            cc[k] = f32c(n[2][k] - n[1][k]) as f64 - ca[k] - cb[k];
        }
        self.store(n[1][0], n[1][1], n[1][2], min_dist);
        let mut t = dt;
        while t <= 1.0 {
            let mut v = [0.0; 3];
            for (k, value) in v.iter_mut().enumerate() {
                *value = f32c(((cc[k] * t + cb[k]) * t + ca[k]) * t + n[1][k]) as f64;
            }
            self.store(v[0], v[1], v[2], min_dist);
            match self.advance(t, dt) {
                Some(next) => t = next,
                None => break,
            }
        }
    }
}

/// Shift a neighbour by ±360 so it is within 180 of the centre.
fn unwrap(v: f64, t: f64) -> f64 {
    if t >= F_180 {
        if t > F_180 && v < t - F_180 {
            return v + F_360;
        }
    } else if t + F_180 < v {
        return v - F_360;
    }
    v
}

///  / : a 3-point mean over a scratch copy (symmetric).
/// Readings outside `[start, end)` keep their input value.
fn smooth3(
    values: &[f64],
    closed: bool,
    div: f64,
    weights: (f64, f64, f64),
    wrap: bool,
) -> Vec<f64> {
    let m = values.len();
    let mut out = values.to_vec();
    if m < 2 {
        return out;
    }
    let (start, end) = if closed { (0, m) } else { (1, m - 1) };
    for i in start..end {
        let (c, t, n) = if i == 0 {
            (values[m - 1], values[0], values[1])
        } else if i == m - 1 {
            (values[i - 1], values[i], values[0])
        } else {
            (values[i - 1], values[i], values[i + 1])
        };
        let (c, n) = if wrap {
            (unwrap(c, t), unwrap(n, t))
        } else {
            (c, n)
        };
        let mut r = (c * weights.0 + t * weights.1 + n * weights.2) / div;
        if wrap {
            if r > F_360 {
                r -= F_360;
            } else if r < 0.0 {
                r += F_360;
            }
        }
        out[i] = f32c(r) as f64;
    }
    out
}

/// : the bank smoothing writes back into the array as it goes
/// (asymmetric — each pass uses the already-updated left neighbour).
fn smooth3_inplace(pts: &mut [Work], closed: bool) {
    let m = pts.len();
    if m < 2 {
        return;
    }
    let (start, end) = if closed { (0, m) } else { (1, m - 1) };
    for i in start..end {
        let t = f64::from(pts[i].bank);
        let (c, n) = if i == 0 {
            (f64::from(pts[m - 1].bank), f64::from(pts[1].bank))
        } else if i == m - 1 {
            (f64::from(pts[i - 1].bank), f64::from(pts[0].bank))
        } else {
            (f64::from(pts[i - 1].bank), f64::from(pts[i + 1].bank))
        };
        let mut r = (unwrap(c, t) + t + unwrap(n, t)) / C_3;
        if r > F_360 {
            r -= F_360;
        } else if r < 0.0 {
            r += F_360;
        }
        pts[i].bank = f32c(r);
    }
}

/// : `heading = ang(direction) − 90` in `[0, 360)`; the last open
/// point extrapolates `2·h[m−2] − h[m−3]`.
fn headings(pts: &mut [Work], closed: bool) {
    let m = pts.len();
    if m == 0 {
        return;
    }
    if m == 1 {
        pts[0].heading = 0.0;
        return;
    }
    for i in 0..m {
        let q = pts[i];
        let (dx, dy) = if q.has == 1 {
            (
                f64::from(q.tx) - f64::from(q.x),
                f64::from(q.ty) - f64::from(q.y),
            )
        } else if i < m - 1 {
            (
                f64::from(pts[i + 1].x) - f64::from(q.x),
                f64::from(pts[i + 1].y) - f64::from(q.y),
            )
        } else if !closed {
            (
                f64::from(q.x) - f64::from(pts[i - 1].x),
                f64::from(q.y) - f64::from(pts[i - 1].y),
            )
        } else {
            (
                f64::from(pts[0].x) - f64::from(q.x),
                f64::from(pts[0].y) - f64::from(q.y),
            )
        };
        let mut h = f32c(ang(dx, dy) - F_90) as f64;
        if i == m - 1 && !closed {
            let prev = f64::from(pts[i - 1].heading);
            // The specification indexes `i - 2`, which wraps for m == 2 to m - 1
            // (the point being written, still 0 at this stage).
            let far = if i >= 2 { i - 2 } else { m + i - 2 };
            let far = f64::from(pts[far].heading);
            h = f32c(f32c(prev - far) as f64 + prev) as f64;
        }
        if h < 0.0 {
            h = f32c(h + F_360) as f64;
        }
        pts[i].heading = h as f32;
    }
}

/// : `bank = −cross(normalised v1, normalised v2).z · coef · 1500 / |v2|`,
/// clamped to ±90; the endpoints copy their neighbour.
fn banks(pts: &mut [Work], coef: f64) {
    let m = pts.len();
    for i in 1..m.saturating_sub(1) {
        let v1 = [
            f64::from(pts[i - 1].x) - f64::from(pts[i].x),
            f64::from(pts[i - 1].y) - f64::from(pts[i].y),
            0.0,
        ];
        let v2 = [
            f64::from(pts[i].x) - f64::from(pts[i + 1].x),
            f64::from(pts[i].y) - f64::from(pts[i + 1].y),
            f64::from(pts[i].z) - f64::from(pts[i + 1].z),
        ];
        let d = (v2[0] * v2[0] + v2[1] * v2[1] + v2[2] * v2[2]).sqrt();
        let u1 = norm2(v1);
        let u2 = norm2([v2[0], v2[1], 0.0]);
        let cz = u1[0] * u2[1] - u1[1] * u2[0];
        // d == 0 needs two coincident frames, which only a non-positive
        // minDist allows; the renderer divides by zero there, we keep a bank.
        let b = if d > 0.0 {
            -cz * coef * 1500.0 / d
        } else {
            0.0
        };
        pts[i].bank = f32c(b.clamp(-90.0, 90.0));
    }
    if m >= 2 {
        pts[0].bank = pts[1].bank;
        pts[m - 1].bank = pts[m - 2].bank;
    }
}

/// : the first frame whose segment tag is `node`.
fn first_frame(pts: &[Work], node: i32) -> usize {
    pts.iter().position(|q| q.seg == node).unwrap_or(pts.len())
}

/// : ramp the bank by `(k+1)·360/count` over the node's frames,
/// wrapping past the end when closed.
fn roll(pts: &mut [Work], start: usize, count: usize, clockwise: bool, closed: bool) {
    let m = pts.len();
    let mut i = start;
    while i < m && i - start < count {
        roll_one(pts, i, i - start, count, clockwise);
        i += 1;
    }
    if closed && i >= m && i - start < count {
        while i - m < m && i - start < count {
            roll_one(pts, i - m, i - start, count, clockwise);
            i += 1;
        }
    }
}

fn roll_one(pts: &mut [Work], idx: usize, k: usize, count: usize, clockwise: bool) {
    let step = (k + 1) as f64 * F_360 / count as f64;
    if clockwise {
        let mut b = f32c(f64::from(pts[idx].bank) + step) as f64;
        if b > F_180 {
            b = f32c(b - F_360) as f64;
        }
        pts[idx].bank = b as f32;
    } else {
        let mut b = f32c(f64::from(pts[idx].bank) - step) as f64;
        if b < -F_180 {
            b = f32c(b + F_360) as f64;
        }
        pts[idx].bank = b as f32;
    }
}

/// : `pitch = ang(horizontal length, dz) + extra pitch`, `[0, 360)`.
/// (The direction is the target, else the next point; the last point looks
/// back — closed or not. The specification's `closed` argument is unread.)
fn pitches(pts: &mut [Work], extra: f64) {
    let m = pts.len();
    for i in 0..m {
        let q = pts[i];
        let d = if q.has == 1 {
            [
                f64::from(q.tx) - f64::from(q.x),
                f64::from(q.ty) - f64::from(q.y),
                f64::from(q.tz) - f64::from(q.z),
            ]
        } else if i < m - 1 {
            [
                f64::from(pts[i + 1].x) - f64::from(q.x),
                f64::from(pts[i + 1].y) - f64::from(q.y),
                f64::from(pts[i + 1].z) - f64::from(q.z),
            ]
        } else if i == 0 {
            // A single point (coincident nodes collapse the path to one
            // sample) has no neighbour to look back at: level, like the
            // `m == 1` heading.
            [1.0, 0.0, 0.0]
        } else {
            [
                f64::from(q.x) - f64::from(pts[i - 1].x),
                f64::from(q.y) - f64::from(pts[i - 1].y),
                f64::from(q.z) - f64::from(pts[i - 1].z),
            ]
        };
        let hlen = (d[0] * d[0] + d[1] * d[1]).sqrt();
        let mut p = f32c(ang(hlen, d[2]) + extra) as f64;
        if p > F_360 {
            p = f32c(p - F_360) as f64;
        } else if p < 0.0 {
            p = f32c(p + F_360) as f64;
        }
        pts[i].pitch = p as f32;
    }
}

/// : wrap each pitch into `[−90, 90]`, then the symmetric
/// `(prev + 2·cur + next)/4` pass from a scratch copy.
fn pitch_smooth(pts: &mut [Work], closed: bool) {
    let m = pts.len();
    for q in pts.iter_mut() {
        if q.pitch > F_90 as f32 {
            q.pitch = f32c(f64::from(q.pitch) - F_360);
        }
        if q.pitch < -F_90 as f32 {
            q.pitch = f32c(f64::from(q.pitch) + F_360);
        }
    }
    let src: Vec<f64> = pts.iter().map(|q| f64::from(q.pitch)).collect();
    let mut out = src.clone();
    if m >= 2 {
        let (start, end) = if closed { (0, m) } else { (1, m - 1) };
        for i in start..end {
            let (c, t, n) = if i == 0 {
                (src[m - 1], src[0], src[1])
            } else if i == m - 1 {
                (src[i - 1], src[i], src[0])
            } else {
                (src[i - 1], src[i], src[i + 1])
            };
            out[i] = f32c((c + t + t + n) / F_4) as f64;
        }
    }
    for (q, v) in pts.iter_mut().zip(out) {
        q.pitch = v as f32;
    }
}

/// 's target block for one segment: blend `Ta → Tb`, or the
/// 50-frame look-ahead → `Tb`, over the segment's frames.
fn targets(pts: &mut [Work], nodes: &[PathNode], i5: usize, i6: usize, start: usize) {
    if pts.is_empty() || start >= pts.len() {
        return;
    }
    let last = pts.len() - 1;
    let den = last as i64 - start as i64;
    let a = &nodes[i5];
    let b = &nodes[i6];
    let ta = [a.target_x, a.target_y, a.target_z];
    let mut tb = [b.target_x, b.target_y, b.target_z];
    if b.target_state != 1 {
        tb = ta;
    }
    if a.target_state == 1 {
        for f in start..pts.len() {
            let end = if b.target_state == 2 {
                lookahead(pts, f)
            } else {
                tb
            };
            blend(
                &mut pts[f],
                ta,
                end,
                (last - f) as f64,
                (f - start) as f64,
                den as f64,
            );
        }
    } else if b.target_state == 1 {
        for f in start..pts.len() {
            let ahead = lookahead(pts, f);
            blend(
                &mut pts[f],
                ahead,
                tb,
                (last - f) as f64,
                (f - start) as f64,
                den as f64,
            );
        }
    } else {
        for q in &mut pts[start..] {
            q.has = 0;
        }
    }
}

/// `pos(f) + (pos(f+1) − pos(f)) · 50`, f32 rounded per store.
fn lookahead(pts: &[Work], f: usize) -> [f64; 3] {
    let q = &pts[f];
    if f + 1 >= pts.len() {
        return [q.x.into(), q.y.into(), q.z.into()];
    }
    let n = &pts[f + 1];
    let axis = |a: f32, b: f32| {
        f32c(f32c((f64::from(b) - f64::from(a)) * F_50) as f64 + f64::from(a)) as f64
    };
    [axis(q.x, n.x), axis(q.y, n.y), axis(q.z, n.z)]
}

/// The blend weights are `(last − f)` and `(f − first)` over `last − first`.
fn blend(q: &mut Work, a: [f64; 3], b: [f64; 3], wa: f64, wb: f64, den: f64) {
    // A one-frame segment makes den 0: the renderer divides by zero there; the
    // limit of the blend at its last frame is the end value.
    let w = |k: usize| {
        if den > 0.0 {
            f32c((wa * a[k] + wb * b[k]) / den)
        } else {
            f32c(b[k])
        }
    };
    let (tx, ty, tz) = (w(0), w(1), w(2));
    q.tx = tx;
    q.ty = ty;
    q.tz = tz;
    q.has = 1;
}

/// : lift `center` and a window of `±min(m, smoothness)` points by a
/// raised cosine of amplitude `target − z[center]`.
///
/// The window is `k = −(w−1) … (w−1)` with `w = max(1, min(m, smoothness))`;
/// indices are wrapped **once** (not modulo) when the path is closed and
/// dropped when the path is open. The stored amplitude is
/// `(target − z[center])/2 · (cos(k·π/w) + 1)`, so the centre lands exactly on
/// `target` while its neighbours are lifted by the taper — that taper is why
/// the caller has to re-measure and repeat (the window's edges barely move).
fn bump(pts: &mut [Work], center: usize, target: f64, smooth: i32, closed: bool) {
    let m = pts.len() as isize;
    let window = if smooth > 0 {
        (m as usize).min(smooth as usize)
    } else {
        0
    }
    .max(1) as isize;
    // `fsubrl` + `fdivl 2.0` in double, then `fstps`: the amplitude is f32.
    let dz = f32c((target - f64::from(pts[center].z)) / 2.0) as f64;
    for k in 1 - window..window {
        let mut j = center as isize + k;
        if closed {
            if j < 0 {
                j += m;
            } else if j >= m {
                j -= m;
            }
        }
        if j < 0 || j >= m {
            continue;
        }
        let angle = (k as f64 * PI) / window as f64;
        let j = j as usize;
        pts[j].z = f32c((angle.cos() + 1.0) * dz + f64::from(pts[j].z));
    }
}

/// : the air "avoid terrain" pass.
///
/// Repeatedly finds the point with the smallest height above ground (the same
///  sampler the ground path uses, at the same cell size) and, while
/// that height is `< 0.9·clearance`, lifts a cosine window around it by
/// `bump`, whose centre lands exactly on `terrain + clearance`. The renderer
/// re-measures because the window tapers: a point at the window's edge moves
/// only a fraction, so the next iteration works on it. The loop stops when the
/// lowest height reaches `0.9·clearance` or after [`AVOID_ITERATIONS`]
/// iterations that did not change `ftol` of it.
///
/// The clearance is the settings block's integer dword, which the
/// original converts to float at the call (a float32 cast); the limit is
/// computed from that value. This is the pass the renderer calls with
/// `clearance` only when `avoid` (+0x04) is set; with the flag clear it calls
/// `the implementation(-10000)` purely to report the maximum height for the display,
/// which never lifts anything — [`expand`] skips the call in that case, so the
/// only observable difference is the headroom.
fn avoid_terrain(
    pts: &mut [Work],
    grid: Option<&Grid>,
    cell_x: f64,
    cell_y: f64,
    clearance: f64,
    smooth: i32,
    closed: bool,
) {
    if pts.is_empty() {
        return;
    }
    let clearance = f32c(clearance) as f64;
    let limit = clearance * K_0_9;
    let mut previous: i32 = 0; // the implementation's `the local`, initialised to 0
    let mut stagnant = AVOID_ITERATIONS;
    loop {
        let mut lowest = AVOID_MIN;
        let mut index = 0;
        for (i, q) in pts.iter().enumerate() {
            let ground = grid.map_or(0, |g| {
                terrain_at(g, cell_x, cell_y, f64::from(q.x), f64::from(q.y))
            });
            let height = q.z - ground as f32;
            if height < lowest {
                lowest = height;
                index = i;
            }
        }
        if f64::from(lowest) < limit {
            // `z[center] − lowest + clearance` = terrain + clearance.
            let target = f64::from(pts[index].z) - f64::from(lowest) + clearance;
            bump(pts, index, target, smooth, closed);
        }
        let truncated = lowest as i32;
        if truncated == previous {
            stagnant -= 1;
        } else {
            stagnant = AVOID_ITERATIONS;
        }
        previous = truncated;
        if !(f64::from(lowest) < limit && stagnant > 0) {
            break;
        }
    }
}

/// Expand a path into one point per frame (docs/architecture.md rules
/// 3–10;  + ).
///
/// `grid` is the elevations buffer the ground path samples (rule 6) and the air
/// "avoid terrain" pass measures against when `settings.avoid` is set.
/// `cell_x`/`cell_y` are the cell spacing in metres. A ground path without a
/// grid treats the terrain as 0 (the app always passes one).
///
/// Fewer than 4 nodes → no points. An open path of n nodes has n−3 segments
/// (segment *i* runs from node i+1 to node i+2); a closed path has n.
pub fn expand(
    nodes: &[PathNode],
    settings: &PathSettings,
    grid: Option<&Grid>,
    cell_x: f64,
    cell_y: f64,
) -> Vec<PathPoint> {
    let n = nodes.len();
    if n < 4 {
        return Vec::new();
    }
    let closed = settings.closed != 0;
    // A document or script word is unbounded; the filters read it below.
    let smooth = settings.smooth.clamp(0, MAX_SMOOTH);
    let mut path = Builder::default();
    let mut start = 0;
    let segments = if closed { n } else { n - 3 };
    for i in 0..segments {
        let (i4, i5, i6, i7) = (i % n, (i + 1) % n, (i + 2) % n, (i + 3) % n);
        let pos = |k: usize| [nodes[k].x, nodes[k].y, nodes[k].z];
        // Spline 2 is VistaScape's Catmull-Rom extension (non-classic): the
        // original treats any non-zero value as the B-spline, so this branch is
        // unreachable in the application and only exists in the web port. It
        // uses the same segment topology as the B-spline.
        if settings.spline == 0 {
            path.bezier([pos(i4), pos(i5), pos(i6), pos(i7)], settings.speed);
        } else if settings.spline == 2 {
            path.catmull_rom(
                [pos(i4), pos(i5), pos(i6), pos(i7)],
                [nodes[i5].speed, nodes[i6].speed],
            );
        } else {
            // Rule 4: the per-node speeds enter as n1/n2 (the drawn span),
            // not as the outer control points.
            path.bspline(
                [pos(i4), pos(i5), pos(i6), pos(i7)],
                [nodes[i5].speed, nodes[i6].speed],
            );
        }
        for q in &mut path.p[start..] {
            q.seg = i5 as i32;
        }
        targets(&mut path.p, nodes, i5, i6, start);
        start = path.p.len();
    }

    let pts = &mut path.p;
    if settings.path_type == 3 {
        for q in pts.iter_mut() {
            let ground = grid.map_or(0, |g| {
                terrain_at(g, cell_x, cell_y, f64::from(q.x), f64::from(q.y))
            });
            q.z = f32c(f64::from(ground) + settings.clearance);
        }
    }
    for _ in 0..(smooth / 2).max(0) {
        let z: Vec<f64> = pts.iter().map(|q| f64::from(q.z)).collect();
        let smoothed = smooth3(&z, closed, F_4, (1.0, 2.0, 1.0), false);
        for (q, v) in pts.iter_mut().zip(smoothed) {
            q.z = v as f32;
        }
    }
    // Air paths only, and only with the hand-editable "avoid terrain" flag
    //: the pass runs after the altitude smoothing.
    if settings.path_type != 3 && settings.avoid != 0 {
        avoid_terrain(
            pts,
            grid,
            cell_x,
            cell_y,
            settings.clearance,
            smooth,
            closed,
        );
    }
    headings(pts, closed);
    for _ in 0..smooth {
        let h: Vec<f64> = pts.iter().map(|q| f64::from(q.heading)).collect();
        let smoothed = smooth3(&h, closed, C_3, (1.0, 1.0, 1.0), true);
        for (q, v) in pts.iter_mut().zip(smoothed) {
            q.heading = v as f32;
        }
    }
    banks(pts, settings.bank);
    for (i, node) in nodes.iter().enumerate() {
        if node.roll != 0 {
            let count = node.roll.unsigned_abs() as usize;
            let start = first_frame(pts, i as i32);
            roll(pts, start, count, node.roll > 0, closed);
        }
    }
    for _ in 0..(smooth * 2).max(0) {
        smooth3_inplace(pts, closed);
    }
    if settings.pitch_on != 0 {
        pitches(pts, settings.extra_pitch);
        for _ in 0..(smooth / 2).max(0) {
            pitch_smooth(pts, closed);
        }
    } else {
        let extra = f32c(settings.extra_pitch);
        for q in pts.iter_mut() {
            q.pitch = extra;
        }
    }

    pts.iter()
        .map(|q| PathPoint {
            x: q.x,
            y: q.y,
            z: q.z,
            bank: q.bank,
            heading: q.heading,
            pitch: q.pitch,
            target_x: q.tx,
            target_y: q.ty,
            target_z: q.tz,
            has_target: q.has == 1,
            segment: q.seg,
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ang_is_the_originals_atan2_in_degrees() {
        assert_eq!(ang(0.0, 0.0), 90.0);
        assert_eq!(ang(0.0, 5.0), 90.0);
        assert_eq!(ang(0.0, -5.0), 270.0);
        assert_eq!(ang(1.0, 0.0), 0.0);
        assert_eq!(ang(-1.0, 0.0), 180.0);
        // ±90, then the negative-angle fix-up to [0, 360).
        assert!((ang(1.0, 1.0) - 45.0).abs() < 1e-5);
        assert!((ang(-1.0, 1.0) - 135.0).abs() < 1e-5);
        assert!((ang(1.0, -1.0) - 315.0).abs() < 1e-5);
        assert!((ang(-1.0, -1.0) - 225.0).abs() < 1e-5);
    }

    #[test]
    fn norm2_normalises_with_an_f32_squared_length() {
        let u = norm2([3.0, 4.0, 0.0]);
        assert!((u[0] - 0.6).abs() < 1e-6);
        assert!((u[1] - 0.8).abs() < 1e-6);
        assert_eq!(u[2], 0.0);
        // The degenerate case divides by the hard-coded 1, not by zero.
        assert_eq!(norm2([0.0, 0.0, 0.0]), [0.0, 0.0, 0.0]);
        let v = norm2([1.0, 2.0, 2.0]);
        assert!((v[1] - 2.0 / 3.0).abs() < 1e-6);
    }

    #[test]
    fn fewer_than_four_nodes_expand_to_nothing() {
        let settings = PathSettings::default();
        for count in 0..4 {
            let nodes: Vec<PathNode> = (0..count)
                .map(|i| PathNode {
                    x: i as f64 * 1000.0,
                    ..PathNode::default()
                })
                .collect();
            assert!(expand(&nodes, &settings, None, 30.0, 30.0).is_empty());
        }
    }

    #[test]
    fn the_filter_caps_at_9999_points() {
        // A long, slow path: the spline samples far more than 9999 frames and
        // the min-distance filter stops storing at the renderer's hard cap.
        let nodes: Vec<PathNode> = (0..5)
            .map(|i| PathNode {
                x: i as f64 * 2000.0,
                z: 100.0,
                speed: 10.0,
                ..PathNode::default()
            })
            .collect();
        let settings = PathSettings::default();
        let points = expand(&nodes, &settings, None, 30.0, 30.0);
        assert_eq!(points.len(), MAX_POINTS);
        // The segment tag of the last kept point is still a node index.
        assert!(points.last().unwrap().segment < 5);
    }

    #[test]
    fn four_coincident_nodes_expand_to_one_level_point() {
        // "Add node" four times without moving: zero length → one sample,
        // which pitches() must not look back from.
        let node = PathNode {
            x: 1000.0,
            y: 2000.0,
            z: 150.0,
            speed: 3000.0,
            ..PathNode::default()
        };
        let nodes = vec![node; 4];
        for spline in [0, 1, 2] {
            for closed in [0, 1] {
                let settings = PathSettings {
                    spline,
                    closed,
                    ..PathSettings::default()
                };
                let points = expand(&nodes, &settings, None, 30.0, 30.0);
                assert!(!points.is_empty(), "spline {spline} closed {closed}");
                for p in &points {
                    assert_eq!((p.x, p.y, p.z), (1000.0, 2000.0, 150.0));
                    assert!(p.pitch.is_finite() && p.heading.is_finite());
                }
            }
        }
        let points = expand(&nodes, &PathSettings::default(), None, 30.0, 30.0);
        assert_eq!(points.len(), 1);
        assert_eq!(points[0].pitch, 0.0);
    }

    #[test]
    fn a_huge_smoothness_is_bounded_and_terminates() {
        // The filters run `smooth`, `smooth/2` and `2·smooth` passes. An
        // out-of-range scene word used to overflow `2·smooth` (debug) and run
        // billions of passes (release); the pass count is now bounded.
        let nodes: Vec<PathNode> = (0..5)
            .map(|i| PathNode {
                x: i as f64 * 2000.0,
                z: 100.0,
                speed: 10.0,
                ..PathNode::default()
            })
            .collect();
        let started = std::time::Instant::now();
        for smooth in [i32::MIN, i32::MIN + 1, i32::MAX / 2 + 1, i32::MAX] {
            let settings = PathSettings {
                smooth,
                ..PathSettings::default()
            };
            let points = expand(&nodes, &settings, None, 30.0, 30.0);
            assert!(!points.is_empty(), "smooth {smooth}");
            assert!(points
                .iter()
                .all(|p| p.heading.is_finite() && p.bank.is_finite() && p.pitch.is_finite()));
        }
        assert!(started.elapsed().as_secs() < 10, "{:?}", started.elapsed());
    }

    #[test]
    fn a_long_slow_bezier_segment_terminates() {
        // 40 km at 1 cm/frame: dt = 2.5e-8 is below half a float32 ulp of t
        // in [0.5, 1), so `t += dt` stalls; the renderer loops forever.
        let nodes: Vec<PathNode> = (0..4)
            .map(|i| PathNode {
                x: i as f64 * 40_000.0,
                z: 100.0,
                ..PathNode::default()
            })
            .collect();
        let settings = PathSettings {
            spline: 0,
            speed: 1.0,
            ..PathSettings::default()
        };
        let started = std::time::Instant::now();
        let points = expand(&nodes, &settings, None, 30.0, 30.0);
        assert_eq!(points.len(), MAX_POINTS);
        assert!(started.elapsed().as_secs() < 10, "{:?}", started.elapsed());
    }

    #[test]
    fn the_sampling_step_stops_when_t_stops_advancing() {
        let builder = Builder::default();
        // Half an ulp at 0.25..0.5 is 1.49e-8: 2.5e-8 still rounds up.
        assert!(builder.advance(f64::from(0.3f32), 2.5e-8).unwrap() > f64::from(0.3f32));
        // At 0.5..1 half an ulp is 2.98e-8: the sum rounds back to t.
        assert_eq!(builder.advance(0.5, 2.5e-8), None);
        assert_eq!(builder.advance(0.5, 0.0), None);
        assert_eq!(builder.advance(0.5, f64::NAN), None);
        assert_eq!(builder.advance(0.5, 0.25), Some(0.75));
    }

    #[test]
    fn the_json_block_accepts_camel_and_snake_case() {
        let camel: PathSettings = serde_json::from_str(
            r#"{"spline":0,"closed":1,"type":3,"pitchOn":0,"extraPitch":5,
                "nodeHeight":250,"closedRuntime":1,"avoid":1}"#,
        )
        .expect("camelCase settings");
        assert_eq!(camel.spline, 0);
        assert_eq!(camel.closed, 1);
        assert_eq!(camel.path_type, 3);
        assert_eq!(camel.pitch_on, 0);
        assert_eq!(camel.extra_pitch, 5.0);
        assert_eq!(camel.node_height, 250.0);
        assert_eq!(camel.closed_runtime, 1);
        assert_eq!(camel.avoid, 1);
        // Missing fields take the Jet preset.
        assert_eq!(camel.speed, 3000.0);
        assert_eq!(camel.clearance, 30.0);

        let snake: PathSettings =
            serde_json::from_str(r#"{"path_type":3,"pitch_on":0,"smooth":4}"#)
                .expect("snake_case settings");
        assert_eq!(snake.path_type, 3);
        assert_eq!(snake.pitch_on, 0);
        assert_eq!(snake.smooth, 4);

        let node: PathNode = serde_json::from_str(
            r#"{"x":1,"y":2,"z":3,"targetX":4,"target_y":5,"targetZ":6,
                "speed":1500,"targetState":1,"roll":12}"#,
        )
        .expect("node");
        assert_eq!(node.target_x, 4.0);
        assert_eq!(node.target_y, 5.0);
        assert_eq!(node.target_state, 1);
        assert_eq!(node.roll, 12);
        assert_eq!(node.roll_aux, 0);
    }

    fn work(x: f64, y: f64, z: f64) -> Work {
        Work {
            x: x as f32,
            y: y as f32,
            z: z as f32,
            ..Work::default()
        }
    }

    /// Height above ground of one point, measured the way the pass does.
    fn above_ground(q: &Work, grid: Option<&Grid>, cell: f64) -> f32 {
        let ground = grid.map_or(0, |g| {
            terrain_at(g, cell, cell, f64::from(q.x), f64::from(q.y))
        });
        q.z - ground as f32
    }

    /// A 64x64 flat grid (30 m cells) with one 1000 m spike at cell (32, 32).
    fn bump_grid() -> Grid {
        let mut grid = Grid::new(64, 64);
        grid.set(32, 32, 1000);
        grid
    }

    #[test]
    fn the_avoid_pass_lifts_a_low_point_to_the_clearance() {
        // Three points hovering exactly at the spike's altitude, i.e. 0 m above
        // ground, with the default 400 m clearance: the pass must lift them all
        // past 0.9 * 400 and stop there.
        let grid = bump_grid();
        let mut pts = vec![
            work(975.0, 975.0, 1000.0),
            work(975.0, 975.0, 1000.0),
            work(975.0, 975.0, 1000.0),
        ];
        avoid_terrain(&mut pts, Some(&grid), 30.0, 30.0, 400.0, 2, false);
        for (i, q) in pts.iter().enumerate() {
            let h = above_ground(q, Some(&grid), 30.0);
            assert!(h >= 360.0, "point {i}: {h} m above ground, want >= 360");
            // ... and no further than the clearance itself.
            assert!(
                h < 400.0 + 1e-3,
                "point {i}: {h} m overshoots the clearance"
            );
        }
    }

    #[test]
    fn the_avoid_pass_is_skipped_when_the_flag_is_clear() {
        // A path at z = 1000 crossing the 1000 m spike: without the flag the
        // points near the spike keep 0 m of headroom, with it they are lifted.
        let grid = bump_grid();
        let nodes: Vec<PathNode> = (0..5)
            .map(|i| PathNode {
                x: 460.0 * i as f64,
                y: 975.0,
                z: 1000.0,
                speed: 3000.0,
                ..PathNode::default()
            })
            .collect();
        let mut settings = PathSettings {
            clearance: 400.0,
            ..PathSettings::default()
        };
        let off = expand(&nodes, &settings, Some(&grid), 30.0, 30.0);
        let lowest = |points: &[PathPoint]| {
            points
                .iter()
                .map(|p| {
                    let q = work(p.x.into(), p.y.into(), p.z.into());
                    above_ground(&q, Some(&grid), 30.0)
                })
                .fold(f32::INFINITY, f32::min)
        };
        assert!(
            lowest(&off) < 0.9 * 400.0,
            "avoid == 0 must leave the path unlifted (lowest {} m)",
            lowest(&off)
        );
        settings.avoid = 1;
        let on = expand(&nodes, &settings, Some(&grid), 30.0, 30.0);
        assert_eq!(on.len(), off.len(), "the flag must not change the frames");
        assert!(
            lowest(&on) >= 0.9 * 400.0,
            "avoid == 1 must lift every point (lowest {} m)",
            lowest(&on)
        );
    }

    #[test]
    fn the_avoid_iteration_cap_is_finite() {
        // 200 identical points at 0 m above ground with a 1000 m clearance: the
        // lowest `ftol` never changes, so the stagnation counter (not the 0.9
        // test) ends the pass — after exactly 25 iterations, i.e. 25 lifted
        // points, leaving the rest where they were.
        let mut pts = vec![work(0.0, 0.0, 0.0); 200];
        avoid_terrain(&mut pts, None, 30.0, 30.0, 1000.0, 0, false);
        let lifted = pts.iter().filter(|q| q.z > 0.0).count();
        assert_eq!(lifted, AVOID_ITERATIONS as usize);
        assert_eq!(pts[0].z, 1000.0, "the bump's centre reaches the target");
        assert!(
            above_ground(&pts[199], None, 30.0) < 0.9 * 1000.0,
            "the cap stops before every point is lifted"
        );
    }

    // --- AN6: the edge branches the reference cases do not reach -----------
    //
    // These pin the *predicted* behaviour of the four untested original paths
    // (docs/architecture.md); the scene-level predictions are in
    // `tests/an6_predictions.rs`. Nothing here needs a VistaScape capture.

    /// : the window is `max(1, min(m, smoothness))`, so smoothness 0
    /// is a one-point window, smoothness above `m` is a window of `m`, and the
    /// only points that move are `2w − 1` around the centre. The division
    /// `cos(k*pi/w)` is guarded by that `max(1, ..)`.
    #[test]
    fn the_bump_window_is_min_m_smoothness_with_a_floor_of_one() {
        let base: Vec<Work> = (0..20)
            .map(|i| work(30.0 * f64::from(i), 0.0, 100.0))
            .collect();
        let run = |smooth: i32| {
            let mut pts = base.clone();
            bump(&mut pts, 10, 500.0, smooth, false);
            pts.iter().map(|q| q.z).collect::<Vec<f32>>()
        };
        let moved = |values: &[f32]| values.iter().filter(|z| **z != 100.0).count();

        // 0 -> w = 1: the centre only, and it lands exactly on the target.
        let zero = run(0);
        assert_eq!(zero, run(1), "smoothness 0 must clamp the window to 1");
        assert_eq!(moved(&zero), 1, "a window of 1 moves the centre only");
        assert_eq!(zero[10], 500.0, "the centre lands exactly on the target");

        // Above m the clamp is m: 20 and 1000 are the same window.
        assert_eq!(run(20), run(1000), "w = min(m, smoothness)");
        assert_eq!(moved(&run(20)), 20, "a window of m covers the whole path");

        // A wider window moves more points, 2w - 1 of them.
        assert_eq!(moved(&run(5)), 9);
        assert_eq!(moved(&run(6)), 11);
        assert_ne!(run(5), run(6));
    }

    ///  wraps the bump's indices **once** when the path is closed and
    /// drops them when it is open — the loop is not closed by duplicating a
    /// point, only the window crosses the array seam.
    #[test]
    fn the_bump_window_wraps_once_across_the_seam_when_closed() {
        let base: Vec<Work> = (0..10)
            .map(|i| work(30.0 * f64::from(i), 0.0, 100.0))
            .collect();
        let run = |closed: bool| {
            let mut pts = base.clone();
            bump(&mut pts, 0, 500.0, 3, closed);
            let mut moved: Vec<usize> = (0..pts.len()).filter(|i| pts[*i].z != 100.0).collect();
            moved.sort_unstable();
            moved
        };
        // Centre 0, w = 3: k = -2..2.
        assert_eq!(run(false), vec![0, 1, 2], "an open path drops k < 0");
        assert_eq!(
            run(true),
            vec![0, 1, 2, 8, 9],
            "a closed path wraps k = -2, -1 to m - 2, m - 1"
        );
    }

    /// : past the last frame the ramp continues at index 0 **only**
    /// when the closed copy (, refreshed from ) is set.
    #[test]
    fn the_roll_ramp_wraps_past_the_array_end_only_when_closed() {
        let make = || {
            let mut pts: Vec<Work> = (0..10)
                .map(|i| work(30.0 * f64::from(i), 0.0, 100.0))
                .collect();
            for q in pts.iter_mut() {
                q.seg = 1;
            }
            pts
        };
        let run = |closed: bool| {
            let mut pts = make();
            roll(&mut pts, 8, 5, true, closed);
            pts.iter().map(|q| q.bank).collect::<Vec<f32>>()
        };
        // count 5 -> steps of 72, 144, 216, 288, 360 degrees, each wrapped by a
        // *single* conditional -360 (so 216 -> -144 and 360 -> 0).
        let open = run(false);
        assert_eq!([open[8], open[9]], [72.0, 144.0]);
        assert!(open[..8].iter().all(|b| *b == 0.0), "no wrap when open");
        let closed = run(true);
        assert_eq!([closed[0], closed[1], closed[2]], [-144.0, -72.0, 0.0]);
        assert!(
            closed[3..8].iter().all(|b| *b == 0.0),
            "the ramp stops after 5 frames"
        );
    }

    ///  returns `m` when no frame carries the node's segment tag (an
    /// open path's node 0, or a degenerate segment). On an open path the roll
    /// is then a no-op; on a closed path 's wrap branch starts at
    /// index 0 — the one case where a node with no frames still rolls.
    #[test]
    fn a_roll_on_a_node_with_no_frames_is_a_no_op_unless_the_path_is_closed() {
        let make = || {
            let mut pts: Vec<Work> = (0..4)
                .map(|i| work(30.0 * f64::from(i), 0.0, 100.0))
                .collect();
            for (i, q) in pts.iter_mut().enumerate() {
                q.seg = if i < 2 { 1 } else { 2 };
            }
            pts
        };
        let pts = make();
        assert_eq!(first_frame(&pts, 0), 4, "no frame starts segment 0");

        let mut open = make();
        roll(&mut open, 4, 2, true, false);
        assert!(open.iter().all(|q| q.bank == 0.0), "open: nothing happens");

        let mut closed = make();
        roll(&mut closed, 4, 2, true, true);
        assert_eq!(
            [closed[0].bank, closed[1].bank, closed[2].bank],
            [180.0, 0.0, 0.0],
            "closed: the ramp starts at index 0 (180, then a 360 step that the \
             single conditional -360 leaves at 0; 180 itself is not > 180)"
        );
    }

    // --- spline type 2: VistaScape's Catmull-Rom extension -------------------

    /// Four nodes, evenly spaced along the line `y = 7`, `z = 5`.
    fn collinear_nodes(step: f64) -> Vec<PathNode> {
        (0..4)
            .map(|i| PathNode {
                x: step * i as f64,
                y: 7.0,
                z: 5.0,
                speed: 3000.0,
                ..PathNode::default()
            })
            .collect()
    }

    fn gap(a: &PathPoint, b: &PathPoint) -> f64 {
        let (dx, dy, dz) = (
            f64::from(b.x) - f64::from(a.x),
            f64::from(b.y) - f64::from(a.y),
            f64::from(b.z) - f64::from(a.z),
        );
        (dx * dx + dy * dy + dz * dz).sqrt()
    }

    #[test]
    fn catmull_rom_passes_through_n1_and_n2() {
        let n = [
            [0.0, 0.0, 0.0],
            [1000.0, 500.0, 300.0],
            [1800.0, -400.0, 700.0],
            [2600.0, 100.0, 1200.0],
        ];
        let at0 = catmull_rom_point(&n, 0.0);
        let at1 = catmull_rom_point(&n, 1.0);
        for (k, axis) in ["x", "y", "z"].iter().enumerate() {
            assert_eq!(at0[k], f64::from(n[1][k] as f32), "P(0) {axis}");
            assert_eq!(at1[k], f64::from(n[2][k] as f32), "P(1) {axis}");
        }

        // End to end: an open path's first kept point is node 1 itself, which
        // is exactly what the B-spline does not do — it starts at
        // (n0 + 4n1 + n2)/6 = (966.67, 266.67, 316.67) for these nodes.
        let nodes: Vec<PathNode> = n
            .iter()
            .map(|p| PathNode {
                x: p[0],
                y: p[1],
                z: p[2],
                speed: 3000.0,
                ..PathNode::default()
            })
            .collect();
        let mut settings = PathSettings {
            spline: 2,
            ..PathSettings::default()
        };
        let through = expand(&nodes, &settings, None, 30.0, 30.0);
        let first = through[0];
        assert_eq!([first.x, first.y, first.z], [1000.0, 500.0, 300.0]);

        settings.spline = 1;
        let bspline = expand(&nodes, &settings, None, 30.0, 30.0);
        assert_ne!(
            [bspline[0].x, bspline[0].y, bspline[0].z],
            [1000.0, 500.0, 300.0],
            "the classic B-spline misses the node; spline 2 is the through-nodes mode"
        );
    }

    #[test]
    fn catmull_rom_on_collinear_nodes_is_evenly_spaced() {
        // Evenly spaced collinear nodes make P(t) linear in t: the curve stays
        // on the line and advances by the same increment for every equal step
        // of t (1010 m nodes → 101 m per 0.1).
        let n = [
            [0.0, 7.0, 5.0],
            [1010.0, 7.0, 5.0],
            [2020.0, 7.0, 5.0],
            [3030.0, 7.0, 5.0],
        ];
        let mut previous = catmull_rom_point(&n, 0.0);
        for tenth in 1..=10 {
            let sample = catmull_rom_point(&n, f64::from(tenth) / 10.0);
            for (k, axis) in ["x", "y", "z"].iter().enumerate() {
                let want = if k == 0 { 101.0 } else { 0.0 };
                assert!(
                    (sample[k] - previous[k] - want).abs() < 1e-3,
                    "t = {tenth}/10 {axis}: step {:.6}, want {want}",
                    sample[k] - previous[k]
                );
            }
            previous = sample;
        }

        // Expanded frames stay on the line and the min-distance filter keeps
        // them in whole sample steps (3 m at speed 3000), so the spacing's
        // jitter is at most one step — rule 3's `minDist <= d < minDist + step`.
        let nodes = collinear_nodes(1010.0);
        let settings = PathSettings {
            spline: 2,
            ..PathSettings::default()
        };
        let points = expand(&nodes, &settings, None, 30.0, 30.0);
        assert!(points.len() > 20, "{} points", points.len());
        for p in &points {
            assert_eq!([p.y, p.z], [7.0, 5.0], "left the line at x = {}", p.x);
        }
        let gaps: Vec<f64> = points.windows(2).map(|w| gap(&w[0], &w[1])).collect();
        let smallest = gaps.iter().copied().fold(f64::INFINITY, f64::min);
        let largest = gaps.iter().copied().fold(0.0_f64, f64::max);
        assert!(
            smallest >= 30.0 - 1e-6 && largest < 33.0 + 1e-2,
            "frame gaps {smallest:.4}..{largest:.4} m, want [30, 33) at speed 3000"
        );
        assert!(
            largest - smallest <= 3.0 + 1e-2,
            "gaps {smallest:.4}..{largest:.4} m differ by more than one sample step"
        );

        // The B-spline sampling density is shared, so for this straight
        // segment (1010 -> 2020 on x, the same curve the B-spline draws) the
        // two modes produce the same frames.
        let classic = expand(
            &nodes,
            &PathSettings {
                spline: 1,
                ..PathSettings::default()
            },
            None,
            30.0,
            30.0,
        );
        assert_eq!(points.len(), classic.len(), "comparable frame counts");
    }

    #[test]
    fn catmull_rom_closed_loop_is_continuous_across_the_seam() {
        // A 4-node closed square-ish loop: all four nodes are drawn (mod 4),
        // and the seam between the last kept point and the first is no larger
        // than an ordinary frame gap.
        let square = [(0.0, 0.0), (1000.0, 0.0), (1000.0, 1000.0), (0.0, 1000.0)];
        let nodes: Vec<PathNode> = square
            .iter()
            .map(|&(x, y)| PathNode {
                x,
                y,
                z: 100.0,
                speed: 3000.0,
                ..PathNode::default()
            })
            .collect();
        let settings = PathSettings {
            spline: 2,
            closed: 1,
            ..PathSettings::default()
        };
        let points = expand(&nodes, &settings, None, 30.0, 30.0);
        assert!(points.len() > 20, "{} points", points.len());

        assert_eq!(points[0].segment, 1, "the first frame starts segment 1");
        let mut tags: Vec<i32> = points.iter().map(|p| p.segment).collect();
        tags.sort_unstable();
        tags.dedup();
        assert_eq!(tags, [0, 1, 2, 3], "every node is visited once per lap");

        let max_gap = points
            .windows(2)
            .map(|w| gap(&w[0], &w[1]))
            .fold(0.0_f64, f64::max);
        let seam = gap(points.last().unwrap(), &points[0]);
        assert!(
            seam <= max_gap + 1e-3,
            "seam {seam:.3} m exceeds the largest frame gap {max_gap:.3} m"
        );
    }
}
