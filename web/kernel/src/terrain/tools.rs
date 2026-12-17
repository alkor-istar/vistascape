//! The Manipulation tools as deterministic grid edits.
//!
//! Spec: docs/user-guide.md (reference behaviour, D7),
//! with the three G3 corrections (Enlarge-all's interpolate edge uses the last
//! row/column, Lower truncates `G − 25.5` toward zero, Shrink's fixed mode
//! leaves the result top-left). Every function is a pure `&Grid -> Grid`.
//!
//! Not here: the modal topo-map tools (lake, river, set sea level, set tree /
//! snow line), which need the colour map and map hit-testing
//! ([`crate::water_tools`], [`crate::water`]).

use crate::generation::rng::Lcg;
use crate::grid::{Grid, MAX_SIZE};
use crate::progress::Progress;

/// `(dx, dy)` of the 13-cell brush footprint `|dx| + |dy| <= 2`, in the
/// expected listed order, all weights 255.
pub const BRUSH_KERNEL: [(i32, i32); 13] = [
    (0, 0),
    (0, 1),
    (0, -1),
    (1, 0),
    (-1, 0),
    (1, 1),
    (-1, -1),
    (1, -1),
    (-1, 1),
    (0, 2),
    (0, -2),
    (2, 0),
    (-2, 0),
];

/// Which brush a click applies.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BrushKind {
    Raise,
    Lower,
}

impl BrushKind {
    pub fn from_code(code: u32) -> Result<Self, String> {
        match code {
            0 => Ok(Self::Raise),
            1 => Ok(Self::Lower),
            other => Err(format!("unknown brush {other}")),
        }
    }
}

/// Division by 4 truncating toward zero (`(s + ((s>>31)&3)) >> 2`).
fn div4(s: i32) -> i32 {
    (s + ((s >> 31) & 3)) >> 2
}

/// Smooth : in-place 1 2 1 / 2 12 2 / 1 2 1 kernel with a +12 bias
/// and a truncating /24 over rows `1..=h`, columns `1..=w` (later cells read
/// already-updated neighbours), then the border ring rebuilt from 4-neighbour
/// averages and 3-cell corners.
pub fn smooth(g: &Grid, progress: &mut Progress<'_>) -> Result<Grid, String> {
    let (w, h) = (g.width(), g.height());
    let mut out = g.clone();
    for r in 1..=h {
        for c in 1..=w {
            let s = out.get(r - 1, c - 1) as i32
                + 2 * out.get(r - 1, c) as i32
                + out.get(r - 1, c + 1) as i32
                + 2 * out.get(r, c - 1) as i32
                + 12 * out.get(r, c) as i32
                + 2 * out.get(r, c + 1) as i32
                + out.get(r + 1, c - 1) as i32
                + 2 * out.get(r + 1, c) as i32
                + out.get(r + 1, c + 1) as i32
                + 12;
            out.set(r, c, (s / 24) as i16);
        }
        progress.tick()?;
    }
    for r in 1..=h {
        let left = out.get(r, 0) as i32
            + out.get(r - 1, 0) as i32
            + out.get(r, 1) as i32
            + out.get(r + 1, 0) as i32;
        out.set(r, 0, div4(left) as i16);
        let right = out.get(r - 1, w + 1) as i32
            + out.get(r, w + 1) as i32
            + out.get(r, w) as i32
            + out.get(r + 1, w + 1) as i32;
        out.set(r, w + 1, div4(right) as i16);
    }
    for c in 1..=w {
        let top = out.get(0, c) as i32
            + out.get(0, c - 1) as i32
            + out.get(1, c) as i32
            + out.get(0, c + 1) as i32;
        out.set(0, c, div4(top) as i16);
        let bottom = out.get(h + 1, c) as i32
            + out.get(h + 1, c - 1) as i32
            + out.get(h, c) as i32
            + out.get(h + 1, c + 1) as i32;
        out.set(h + 1, c, div4(bottom) as i16);
    }
    out.set(
        0,
        0,
        ((out.get(0, 0) as i32 + out.get(1, 0) as i32 + out.get(0, 1) as i32) / 3) as i16,
    );
    out.set(
        h + 1,
        0,
        ((out.get(h + 1, 0) as i32 + out.get(h, 0) as i32 + out.get(h + 1, 1) as i32) / 3) as i16,
    );
    out.set(
        0,
        w + 1,
        ((out.get(0, w + 1) as i32 + out.get(0, w) as i32 + out.get(1, w + 1) as i32) / 3) as i16,
    );
    out.set(
        h + 1,
        w + 1,
        ((out.get(h + 1, w + 1) as i32 + out.get(h + 1, w) as i32 + out.get(h, w + 1) as i32) / 3)
            as i16,
    );
    Ok(out)
}

