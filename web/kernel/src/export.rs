//! Elevation exports: ASCII Z, Surfer 6 ASCII grid (GRD) and ASCII DXF.
//!
//! Spec: docs/formats/dem.md §Elevation exports (G5).
//! All three writers print rows `0..=h`, columns `0..=w` in steps of the
//! polygon size (1 here) and use the raw int16 heights — no vertical scale.
//!
//! Line endings are CRLF because the renderer opens the files in Windows text
//! mode; the G5 samples are CRLF throughout.

use std::fmt::Write;

use crate::grid::Grid;

/// Grid geometry the GRD/DXF writers need: cell spacing and the int32 origins
/// (/, //).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ExportOptions {
    pub cell_x: f64,
    pub cell_y: f64,
    pub origin_x: i32,
    pub origin_y: i32,
    pub origin_z: i32,
    /// DXF "Overlap seams for smooth shading?": lower each object's boundary
    /// vertices by 0.1 and overlap neighbouring objects by one cell band.
    pub overlap: bool,
    /// DXF "Maximum number of polygons per object" (triangles), default 65536.
    pub max_polygons: u32,
}

impl Default for ExportOptions {
    fn default() -> Self {
        Self {
            cell_x: 30.0,
            cell_y: 30.0,
            origin_x: 0,
            origin_y: 0,
            origin_z: 0,
            overlap: true,
            max_polygons: 65_536,
        }
    }
}

/// ASCII Z : one line per grid row, `"%d "` per value (trailing
/// space), rows and columns inclusive from 0 to h / w.
pub fn ascii_z(g: &Grid) -> String {
    let mut out = String::with_capacity((g.width() + 1) * (g.height() + 1) * 6);
    for r in 0..=g.height() {
        for c in 0..=g.width() {
            let _ = write!(out, "{} ", g.get(r, c));
        }
        out.push_str("\r\n");
    }
    out
}

/// GRD : Surfer 6 ASCII grid. `DSAA`, point counts, the x/y extents
/// from the origins and cell spacing, the z range, then the matrix with nine
/// values per line and a blank line after every row.
///
/// The renderer writes the *stale* min/max globals in the z line (G5: they do
/// not match the data); VistaScape writes the grid's real min/max so the header
/// is usable, which is the only difference from the renderer's bytes.
pub fn grd(g: &Grid, opts: &ExportOptions) -> String {
    let (w, h) = (g.width(), g.height());
    let (mn, mx) = grid_minmax(g);
    let mut out = String::with_capacity((w + 1) * (h + 1) * 6);
    out.push_str("DSAA\r\n");
    let _ = write!(out, "{} {}\r\n", w + 1, h + 1);
    let xhi = (opts.origin_x as f64 + w as f64 * opts.cell_x) as i32;
    let yhi = (opts.origin_y as f64 + h as f64 * opts.cell_y) as i32;
    let _ = write!(out, "{} {}\r\n", opts.origin_x, xhi);
    let _ = write!(out, "{} {}\r\n", opts.origin_y, yhi);
    let _ = write!(out, "{mn} {mx}\r\n");
    for r in 0..=h {
        let mut per_line = 0;
        for c in 0..=w {
            let _ = write!(out, "{} ", g.get(r, c));
            per_line += 1;
            if per_line == 9 {
                out.push_str("\r\n");
                per_line = 0;
            }
        }
        if per_line != 0 {
            out.push_str("\r\n");
        }
        out.push_str("\r\n");
    }
    out
}

/// The data's real min/max over the exported cells (rows `0..=h`, cols `0..=w`).
fn grid_minmax(g: &Grid) -> (i16, i16) {
    let mut mn = i16::MAX;
    let mut mx = i16::MIN;
    for r in 0..=g.height() {
        for c in 0..=g.width() {
            let v = g.get(r, c);
            mn = mn.min(v);
            mx = mx.max(v);
        }
    }
    (mn, mx)
}

/// One polyface-mesh object: cell bounds `[x0..x1] x [y0..y1]`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Mesh {
    x0: usize,
    y0: usize,
    x1: usize,
    y1: usize,
}

