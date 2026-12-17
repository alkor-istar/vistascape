//! The terrain edit log.
//!
//! Every Manipulation action is a deterministic `&Grid -> Grid` edit, so the
//! landscape is "source parameters + ordered edits" and undo is "pop an edit"
//! (docs/architecture.md, Improvements). The web app keeps the same log in
//! `web/src/scene/terrain.ts`; this module is the reference replay used by the
//! native tests and by the worker's per-edit calls.

pub mod analysis;
pub mod erosion;
pub mod horizon;
pub mod refine;
pub mod tools;

use crate::generation::{self, rng::Lcg, GenerateParams, ValleyParams};
use crate::grid::Grid;
use crate::progress::{Progress, ProgressSink};

/// One entry of the terrain edit log. The variants mirror the Manipulation
/// screen's buttons and the `.SCR` commands of the same names.
#[derive(Clone, Debug, PartialEq)]
pub enum Edit {
    /// Roughen / `.SCR` `Fractalize` (docs/architecture.md rules 8–9). Every pass
    /// starts from the stream state the shaded Preview leaves behind, a pure
    /// function of the seed and the grid's working dimensions.
    Fractalize { roughness: i32, divisor: u32 },
    /// Stretch (docs/architecture.md rule 10).
    Stretch { divisor: u32, valley: ValleyParams },
    /// Smooth.
    Smooth,
    /// Erode, `iterations` droplets lattices.
    Erode { iterations: u32 },
    /// Enlarge all.
    EnlargeAll { interpolate: bool },
    /// Enlarge section with the window's top-left cell.
    EnlargeSection {
        x: usize,
        y: usize,
        interpolate: bool,
    },
    /// Shrink.
    Shrink { auto_size: bool },
    /// One Raise / Lower application at a cursor cell.
    Brush {
        kind: tools::BrushKind,
        col: usize,
        row: usize,
    },
    /// One Smudge stroke: the distinct cursor cells in order.
    Smudge { cells: Vec<(usize, usize)> },
    /// Vertical scale by an explicit factor.
    VerticalScale { factor: f64 },
    /// Refine (Enhanced): smooth ×2 / ×4 subdivision with shaped detail
    /// (`refine.rs`). A long edit: it runs on the generation lane.
    Refine(refine::RefineParams),
    /// Thermal (talus) erosion (Enhanced, `erosion.rs`). A long edit: it runs
    /// on the generation lane.
    ThermalErosion(erosion::ThermalParams),
    /// Hydraulic (droplet) erosion (Enhanced, `erosion.rs`), seeded by the
    /// scene seed. A long edit: it runs on the generation lane. Its
    /// deposition map is a side output ([`apply_with_aux`]).
    HydraulicErosion(erosion::HydraulicParams),
}

/// The side outputs an edit can produce besides the grid.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct EditAux {
    /// [`Edit::HydraulicErosion`]'s deposition map: one `u8` per buffer
    /// sample (`erosion::hydraulic`).
    pub deposition: Option<Vec<u8>>,
}

/// [`apply`], keeping the edit's side outputs ([`EditAux`]). Only
/// [`Edit::HydraulicErosion`] has any today.
pub fn apply_with_aux(
    grid: &Grid,
    seed: i32,
    edit: &Edit,
    sink: &mut dyn ProgressSink,
) -> Result<(Grid, EditAux), String> {
    if let Edit::HydraulicErosion(params) = edit {
        let total = erosion::hydraulic_progress_units(grid.width(), grid.height(), params.droplets);
        let out = erosion::hydraulic(grid, seed, params, &mut Progress::new(sink, total))?;
        return Ok((
            out.grid,
            EditAux {
                deposition: Some(out.deposition),
            },
        ));
    }
    Ok((apply(grid, seed, edit, sink)?, EditAux::default()))
}