/// Erode : per iteration three stream-0 draws (one discarded, then a
/// column and a row offset `& 0xf`) place a lattice of droplets 16 cells
/// apart; each droplet walks to its lowest 4-neighbour (random rotation start,
/// strict `<`) and raises the pit it stops in to `lowest + 1`.
///
/// The renderer's stream state at press time is whatever the last render left,
/// so VistaScape reseeds from the source seed first — the same determinism
/// decision as Roughen (docs/architecture.md Improvements).
pub fn erode(
    g: &Grid,
    iterations: u32,
    rng: &mut Lcg,
    progress: &mut Progress<'_>,
) -> Result<Grid, String> {
    let (w, h) = (g.width(), g.height());
    let (w2, h2) = (g.full_width() as i32, g.full_height() as i32);
    let mut out = g.clone();
    for _ in 0..iterations {
        rng.draw();
        let ox = (rng.draw() & 0xf) as usize;
        let oy = (rng.draw() & 0xf) as usize;
        let mut r = oy;
        while r <= h {
            let mut c = ox;
            while c <= w {
                droplet(&mut out, r as i32, c as i32, rng, w2, h2);
                c += 16;
            }
            r += 16;
        }
        progress.tick()?;
    }
    Ok(out)
}

const DR: [i32; 4] = [-1, 1, 0, 0];
const DC: [i32; 4] = [0, 0, -1, 1];

/// One droplet. Border-adjacent cells are never written: the
/// bounds test uses the full dims and returns without a store.
fn droplet(g: &mut Grid, mut r: i32, mut c: i32, rng: &mut Lcg, w2: i32, h2: i32) {
    loop {
        if r - 1 < 1 || r + 1 >= h2 || c - 1 < 1 || c + 1 >= w2 {
            return;
        }
        let u = rng.draw2() as usize;
        let mut best = 0x8000i32;
        let (mut br, mut bc) = (r, c);
        for j in 0..4 {
            let k = (u + j) & 3;
            let n = g.get((r + DR[k]) as usize, (c + DC[k]) as usize) as i32;
            let better = if j == 0 { n < 0x8000 } else { n < best };
            if better {
                best = n;
                br = r + DR[k];
                bc = c + DC[k];
            }
        }
        if (g.get(r as usize, c as usize) as i32) <= best {
            g.set(r as usize, c as usize, (best + 1) as i16);
            return;
        }
        r = br;
        c = bc;
    }
}