/// Partition the grid into objects of fewer than `max_polygons` triangles,
/// splitting the longer axis at the midpoint and overlapping by one cell band
/// when the dialog asked for smooth seams ('s recursion).
fn partition(g: &Grid, max_polygons: u32, overlap: bool, out: &mut Vec<Mesh>) {
    let mut stack = vec![Mesh {
        x0: 0,
        y0: 0,
        x1: g.width(),
        y1: g.height(),
    }];
    let band = usize::from(overlap);
    while let Some(mesh) = stack.pop() {
        let nx = mesh.x1 - mesh.x0;
        let ny = mesh.y1 - mesh.y0;
        if nx * ny * 2 < max_polygons as usize || (nx == 0 || ny == 0) {
            out.push(mesh);
            continue;
        }
        if nx < ny {
            let mid = mesh.y0 + ny / 2;
            let first = Mesh {
                y1: (mid + band).min(mesh.y1),
                ..mesh
            };
            let second = Mesh {
                y0: mid.saturating_sub(band).max(mesh.y0),
                ..mesh
            };
            // Both halves must be non-empty and strictly smaller than the
            // parent: with the overlap band a side of 2 or 3 cells would hand
            // back the parent itself and loop forever, so such a block is
            // emitted whole even above the polygon limit.
            if first.y1 > first.y0
                && second.y1 > second.y0
                && first.y1 < mesh.y1
                && second.y0 > mesh.y0
            {
                stack.push(second);
                stack.push(first);
                continue;
            }
        } else {
            let mid = mesh.x0 + nx / 2;
            let first = Mesh {
                x1: (mid + band).min(mesh.x1),
                ..mesh
            };
            let second = Mesh {
                x0: mid.saturating_sub(band).max(mesh.x0),
                ..mesh
            };
            if first.x1 > first.x0
                && second.x1 > second.x0
                && first.x1 < mesh.x1
                && second.x0 > mesh.x0
            {
                stack.push(second);
                stack.push(first);
                continue;
            }
        }
        out.push(mesh);
    }
}

/// C `printf("%g", value)` for a float32 coordinate (promoted to double by
/// the varargs call, as in the renderer): precision 6, the exponent `X` of the
/// correctly rounded `%.5e` form picks `%e` style when `X < -4 || X >= 6`, else
/// `%.{5-X}f`; trailing zeros and a bare point are stripped; the exponent has a
/// sign and at least two digits (`4.50768e+06`, `1e-05`). Rust's precision
/// formatting rounds the exact binary value half-to-even, like glibc/MSVCRT.
fn g_format(value: f32) -> String {
    c_format_g(value as f64, 6)
}

fn c_format_g(value: f64, precision: usize) -> String {
    if value.is_nan() {
        return if value.is_sign_negative() {
            "-nan"
        } else {
            "nan"
        }
        .to_string();
    }
    if value.is_infinite() {
        return if value < 0.0 { "-inf" } else { "inf" }.to_string();
    }
    let p = precision.max(1);
    let e_form = format!("{:.*e}", p - 1, value);
    let (mantissa, exp) = e_form.split_once('e').expect("{:e} has an exponent");
    let x: i32 = exp.parse().expect("{:e} exponent is an integer");
    if x < -4 || x >= p as i32 {
        let sign = if x < 0 { '-' } else { '+' };
        format!("{}e{sign}{:02}", strip_zeros(mantissa), x.unsigned_abs())
    } else {
        let decimals = (p as i32 - 1 - x) as usize;
        strip_zeros(&format!("{value:.decimals$}")).to_string()
    }
}

/// `%g` without `#`: drop trailing fractional zeros, then a trailing point.
fn strip_zeros(text: &str) -> &str {
    if text.contains('.') {
        text.trim_end_matches('0').trim_end_matches('.')
    } else {
        text
    }
}