/// Apply one edit to a grid. `seed` is the source's stored `random_seed`: the
/// RNG-driven tools reseed stream 0 from it themselves, so the edit is a pure
/// function of the grid, the seed and the edit — no stream continuation and no
/// replay needed.
pub fn apply(
    grid: &Grid,
    seed: i32,
    edit: &Edit,
    sink: &mut dyn ProgressSink,
) -> Result<Grid, String> {
    match edit {
        Edit::Fractalize { roughness, divisor } => {
            // Feature sizes 1/2/4/8 only (creation.md button group,
            // docs/architecture.md rules 8-9); anything else has no original
            // behaviour (0 divides by zero there).
            if !generation::DIVISORS.contains(divisor) {
                return Err(format!("feature size must be 1, 2, 4 or 8 (got {divisor})"));
            }
            if *divisor == 1 {
                // Rule 8: the shaded Preview's state, `LCG^50700(random_seed)`
                // (`LCG^25350` below 64 samples). The Preview reseeds and runs
                // again after every grid edit, so each pass starts here.
                let mut rng = Lcg::after_preview(seed, grid.width(), grid.height());
                let mut progress = Progress::new(sink, grid.height() as u32);
                generation::roughen(grid, *roughness, &mut rng, &mut progress)
            } else {
                // Rule 9 reseeds from the stored seed (not the Preview state).
                let mut rng = Lcg::new(seed);
                let mut progress = Progress::new(sink, grid.full_height() as u32);
                generation::feature_pass(
                    grid,
                    *divisor as usize * 2,
                    *roughness,
                    &mut rng,
                    &mut progress,
                )
            }
        }
        Edit::Stretch { divisor, valley } => {
            let (mn, mx) = generation::scan_minmax(grid);
            let mut progress = Progress::new(sink, grid.full_height() as u32);
            generation::stretch(grid, *divisor, mn, mx, valley, &mut progress)
        }
        Edit::Smooth => tools::smooth(grid, &mut Progress::new(sink, grid.height() as u32)),
        Edit::Erode { iterations } => {
            let mut rng = Lcg::new(seed);
            let mut progress = Progress::new(sink, (*iterations).max(1));
            tools::erode(grid, *iterations, &mut rng, &mut progress)
        }
        Edit::EnlargeAll { interpolate } => {
            let mut progress = Progress::new(sink, (2 * grid.full_height()) as u32);
            tools::enlarge_all(grid, *interpolate, &mut progress)
        }
        Edit::EnlargeSection { x, y, interpolate } => {
            let mut progress = Progress::new(sink, grid.full_height() as u32);
            tools::enlarge_section(grid, *x, *y, *interpolate, &mut progress)
        }
        Edit::Shrink { auto_size } => {
            let mut progress = Progress::new(sink, (grid.height() / 2 + 1) as u32);
            tools::shrink(grid, *auto_size, &mut progress)
        }
        Edit::Brush { kind, col, row } => Ok(tools::brush(grid, *kind, *col, *row)),
        Edit::Smudge { cells } => Ok(tools::smudge(grid, cells)),
        Edit::VerticalScale { factor } => Ok(tools::vertical_scale(grid, *factor)),
        Edit::Refine(params) => {
            let total = refine::progress_units(grid.width(), grid.height(), params.factor);
            refine::refine(grid, seed, params, &mut Progress::new(sink, total))
        }
        Edit::ThermalErosion(params) => {
            let total = erosion::thermal_progress_units(
                grid.width(),
                grid.height(),
                params.iterations.min(erosion::MAX_ITERATIONS),
            );
            erosion::thermal(grid, params, &mut Progress::new(sink, total))
        }
        Edit::HydraulicErosion(_) => apply_with_aux(grid, seed, edit, sink).map(|(grid, _)| grid),
    }
}

