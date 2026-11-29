//! Modern height-data import: ESRI ASCII grids and USGS ASCII DEMs.
//!
//! Spec: `docs/formats/dem.md` § *Modern height-data import*. Both parsers
//! return a north-up raster in **grid order** (row 0 = the southernmost row,
//! the layout [`crate::grid::Grid`] uses: `y = row · dy`, terrain.md rule 1)
//! and [`HeightRaster::into_import`] turns it into the working grid the
//! `imported` scene source carries: samples `0..W-1`, `0..H-1` of a
//! `(H+1)·(W+1)` buffer, with the last row/column replicated as the border.
//!
//! The 16-bit PNG and GeoTIFF decoders live in `web/src/io/heightImage.ts`:
//! they need the platform's zlib (`DecompressionStream`, the same decompressor
//! the browser uses for every PNG) and only hand the kernel float samples
//! through [`crate::api::height_grid_from_values`].
//!
//! Rejected variants (clear error, never a silent guess):
//! * ESRI ASCII without `ncols`/`nrows`/`cellsize`, or with the wrong value
//!   count;
//! * USGS DEM geographic (arc-second) grids — VistaScape's spacing is metres;
//!   reproject to UTM first;
//! * USGS DEM units other than feet/metres;
//! * anything larger than the kernel's 4096-cell tier.

use crate::grid::{Grid, MAX_SIZE};

/// The "no data" sentinel the renderer and the colour pass skip (`-0x8000`).
pub const NODATA: i16 = -0x8000;

/// Guard against a corrupt header asking for an enormous allocation.
const MAX_SAMPLES: usize = (MAX_SIZE + 1) * (MAX_SIZE + 1);

/// A parsed height raster, north-up in grid order (row 0 = south).
#[derive(Clone, Debug, PartialEq)]
pub struct HeightRaster {
    /// Columns (east–west samples).
    pub width: usize,
    /// Rows (south→north samples).
    pub height: usize,
    /// Elevations in **metres**, row-major, row 0 = south. A `NODATA` sample is
    /// stored as `f64::NAN` so [`Self::into_import`] can map it to the sentinel.
    pub values: Vec<f64>,
    pub cell_x: f64,
    pub cell_y: f64,
    pub origin_x: f64,
    pub origin_y: f64,
    /// The quadrangle / grid name the file declares, if any.
    pub name: String,
    /// Human label for the status bar (`docs/formats/dem.md`).
    pub format: String,
    pub warnings: Vec<String>,
}

impl HeightRaster {
    fn validate(&self) -> Result<(), String> {
        if self.width < 2 || self.height < 2 {
            return Err(format!(
                "{} raster is {}×{} samples; at least 2×2 is needed",
                self.format, self.width, self.height
            ));
        }
        if self.width > MAX_SIZE + 1 || self.height > MAX_SIZE + 1 {
            return Err(format!(
                "{} raster is {}×{} samples; the largest landscape is {}×{}",
                self.format,
                self.width,
                self.height,
                MAX_SIZE + 1,
                MAX_SIZE + 1
            ));
        }
        if self.values.len() != self.width * self.height {
            return Err(format!(
                "{} raster has {} samples, expected {} for {}×{}",
                self.format,
                self.values.len(),
                self.width * self.height,
                self.width,
                self.height
            ));
        }
        if !(self.cell_x.is_finite() && self.cell_x > 0.0) {
            return Err(format!(
                "{} cell width {} is invalid",
                self.format, self.cell_x
            ));
        }
        if !(self.cell_y.is_finite() && self.cell_y > 0.0) {
            return Err(format!(
                "{} cell height {} is invalid",
                self.format, self.cell_y
            ));
        }
        Ok(())
    }

    /// Turn the raster into the working grid the `imported` source carries.
    pub fn into_import(self) -> Result<HeightImport, String> {
        self.validate()?;
        let w = self.width - 1;
        let h = self.height - 1;
        let mut grid = Grid::new(w, h);
        let mut nodata = 0usize;
        for row in 0..self.height {
            for col in 0..self.width {
                let value = self.values[row * self.width + col];
                let sample = if value.is_nan() {
                    nodata += 1;
                    NODATA
                } else {
                    // The renderer's import paths truncate toward zero
                    // (`ftol`), and `-0x8000` is reserved for no data.
                    value.trunc().clamp(-32767.0, 32767.0) as i16
                };
                grid.set(row, col, sample);
            }
        }
        // The buffer's last row/column are real storage: replicate the edge so
        // the border ring is continuous (the V4S loader reads whatever the file
        // stores there; a raster has no separate border samples).
        for row in 0..=h {
            grid.set(row, w + 1, grid.get(row, w));
        }
        for col in 0..=w + 1 {
            grid.set(h + 1, col, grid.get(h, col));
        }
        let (min, max) = range_skip_nodata(&grid);
        let mut warnings = self.warnings;
        if nodata > 0 {
            warnings.push(format!(
                "{nodata} no-data sample{} imported as the -32768 sentinel",
                if nodata == 1 { "" } else { "s" }
            ));
        }
        Ok(HeightImport {
            grid,
            min,
            max,
            cell_x: self.cell_x,
            cell_y: self.cell_y,
            origin_x: self.origin_x,
            origin_y: self.origin_y,
            name: self.name,
            format: self.format,
            warnings,
            nodata,
        })
    }
}

