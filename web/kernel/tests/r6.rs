//! Generation and export invariants.
//!
//! The checks are self-contained: deterministic generation, seed and island
//! sensitivity, the edit-log replay contract, and the structure of the ASCII
//! elevation exports. No reference grids or installation files are involved.

use vistascape_kernel::export::{self, ExportOptions};
use vistascape_kernel::generation::{generate, parse_seed, GenerateParams, ValleyParams};
use vistascape_kernel::grid::Grid;
use vistascape_kernel::terrain::{self, Edit};

fn source() -> GenerateParams {
    GenerateParams {
        seed: 12_345,
        size: 64,
        roughness: 100,
        divisor: 1,
        island: false,
    }
}

fn range(grid: &Grid) -> (i16, i16) {
    grid.data()
        .iter()
        .fold((i16::MAX, i16::MIN), |(min, max), &value| {
            (min.min(value), max.max(value))
        })
}

#[test]
fn generation_is_deterministic_and_reaches_the_requested_size() {
    let first = generate(&source()).expect("generates");
    let second = generate(&source()).expect("generates");

    assert_eq!(first, second, "the same parameters must reproduce the grid");
    assert_eq!((first.width(), first.height()), (64, 64));
    assert_eq!((first.full_width(), first.full_height()), (66, 66));
    assert_eq!(first.data().len(), 66 * 66);

    let (min, max) = range(&first);
    assert!(
        min < max,
        "the generator must produce relief, not a flat grid"
    );
}

#[test]
fn seed_and_island_mode_change_the_landscape() {
    let base = generate(&source()).expect("generates");

    let mut other_seed = source();
    other_seed.seed = 54_321;
    assert_ne!(
        generate(&other_seed).expect("generates"),
        base,
        "the seed must select a different landscape"
    );

    let mut island = source();
    island.island = true;
    assert_ne!(
        generate(&island).expect("generates"),
        base,
        "island mode must not produce the mainland landscape"
    );
}

#[test]
fn the_script_seed_round_trips_through_float32() {
    // The script path parses the typed integer through `%f` and keeps the low
    // 32 bits; the UI path stores the integer exactly.
    assert_eq!(parse_seed(0), 0);
    assert_eq!(parse_seed(1), 1);
    assert_eq!(parse_seed(123_456_789), 123_456_792);
    assert_eq!(parse_seed(-7), -7);
}

#[test]
fn replay_applies_the_edit_log_in_order_and_repeats_exactly() {
    let edits = [
        Edit::Smooth,
        Edit::Fractalize {
            roughness: 100,
            divisor: 1,
        },
        Edit::Stretch {
            divisor: 1,
            valley: ValleyParams::default(),
        },
    ];
    let first = terrain::replay(&source(), &edits, &mut ()).expect("replays");
    let second = terrain::replay(&source(), &edits, &mut ()).expect("replays");
    assert_eq!(first, second, "replay is deterministic");

    let base = terrain::replay(&source(), &[], &mut ()).expect("generates");
    assert_ne!(first, base, "the edits must change the landscape");

    let mut swapped = edits;
    swapped.swap(0, 1);
    assert_ne!(
        terrain::replay(&source(), &swapped, &mut ()).expect("replays"),
        first,
        "edit order is part of the log"
    );
}

#[test]
fn ascii_z_writes_every_exported_cell_with_crlf_rows() {
    let mut grid = Grid::new(2, 2);
    for row in 0..=grid.height() {
        for col in 0..=grid.width() {
            grid.set(row, col, (row * 10 + col) as i16);
        }
    }
    let text = export::ascii_z(&grid);
    assert_eq!(text, "0 1 2 \r\n10 11 12 \r\n20 21 22 \r\n");
}

#[test]
fn grd_writes_a_consistent_header_and_matrix() {
    let mut grid = Grid::new(2, 2);
    for row in 0..=grid.height() {
        for col in 0..=grid.width() {
            grid.set(row, col, (row * 10 + col) as i16);
        }
    }
    let text = export::grd(&grid, &ExportOptions::default());
    let mut lines = text.lines();
    assert_eq!(lines.next(), Some("DSAA"));
    assert_eq!(lines.next(), Some("3 3"), "sample counts");
    assert_eq!(lines.next(), Some("0 60"), "x extent from 30 m cells");
    assert_eq!(lines.next(), Some("0 60"), "y extent from 30 m cells");
    assert_eq!(lines.next(), Some("0 22"), "real z range");
    assert!(text.contains("20 21 22 "), "last exported row");
}

#[test]
fn dxf_writes_one_polyface_mesh_for_a_small_grid() {
    let mut grid = Grid::new(2, 2);
    for row in 0..=grid.height() {
        for col in 0..=grid.width() {
            grid.set(row, col, (row * 10 + col) as i16);
        }
    }
    let text = export::dxf(&grid, &ExportOptions::default());
    assert!(text.starts_with("0\r\nSECTION\r\n2\r\nENTITIES\r\n"));
    assert!(text.ends_with("0\r\nENDSEC\r\n0\r\nEOF\r\n"));
    assert_eq!(text.matches("\r\nPOLYLINE\r\n").count(), 1);
    assert!(text.contains("\r\n8\r\nVP_00\r\n"));
    // 3x3 grid vertices plus 2 x 2 cells x 2 triangles = 8 face vertices.
    assert_eq!(text.matches("\r\nVERTEX\r\n").count(), 3 * 3 + 8);
}
