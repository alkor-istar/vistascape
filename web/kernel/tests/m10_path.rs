//! Path expansion invariants: deterministic frame generation, endpoint
//! handling, closed/open segment topology and ground clearance.
//!
//! The cases are built inline, so the tests run without a scene library or a
//! reference capture.

use std::collections::BTreeSet;

use vistascape_kernel::grid::Grid;
use vistascape_kernel::path::{expand, terrain_at, PathNode, PathPoint, PathSettings};

const CELL: f64 = 30.0;

fn nodes() -> Vec<PathNode> {
    (0..6)
        .map(|index| PathNode {
            x: index as f64 * 300.0,
            y: index as f64 * 20.0,
            z: 100.0 + index as f64 * 15.0,
            speed: 3000.0,
            ..PathNode::default()
        })
        .collect()
}

fn settings() -> PathSettings {
    PathSettings {
        // Catmull-Rom passes through the control nodes and is a deterministic
        // pure curve, which makes the endpoint check meaningful.
        spline: 2,
        path_type: 2,
        pitch_on: 1,
        speed: 3000.0,
        smooth: 0,
        ..PathSettings::default()
    }
}

fn distance(point: &PathPoint, node: &PathNode) -> f64 {
    let dx = f64::from(point.x) - node.x;
    let dy = f64::from(point.y) - node.y;
    let dz = f64::from(point.z) - node.z;
    (dx * dx + dy * dy + dz * dz).sqrt()
}

fn finite(point: &PathPoint) -> bool {
    [
        point.x,
        point.y,
        point.z,
        point.bank,
        point.heading,
        point.pitch,
        point.target_x,
        point.target_y,
        point.target_z,
    ]
    .iter()
    .all(|value| value.is_finite())
}

#[test]
fn expansion_is_deterministic_and_has_a_valid_camera_shape() {
    let nodes = nodes();
    let settings = settings();
    let first = expand(&nodes, &settings, None, CELL, CELL);
    let second = expand(&nodes, &settings, None, CELL, CELL);

    assert_eq!(first, second, "the same input must expand identically");
    assert!(!first.is_empty(), "a six-node open path produces frames");
    for point in &first {
        assert!(finite(point), "camera tuple contains a non-finite value");
        assert!(
            (0.0..360.0).contains(&point.heading),
            "heading {} outside [0, 360)",
            point.heading
        );
        assert!(!point.has_target, "no node requested a look-at target");
        assert_eq!(
            [point.target_x, point.target_y, point.target_z],
            [0.0, 0.0, 0.0]
        );
    }

    // An open path of n nodes has n-3 segments; segment i runs from node i+1.
    let segments: BTreeSet<i32> = first.iter().map(|point| point.segment).collect();
    assert_eq!(segments, BTreeSet::from([1, 2, 3]));

    // The first frame is the first drawn node. The final frame lands close to
    // the last drawn node (within one filter step), not beyond it.
    assert!(
        distance(&first[0], &nodes[1]) < 1e-3,
        "first frame {} is not at node 1",
        distance(&first[0], &nodes[1])
    );
    let end = first.last().expect("frames");
    assert!(
        distance(end, &nodes[4]) < 50.0,
        "last frame is {} m from the final drawn node",
        distance(end, &nodes[4])
    );
}

#[test]
fn a_closed_path_has_one_segment_per_node_and_more_frames() {
    let nodes = nodes();
    let open = expand(&nodes, &settings(), None, CELL, CELL);
    let mut closed_settings = settings();
    closed_settings.closed = 1;
    let closed = expand(&nodes, &closed_settings, None, CELL, CELL);

    assert!(closed.len() > open.len(), "closing adds the wrap segments");
    let segments: BTreeSet<i32> = closed.iter().map(|point| point.segment).collect();
    assert_eq!(
        segments,
        BTreeSet::from([0, 1, 2, 3, 4, 5]),
        "a closed six-node path visits every node as a segment start"
    );
}

#[test]
fn a_ground_path_sits_at_the_clearance_above_the_sampled_terrain() {
    let mut grid = Grid::new(24, 24);
    for row in 0..=grid.height() {
        for col in 0..=grid.width() {
            grid.set(row, col, (row as i16 * 7 + col as i16 * 5) - 40);
        }
    }
    let settings = PathSettings {
        path_type: 3,
        clearance: 30.0,
        smooth: 0,
        ..settings()
    };
    let points = expand(&nodes(), &settings, Some(&grid), CELL, CELL);
    assert!(!points.is_empty());
    for point in &points {
        let ground = terrain_at(&grid, CELL, CELL, f64::from(point.x), f64::from(point.y));
        assert_eq!(
            f64::from(point.z),
            f64::from(ground) + settings.clearance,
            "ground path at ({}, {})",
            point.x,
            point.y
        );
    }
}

#[test]
fn a_node_target_is_propagated_to_the_segment_frames() {
    let mut nodes = nodes();
    nodes[2].target_state = 1;
    nodes[2].target_x = 2000.0;
    nodes[2].target_y = 500.0;
    nodes[2].target_z = 250.0;
    let points = expand(&nodes, &settings(), None, CELL, CELL);

    let with_target: Vec<&PathPoint> = points.iter().filter(|point| point.has_target).collect();
    assert!(
        !with_target.is_empty(),
        "the segment ending at the target node carries a look-at target"
    );
    for point in with_target {
        assert!(point.target_x.is_finite());
        assert!(point.target_y.is_finite());
        assert!(point.target_z.is_finite());
    }
}

#[test]
fn fewer_than_four_nodes_produce_no_frames() {
    for count in 0..4 {
        let nodes = &nodes()[..count];
        let points = expand(nodes, &settings(), None, CELL, CELL);
        assert!(points.is_empty(), "{count} nodes must produce no frames");
    }
}