/// The result of a height-data import: the grid plus the scene metadata.
#[derive(Clone, Debug, PartialEq)]
pub struct HeightImport {
    pub grid: Grid,
    pub min: i16,
    pub max: i16,
    pub cell_x: f64,
    pub cell_y: f64,
    pub origin_x: f64,
    pub origin_y: f64,
    pub name: String,
    pub format: String,
    pub warnings: Vec<String>,
    pub nodata: usize,
}

/// The elevation range of the whole buffer, ignoring the `-0x8000` sentinel.
fn range_skip_nodata(grid: &Grid) -> (i16, i16) {
    let mut min = i16::MAX;
    let mut max = i16::MIN;
    for &value in grid.data() {
        if value == NODATA {
            continue;
        }
        min = min.min(value);
        max = max.max(value);
    }
    if min > max {
        (0, 0)
    } else {
        (min, max)
    }
}

/// Parse a height file by the explicit import format.
///
/// `format` is `esri-ascii` or `usgs-ascii` (the File ▸ Import menu item, not
/// sniffing: a `.dem` is also the VistaScape container, docs/formats/dem.md).
pub fn parse_height_data(data: &[u8], format: &str) -> Result<HeightImport, String> {
    let raster = match format {
        "esri-ascii" => parse_esri_ascii(data)?,
        "usgs-ascii" => parse_usgs_ascii(data)?,
        other => return Err(format!("unknown height-data format {other:?}")),
    };
    raster.into_import()
}

/// Decode bytes as latin-1 text (the USGS/ESRI headers are ASCII).
fn latin1(bytes: &[u8]) -> String {
    bytes.iter().map(|&byte| byte as char).collect()
}

// --- ESRI ASCII grid --------------------------------------------------------

/// Parse an ESRI/ArcInfo ASCII grid (`ncols`, `nrows`, `cellsize`,
/// `NODATA_value`, then north-to-south rows). Units are metres: the format
/// declares none, and legacy converter applies no conversion either (dem.md).
pub fn parse_esri_ascii(data: &[u8]) -> Result<HeightRaster, String> {
    let text = latin1(data);
    let mut header: Vec<(String, String)> = Vec::new();
    let mut body: Vec<&str> = Vec::new();
    let mut in_body = false;
    for line in text.lines().map(str::trim_end) {
        if line.trim().is_empty() {
            continue;
        }
        if in_body {
            body.push(line);
            continue;
        }
        let mut parts = line.split_whitespace();
        let key = parts.next().unwrap_or("");
        let lower = key.to_ascii_lowercase();
        let known = matches!(
            lower.as_str(),
            "ncols"
                | "nrows"
                | "xllcorner"
                | "yllcorner"
                | "xllcenter"
                | "yllcenter"
                | "cellsize"
                | "nodata_value"
        );
        if known {
            match parts.next() {
                Some(value) => header.push((lower, value.to_string())),
                None => return Err(format!("ESRI ASCII header {key} has no value")),
            }
        } else {
            in_body = true;
            body.push(line);
        }
    }
    let number = |key: &str| -> Option<f64> {
        header
            .iter()
            .find(|(name, _)| name == key)
            .and_then(|(_, value)| value.parse::<f64>().ok())
    };

    let width = number("ncols").ok_or_else(|| "ESRI ASCII grid has no ncols".to_string())? as i64;
    let height = number("nrows").ok_or_else(|| "ESRI ASCII grid has no nrows".to_string())? as i64;
    if width < 2 || height < 2 {
        return Err(format!(
            "ESRI ASCII grid is {width}×{height} samples; at least 2×2 is needed"
        ));
    }
    let cellsize =
        number("cellsize").ok_or_else(|| "ESRI ASCII grid has no cellsize".to_string())?;
    if !(cellsize.is_finite() && cellsize > 0.0) {
        return Err(format!("ESRI ASCII grid cellsize {cellsize} is invalid"));
    }
    if width as usize > MAX_SIZE + 1 || height as usize > MAX_SIZE + 1 {
        return Err(format!(
            "ESRI ASCII grid is {width}×{height} samples; the largest landscape is {}×{}",
            MAX_SIZE + 1,
            MAX_SIZE + 1
        ));
    }
    let nodata = number("nodata_value");
    let half = cellsize / 2.0;
    let origin_x = number("xllcorner")
        .or_else(|| number("xllcenter").map(|v| v - half))
        .unwrap_or(0.0);
    let origin_y = number("yllcorner")
        .or_else(|| number("yllcenter").map(|v| v - half))
        .unwrap_or(0.0);

    let expected = (width as usize) * (height as usize);
    if expected > MAX_SAMPLES {
        return Err(format!(
            "ESRI ASCII grid is {width}×{height} samples; the largest landscape is {}×{}",
            MAX_SIZE + 1,
            MAX_SIZE + 1
        ));
    }
    let mut samples = Vec::with_capacity(expected);
    for line in body {
        for token in line.split_whitespace() {
            let value = token
                .parse::<f64>()
                .map_err(|_| format!("ESRI ASCII grid value {token:?} is not a number"))?;
            samples.push(value);
        }
    }
    if samples.len() != expected {
        return Err(format!(
            "ESRI ASCII grid has {} values, expected {expected} for {width}×{height}",
            samples.len()
        ));
    }
    if let Some(missing) = samples.iter().position(|v| !v.is_finite()) {
        return Err(format!(
            "ESRI ASCII grid value #{} is not finite",
            missing + 1
        ));
    }

    // The file runs north → south; the grid runs south → north (terrain.md
    // rule 1). Flip vertically and map NODATA to the NaN sentinel.
    let (width, height) = (width as usize, height as usize);
    let values = samples
        .chunks_exact(width)
        .rev()
        .flatten()
        .map(|&value| {
            if nodata.is_some_and(|flag| value == flag) {
                f64::NAN
            } else {
                value
            }
        })
        .collect();

    Ok(HeightRaster {
        width,
        height,
        values,
        cell_x: cellsize,
        cell_y: cellsize,
        origin_x,
        origin_y,
        name: String::new(),
        format: "ESRI ASCII grid".to_string(),
        warnings: vec![
            "ESRI ASCII grids declare no horizontal unit; cell size and origin are taken as metres"
                .to_string(),
        ],
    })
}