/// The interpolate passes of Enlarge all / Enlarge section (
/// fill == 1): diagonals, then the 4-axis averages, then the edges. The edge
/// fill uses the real last row/column (G3 correction of D7's `nW-2`).
fn interpolate_passes(g: &mut Grid) {
    let (nw, nh) = (g.full_width(), g.full_height());
    for r in (1..nh - 1).step_by(2) {
        for c in (1..nw - 1).step_by(2) {
            let v = (g.get(r - 1, c - 1) as i32
                + g.get(r - 1, c + 1) as i32
                + g.get(r + 1, c - 1) as i32
                + g.get(r + 1, c + 1) as i32
                + 2)
                >> 2;
            g.set(r, c, v as i16);
        }
    }
    for r in (1..nh - 1).step_by(2) {
        for c in (2..nw - 1).step_by(2) {
            let v = (g.get(r - 1, c) as i32
                + g.get(r, c - 1) as i32
                + g.get(r, c + 1) as i32
                + g.get(r + 1, c) as i32
                + 2)
                >> 2;
            g.set(r, c, v as i16);
        }
    }
    for r in (2..nh - 1).step_by(2) {
        for c in (1..nw - 1).step_by(2) {
            let v = (g.get(r - 1, c) as i32
                + g.get(r, c - 1) as i32
                + g.get(r, c + 1) as i32
                + g.get(r + 1, c) as i32
                + 2)
                >> 2;
            g.set(r, c, v as i16);
        }
    }
    let last_col = nw - 1;
    let last_row = nh - 1;
    for r in (1..nh - 1).step_by(2) {
        let left = (g.get(r - 1, 0) as i32 + g.get(r + 1, 0) as i32 + 1) >> 1;
        g.set(r, 0, left as i16);
        let right = (g.get(r - 1, last_col) as i32 + g.get(r + 1, last_col) as i32 + 1) >> 1;
        g.set(r, last_col, right as i16);
    }
    for c in (1..nw - 1).step_by(2) {
        let top = (g.get(0, c - 1) as i32 + g.get(0, c + 1) as i32 + 1) >> 1;
        g.set(0, c, top as i16);
        let bottom = (g.get(last_row, c - 1) as i32 + g.get(last_row, c + 1) as i32 + 1) >> 1;
        g.set(last_row, c, bottom as i16);
    }
    let corner = (g.get(0, last_col - 1) as i32 + g.get(1, last_col) as i32 + 1) >> 1;
    g.set(0, last_col, corner as i16);
    let corner =
        (g.get(last_row, last_col - 1) as i32 + g.get(last_row - 1, last_col) as i32 + 1) >> 1;
    g.set(last_row, last_col, corner as i16);
    let corner = (g.get(last_row - 1, 0) as i32 + g.get(last_row, 1) as i32 + 1) >> 1;
    g.set(last_row, 0, corner as i16);
}

/// Enlarge all : replicate every cell 2x (new full dims
/// `2·(w+2)−2`), optionally interpolate, halve the cell spacing.
pub fn enlarge_all(
    g: &Grid,
    interpolate: bool,
    progress: &mut Progress<'_>,
) -> Result<Grid, String> {
    let (w, h) = (g.width(), g.height());
    if w > 0x1000 && h > 0x1000 {
        return Err("unable to make the landscape larger".to_string());
    }
    let nw2 = 2 * g.full_width() - 2;
    let nh2 = 2 * g.full_height() - 2;
    if nw2 > 0x2003 || nh2 > 0x2003 {
        return Err("unable to enlarge: out of memory".to_string());
    }
    let (nw, nh) = (nw2 - 2, nh2 - 2);
    if nw > MAX_SIZE || nh > MAX_SIZE {
        return Err(format!(
            "unable to enlarge: {nw}x{nh} samples exceeds the kernel's {MAX_SIZE} sample limit"
        ));
    }
    let mut out = Grid::new(nw, nh);
    for r in 0..nh2 {
        for c in 0..nw2 {
            out.set(r, c, g.get(r / 2, c / 2));
        }
        progress.tick()?;
    }
    if interpolate {
        interpolate_passes(&mut out);
    }
    Ok(out)
}

/// Enlarge section : magnify the quarter-size window at `(x, y)` 2x
/// into the same-size grid, optionally interpolate, halve the cell spacing.
pub fn enlarge_section(
    g: &Grid,
    x: usize,
    y: usize,
    interpolate: bool,
    progress: &mut Progress<'_>,
) -> Result<Grid, String> {
    let (w, h) = (g.width(), g.height());
    let (w2, h2) = (g.full_width(), g.full_height());
    if w < 2 || h < 2 {
        return Err(format!(
            "unable to enlarge a section of a {w}x{h} grid: it needs at least 2x2 samples"
        ));
    }
    // The renderer clamps the window's top-left to [0, W/2-1] x [0, H/2-1].
    let x = x.min(w / 2 - 1);
    let y = y.min(h / 2 - 1);
    let mut out = Grid::new(w, h);
    for r in 0..h2 {
        for c in 0..w2 {
            out.set(r, c, g.get(y + (r >> 1), x + (c >> 1)));
        }
        progress.tick()?;
    }
    if interpolate {
        interpolate_passes(&mut out);
    }
    Ok(out)
}

