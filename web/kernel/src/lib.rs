//! VistaScape web port — compute kernel.
//!
//! Everything here is a pure function over typed arrays so it runs identically
//! natively (`cargo test`) and in the browser (`wasm32-unknown-unknown` through
//! wasm-bindgen): the file format codecs (`formats`), the fractal generator
//! (`generation`), the terrain edit-log tools (`terrain`), the elevation
//! exports (`export`), the colour/shade maps, the atmosphere tables
//! (`atmosphere`), water (`water`), trees (`trees`), the texture table
//! (`textures`), objects (`objects`), the camera path expansion (`path`) and
//! the wasm surface the worker calls (`api`). See docs/architecture.md §3.

use wasm_bindgen::prelude::*;

pub mod api;
pub mod atmosphere;
pub mod cloud_noise;
pub mod coloring;
pub mod export;
pub mod formats;
pub mod generation;
pub mod grid;
pub mod objects;
pub mod ocean;
pub mod path;
pub mod progress;
pub mod shading;
pub mod sky;
pub mod terrain;
pub mod textures;
pub mod trees;
pub mod water;
pub mod water_tools;

/// Kernel version, taken from `Cargo.toml` so the status bar cannot drift.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// Version string shown in the app's status bar.
#[wasm_bindgen]
pub fn version() -> String {
    VERSION.to_owned()
}

/// Echo a byte buffer back unchanged: the worker-boundary round-trip check.
#[wasm_bindgen]
pub fn ping(buf: &[u8]) -> Vec<u8> {
    buf.to_vec()
}

/// Parse a `.V4S` / `.SCM` / Vista `.DEM` file into the worker-boundary
/// container: a 4-byte little-endian JSON length, the JSON meta block (see
/// [`formats::scene`]) and the grid payloads.
#[wasm_bindgen]
pub fn parse_v4s(data: &[u8]) -> Result<Vec<u8>, JsValue> {
    formats::Scene::from_bytes(data)
        .and_then(|scene| scene.to_container())
        .map_err(|e| JsValue::from_str(&e))
}

/// Serialise a container produced by [`parse_v4s`] (possibly edited) back to
/// `.V4S`/`.SCM`/Vista `.DEM` bytes.
#[wasm_bindgen]
pub fn write_v4s(container: &[u8]) -> Result<Vec<u8>, JsValue> {
    formats::Scene::from_container(container)
        .and_then(|scene| scene.to_bytes())
        .map_err(|e| JsValue::from_str(&e))
}

/// Install the panic hook so Rust panics show up in the browser console.
/// Called by the worker in debug builds only.
#[wasm_bindgen]
pub fn init_panic_hook() {
    #[cfg(target_arch = "wasm32")]
    console_error_panic_hook::set_once();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_is_not_empty() {
        assert!(!version().is_empty());
        assert_eq!(version(), VERSION);
    }

    #[test]
    fn ping_echoes_empty() {
        assert_eq!(ping(&[]), Vec::<u8>::new());
    }

    #[test]
    fn ping_echoes_pattern() {
        let input: Vec<u8> = (0..=255u8).cycle().take(4096).collect();
        assert_eq!(ping(&input), input);
    }
}