// --- USGS ASCII DEM ---------------------------------------------------------

/// Fixed-field numbers in the A record (USGS DEM Data Users Guide 5,
/// appendix A). GDAL's `usgsdemdataset.cpp` reads the same offsets.
const A_PATTERN: usize = 150;
const A_COORD_SYSTEM: usize = 156;
const A_GROUND_UNIT: usize = 528;
const A_ELEV_UNIT: usize = 534;
const A_CORNER_SW: usize = 546;
const A_CORNER_BYTES: usize = 24;
const A_X_RES: usize = 816;
const A_Y_RES: usize = 828;
const A_Z_RES: usize = 840;
const A_ROWS: usize = 852;
const A_COLS: usize = 858;

/// A fixed-width integer in the A record (`I6`), blank-tolerant.
fn fixed_int(bytes: &[u8], offset: usize, len: usize) -> Option<i64> {
    let slice = bytes.get(offset..offset + len)?;
    let text = latin1(slice);
    let text = text.trim();
    if text.is_empty() {
        return None;
    }
    text.parse::<i64>().ok()
}

/// A fixed-width Fortran float (`E12.6`, `D24.15`): `D` exponents are valid.
fn fixed_float(bytes: &[u8], offset: usize, len: usize) -> Option<f64> {
    let slice = bytes.get(offset..offset + len)?;
    let text = latin1(slice).replace('D', "E").replace('d', "e");
    let text = text.trim();
    if text.is_empty() {
        return None;
    }
    text.parse::<f64>().ok()
}

/// A cursor over the B-record text: whitespace-separated integers and the
/// fixed 24-character doubles of a profile header.
struct Cursor<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> Cursor<'a> {
    fn skip_space(&mut self) {
        while self.pos < self.bytes.len() && self.bytes[self.pos].is_ascii_whitespace() {
            self.pos += 1;
        }
    }

    fn eof(&mut self) -> bool {
        self.skip_space();
        self.pos >= self.bytes.len()
    }

    fn read_int(&mut self) -> Result<i64, String> {
        self.skip_space();
        let start = self.pos;
        if self.pos < self.bytes.len()
            && (self.bytes[self.pos] == b'-' || self.bytes[self.pos] == b'+')
        {
            self.pos += 1;
        }
        let digits = self.pos;
        while self.pos < self.bytes.len() && self.bytes[self.pos].is_ascii_digit() {
            self.pos += 1;
        }
        if self.pos == digits {
            return Err(format!(
                "USGS ASCII DEM: expected an integer at byte {}",
                start
            ));
        }
        // Sign and ASCII digits only, so the slice is valid UTF-8.
        std::str::from_utf8(&self.bytes[start..self.pos])
            .unwrap_or_default()
            .parse::<i64>()
            .map_err(|_| format!("USGS ASCII DEM: bad integer at byte {start}"))
    }

    fn read_fixed_float(&mut self, len: usize) -> Result<f64, String> {
        if self.pos + len > self.bytes.len() {
            return Err(format!(
                "USGS ASCII DEM: profile header runs past the file at byte {}",
                self.pos
            ));
        }
        let value = fixed_float(self.bytes, self.pos, len).unwrap_or(0.0);
        self.pos += len;
        Ok(value)
    }

    /// Pad to the next record boundary (a profile can end before its 1024-byte
    /// block does; the remainder is blank or junk, GDAL skips it the same way).
    fn align(&mut self, record: usize) {
        let next = self.pos.div_ceil(record) * record;
        if next > self.pos && next <= self.bytes.len() {
            self.pos = next;
        }
    }
}

