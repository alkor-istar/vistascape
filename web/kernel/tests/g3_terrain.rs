//! Terrain manipulation and water-tool invariants.
//!
//! Each test starts from a small inline grid and checks the current kernel's
//! documented behaviour: brush footprints, smoothing, resize dimensions, and
//! the lake/river/sea-level edit shapes. No saved landscapes are read.

use vistascape_kernel::grid::Grid;
use vistascape_kernel::progress::Progress;
use vistascape_kernel::terrain::tools::{self, BrushKind, BRUSH_KERNEL};
use vistascape_kernel::water;
use vistascape_kernel::water_tools;

fn constant(width: usize, height: usize, value: i16) -> Grid {
    let mut grid = Grid::new(width, height);
    for row in 0..=height {
        for col in 0..=width {
            grid.set(row, col, value);
        }
    }
    grid
}

fn variation(grid: &Grid) -> i64 {
    let mut total = 0i64;
    for row in 0..=grid.height() {
        for col in 0..grid.width() {
            total += (grid.get(row, col) as i64 - grid.get(row, col + 1) as i64).abs();
        }
    }
    total
}

#[test]
fn a_brush_changes_exactly_the_thirteen_cell_diamond() {
    let base = constant(10, 10, 100);
    let raised = tools::brush(&base, BrushKind::Raise, 5, 5);
    let lowered = tools::brush(&base, BrushKind::Lower, 5, 5);

    for (dx, dy) in BRUSH_KERNEL {
        let (col, row) = ((5 + dx) as usize, (5 + dy) as usize);
        assert_eq!(raised.get(row, col), 125, "raise at {col},{row}");
        assert_eq!(lowered.get(row, col), 74, "lower at {col},{row}");
    }
    let changed = base
        .data()
        .iter()
        .zip(raised.data())
        .filter(|(before, after)| before != after)
        .count();
    assert_eq!(changed, BRUSH_KERNEL.len());
}

#[test]
fn smoothing_reduces_local_variation_and_is_deterministic() {
    let mut base = Grid::new(8, 8);
    for row in 0..=base.height() {
        for col in 0..=base.width() {
            base.set(row, col, if (row + col) % 2 == 0 { 0 } else { 1000 });
        }
    }
    let before = variation(&base);
    let first = tools::smooth(&base, &mut Progress::new(&mut (), 1)).expect("smooths");
    let second = tools::smooth(&base, &mut Progress::new(&mut (), 1)).expect("smooths");

    assert_eq!(first, second, "smoothing is deterministic");
    assert_eq!((first.width(), first.height()), (8, 8));
    assert!(
        variation(&first) < before,
        "smoothing must reduce neighbour differences: {} -> {}",
        before,
        variation(&first)
    );
}

#[test]
fn enlarge_and_shrink_report_their_working_dimensions() {
    let mut base = Grid::new(8, 6);
    for row in 0..=base.height() {
        for col in 0..=base.width() {
            base.set(row, col, (row * 10 + col) as i16);
        }
    }
    let replicated =
        tools::enlarge_all(&base, false, &mut Progress::new(&mut (), 1)).expect("enlarges");
    assert_eq!((replicated.width(), replicated.height()), (16, 12));
    for row in 0..=base.height() {
        for col in 0..=base.width() {
            assert_eq!(
                replicated.get(row * 2, col * 2),
                base.get(row, col),
                "cell {row},{col} is replicated"
            );
        }
    }
    let interpolated =
        tools::enlarge_all(&base, true, &mut Progress::new(&mut (), 1)).expect("enlarges");
    assert_eq!((interpolated.width(), interpolated.height()), (16, 12));
    assert_ne!(interpolated, replicated, "interpolation fills the seams");

    let large = constant(64, 64, 100);
    let shrunk = tools::shrink(&large, true, &mut Progress::new(&mut (), 1)).expect("shrinks");
    assert_eq!((shrunk.width(), shrunk.height()), (32, 32));
    assert!(shrunk.data().iter().all(|value| *value == 100));

    let fixed = tools::shrink(&large, false, &mut Progress::new(&mut (), 1)).expect("shrinks");
    assert_eq!((fixed.width(), fixed.height()), (64, 64));
    assert_eq!(fixed.get(0, 0), 100);
    assert_eq!(fixed.get(40, 40), 0, "fixed mode leaves a zeroed remainder");
}

#[test]
fn shrink_rejects_a_landscape_below_the_minimum_size() {
    let small = constant(8, 8, 1);
    assert!(tools::shrink(&small, true, &mut Progress::new(&mut (), 1)).is_err());
}