/// Shrink : replicate the edge, average 2x2 blocks
/// (÷4 truncating), then either resize to `w/2 x h/2` (auto size mode) or zero
/// the grid and keep the result top-left (fixed size mode). Doubles the cell
/// spacing.
pub fn shrink(g: &Grid, auto_size: bool, progress: &mut Progress<'_>) -> Result<Grid, String> {
    let (w, h) = (g.width(), g.height());
    if w < 0x40 || h < 0x40 {
        return Err(format!(
            "the landscape is too small to shrink: {w}x{h} samples, 64x64 needed"
        ));
    }
    let (w2, h2) = (g.full_width(), g.full_height());
    let mut src = g.clone();
    for r in 0..h2 {
        src.set(r, w, src.get(r, w - 1));
        src.set(r, w + 1, src.get(r, w));
    }
    for c in 0..w2 {
        src.set(h, c, src.get(h - 1, c));
        src.set(h + 1, c, src.get(h, c));
    }
    let (nw, nh) = (w / 2, h / 2);
    let mut tmp = Grid::new(nw, nh);
    let mut r = 0;
    while r <= h {
        let mut c = 0;
        while c <= w {
            let s = src.get(r, c) as i32
                + src.get(r, c + 1) as i32
                + src.get(r + 1, c) as i32
                + src.get(r + 1, c + 1) as i32;
            tmp.set(r / 2, c / 2, div4(s) as i16);
            c += 2;
        }
        progress.tick()?;
        r += 2;
    }
    if auto_size {
        for r in 0..tmp.full_height() {
            tmp.set(r, nw, tmp.get(r, nw - 1));
            tmp.set(r, nw + 1, tmp.get(r, nw));
        }
        for c in 0..tmp.full_width() {
            tmp.set(nh, c, tmp.get(nh - 1, c));
            tmp.set(nh + 1, c, tmp.get(nh, c));
        }
        return Ok(tmp);
    }
    let mut out = Grid::new(w, h);
    for r in 0..=nh {
        for c in 0..=nw {
            out.set(r, c, tmp.get(r, c));
        }
    }
    Ok(out)
}

/// Raise / Lower  / : one application over the 13-cell
/// diamond, `G = ftol(G ± 25.5)` (truncating toward zero), no clamp.
pub fn brush(g: &Grid, kind: BrushKind, col: usize, row: usize) -> Grid {
    let (w, h) = (g.width() as i32, g.height() as i32);
    let mut out = g.clone();
    for (dx, dy) in BRUSH_KERNEL {
        let (c, r) = (col as i32 + dx, row as i32 + dy);
        if c < 0 || c > w || r < 0 || r > h {
            continue;
        }
        let current = out.get(r as usize, c as usize) as f64;
        let next = match kind {
            BrushKind::Raise => current + 25.5,
            BrushKind::Lower => current - 25.5,
        };
        out.set(r as usize, c as usize, (next as i32) as i16);
    }
    out
}

/// Smudge : the first cell initialises the per-slot `prev` values;
/// every later cell of the stroke sets `G = (prev[i] + G) / 2` (truncating) and
/// carries the new value in `prev[i]`.
pub fn smudge(g: &Grid, cells: &[(usize, usize)]) -> Grid {
    let (w, h) = (g.width() as i32, g.height() as i32);
    let mut out = g.clone();
    let mut prev: [Option<i16>; BRUSH_KERNEL.len()] = [None; BRUSH_KERNEL.len()];
    for (index, &(col, row)) in cells.iter().enumerate() {
        for (slot, (dx, dy)) in BRUSH_KERNEL.iter().enumerate() {
            let (c, r) = (col as i32 + dx, row as i32 + dy);
            if c < 0 || c > w || r < 0 || r > h {
                continue;
            }
            let (cu, ru) = (c as usize, r as usize);
            if index == 0 {
                prev[slot] = Some(out.get(ru, cu));
                continue;
            }
            let Some(carried) = prev[slot] else { continue };
            let next = ((carried as i32 + out.get(ru, cu) as i32) / 2) as i16;
            out.set(ru, cu, next);
            prev[slot] = Some(next);
        }
    }
    out
}