/// Parse a USGS ASCII DEM (`A` record, `B` profiles, optional `C` record).
///
/// Supports the new 1024-byte A record (elements 1–16, units and scales at
/// their fixed offsets) and the old 864-byte one, UTM/State Plane projections,
/// and feet or metres. Geographic (arc-second) DEMs are rejected: their spacing
/// is not metres.
pub fn parse_usgs_ascii(data: &[u8]) -> Result<HeightRaster, String> {
    if data.len() < 864 {
        return Err("USGS ASCII DEM is shorter than its 864-byte A record".to_string());
    }
    // "Record type A" is the record's name, not a byte: element 1 (bytes
    // 0..40) is the quadrangle name. Identify the file the way GDAL's
    // `USGSDEMDataset::Identify` does: the elevation pattern code (element 6,
    // byte 150) is 1 or 4 and the ground reference system (element 7, byte
    // 156) is one of 0..3 or -9999.
    let pattern = fixed_int(data, A_PATTERN, 6);
    let reference = fixed_int(data, A_COORD_SYSTEM, 6);
    if !matches!(pattern, Some(1) | Some(4)) || !matches!(reference, Some(0..=3) | Some(-9999)) {
        return Err(
            "this is not a USGS ASCII DEM (its A record has no valid pattern code at byte 150 \
             and reference system at byte 156)"
                .to_string(),
        );
    }
    let rows_element = fixed_int(data, A_ROWS, 6);
    let cols_element = fixed_int(data, A_COLS, 6);
    // Old unblocked files start the first B record right after the 864-byte A
    // record; GDAL detects them by reading "1 1" (row, column) at byte 864
    // without running into the next 1024-byte block. Everything else is the
    // blocked format with the first B record at 1024.
    let unblocked = {
        let mut probe = Cursor {
            bytes: data,
            pos: 864,
        };
        let row = probe.read_int().ok();
        let column = probe.read_int().ok();
        probe.pos < 1024 && row == Some(1) && column == Some(1)
    };
    let new_format = !unblocked;
    let mut header_size = if new_format { 1024 } else { 864 };
    let mut record = 1024usize;
    if new_format {
        // Some files use 1025-byte records ending with a newline, or CRLF.
        if data.get(1024) == Some(&b'\n') && data.get(2049) == Some(&b'\n') {
            header_size = 1025;
            record = 1025;
        } else if data.get(1024) == Some(&b'\r')
            && data.get(1025) == Some(&b'\n')
            && data.get(2050) == Some(&b'\r')
            && data.get(2051) == Some(&b'\n')
        {
            header_size = 1026;
            record = 1026;
        }
    }

    let coord_system = reference.unwrap_or(-9999);
    if coord_system != 1 && coord_system != 2 && coord_system != -9999 {
        return Err(format!(
            "USGS ASCII DEM ground planimetric reference system {coord_system} \
             (0 = geographic) is not supported; reproject the DEM to UTM first"
        ));
    }
    let ground_unit = fixed_int(data, A_GROUND_UNIT, 6).unwrap_or(2);
    let elev_unit = fixed_int(data, A_ELEV_UNIT, 6).unwrap_or(2);
    let horizontal_factor = match ground_unit {
        1 => 0.3048,
        2 => 1.0,
        other => {
            return Err(format!(
                "USGS ASCII DEM ground unit code {other} is not supported \
                 (1 = feet, 2 = metres; arc-seconds mean a geographic grid)"
            ))
        }
    };
    let vertical_factor = match elev_unit {
        1 => 0.3048,
        2 => 1.0,
        other => {
            return Err(format!(
                "USGS ASCII DEM elevation unit code {other} is not supported (1 = feet, 2 = metres)"
            ))
        }
    };
    let cell_x = fixed_float(data, A_X_RES, 12)
        .ok_or_else(|| "USGS ASCII DEM has no X resolution (element 15)".to_string())?;
    let cell_y = fixed_float(data, A_Y_RES, 12)
        .ok_or_else(|| "USGS ASCII DEM has no Y resolution (element 15)".to_string())?;
    let z_res = fixed_float(data, A_Z_RES, 12).unwrap_or(1.0);
    let cell_x = cell_x * horizontal_factor;
    let cell_y = cell_y * horizontal_factor;

    // Four 24-character corners: SW, NW, NE, SE.
    let corner = |index: usize, axis: usize| -> Option<f64> {
        fixed_float(
            data,
            A_CORNER_SW + (index * 2 + axis) * A_CORNER_BYTES,
            A_CORNER_BYTES,
        )
    };
    let sw_x = corner(0, 0).unwrap_or(0.0) * horizontal_factor;
    let sw_y = corner(0, 1).unwrap_or(0.0) * horizontal_factor;
    let se_y = corner(3, 1).unwrap_or(sw_y) * horizontal_factor;
    let nw_y = corner(1, 1).unwrap_or(sw_y) * horizontal_factor;
    let south = sw_y.min(se_y);
    let north = nw_y.max(corner(2, 1).unwrap_or(nw_y) * horizontal_factor);

    let profiles = cols_element.unwrap_or(0);
    if profiles < 2 {
        return Err("USGS ASCII DEM declares fewer than 2 columns".to_string());
    }
    let width = profiles as usize;
    let height = match rows_element {
        Some(rows) if rows >= 2 => rows as usize,
        _ => {
            let span = north - south;
            if !(span.is_finite() && span > 0.0) || !cell_y.is_finite() || cell_y <= 0.0 {
                return Err(
                    "USGS ASCII DEM has no row count and no usable corner extent".to_string(),
                );
            }
            // `as usize` saturates; a huge extent must hit the size check
            // below, not wrap to a zero-row landscape.
            ((span / cell_y).round() as usize).saturating_add(1)
        }
    };
    if width > MAX_SIZE + 1 || height > MAX_SIZE + 1 {
        return Err(format!(
            "USGS ASCII DEM is {width}×{height} samples; the largest landscape is {}×{}",
            MAX_SIZE + 1,
            MAX_SIZE + 1
        ));
    }
    let expected = width * height;
    if expected > MAX_SAMPLES {
        return Err("USGS ASCII DEM is too large".to_string());
    }

    let mut values = vec![f64::NAN; expected];
    let mut filled = 0usize;
    let mut cursor = Cursor {
        bytes: data,
        pos: header_size,
    };
    for profile in 0..width {
        if cursor.eof() {
            break;
        }
        // B record: row number, column number, points in this profile, 1.
        let _row_number = cursor.read_int()?;
        let column_number = cursor.read_int()?;
        let points = cursor.read_int()?;
        let _columns_here = cursor.read_int()?;
        let _x_start = cursor.read_fixed_float(A_CORNER_BYTES)?;
        let y_start = cursor.read_fixed_float(A_CORNER_BYTES)? * horizontal_factor;
        let elev_offset = cursor.read_fixed_float(A_CORNER_BYTES)?;
        let _min = cursor.read_fixed_float(A_CORNER_BYTES)?;
        let _max = cursor.read_fixed_float(A_CORNER_BYTES)?;
        if points < 0 {
            return Err(format!(
                "USGS ASCII DEM profile {} has {points} points",
                profile + 1
            ));
        }
        let points = points as usize;
        let column = if column_number >= 1 {
            (column_number - 1) as usize
        } else {
            profile
        };
        if column >= width {
            return Err(format!(
                "USGS ASCII DEM profile {} is for column {column_number}, past the {width} declared columns",
                profile + 1
            ));
        }
        let row_start = if cell_y > 0.0 {
            ((y_start - south) / cell_y).round().max(0.0) as usize
        } else {
            0
        };
        for index in 0..points {
            let raw = cursor.read_int()?;
            // A profile starting past the grid (or so far that the row
            // index would overflow) is dropped point by point; it must not
            // wrap around and write from row 0.
            let row = match row_start.checked_add(index) {
                Some(row) if row < height => row,
                _ => continue,
            };
            let value = if raw <= -32767 {
                f64::NAN
            } else {
                (raw as f64 * z_res + elev_offset) * vertical_factor
            };
            let slot = row * width + column;
            if values[slot].is_nan() && !value.is_nan() {
                filled += 1;
            }
            values[slot] = value;
        }
        if new_format {
            cursor.align(record);
        }
    }
    if filled == 0 {
        return Err(
            "USGS ASCII DEM has no elevation profiles (expected B records after the A record)"
                .to_string(),
        );
    }
    // Missing profiles are a normal USGS condition (the "missing profile
    // case"); the unfilled cells stay no-data and are reported as a warning.
    let mut warnings = Vec::new();
    if filled < expected {
        warnings.push(format!(
            "{} of {expected} cells are void in the USGS DEM",
            expected - filled
        ));
    }
    if ground_unit == 1 || elev_unit == 1 {
        warnings.push("USGS DEM feet were converted to metres (× 0.3048)".to_string());
    }
    // Elements 1–2 plus filler (bytes 0..135): file name and free text.
    let name = latin1(&data[..135])
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    Ok(HeightRaster {
        width,
        height,
        values,
        cell_x,
        cell_y,
        origin_x: sw_x,
        origin_y: south,
        name,
        format: "USGS ASCII DEM".to_string(),
        warnings,
    })
}

