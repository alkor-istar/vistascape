//! Native integration tests for the M0 kernel surface.
//!
//! These run with `cargo test` (no browser) and cover the crate's public
//! version and byte-buffer echo contract.

use vistascape_kernel::{ping, version};

#[test]
fn version_matches_crate_version() {
    assert_eq!(version(), env!("CARGO_PKG_VERSION"));
}

#[test]
fn ping_round_trips_one_megabyte() {
    let input: Vec<u8> = (0..1024 * 1024).map(|i| (i % 251) as u8).collect();
    let output = ping(&input);
    assert_eq!(output.len(), input.len());
    assert_eq!(output, input);
}

#[test]
fn ping_does_not_mutate_input() {
    let input = vec![1u8, 2, 3, 4, 5];
    let _ = ping(&input);
    assert_eq!(input, vec![1u8, 2, 3, 4, 5]);
}