/// Vertical scale : `elev = ftol(elev · factor)` about z = 0, stored
/// back as int16. In the renderer the factor is `new / current` and the current
/// value is remembered; VistaScape applies an explicit per-edit factor.
///
/// The loop skips the `-0x8000` "unset" sentinel (`if (z != -0x8000)` in
/// ), so a sentinel cell survives any scale unchanged — the same
/// guard the export bake applies (the test notes).
pub fn vertical_scale(g: &Grid, factor: f64) -> Grid {
    let mut out = g.clone();
    for r in 0..g.full_height() {
        for c in 0..g.full_width() {
            let value = g.get(r, c);
            if value == i16::MIN {
                continue;
            }
            out.set(r, c, ((value as f64) * factor) as i32 as i16);
        }
    }
    out
}

/// Add `offset` metres to every height (negative lowers the whole terrain).
///
/// Results saturate at the `i16` range, and the `-0x8000` "unset" sentinel is
/// skipped like [`vertical_scale`] does.
pub fn offset_heights(g: &Grid, offset: i32) -> Grid {
    let mut out = g.clone();
    for r in 0..g.full_height() {
        for c in 0..g.full_width() {
            let value = g.get(r, c);
            if value == i16::MIN {
                continue;
            }
            let shifted = (value as i32).saturating_add(offset);
            out.set(
                r,
                c,
                shifted.clamp(i16::MIN as i32 + 1, i16::MAX as i32) as i16,
            );
        }
    }
    out
}