/// Build the working grid from float samples in metres (the 16-bit PNG and
/// GeoTIFF decoders' entry point). Row 0 is the southernmost row; a NaN is
/// no data.
pub fn height_grid_from_values(
    values: Vec<f32>,
    width: usize,
    height: usize,
    cell_x: f64,
    cell_y: f64,
    origin_x: f64,
    origin_y: f64,
) -> Result<HeightImport, String> {
    if values.len() != width * height {
        return Err(format!(
            "height raster has {} samples, expected {} for {width}×{height}",
            values.len(),
            width * height
        ));
    }
    HeightRaster {
        width,
        height,
        values: values.into_iter().map(|v| v as f64).collect(),
        cell_x,
        cell_y,
        origin_x,
        origin_y,
        name: String::new(),
        format: "height raster".to_string(),
        warnings: Vec::new(),
    }
    .into_import()
}

#[cfg(test)]
mod tests {
    use super::*;

    // --- ESRI ASCII ---------------------------------------------------------

    fn esri_grid() -> Vec<u8> {
        // North row first: 1 2 3 / 4 5 6 / 7 8 -9999 (south row last).
        b"ncols 3\nnrows 3\nxllcorner 500000\nyllcorner 4000000\ncellsize 30\n\
NODATA_value -9999\n1 2 3\n4 5 6\n7 8 -9999\n"
            .to_vec()
    }