/// Replay a whole log from its source (generate, then every edit in order).
/// Each edit reseeds its own RNG from the source seed, so this is the same as
/// applying the edits one at a time.
pub fn replay(
    source: &GenerateParams,
    edits: &[Edit],
    sink: &mut dyn ProgressSink,
) -> Result<Grid, String> {
    let mut grid = generation::generate_with(source, sink)?;
    for edit in edits {
        grid = apply(&grid, source.seed, edit, sink)?;
    }
    Ok(grid)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn source() -> GenerateParams {
        GenerateParams {
            seed: 12_345,
            size: 256,
            roughness: 100,
            divisor: 1,
            island: false,
        }
    }

    fn edits() -> Vec<Edit> {
        vec![
            Edit::Smooth,
            Edit::Fractalize {
                roughness: 100,
                divisor: 1,
            },
            Edit::Stretch {
                divisor: 1,
                valley: ValleyParams::default(),
            },
        ]
    }

    #[test]
    fn replay_is_deterministic() {
        let a = replay(&source(), &edits(), &mut ()).expect("replays");
        let b = replay(&source(), &edits(), &mut ()).expect("replays");
        assert_eq!(a, b);
    }

    #[test]
    fn undo_and_redo_restore_the_same_grids() {
        let all = edits();
        let mut history = Vec::new();
        let mut grid = replay(&source(), &[], &mut ()).expect("generates");
        history.push(grid.clone());
        for edit in &all {
            grid = apply(&grid, source().seed, edit, &mut ()).expect("applies");
            history.push(grid.clone());
        }
        // Undo three edits, then redo them: every hash must come back.
        let final_grid = grid.clone();
        for _ in 0..3 {
            history.pop();
        }
        let after_undo = history.last().cloned().expect("history");
        assert_eq!(
            after_undo,
            replay(&source(), &[], &mut ()).expect("generates")
        );
        let replayed = replay(&source(), &all, &mut ()).expect("replays");
        assert_eq!(replayed, final_grid);
    }

    #[test]
    fn edits_are_ordered_and_change_the_result() {
        let mut swapped = edits();
        swapped.swap(0, 1);
        let a = replay(&source(), &edits(), &mut ()).expect("replays");
        let b = replay(&source(), &swapped, &mut ()).expect("replays");
        assert_ne!(a, b);
    }

    /// Roughen at feature size 1 starts from the shaded Preview's state, a pure
    /// function of (seed, grid size), so applying it to the grid in place and
    /// replaying the whole log give the same result — no stream continuation
    /// and no replay needed (T16).
    #[test]
    fn roughen_is_a_pure_edit_from_the_preview_state() {
        let roughen = Edit::Fractalize {
            roughness: 100,
            divisor: 1,
        };
        let base = replay(&source(), &[], &mut ()).expect("generates");
        let applied = apply(&base, source().seed, &roughen, &mut ()).expect("applies");
        assert_ne!(applied, base);
        assert_eq!(
            replay(&source(), std::slice::from_ref(&roughen), &mut ()).expect("replays"),
            applied
        );
        // Two successive passes each start from the preview state, so the
        // second is the same function applied to the first's output.
        let twice = apply(&applied, source().seed, &roughen, &mut ()).expect("roughens");
        assert_eq!(
            replay(&source(), &[roughen.clone(), roughen.clone()], &mut ()).expect("replays"),
            twice
        );
    }

    #[test]
    fn enlarge_then_shrink_round_trips_the_dims() {
        let grid = replay(&source(), &[], &mut ()).expect("generates");
        let big = apply(
            &grid,
            source().seed,
            &Edit::EnlargeAll { interpolate: false },
            &mut (),
        )
        .expect("enlarges");
        assert_eq!((big.width(), big.height()), (512, 512));
        let small = apply(
            &big,
            source().seed,
            &Edit::Shrink { auto_size: true },
            &mut (),
        )
        .expect("shrinks");
        assert_eq!((small.width(), small.height()), (256, 256));
    }

    #[test]
    fn brushes_and_smudge_are_edits_too() {
        let grid = replay(&source(), &[], &mut ()).expect("generates");
        let raised = apply(
            &grid,
            source().seed,
            &Edit::Brush {
                kind: tools::BrushKind::Raise,
                col: 100,
                row: 100,
            },
            &mut (),
        )
        .expect("raises");
        assert_ne!(raised, grid);
        let smudged = apply(
            &raised,
            source().seed,
            &Edit::Smudge {
                cells: vec![(100, 100), (101, 100), (102, 100)],
            },
            &mut (),
        )
        .expect("smudges");
        assert_ne!(smudged, raised);
    }

    #[test]
    fn fractalize_rejects_feature_sizes_other_than_1_2_4_8() {
        let grid = replay(&source(), &[], &mut ()).expect("generates");
        for divisor in [0, 3, 5, 16, u32::MAX] {
            let edit = Edit::Fractalize {
                roughness: 100,
                divisor,
            };
            assert!(
                apply(&grid, source().seed, &edit, &mut ()).is_err(),
                "{divisor}"
            );
        }
    }
}