/// Set explicit elevations: `cells` is a flat `[col, row, height, …]` list.
///
/// The water tools (`scene/waterTools.ts`) use this to record the channel a
/// river carves or the basin a lake fills, so the edit log stays the single
/// source of truth and undo works like any other terrain edit. Out-of-range
/// cells are ignored rather than clamped: a stale mark after Enlarge/Shrink
/// must not silently move terrain somewhere else.
pub fn carve(g: &Grid, cells: &[i32]) -> Result<Grid, String> {
    let (triples, rest) = cells.as_chunks::<3>();
    if !rest.is_empty() {
        return Err("carve cells must be col/row/height triples".to_owned());
    }
    let mut out = g.clone();
    for triple in triples {
        let (col, row, height) = (triple[0], triple[1], triple[2]);
        if col < 0 || row < 0 || col as usize > g.width() || row as usize > g.height() {
            continue;
        }
        out.set(row as usize, col as usize, height as i16);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A linear ramp over the whole buffer, including the border ring, so the
    /// Smooth kernel (whose weights sum to 24) reproduces it exactly.
    fn ramp(w: usize, h: usize) -> Grid {
        let mut g = Grid::new(w, h);
        for r in 0..=h + 1 {
            for c in 0..=w + 1 {
                g.set(r, c, (r * 3 + c) as i16);
            }
        }
        g
    }

    /// A deterministic, non-monotone grid so droplet walks depend on the RNG.
    fn bumps(w: usize, h: usize) -> Grid {
        let mut g = Grid::new(w, h);
        for r in 0..=h {
            for c in 0..=w {
                g.set(r, c, ((r * 37 + c * 91) % 211) as i16);
            }
        }
        g
    }

    #[test]
    fn smooth_flattens_a_ramp() {
        let g = ramp(64, 64);
        let out = smooth(&g, &mut Progress::new(&mut (), 64)).expect("smooths");
        // The kernel preserves a linear ramp exactly (weights sum to 24).
        for r in 1..=64 {
            for c in 1..=64 {
                assert_eq!(out.get(r, c), g.get(r, c), "cell {r},{c}");
            }
        }
    }

    #[test]
    fn smooth_reduces_a_spike() {
        let mut g = Grid::new(64, 64);
        g.set(32, 32, 1000);
        let out = smooth(&g, &mut Progress::new(&mut (), 64)).expect("smooths");
        assert!(out.get(32, 32) < 1000);
        assert!(out.get(32, 32) > 0);
    }

    #[test]
    fn erode_only_raises_and_never_writes_the_border() {
        let g = ramp(64, 64);
        let out = erode(&g, 2, &mut Lcg::new(7), &mut Progress::new(&mut (), 2)).expect("erodes");
        for r in 0..out.full_height() {
            for c in 0..out.full_width() {
                assert!(out.get(r, c) >= g.get(r, c), "cell {r},{c} decreased");
            }
        }
        for c in 0..out.full_width() {
            assert_eq!(out.get(0, c), g.get(0, c));
        }
        for r in 0..out.full_height() {
            assert_eq!(out.get(r, 0), g.get(r, 0));
        }
    }

    #[test]
    fn erode_is_reproducible_from_the_seed() {
        let g = bumps(64, 64);
        let a = erode(&g, 3, &mut Lcg::new(11), &mut Progress::new(&mut (), 3)).expect("erodes");
        let b = erode(&g, 3, &mut Lcg::new(11), &mut Progress::new(&mut (), 3)).expect("erodes");
        assert_eq!(a, b);
        let c = erode(&g, 3, &mut Lcg::new(12), &mut Progress::new(&mut (), 3)).expect("erodes");
        assert_ne!(a, c);
    }

    #[test]
    fn enlarge_all_doubles_the_working_dims_and_replicates() {
        let g = ramp(64, 64);
        let out = enlarge_all(&g, false, &mut Progress::new(&mut (), 128)).expect("enlarges");
        assert_eq!((out.width(), out.height()), (128, 128));
        for r in 0..out.full_height() {
            for c in 0..out.full_width() {
                assert_eq!(out.get(r, c), g.get(r / 2, c / 2));
            }
        }
    }

    #[test]
    fn enlarge_all_interpolate_keeps_the_corners_and_fills_between() {
        let g = ramp(64, 64);
        let dup = enlarge_all(&g, false, &mut Progress::new(&mut (), 128)).expect("enlarges");
        let interp = enlarge_all(&g, true, &mut Progress::new(&mut (), 128)).expect("enlarges");
        // The replicated cells keep their value; the odd/odd cells are averages.
        assert_eq!(interp.get(2, 2), dup.get(2, 2));
        assert_ne!(interp.get(1, 1), dup.get(1, 1));
        assert_eq!(interp.get(0, 0), dup.get(0, 0));
    }

    #[test]
    fn enlarge_section_magnifies_the_window() {
        let g = ramp(64, 64);
        let out =
            enlarge_section(&g, 4, 6, false, &mut Progress::new(&mut (), 66)).expect("enlarges");
        assert_eq!((out.width(), out.height()), (64, 64));
        for r in 0..out.full_height() {
            for c in 0..out.full_width() {
                assert_eq!(out.get(r, c), g.get(6 + (r >> 1), 4 + (c >> 1)));
            }
        }
    }

    #[test]
    fn shrink_halves_and_averages() {
        let g = ramp(64, 64);
        let out = shrink(&g, true, &mut Progress::new(&mut (), 32)).expect("shrinks");
        assert_eq!((out.width(), out.height()), (32, 32));
        // Interior cells are the average of a 2x2 block, truncating toward zero.
        let s = g.get(2, 2) as i32 + g.get(2, 3) as i32 + g.get(3, 2) as i32 + g.get(3, 3) as i32;
        assert_eq!(out.get(1, 1) as i32, div4(s));
    }

    #[test]
    fn shrink_fixed_mode_keeps_the_dims_and_puts_the_result_top_left() {
        let g = ramp(64, 64);
        let out = shrink(&g, false, &mut Progress::new(&mut (), 32)).expect("shrinks");
        assert_eq!((out.width(), out.height()), (64, 64));
        // The top-left cell is the 2x2 average of the ramp's corner block.
        assert_eq!(out.get(0, 0), 2);
        // Everything past the 32x32 result is zeroed.
        assert_eq!(out.get(40, 40), 0);
        assert_eq!(out.get(33, 0), 0);
    }

    #[test]
    fn shrink_refuses_small_grids() {
        let g = ramp(32, 32);
        assert!(shrink(&g, true, &mut Progress::new(&mut (), 1)).is_err());
    }

    #[test]
    fn raise_and_lower_apply_the_13_cell_diamond() {
        let g = ramp(64, 64);
        let raised = brush(&g, BrushKind::Raise, 20, 20);
        let lowered = brush(&g, BrushKind::Lower, 20, 20);
        let mut touched = 0;
        for r in 0..=64 {
            for c in 0..=64 {
                let inside = (r as i32 - 20).abs() + (c as i32 - 20).abs() <= 2;
                if inside {
                    touched += 1;
                    assert_eq!(raised.get(r, c) as i32, g.get(r, c) as i32 + 25);
                    assert_eq!(lowered.get(r, c) as i32, (g.get(r, c) as f64 - 25.5) as i32);
                } else {
                    assert_eq!(raised.get(r, c), g.get(r, c));
                }
            }
        }
        assert_eq!(touched, 13);
    }

    #[test]
    fn lower_truncates_toward_zero() {
        let mut g = Grid::new(64, 64);
        g.set(10, 10, 100);
        let out = brush(&g, BrushKind::Lower, 10, 10);
        assert_eq!(out.get(10, 10), 74);
    }

    #[test]
    fn smudge_carries_a_running_average() {
        let mut g = Grid::new(64, 64);
        g.set(10, 10, 100);
        // The first cell only records prev; a single-cell stroke changes nothing.
        let out = smudge(&g, &[(10, 10)]);
        assert_eq!(out, g);
        // Moving one cell right: the carried value for the new cell's centre
        // slot is the old centre (100), so (11,10) becomes (100 + 0) / 2 = 50,
        // and (10,10) is reached through the (-1,0) slot: (0 + 100) / 2 = 50.
        let out = smudge(&g, &[(10, 10), (11, 10)]);
        // Cells are (col, row): the stroke moves along +x, i.e. row 10, col 11.
        assert_eq!(out.get(10, 11), 50);
        assert_eq!(out.get(10, 10), 50);
    }

    #[test]
    fn vertical_scale_truncates_toward_zero() {
        let mut g = Grid::new(8, 8);
        g.set(1, 1, 7);
        g.set(1, 2, -7);
        let out = vertical_scale(&g, 0.5);
        assert_eq!(out.get(1, 1), 3);
        assert_eq!(out.get(1, 2), -3);
    }

    #[test]
    fn vertical_scale_keeps_the_unset_sentinel() {
        //  guards `if (z != -0x8000)`, so the sentinel survives every
        // factor; a scale changes the neighbouring cells as usual.
        let mut g = Grid::new(4, 4);
        g.set(1, 1, -0x8000);
        g.set(1, 2, 10);
        g.set(1, 3, -10);
        for factor in [2.0, -1.5, 0.0, 0.5] {
            let out = vertical_scale(&g, factor);
            assert_eq!(out.get(1, 1), -0x8000, "sentinel at factor {factor}");
            assert_eq!(
                out.get(1, 2),
                (10.0 * factor) as i32 as i16,
                "positive cell at factor {factor}"
            );
            assert_eq!(
                out.get(1, 3),
                (-10.0 * factor) as i32 as i16,
                "negative cell at factor {factor}"
            );
        }
        // Factors that would wrap the sentinel leave it alone: -1 · -32768 is
        // 32768, which stores back as -32768, but the guard skips it first.
        assert_eq!(vertical_scale(&g, -1.0).get(1, 1), -0x8000);
    }

    #[test]
    fn offset_heights_shifts_saturates_and_keeps_the_sentinel() {
        let mut g = Grid::new(4, 4);
        g.set(1, 1, -0x8000);
        g.set(1, 2, 10);
        g.set(1, 3, -10);
        g.set(2, 1, 32000);
        let out = offset_heights(&g, -25);
        assert_eq!(out.get(1, 1), -0x8000);
        assert_eq!(out.get(1, 2), -15);
        assert_eq!(out.get(1, 3), -35);
        let up = offset_heights(&g, 2000);
        assert_eq!(up.get(2, 1), i16::MAX);
        let down = offset_heights(&g, -100_000);
        assert_eq!(down.get(1, 3), -0x7fff);
    }

    #[test]
    fn enlarge_section_rejects_a_grid_narrower_than_two() {
        for n in 0..2 {
            let g = Grid::new(n, 4);
            assert!(enlarge_section(&g, 0, 0, true, &mut Progress::new(&mut (), 8)).is_err());
            let g = Grid::new(4, n);
            assert!(enlarge_section(&g, 0, 0, true, &mut Progress::new(&mut (), 8)).is_err());
        }
        let g = Grid::new(2, 2);
        assert!(enlarge_section(&g, 9, 9, true, &mut Progress::new(&mut (), 8)).is_ok());
    }
}
