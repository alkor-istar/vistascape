# DEM — Legacy landscape and elevation interchange

`.DEM` in the legacy landscape family is **not** a USGS DEM. It is a landscape
in the older `Vista DEM File` variant of the scene container
([v4s.md — Vista header](v4s.md#vista-header-older-variant)). It stores a
header, a colour table and compressed elevation rows.

USGS and other modern height data enter the app through
**File ▸ Import** and are described below. A USGS DEM is a text elevation
format and is not accepted by the legacy landscape reader.

## The legacy `.DEM` container

| Part | Offset | Notes |
| --- | --- | --- |
| header | 0x000 | 0x800 bytes: strings, big-endian fields, parameter blocks |
| colour table | 0x400 | 256 × `{0, R, G, B}` |
| elevation rows | 0x800 | always start here; the header's heights offset is ignored |

The header layout and field encodings are in
[v4s.md — Vista header](v4s.md#vista-header-older-variant). Row compression is
the same as VP4 ([v4s.md — Row compression](v4s.md#row-compression)):
PackBits with a 2-byte big-endian length prefix, and elevation rows
delta-coded first.

Reader semantics:

- `0x84` flags: `0` forces a 258 × 258 grid and skips the optional colour-map,
  shade-map, palette and cloud sections even if their offsets are non-zero.
  Bit 0 makes the width/height at `0x88`/`0x8c` live (0 means 258) and enables
  those sections. Bits 1–4 gate the camera/sky/tree parameter blocks.
- Elevation rows are read unconditionally, regardless of bit 0.
- A width or height of 0 means 258 × 258. A grid spacing of 0 means 30 m, and
  a vertical scale of 0 means 1.0.
- Uncompressed rows are little-endian int16.
- On load, colour-map values are masked to 0–255 (the object-code high byte is
  cleared).
- A smaller landscape is placed by origin (Auto) or by hand (Manual). A
  larger or equal one replaces the grid and resets the origin.

A colour-map file is a legacy `.DEM` of which only the colour table at
0x400–0x7ff is used.

## File ▸ Open Region

The app can assemble a set of overlapping legacy tiles into one landscape:

1. Pick several files. The content, not the extension, selects the reader: a
   legacy `.DEM`/`.V4S` container, a USGS ASCII DEM, an ESRI ASCII grid, a
   16-bit PNG, a GeoTIFF, an SRTM `.hgt` tile or a Terrarium PNG tile.
2. Infer the layout from `base_RRR_CCC.dem` names where present, otherwise
   from the tiles' header origins. Missing or duplicated positions are errors.
3. Validate that every tile has the same sample size, cell spacing and unit,
   and that overlapping row/column values match exactly across every seam.
4. Assemble with the overlap rule: each tile contributes `w−1 × h−1` samples,
   except along the region's far north/east edge where its last row/column is
   kept. A region of `M × N` tiles of 257 × 257 samples becomes
   `256M + 1 × 256N + 1` samples.
5. Feed the result through the normal import path: an `imported` terrain
   source, a blob, the grid size and spacing, an origin and a framing camera.

A single tile is its own 1 × 1 layout and behaves like a normal open. Tiles
with differing spacing are rejected rather than resampled.

## Modern height import

All modern imports produce the same internal result: an int16 `(h+2) × (w+2)`
buffer in the blob store, an `imported` terrain source, `grid_size`,
`grid_spacing` and `origin` in the document. The topo map, renderer, colour
map, trees, objects and `.V4S` export need no special case.

Common conventions:

- **Row order.** Grid row 0 is the southernmost row (`y = row × dy`). ESRI
  rows run north→south and are flipped; USGS B profiles run south→north and are
  placed by their own row/column numbers; image row 0 is north and is flipped.
  A raw int16 file is already south-first and is not flipped.
- **Buffer.** A raster of `W × H` samples becomes a `(W−1) × (H−1)` working
  grid and a `(W+1) × (H+1)` buffer: samples fill rows `0..H−1`, columns
  `0..W−1`, and the last buffer row/column replicate the edge.
- **Elevations.** Converted to metres, truncated toward zero and clamped to
  ±32767. A no-data sample becomes the `-0x8000` sentinel that the renderer and
  range scans skip.
- **Spacing and origin.** Written to `settings.grid_spacing` (metres, with
  `grid_dz = 1`) and `settings.origin`.
- **Size.** At most 4097 samples per side. A larger file is rejected rather
  than resampled.
- **Camera.** A heightmap carries no camera, so the document frames the grid:
  camera above the highest sample at the south edge, target at the centre.
- **No unit guessing.** A format's declared unit is honoured; where it declares
  none, the documented assumption appears in the status message.

### ESRI / ArcInfo ASCII grid (`.asc`)

- Header: case-insensitive `ncols`, `nrows`, `cellsize`, optional
  `NODATA_value`, and `xllcorner`/`yllcorner` (or `xllcenter`/`yllcenter`,
  whose origin is shifted by half a cell). Header keys may come in any order;
  the first non-header line starts the data.
- Spacing: `cellsize` for both axes. Unit: metres; the format declares no
  horizontal unit.
- Rows are north-first and are flipped into the grid.
- Rejected: missing `ncols`/`nrows`/`cellsize`, a non-positive `cellsize`, a
  value count other than `ncols × nrows`, non-finite values, more than 4097
  samples per side.

### USGS ASCII DEM (`.dem` text, `.txt`)

The A record is read at its documented fixed offsets:

| Field | Byte (0-based) | Use |
| --- | --- | --- |
| file name + free text | 0..135 | scene name (whitespace collapsed) |
| elevation pattern code | 150 (I6) | must be 1 or 4 |
| ground planimetric reference system | 156 (I6) | 1 = UTM, 2 = State Plane, -9999 = unknown; 0 (geographic) and 3 rejected |
| ground unit | 528 (I6) | 1 = feet, 2 = metres; other codes rejected |
| elevation unit | 534 (I6) | 1 = feet, 2 = metres; other codes rejected |
| four corners | 546, 24-char doubles × 8 | SW, NW, NE, SE; origin = SW, south = min y |
| x / y / z resolution | 816 / 828 / 840 (12-char Fortran floats) | spacing (× horizontal unit), elevation multiplier |
| rows / columns | 852 / 858 (I6) | grid dimensions |

- B records: row number, column number, points in the profile, 1, then five
  24-character doubles (x start, y start, elevation offset, min, max), then
  the integer elevations south→north. Profiles are placed by their own
  column/row numbers, so a missing first/last profile is handled.
- Supports the blocked layout (1024-byte A record, each B profile padded to a
  1024-byte block) and the unblocked one (864-byte A record, profiles streamed
  right after it), and 1025/1026-byte records ending in `\n` or `\r\n`. If the
  first two integers at byte 864 are `1 1`, the file is unblocked and B starts
  at 864; otherwise B starts at 1024.
- Void elevations (≤ −32767) become `-0x8000`; the z resolution and profile
  elevation offset are applied, then feet → metres (× 0.3048).
- Rejected: geographic/arc-second grids, unknown elevation units, fewer than
  2 columns, a missing resolution, no B records, more than 4097 samples per
  side. A blank unit field falls back to metres.

### 16-bit PNG heightmap (`.png`)

- 16-bit greyscale (colour type 0) or greyscale+alpha (4), non-interlaced,
  standard zlib stream. All IDAT chunks are concatenated and all five row
  filters are undone. Samples are big-endian 16-bit.
- Sample value = elevation in metres; the red/grey channel is used and alpha is
  ignored. Image row 0 is north and is flipped.
- No metadata: PNG has no standard spacing or vertical unit. The documented
  default is 30 m cells, values in metres, with a warning in the status
  message. Change the sample spacing afterwards if the grid is not 30 m.
- Rejected: 8-bit, palette, RGB/RGBA, interlaced, missing/empty IDAT,
  truncated scanlines, more than 4097 samples per side.

### GeoTIFF (`.tif`, `.tiff`)

- Classic TIFF (`II`/`MM`, magic 42), first IFD, single band, `BlackIsZero`,
  chunky planar. Both byte orders are accepted.
- Samples: 16- or 32-bit integer (unsigned or signed) and 32- or 64-bit float.
  Floats and 32-bit integers are converted to metres and stored as whole
  metres by the kernel (the grid is 16-bit); the status message says so.
- Layout: strips (`StripOffsets`/`StripByteCounts`/`RowsPerStrip`) or tiles
  (`TileWidth` 322, `TileLength` 323, `TileOffsets` 324, `TileByteCounts` 325;
  edge tiles are padded and cropped).
- Compression: none (1), LZW (5), Deflate / Adobe Deflate (8 / 32946) or
  PackBits (32773). `Predictor` 1, 2 (horizontal differencing, 16/32-bit
  integers) or 3 (floating point).
- Georeferencing: `ModelPixelScale` (33550) + `ModelTiepoint` (33922) or
  `ModelTransformation` (34264), `GeoKeyDirectory` (34735):
  `GTModelTypeGeoKey` (1024), `GTRasterTypeGeoKey` (1025),
  `GeographicTypeGeoKey` (2048), `GeogAngularUnitsGeoKey` (2054),
  `ProjectedCSTypeGeoKey` (3072), `ProjLinearUnitsGeoKey` (3076),
  `VerticalUnitsGeoKey` (4099). PixelIsArea ties the top-left corner and
  PixelIsPoint its centre; the origin is converted to the model coordinate of
  the south-west sample.
- Coordinate systems with a location: geographic degrees (EPSG 4326 and the
  other WGS84-class geographic codes) and UTM zones (WGS84 326xx/327xx, NAD83
  269xx, ETRS89 258xx). The location is the centre of the raster in WGS84
  degrees (`document.geo`). A geographic raster's cell spacing is its degree
  scale converted to metres at the centre latitude (`cos(lat)` for
  longitude), so cells are not square away from the equator. Any other CRS is
  imported with its units and a warning "unsupported CRS (...), imported
  without location".
- Spacing = `ModelPixelScale` × the linear unit. Horizontal units: metres
  (9001), international feet (9002) or US survey feet (9003); vertical units
  fall back to the horizontal unit when 4099 is absent.
- Elevations = sample × vertical unit factor; `GDAL_NODATA` (42113) and
  non-finite floats become the `-0x8000` sentinel. Image row 0 is north and is
  flipped.
- Rejected: multi-band or planar files, JPEG/CCITT compression, rotated grids,
  non-degree angular units, unknown linear units, missing scale/tiepoint/
  transform, more than 4097 samples per side.

### SRTM `.hgt`

- Big-endian `int16`, 1201 × 1201 (3 arc-second) or 3601 × 3601 (1 arc-second)
  samples, exactly `2·n²` bytes, one degree square, **north row first** (so
  the rows are flipped). Neighbouring tiles share one edge row/column, like
  the Vista tiles, so a set of `.hgt` files assembles with File ▸ Open Region….
- The south-west corner comes from the file name (`N46E007.hgt`, case
  insensitive). Without it the tile imports with no location.
- `-32768` is a void and stays the no-data sentinel.
- Cell spacing = one arc-step converted to metres at the tile's centre
  latitude. Tiles of one set must share a spacing: a set spanning several
  latitude rows is rejected with the spacing message (resample them first).

### Terrarium tiles (`.png`)

- 8-bit RGB (or RGBA) PNG, `height = R·256 + G + B/256 − 32768` metres, rounded
  to whole metres. A File ▸ Open Region… PNG that is 8-bit RGB is treated as a
  Terrarium tile; 16-bit greyscale remains a heightmap.
- The Web-Mercator tile address `z/x/y` comes from the file name
  (`12_2146_1458.png`, `z12_x2146_y1458.png`) and gives the latitude/longitude
  and the ground size of a pixel at the tile's centre latitude. A name without
  an address imports at 30 m with no location.
- Terrarium tiles abut (they share no edge row), so a region assembly steps by
  the full tile size and skips the seam check. A set is given one spacing,
  that at the mean latitude of its tiles; tiles at different zoom levels are
  rejected.

### Online elevation (File ▸ Import ▸ Online Elevation Tiles…)

`io/onlineTiles.ts` builds a grid from Terrarium tiles fetched from a
`{z}/{x}/{y}` URL template (default: AWS Terrain Tiles,
`https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png`).

- **Request:** centre latitude/longitude, `n` samples a side (257, 513, 1025,
  2049 or 4097) and spacing `s` metres. The area is the square of side
  `(n − 1)·s` centred on the point and must stay within ±85.0511°.
- **Zoom:** `ceil(log2(C·cos(lat) / (256·s)))`, clamped to 0…15, where `C` is
  the Web-Mercator equator (40 075 016.686 m). That is the coarsest zoom whose
  pixels are no larger than `s`. While the covering block exceeds 256 tiles the
  zoom drops by one and a warning is added.
- **Tiles:** the block covering the area plus half a pixel of margin, north row
  first. Columns are unwrapped across the antimeridian and requested modulo
  `2^z`. Downloads run six at a time, with `credentials: 'omit'` and
  `referrerPolicy: 'no-referrer'`. Any failure aborts the whole import.
- **Grid:** sample `(c, r)` (row 0 = south) sits at `x = (c − (n−1)/2)·s`
  east and `y = (r − (n−1)/2)·s` north of the point. It maps to latitude and
  longitude with `metresPerDegree(lat)` (the inverse of `latLonAt` in
  `scene/geo.ts`) and is sampled bilinearly from the stitched tile mosaic, in
  float metres, rounded once and clamped to ±32767.
- **Result:** origin `(0, 0)`, `grid_spacing = s`, and
  `geo = { lat, lon, crs: 'WGS84 (resampled from Web Mercator tiles)',
  northUp: true }`. It then follows the normal import path (summary, fixed-size
  check, install).

### Location (`document.geo`)

An import that knows where the raster is writes the optional scene field
`geo = { lat, lon, crs, cellMetres, northUp, source }` (centre of the extent,
WGS84 degrees). It is kept in `.vscape`, never read or written by the `.V4S`,
`.SCM` or `.DEM` codecs (their output is byte-identical with or without it),
and is shown in the status bar and as a north arrow on the topo map.

### Raw int16 elevations

The file is plain uncompressed 16-bit signed integers, row-major, `w` values
per row × `h` rows, optionally after a `skip`-byte header. It has no magic,
dimensions, spacing or unit of its own.

- **Byte order.** Little-endian by default; the dialog also offers big-endian.
  The script command is little-endian only.
- **Row order.** Row 0 is the southern row, the same order as the grid, so
  nothing is flipped.
- **Size.** The file must be exactly `skip + w·h·2` bytes. Anything else is an
  error naming both counts.
- **Values.** Taken as metres exactly as stored. `-0x8000` is the no-data
  sentinel.
- **Spacing and origin.** Neither is in the file. The dialog asks for the cell
  spacing (default 30 m) and sets the origin to 0, 0.
- **Entry points.** File ▸ Import ▸ Elevations ▸ Binary Elevation Data… and
  `LoadBinaryDEM <file> <width> <height> [spacing]`. The script is headless
  and errors rather than prompting.

## Elevation export

Text exports apply the same vertical-scale bake as the `.V4S`/`.DEM` export:
`trunc(z × vertical_scale)`, with the `-0x8000` sentinel kept and int16 wrap.
The sea level needs no arithmetic because the derived grid already carries it.

| Export | Format |
| --- | --- |
| **ASCII Z** | One text line per grid row, each value the raw int16 height as `%d ` with a trailing space. Rows and columns run inclusively from 0 to h / w in steps of the polygon size. At polygon size 1 with no bounding box it is a lossless dump of the full `(w+1) × (h+1)` grid. |
| **GRD** | Surfer 6 ASCII grid: `DSAA`, `ncols nrows`, `xlo xhi`, `ylo yhi`, `zlo zhi`, then the Z matrix, 9 values per line and a blank line after each row. CRLF line endings. The z range is a display range, not a validation rule. |
| **DXF** | ASCII DXF, entities only: one `POLYLINE` polyface mesh per object, layers `VP_00`, `VP_01`, …. Vertices are row-major with x = col·dx + origin_x, y = row·dy + origin_y, z = raw int16 + origin_z. Faces are two triangles per cell. |
| **Ground Colors as TGA** | One 24-bit pixel per grid cell, taken from the colour map's low byte and the colour table. 18-byte Targa header, image type 2 or 10 according to `targa_rle`, bottom-left origin, BGR rows. |

## Excluded formats and tools

The following are deliberate exclusions, not missing work:

| Item | Why | Alternative |
| --- | --- | --- |
| USGS SDTS DEM (`.ddf`) | A multi-module ISO 8211 transfer; a single picked file cannot assemble it. | Convert it with the legacy converter, then open its `.DEM` tiles, or import the ASCII DEM that ships with the transfer. |
| Legacy converter resampling | The app keeps each file's native samples; no resampling by design. | ESRI ASCII, USGS ASCII DEM, 16-bit PNG, GeoTIFF or raw int16. |
| PCX as elevations | Needs an 8-bit base/interval mapping and is lossy. | 16-bit PNG, GeoTIFF, raw int16 or ESRI/USGS ASCII. |
| View as elevations / ground colors | Reads the rendered framebuffer back as data; the preview is a GPU result. | Import real height data; export the colour map as TGA. |
| Elevations as PCX / ground colors as PCX | 8-bit palette output; the app renders true colour. | ASCII Z, GRD, DXF or TGA. |
| Image ▸ Save PCX / Load Stereo | The 8-bit palette framebuffer and the stereo pair are out of scope. | PNG, JPG, BMP or Targa; load a single image. |

## Tools

[`tools/formats/asciiz.py`](../../tools/formats/asciiz.py) reads and writes the
ASCII Z, GRD and DXF layouts. [`tools/formats/v4s.py`](../../tools/formats/v4s.py)
reads and writes the legacy `.DEM` container as the Vista variant.