    #[test]
    fn esri_ascii_parses_dimensions_spacing_and_origin() {
        let raster = parse_esri_ascii(&esri_grid()).expect("parses");
        assert_eq!((raster.width, raster.height), (3, 3));
        assert_eq!((raster.cell_x, raster.cell_y), (30.0, 30.0));
        assert_eq!((raster.origin_x, raster.origin_y), (500000.0, 4000000.0));
    }

    #[test]
    fn esri_ascii_flips_rows_so_row_zero_is_south() {
        let import = parse_height_data(&esri_grid(), "esri-ascii").expect("imports");
        // The file's last line is the southern row; it becomes row 0.
        assert_eq!(
            import.grid.get(0, 0),
            7,
            "south-west sample comes from the file's last row"
        );
        assert_eq!(import.grid.get(0, 1), 8);
        assert_eq!(import.grid.get(0, 2), NODATA);
        assert_eq!(import.grid.get(2, 0), 1, "north row is the last grid row");
        assert_eq!(import.grid.get(2, 2), 3);
        // The working grid is W-1 × H-1 with the border replicated.
        assert_eq!((import.grid.width(), import.grid.height()), (2, 2));
        assert_eq!(import.grid.get(3, 3), import.grid.get(2, 2));
        assert_eq!(import.grid.get(3, 0), import.grid.get(2, 0));
    }

    #[test]
    fn esri_ascii_reports_the_data_range_without_the_sentinel() {
        let import = parse_height_data(&esri_grid(), "esri-ascii").expect("imports");
        assert_eq!((import.min, import.max), (1, 8));
        assert_eq!(import.nodata, 1);
        assert!(import.warnings.iter().any(|w| w.contains("no-data")));
    }

    #[test]
    fn esri_ascii_rejects_a_missing_cellsize() {
        let data = b"ncols 2\nnrows 2\n1 2\n3 4\n";
        let error = parse_esri_ascii(data).expect_err("rejects");
        assert!(error.contains("cellsize"), "{error}");
    }

    #[test]
    fn esri_ascii_rejects_a_wrong_value_count() {
        let data = b"ncols 2\nnrows 2\ncellsize 30\n1 2\n3\n";
        let error = parse_esri_ascii(data).expect_err("rejects");
        assert!(error.contains("expected 4"), "{error}");
    }

    #[test]
    fn esri_ascii_accepts_xllcenter_and_yllcenter() {
        let data = b"ncols 2\nnrows 2\nxllcenter 100\nyllcenter 200\ncellsize 10\n1 2\n3 4\n";
        let raster = parse_esri_ascii(data).expect("parses");
        assert_eq!((raster.origin_x, raster.origin_y), (95.0, 195.0));
    }

    // --- USGS ASCII ---------------------------------------------------------

    /// The B-record and A-record layouts a fixture can use.
    #[derive(Clone, Copy, PartialEq)]
    enum UsgsLayout {
        /// 1024-byte A record, every B profile padded to a 1024-byte block.
        Blocked,
        /// Old 864-byte A record with the B profiles streamed right after it.
        Unblocked,
    }

    /// A 1024-byte blocked file: A record plus B profiles. Values are placed
    /// at the documented offsets so the offsets themselves are part of the test.
    fn usgs_file(elev_unit: i64, values: &[[i64; 3]], rows: usize) -> Vec<u8> {
        usgs_file_with(UsgsLayout::Blocked, elev_unit, values, rows)
    }