#[test]
fn smudge_and_vertical_scale_are_pure_grid_edits() {
    let mut base = Grid::new(8, 8);
    for row in 0..=base.height() {
        for col in 0..=base.width() {
            base.set(row, col, (row * 13 + col * 7) as i16);
        }
    }
    let cells = [(3, 3), (4, 3), (5, 3), (6, 3)];
    let first = tools::smudge(&base, &cells);
    let second = tools::smudge(&base, &cells);
    assert_eq!(first, second, "smudge is deterministic");
    assert_ne!(first, base, "the stroke must smooth the crossed cells");

    let scaled = tools::vertical_scale(&base, 2.0);
    assert_eq!(scaled.get(0, 0), base.get(0, 0) * 2);
    let mut with_sentinel = base.clone();
    with_sentinel.set(2, 2, i16::MIN);
    let scaled = tools::vertical_scale(&with_sentinel, 2.0);
    assert_eq!(
        scaled.get(2, 2),
        i16::MIN,
        "the unset sentinel survives a scale"
    );
}

fn bowl(width: usize, height: usize) -> Grid {
    let mut grid = Grid::new(width, height);
    for row in 0..=height + 1 {
        for col in 0..=width + 1 {
            let dr = row as i32 - (height as i32) / 2;
            let dc = col as i32 - (width as i32) / 2;
            grid.set(row, col, (100 + dr * dr + dc * dc) as i16);
        }
    }
    grid
}

#[test]
fn a_lake_fills_up_to_the_level_and_marks_water_cells() {
    let grid = bowl(8, 8);
    let level = 120;
    let first = water_tools::make_lake(&grid, 4, 4, level, (30.0, 30.0), 7);
    let second = water_tools::make_lake(&grid, 4, 4, level, (30.0, 30.0), 7);

    assert_eq!(first, second, "the lake tool is deterministic");
    assert_eq!(first.steps, 0, "a lake does not use the river walker");
    assert_eq!(first.slots.len(), grid.full_width() * grid.full_height());
    let centre = 4 * grid.full_width() + 4;
    assert_eq!(first.heights[centre], (level + 1) as i16);
    assert!(
        (0x33..=0x37).contains(&first.slots[centre]),
        "the filled centre is marked as water"
    );
    assert!(first.heights.iter().any(|value| *value > level as i16));
}

#[test]
fn a_river_walks_downhill_and_marks_its_channel() {
    let mut grid = Grid::new(8, 8);
    for row in 0..=grid.height() + 1 {
        for col in 0..=grid.width() + 1 {
            grid.set(row, col, 100 + col as i16 * 5);
        }
    }
    let start = (7, 4);
    let first = water_tools::make_river(&grid, &[], start.0, start.1, (30.0, 30.0), 11);
    let second = water_tools::make_river(&grid, &[], start.0, start.1, (30.0, 30.0), 11);

    assert_eq!(first, second, "the river tool is deterministic");
    assert!(first.steps > 0, "the walker visits at least the start cell");
    assert_ne!(
        first.heights,
        grid.data(),
        "the channel is carved or raised"
    );
    let at = start.1 * grid.full_width() + start.0;
    assert!(
        (0x33..=0x37).contains(&first.slots[at]),
        "the start cell is marked as water"
    );
}

#[test]
fn sea_level_raises_only_the_submerged_cells_and_marks_the_shore() {
    let mut grid = Grid::new(8, 8);
    for row in 0..=grid.height() + 1 {
        for col in 0..=grid.width() + 1 {
            grid.set(row, col, (row * 12 + col * 9) as i16);
        }
    }
    let sea = 50;
    let first = water::apply_sea_level(&grid, sea, 3);
    let second = water::apply_sea_level(&grid, sea, 3);

    assert_eq!(first, second, "sea level is deterministic");
    assert_eq!(first.heights.len(), grid.data().len());
    for (before, after) in grid.data().iter().zip(&first.heights) {
        if *before <= sea as i16 {
            // Submerged cells are flattened to the sea line (0 after the shift);
            // shore cells are lifted to 1.
            assert!(
                *after == 0 || *after == 1,
                "submerged cell became {after}, expected 0 or 1"
            );
        } else {
            assert_eq!(
                *after,
                *before - sea as i16,
                "land above sea is shifted by the sea level"
            );
        }
    }
    assert!(
        first.slots.iter().filter(|slot| **slot != 0).count() > 0,
        "at least the shoreline is marked"
    );
    assert!(first.slots.iter().any(|slot| (0x33..=0x37).contains(slot)));
}