/// ASCII DXF : one POLYLINE polyface mesh per object on layer
/// `VP_nn`, vertices row-major with `x = col·dx + origin_x`, `y = row·dy +
/// origin_y`, `z = height + origin_z` (raw int16, no vertical scale), and two
/// triangles per cell — `(c0, c1, −c3)` and `(−c0, c3, c2)` — so the shared
/// c0–c3 diagonal is hidden.
pub fn dxf(g: &Grid, opts: &ExportOptions) -> String {
    let mut meshes = Vec::new();
    partition(g, opts.max_polygons.max(1), opts.overlap, &mut meshes);
    let mut out = String::new();
    out.push_str("0\r\nSECTION\r\n2\r\nENTITIES\r\n");
    for (index, mesh) in meshes.iter().enumerate() {
        let layer = format!("VP_{index:02}");
        let nx = mesh.x1 - mesh.x0;
        let ny = mesh.y1 - mesh.y0;
        let nverts = (nx + 1) * (ny + 1);
        let nfaces = nx * ny * 2;
        let _ = write!(
            out,
            "0\r\nPOLYLINE\r\n8\r\n{layer}\r\n66\r\n1\r\n70\r\n64\r\n71\r\n{nverts}\r\n72\r\n{nfaces}\r\n"
        );
        for row in mesh.y0..=mesh.y1 {
            for col in mesh.x0..=mesh.x1 {
                // x87 at the MSVC default 53-bit precision: the expression is
                // evaluated in double and rounded once when stored as float32
                // (G5 notes: `z = (float)height − 0.1 + origin_z`, where 0.1
                // is the double constant).
                let height = g.get(row, col) as f64;
                let on_boundary =
                    col == mesh.x0 || col == mesh.x1 || row == mesh.y0 || row == mesh.y1;
                let z = if opts.overlap && on_boundary {
                    (height - 0.1 + opts.origin_z as f64) as f32
                } else {
                    (height + opts.origin_z as f64) as f32
                };
                let x = (col as f64 * (opts.cell_x as f32) as f64 + opts.origin_x as f64) as f32;
                let y = (row as f64 * (opts.cell_y as f32) as f64 + opts.origin_y as f64) as f32;
                let _ = write!(
                    out,
                    "0\r\nVERTEX\r\n8\r\n{layer}\r\n10\r\n{}\r\n20\r\n{}\r\n30\r\n{}\r\n70\r\n192\r\n",
                    g_format(x),
                    g_format(y),
                    g_format(z)
                );
            }
        }
        let stride = nx + 1;
        for row in 0..ny {
            for col in 0..nx {
                let v0 = col + 1 + stride * row;
                let v1 = v0 + 1;
                let v2 = v0 + stride;
                let v3 = v2 + 1;
                let _ = write!(
                    out,
                    "0\r\nVERTEX\r\n8\r\n{layer}\r\n10\r\n0\r\n20\r\n0\r\n30\r\n0\r\n70\r\n128\r\n71\r\n{v0}\r\n72\r\n{v1}\r\n73\r\n{}\r\n",
                    -(v3 as i64)
                );
                let _ = write!(
                    out,
                    "0\r\nVERTEX\r\n8\r\n{layer}\r\n10\r\n0\r\n20\r\n0\r\n30\r\n0\r\n70\r\n128\r\n71\r\n{}\r\n72\r\n{v3}\r\n73\r\n{v2}\r\n",
                    -(v0 as i64)
                );
            }
        }
        let _ = write!(out, "0\r\nSEQEND\r\n8\r\n{layer}\r\n");
    }
    out.push_str("0\r\nENDSEC\r\n0\r\nEOF\r\n");
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn small() -> Grid {
        let mut g = Grid::new(2, 2);
        // Buffer 4x4; the export is rows 0..=2, cols 0..=2.
        let values = [1, 2, 3, 4, 5, 6, 7, 8, 9];
        for (index, value) in values.iter().enumerate() {
            g.set(index / 3, index % 3, *value);
        }
        g
    }

    #[test]
    fn ascii_z_is_one_line_per_row_with_a_trailing_space() {
        let text = ascii_z(&small());
        assert_eq!(text, "1 2 3 \r\n4 5 6 \r\n7 8 9 \r\n");
    }

    #[test]
    fn ascii_z_prints_negative_heights_verbatim() {
        let mut g = Grid::new(1, 1);
        g.set(0, 0, -1273);
        g.set(0, 1, 1141);
        g.set(1, 0, 0);
        g.set(1, 1, -1);
        assert_eq!(ascii_z(&g), "-1273 1141 \r\n0 -1 \r\n");
    }

    #[test]
    fn grd_has_the_surfer_header_and_nine_values_per_line() {
        let text = grd(&small(), &ExportOptions::default());
        assert!(text.starts_with("DSAA\r\n3 3\r\n0 60\r\n0 60\r\n1 9\r\n"));
        // Three values per row, then the row's newline and the blank line.
        assert!(text.contains("1 2 3 \r\n\r\n4 5 6 \r\n\r\n7 8 9 \r\n\r\n"));
    }

    #[test]
    fn grd_wraps_long_rows_at_nine_values() {
        let g = Grid::new(10, 1);
        let text = grd(&g, &ExportOptions::default());
        let matrix: Vec<&str> = text.lines().skip(5).collect();
        assert_eq!(matrix[0].split_whitespace().count(), 9);
        assert_eq!(matrix[1].split_whitespace().count(), 2);
        assert_eq!(matrix[2], "");
    }

    #[test]
    fn dxf_has_one_object_and_two_faces_per_cell() {
        let text = dxf(&small(), &ExportOptions::default());
        assert!(text.starts_with("0\r\nSECTION\r\n2\r\nENTITIES\r\n"));
        assert!(text.contains("POLYLINE\r\n8\r\nVP_00"));
        assert!(text.contains("71\r\n9\r\n72\r\n8\r\n"));
        assert!(text.ends_with("0\r\nENDSEC\r\n0\r\nEOF\r\n"));
        assert_eq!(text.matches("70\r\n128\r\n").count(), 8);
        assert_eq!(text.matches("70\r\n192\r\n").count(), 9);
    }

    #[test]
    fn dxf_hides_the_shared_diagonal() {
        // Cell (0,0) of a 2x2 grid: c0=1, c1=2, c2=4, c3=5.
        let text = dxf(&small(), &ExportOptions::default());
        assert!(text.contains("71\r\n1\r\n72\r\n2\r\n73\r\n-5\r\n"));
        assert!(text.contains("71\r\n-1\r\n72\r\n5\r\n73\r\n4\r\n"));
    }

    #[test]
    fn dxf_lowers_the_boundary_vertices_when_overlap_is_on() {
        let mut g = Grid::new(2, 2);
        g.set(0, 0, 100);
        let with = dxf(&g, &ExportOptions::default());
        let without = dxf(
            &g,
            &ExportOptions {
                overlap: false,
                ..ExportOptions::default()
            },
        );
        assert!(with.contains("30\r\n99.9\r\n"));
        assert!(!without.contains("99.9"));
        assert!(without.contains("30\r\n100\r\n"));
    }

    #[test]
    fn dxf_partitions_into_objects_under_the_polygon_limit() {
        let g = Grid::new(256, 256);
        let text = dxf(
            &g,
            &ExportOptions {
                max_polygons: 65_536,
                ..ExportOptions::default()
            },
        );
        // 256x256 cells split into four 129x129-cell objects, as in the G5
        // sample export of the same size.
        assert_eq!(text.matches("POLYLINE\r\n").count(), 4);
        assert_eq!(text.matches("71\r\n16900\r\n72\r\n33282\r\n").count(), 4);
    }

    #[test]
    fn the_partition_terminates_and_covers_every_cell() {
        for (w, h) in [
            (1, 1),
            (2, 2),
            (3, 3),
            (2, 7),
            (5, 3),
            (8, 8),
            (13, 9),
            (32, 17),
        ] {
            let g = Grid::new(w, h);
            for max_polygons in 1..=20u32 {
                for overlap in [false, true] {
                    let mut meshes = Vec::new();
                    partition(&g, max_polygons, overlap, &mut meshes);
                    let what = format!("{w}x{h} max {max_polygons} overlap {overlap}");
                    let mut covered = vec![false; w * h];
                    for m in &meshes {
                        assert!(m.x0 < m.x1 && m.x1 <= w, "{what}: {m:?}");
                        assert!(m.y0 < m.y1 && m.y1 <= h, "{what}: {m:?}");
                        // A mesh over the limit is only one the overlap band
                        // cannot split (a longest side of at most 3 cells).
                        let (nx, ny) = (m.x1 - m.x0, m.y1 - m.y0);
                        if nx * ny * 2 >= max_polygons as usize {
                            assert!(
                                (overlap && nx.max(ny) <= 3) || nx.max(ny) <= 1,
                                "{what}: {m:?} is splittable"
                            );
                        }
                        for y in m.y0..m.y1 {
                            for x in m.x0..m.x1 {
                                covered[y * w + x] = true;
                            }
                        }
                    }
                    assert!(covered.iter().all(|c| *c), "{what}: a cell is uncovered");
                }
            }
        }
    }

    #[test]
    fn g_format_matches_c_percent_g() {
        assert_eq!(g_format(4_507_680.0), "4.50768e+06");
        // Exact in binary; the tie rounds half-to-even like glibc.
        assert_eq!(g_format(15_356.25), "15356.2");
        assert_eq!(g_format(15_356.75), "15356.8");
        assert_eq!(g_format(131_999.9), "132000");
        assert_eq!(g_format(0.0), "0");
        assert_eq!(g_format(-0.0), "-0");
        assert_eq!(g_format(1e-5), "1e-05");
        assert_eq!(g_format(0.0001), "0.0001");
        assert_eq!(g_format(-1273.0), "-1273");
        assert_eq!(g_format(-0.1), "-0.1");
        assert_eq!(g_format(99.9), "99.9");
        assert_eq!(g_format(-4_507_680.0), "-4.50768e+06");
        assert_eq!(g_format(999_999.0), "999999");
        assert_eq!(g_format(999_999.5), "1e+06");
        assert_eq!(g_format(1_000_000.0), "1e+06");
        assert_eq!(g_format(7680.0), "7680");
        assert_eq!(g_format(1.5e-10), "1.5e-10");
        assert_eq!(g_format(3.0e38), "3e+38");
    }

    #[test]
    fn dxf_origin_offsets_shift_the_vertices() {
        let mut g = Grid::new(1, 1);
        g.set(0, 0, 5);
        let text = dxf(
            &g,
            &ExportOptions {
                origin_x: 7680,
                origin_y: 23_040,
                origin_z: 7,
                overlap: false,
                ..ExportOptions::default()
            },
        );
        assert!(text.contains("10\r\n7680\r\n20\r\n23040\r\n30\r\n12\r\n"));
    }
}