    fn usgs_file_with(
        layout: UsgsLayout,
        elev_unit: i64,
        values: &[[i64; 3]],
        rows: usize,
    ) -> Vec<u8> {
        let a_size = match layout {
            UsgsLayout::Blocked => 1024,
            UsgsLayout::Unblocked => 864,
        };
        let mut a = vec![b' '; a_size];
        let mut put = |offset: usize, text: &str| {
            let bytes = text.as_bytes();
            a[offset..offset + bytes.len()].copy_from_slice(bytes);
        };
        // Element 1 is the quadrangle name; "A" is only the record's name.
        put(0, "SAN JOSE EAST, CA");
        put(40, "TEST QUADRANGLE");
        put(144, "     1"); // DEM level code
        put(150, "     1"); // elevation pattern: regular
        put(156, "     1"); // UTM
        put(162, "    14");
        put(528, "     2"); // ground units: metres
        put(534, &format!("{elev_unit:>6}"));
        put(546, "   500000.000000000000");
        put(570, "  4000000.000000000000");
        put(594, "   500000.000000000000");
        put(618, "  4000090.000000000000");
        put(642, "   500090.000000000000");
        put(666, "  4000090.000000000000");
        put(690, "   500090.000000000000");
        put(714, "  4000000.000000000000");
        put(738, "    -100.000000000000");
        put(762, "    9999.000000000000");
        put(816, "   30.000000");
        put(828, "   30.000000");
        put(840, "    1.000000");
        put(852, &format!("{rows:>6}"));
        put(858, "     3");
        let mut out = a;
        for (col, column) in values.iter().enumerate() {
            let mut b = Vec::new();
            let mut push = |text: String| b.extend_from_slice(text.as_bytes());
            push(format!("{:>6}", 1)); // row number
            push(format!("{:>6}", col + 1)); // column number
            push(format!("{:>6}", rows)); // points in the profile
            push(format!("{:>6}", 1)); // columns here
            push(format!("{:>24.15}", 500000.0 + col as f64 * 30.0));
            push(format!("{:>24.15}", 4000000.0));
            push(format!("{:>24.15}", 0.0));
            push(format!("{:>24.15}", -100.0));
            push(format!("{:>24.15}", 9999.0));
            for value in column.iter().take(rows) {
                push(format!("{value:>6}"));
            }
            if layout == UsgsLayout::Blocked {
                b.resize(1024, b' ');
            }
            out.extend_from_slice(&b);
        }
        out
    }

    #[test]
    fn usgs_ascii_parses_the_header_and_profiles() {
        // West→east profiles, south→north values.
        let values = [[10, 20, 30], [40, 50, 60], [70, 80, 90]];
        let import = parse_height_data(&usgs_file(2, &values, 3), "usgs-ascii").expect("imports");
        assert_eq!((import.grid.width(), import.grid.height()), (2, 2));
        assert_eq!((import.cell_x, import.cell_y), (30.0, 30.0));
        assert_eq!((import.origin_x, import.origin_y), (500000.0, 4000000.0));
        // Row 0 = south, column 0 = west.
        assert_eq!(import.grid.get(0, 0), 10);
        assert_eq!(import.grid.get(1, 0), 20);
        assert_eq!(import.grid.get(2, 0), 30);
        assert_eq!(import.grid.get(0, 1), 40);
        assert_eq!(import.grid.get(2, 2), 90);
        assert_eq!((import.min, import.max), (10, 90));
        assert_eq!(import.name, "SAN JOSE EAST, CA TEST QUADRANGLE");
    }

    #[test]
    fn usgs_ascii_reads_the_old_unblocked_layout() {
        let values = [[10, 20, 30], [40, 50, 60], [70, 80, 90]];
        let data = usgs_file_with(UsgsLayout::Unblocked, 2, &values, 3);
        assert!(data.len() < 1024 + 2 * 1024, "streamed, not blocked");
        let import = parse_height_data(&data, "usgs-ascii").expect("imports");
        assert_eq!(import.grid.get(0, 0), 10);
        assert_eq!(import.grid.get(2, 0), 30);
        assert_eq!(import.grid.get(0, 1), 40);
        assert_eq!(import.grid.get(2, 2), 90);
        assert_eq!(import.nodata, 0);
    }

    #[test]
    fn usgs_ascii_blocked_layout_ignores_a_record_elements_after_864() {
        // Elements 17+ (contour intervals, dates, datums) live in 864..1024 of
        // the new A record; they must not be mistaken for a B record.
        let values = [[10, 20, 30], [40, 50, 60], [70, 80, 90]];
        let mut data = usgs_file(2, &values, 3);
        data[864..890].copy_from_slice(b"   20 2    0 019871991 0 0");
        let import = parse_height_data(&data, "usgs-ascii").expect("imports");
        assert_eq!(import.grid.get(0, 0), 10);
        assert_eq!(import.grid.get(2, 2), 90);
    }

