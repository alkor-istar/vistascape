//! File-format codecs (docs/formats/).
//!
//! * [`scene`] — `.V4S` / `.SCM` / Vista `.DEM` read + write, byte-identical;
//! * [`rows`] — PackBits, elevation delta rows, row framing;
//! * [`header`] — the fixed header field tables and their (de)serialisation;
//! * [`pcx`] — 8-bit ZSoft PCX, the container of a `.CLD`;
//! * [`image`] — the texture image decoders (BMP, TGA, PCX → RGBA8);
//! * [`heightdata`] — modern height data (ESRI ASCII, USGS ASCII DEM) → grid;
//! * [`cld`] — cloud patterns;
//! * [`v4s_fields`] — GENERATED header field table (do not edit).

pub mod cld;
pub mod header;
pub mod heightdata;
pub mod image;
pub mod pcx;
pub mod rows;
pub mod scene;
pub mod v4s_fields;

pub use cld::CloudPattern;
pub use scene::{Dtype, Grid, Scene};