    #[test]
    fn usgs_ascii_rejects_a_file_without_a_usgs_a_record() {
        let mut data = usgs_file(2, &[[1, 2, 3], [4, 5, 6], [7, 8, 9]], 3);
        data[150..156].copy_from_slice(b"     7");
        let error = parse_usgs_ascii(&data).expect_err("rejects");
        assert!(error.contains("not a USGS ASCII DEM"), "{error}");
        let error = parse_usgs_ascii(&[b' '; 2048]).expect_err("rejects");
        assert!(error.contains("not a USGS ASCII DEM"), "{error}");
    }

    #[test]
    fn usgs_ascii_converts_feet_to_metres() {
        let values = [[1000, 2000, 3000], [0, 0, 0], [0, 0, 0]];
        let import = parse_height_data(&usgs_file(1, &values, 3), "usgs-ascii").expect("imports");
        // 1000 ft × 0.3048 = 304.8 m, truncated to 304.
        assert_eq!(import.grid.get(0, 0), 304);
        assert!(import.warnings.iter().any(|w| w.contains("feet")));
    }

    #[test]
    fn usgs_ascii_maps_the_void_value_to_the_sentinel() {
        let values = [[10, -32767, 30], [40, 50, 60], [70, 80, 90]];
        let import = parse_height_data(&usgs_file(2, &values, 3), "usgs-ascii").expect("imports");
        assert_eq!(import.grid.get(1, 0), NODATA);
        assert_eq!(import.nodata, 1);
    }

    #[test]
    fn usgs_ascii_rejects_a_geographic_ground_unit() {
        let mut data = usgs_file(2, &[[1, 2, 3], [4, 5, 6], [7, 8, 9]], 3);
        data[528..534].copy_from_slice(b"     3"); // arc-seconds
        let error = parse_usgs_ascii(&data).expect_err("rejects");
        assert!(error.contains("ground unit code 3"), "{error}");
    }

    #[test]
    fn usgs_ascii_drops_a_profile_whose_start_row_is_out_of_range() {
        // A y_start so far north that the start row saturates `usize`: the
        // row sum used to overflow (a debug trap) and, in release, wrap so the
        // profile was written from row 0. It must be dropped instead.
        let values = [[10, 20, 30], [40, 50, 60], [70, 80, 90]];
        let mut data = usgs_file(2, &values, 3);
        let y_start = 1024 + 1024 + 48; // profile 2's y_start (24 bytes)
        data[y_start..y_start + 24].copy_from_slice(format!("{:>24}", "1.0D+25").as_bytes());
        let import = parse_height_data(&data, "usgs-ascii").expect("imports");
        assert_eq!(import.grid.get(0, 0), 10);
        assert_eq!(import.grid.get(0, 2), 70);
        for row in 0..3 {
            assert_eq!(import.grid.get(row, 1), NODATA, "row {row}");
        }
        assert!(import.warnings.iter().any(|w| w.contains("void")));
    }

    #[test]
    fn usgs_ascii_rejects_a_huge_corner_extent_without_a_row_count() {
        // No row count: the height comes from the corner extent. A huge one
        // used to overflow `round() as usize + 1` (wrapping to 0 rows in
        // release); it must hit the size check.
        let mut data = usgs_file(2, &[[1, 2, 3], [4, 5, 6], [7, 8, 9]], 3);
        data[852..858].copy_from_slice(b"      ");
        data[618..642].copy_from_slice(format!("{:>24}", "1.0D+25").as_bytes());
        let error = parse_usgs_ascii(&data).expect_err("rejects");
        assert!(error.contains("largest landscape"), "{error}");
    }

    #[test]
    fn usgs_ascii_rejects_a_bad_elevation_unit() {
        let error = parse_usgs_ascii(&usgs_file(9, &[[1, 2, 3], [4, 5, 6], [7, 8, 9]], 3))
            .expect_err("rejects");
        assert!(error.contains("elevation unit code 9"), "{error}");
    }

    #[test]
    fn height_grid_from_values_truncates_and_marks_nan() {
        let import = height_grid_from_values(
            vec![1.9, -2.9, f32::NAN, 4.0, 5.0, 6.0, 7.0, 8.0, 9.0],
            3,
            3,
            30.0,
            30.0,
            0.0,
            0.0,
        )
        .expect("builds");
        assert_eq!(import.grid.get(0, 0), 1);
        assert_eq!(import.grid.get(0, 1), -2);
        assert_eq!(import.grid.get(0, 2), NODATA);
        assert_eq!((import.grid.width(), import.grid.height()), (2, 2));
    }

    #[test]
    fn oversized_rasters_are_rejected() {
        let data = format!("ncols {}\nnrows 2\ncellsize 30\n", MAX_SIZE + 2);
        let error = parse_esri_ascii(data.as_bytes()).expect_err("rejects");
        assert!(error.contains("largest landscape"), "{error}");
    }
}
