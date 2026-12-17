/**
 * File ▸ Open Region… — assembling several landscape tiles into one grid.
 *
 * `the legacy converter` saves a region as **257 × 257-sample** Vista DEM tiles whose
 * origins are 256 cells apart: adjacent tiles share exactly one row/column
 * (`docs/formats/dem.md` § *Region assembly*). Concatenating them naively
 * doubles that seam line and grows the grid by one sample per tile; the
 * assembly here drops the duplicated last row/column of every tile except
 * along the region's far north/east edges, so the result keeps the region's
 * true extent (`tiles · 256 + 1` samples). That is also what the application's
 * Open &Region loader does per file — it reads `w−1 × h−1` —
 * except that the renderer also drops the far edge, which VistaScape keeps so a
 * single tile behaves exactly like a normal import.
 *
 * This module is deliberately kernel-free: parsing bytes lives in
 * `regionTiles.ts` (and the existing `heightImport.ts`), and the assembled
 * samples go through the kernel's `height_grid_from_values` in
 * `heightImport.ts`. The pure parts here are the unit-tested layout inference
 * and assembly.
 *
 * Spec: `docs/formats/dem.md` § *Region assembly (T3)*.
 */

import type { MercatorTile } from '@/io/heightImage';
import { srtmSideOf } from '@/io/srtm';

/** The no-data sentinel the kernel and renderer skip (`-0x8000`). */
export const NODATA_SAMPLE = -0x8000;

/** The largest landscape the kernel accepts, in samples per side. */
export const MAX_REGION_SAMPLES = 4097;

/** The multi-file picker's accept list: every supported tile format. */
export const REGION_ACCEPT = '.dem,.v4s,.asc,.txt,.png,.tif,.tiff,.hgt';

/** The formats the region picker sniffs; `vista` is a Vista/V4S container. */
export type RegionFileKind =
  'vista' | 'esri-ascii' | 'usgs-ascii' | 'png16' | 'geotiff' | 'srtm' | 'terrarium';

/** One tile's sample raster, row 0 = south, column 0 = west. */
export interface RegionTile {
  /** The picked file's name (used for the `_row_col` layout and messages). */
  name: string;
  /** Samples per row. */
  width: number;
  /** Sample rows, south → north. */
  height: number;
  /** `width * height` int16 samples, row-major, `NODATA_SAMPLE` for no data. */
  samples: Int16Array;
  /** Metres between samples. */
  cellX: number;
  cellY: number;
  /** The tile's south-west sample, metres (display origin). */
  originX: number;
  originY: number;
  /** Horizontal/elevation unit after parsing; every supported source is metres. */
  unit: string;
  /** Human label for the status bar. */
  format: string;
  warnings: string[];
  /** Real-world location of the tile's centre, when the source carries one. */
  geo?: RegionGeo;
  /**
   * True when neighbours abut instead of sharing one edge row/column (Terrarium
   * tiles): the lattice step is the full tile size and there is no seam to check.
   */
  abutting?: boolean;
  /** The Terrarium tile address (so a set can be given one spacing). */
  mercator?: MercatorTile;
}

/** A tile's or region's location (WGS84 degrees at the centre of the extent). */
export interface RegionGeo {
  lat: number;
  lon: number;
  crs: string;
  source: string;
}

/** How the tile grid was determined. */
export type RegionLayoutSource = 'filename' | 'origin' | 'single';

/** A tile layout, row 0 = south, column 0 = west. */
export interface RegionLayout {
  rows: number;
  cols: number;
  source: RegionLayoutSource;
  /** `grid[row][col]`; complete by construction. */
  grid: RegionTile[][];
  /** The `base` of `base_RRR_CCC.dem`, when every tile shares it. */
  base: string | null;
}

/** The assembled region raster on its way to the kernel's grid builder. */
export interface AssembledRegion {
  name: string;
  /** Samples per row. */
  width: number;
  /** Sample rows, south → north. */
  height: number;
  samples: Int16Array;
  cellX: number;
  cellY: number;
  originX: number;
  originY: number;
  unit: string;
  format: string;
  warnings: string[];
  layout: RegionLayout;
  min: number;
  max: number;
  /** The region's centre, averaged over the tiles that carry a location. */
  geo?: RegionGeo;
}

/** A path's file name without its extension. */
export function fileBase(name: string): string {
  const file = name.split(/[\\/]/).pop() ?? name;
  const dot = file.lastIndexOf('.');
  return dot > 0 ? file.slice(0, dot) : file;
}

function closeEnough(a: number, b: number, tolerance: number): boolean {
  return Math.abs(a - b) <= tolerance;
}

/** Parse a fixed-width integer field from a byte slice (sniffing only). */
function fieldInt(bytes: Uint8Array, offset: number, length: number): number | null {
  if (offset + length > bytes.length) return null;
  const text = String.fromCharCode(...bytes.subarray(offset, offset + length)).trim();
  if (text === '') return null;
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
}

function startsWithAscii(bytes: Uint8Array, text: string): boolean {
  if (bytes.length < text.length) return false;
  for (let index = 0; index < text.length; index += 1) {
    if (bytes[index] !== text.charCodeAt(index)) return false;
  }
  return true;
}

/**
 * What kind of tile the bytes are.
 *
 * The `__DEM` extension is ambiguous: `the legacy converter` writes a **Vista DEM**
 * container with that extension, while the USGS height import reads USGS
 * **ASCII** DEMs, and PNG/GeoTIFF are the 16-bit image sources. The content
 * decides, never the extension (docs/formats/dem.md § Overview).
 */
export function sniffHeightFile(bytes: Uint8Array): RegionFileKind | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    // An 8-bit RGB/RGBA PNG is a Terrarium tile; heightmaps are 16-bit grey.
    return bytes[24] === 8 && (bytes[25] === 2 || bytes[25] === 6) ? 'terrarium' : 'png16';
  }
  if (
    bytes.length >= 4 &&
    ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 42 && bytes[3] === 0) ||
      (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0 && bytes[3] === 42))
  ) {
    return 'geotiff';
  }
  if (srtmSideOf(bytes.length) !== null) return 'srtm';
  if (startsWithAscii(bytes, 'Vista DEM File') || startsWithAscii(bytes, 'VP4 DEM File')) {
    return 'vista';
  }
  // USGS ASCII DEM: the A record's elevation pattern (byte 150) is 1 or 4 and
  // the ground reference system (byte 156) is 0..3 or -9999 (same test as the
  // kernel and GDAL).
  if (bytes.length >= 864) {
    const pattern = fieldInt(bytes, 150, 6);
    const reference = fieldInt(bytes, 156, 6);
    if (
      (pattern === 1 || pattern === 4) &&
      (reference === -9999 || (reference !== null && reference >= 0 && reference <= 3))
    ) {
      return 'usgs-ascii';
    }
  }
  // ESRI ASCII grid: the three header keys the kernel requires.
  const head = String.fromCharCode(...bytes.subarray(0, Math.min(bytes.length, 1024)));
  if (/^\s*ncols\b/im.test(head) && /^\s*nrows\b/im.test(head) && /^\s*cellsize\b/im.test(head)) {
    return 'esri-ascii';
  }
  return null;
}

/**
 * Reject tiles that cannot belong to one region: different sample sizes,
 * spacings or units. Origins are checked separately (two layouts are possible:
 * distinct origins on a lattice, or the legacy converter's identical origins named by row/col).
 */
function validateTiles(tiles: readonly RegionTile[]): void {
  if (tiles.length === 0) throw new Error('no tiles selected');
  const first = tiles[0]!;
  for (const tile of tiles) {
    if (tile.width < 2 || tile.height < 2) {
      throw new Error(
        `${tile.name} is ${tile.width} × ${tile.height} samples; at least 2 × 2 is needed`,
      );
    }
    if (tile.samples.length !== tile.width * tile.height) {
      throw new Error(
        `${tile.name} has ${tile.samples.length} samples, expected ${tile.width * tile.height}`,
      );
    }
    if (tile.width !== first.width || tile.height !== first.height) {
      throw new Error(
        `the tiles do not all have the same sample size: ${first.name} is ` +
          `${first.width} × ${first.height} but ${tile.name} is ${tile.width} × ${tile.height}`,
      );
    }
    if (!(
      Number.isFinite(tile.cellX) &&
      tile.cellX > 0 &&
      Number.isFinite(tile.cellY) &&
      tile.cellY > 0
    )) {
      throw new Error(
        `${tile.name} has an invalid sample spacing (${tile.cellX} × ${tile.cellY} m)`,
      );
    }
    if (!closeEnough(tile.cellX, first.cellX, Math.max(1e-6, first.cellX * 1e-6))) {
      throw new Error(
        `the tiles do not share the same sample spacing: ${first.name} is ${first.cellX} m but ` +
          `${tile.name} is ${tile.cellX} m; resample them to one grid first`,
      );
    }
    if (!closeEnough(tile.cellY, first.cellY, Math.max(1e-6, first.cellY * 1e-6))) {
      throw new Error(
        `the tiles do not share the same sample spacing: ${first.name} is ${first.cellY} m but ` +
          `${tile.name} is ${tile.cellY} m; resample them to one grid first`,
      );
    }
    if (tile.unit !== first.unit) {
      throw new Error(
        `the tiles mix horizontal/vertical units (${first.name}: ${first.unit}, ` +
          `${tile.name}: ${tile.unit}); convert them to one unit first`,
      );
    }
  }
}

/** The origin spacing of adjacent tiles: one edge shared, or abutting. */
function latticeStep(tile: RegionTile): { stepX: number; stepY: number } {
  const overlap = tile.abutting ? 0 : 1;
  return {
    stepX: (tile.width - overlap) * tile.cellX,
    stepY: (tile.height - overlap) * tile.cellY,
  };
}

interface NamedTile {
  tile: RegionTile;
  row: number;
  col: number;
  base: string;
}

/** Build a complete grid from row/column indices, rejecting gaps and duplicates. */
function gridFromPositions(
  entries: readonly NamedTile[],
  source: RegionLayoutSource,
  base: string | null,
): RegionLayout {
  const minRow = Math.min(...entries.map((entry) => entry.row));
  const minCol = Math.min(...entries.map((entry) => entry.col));
  const maxRow = Math.max(...entries.map((entry) => entry.row));
  const maxCol = Math.max(...entries.map((entry) => entry.col));
  const rows = maxRow - minRow + 1;
  const cols = maxCol - minCol + 1;
  const grid: (RegionTile | null)[][] = Array.from({ length: rows }, () =>
    Array.from({ length: cols }, () => null),
  );
  for (const entry of entries) {
    const row = entry.row - minRow;
    const col = entry.col - minCol;
    const existing = grid[row]![col];
    if (existing) {
      throw new Error(
        `two tiles claim row ${entry.row}, column ${entry.col} of the region: ` +
          `${existing.name} and ${entry.tile.name}`,
      );
    }
    grid[row]![col] = entry.tile;
  }
  const missing: string[] = [];
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      if (!grid[row]![col]) missing.push(`row ${minRow + row}, column ${minCol + col}`);
    }
  }
  if (missing.length > 0) {
    const shown = missing.slice(0, 4).join('; ');
    const more = missing.length > 4 ? ` and ${missing.length - 4} more` : '';
    throw new Error(
      `the selected tiles do not form a complete ${rows} × ${cols} region: ` +
        `missing ${shown}${more} (legacy converter tiles are named base_RRR_CCC.dem)`,
    );
  }
  return { rows, cols, source, grid: grid as RegionTile[][], base };
}

/** The layout from `base_RRR_CCC.dem` names (the legacy converter's naming; RRR = row, CCC = column). */
function layoutFromNames(tiles: readonly RegionTile[]): RegionLayout | null {
  const entries: NamedTile[] = [];
  for (const tile of tiles) {
    const base = fileBase(tile.name);
    const match = /^(.*)_(\d+)_(\d+)$/.exec(base);
    if (!match) return null;
    entries.push({ tile, row: Number(match[2]), col: Number(match[3]), base: match[1]! });
  }
  const bases = new Set(entries.map((entry) => entry.base));
  const base = bases.size === 1 ? [...bases][0]! : null;
  return gridFromPositions(entries, 'filename', base);
}

/** The layout from the tiles' origins on a `(tileSize − 1) × spacing` lattice. */
function layoutFromOrigins(tiles: readonly RegionTile[]): RegionLayout | null {
  const first = tiles[0]!;
  const { stepX, stepY } = latticeStep(first);
  if (!(stepX > 0) || !(stepY > 0)) return null;
  const minX = Math.min(...tiles.map((tile) => tile.originX));
  const minY = Math.min(...tiles.map((tile) => tile.originY));
  if (![minX, minY].every(Number.isFinite)) return null;
  const toleranceX = Math.max(1e-6, Math.abs(stepX) * 1e-6);
  const toleranceY = Math.max(1e-6, Math.abs(stepY) * 1e-6);
  const entries: NamedTile[] = [];
  for (const tile of tiles) {
    const col = Math.round((tile.originX - minX) / stepX);
    const row = Math.round((tile.originY - minY) / stepY);
    // An origin that is not on the lattice cannot be a tile origin here; the
    // caller turns the null into a diagnostic that names the actual origins.
    if (Math.abs(tile.originX - (minX + col * stepX)) > toleranceX) return null;
    if (Math.abs(tile.originY - (minY + row * stepY)) > toleranceY) return null;
    entries.push({ tile, row, col, base: fileBase(tile.name) });
  }
  // All origins equal (the legacy converter's tiles share the region's SW corner) is not a
  // layout: every tile lands on (0, 0).
  if (new Set(entries.map((entry) => `${entry.row},${entry.col}`)).size !== entries.length) {
    return null;
  }
  return gridFromPositions(entries, 'origin', null);
}

/**
 * Work out the N × M tile layout.
 *
 * 1. **Filenames first**: legacy converter names every tile `base_RRR_CCC.dem` and all its
 *    tiles report the *same* origin, so names are the only evidence there.
 * 2. **Origins** for arbitrary tiles whose headers carry a grid position.
 * 3. A single tile is its own 1 × 1 layout (normal import behaviour).
 *
 * A complete layout is required: missing or duplicated positions are errors,
 * not silently filled.
 */
export function inferRegionLayout(tiles: readonly RegionTile[]): RegionLayout {
  validateTiles(tiles);
  if (tiles.length === 1) {
    const tile = tiles[0]!;
    const name = fileBase(tile.name);
    const match = /^(.*)_(\d+)_(\d+)$/.exec(name);
    return {
      rows: 1,
      cols: 1,
      source: 'single',
      grid: [[tile]],
      base: match?.[1] ?? name,
    };
  }
  // Abutting (Terrarium) names are `z_x_y`, not `base_row_col`: origins decide.
  const fromNames = tiles[0]!.abutting ? null : layoutFromNames(tiles);
  const layout = fromNames ?? layoutFromOrigins(tiles);
  if (!layout) {
    const origins = tiles
      .slice(0, 4)
      .map((tile) => `${tile.name} (${tile.originX}, ${tile.originY})`)
      .join(', ');
    throw new Error(
      `cannot infer the tiling of ${tiles.length} tiles: their names do not end with ` +
        `_row_col and their origins are not on a regular ${(tiles[0]!.width - 1) * tiles[0]!.cellX} ` +
        `× ${(tiles[0]!.height - 1) * tiles[0]!.cellY} m lattice (${origins}). Rename them ` +
        'base_RRR_CCC.dem (the legacy converter convention) or open tiles whose headers carry distinct origins',
    );
  }
  validateOriginsAgainstLayout(layout);
  return layout;
}

/**
 * When the tiles do carry distinct origins, they must line up with the grid
 * (the legacy converter's identical origins are the documented exception and are fine). This
 * catches a mixed set with an authoritative row/col name but a wrong datum.
 */
function validateOriginsAgainstLayout(layout: RegionLayout): void {
  const first = layout.grid[0]![0]!;
  const { stepX, stepY } = latticeStep(first);
  const toleranceX = Math.max(1e-6, Math.abs(stepX) * 1e-6);
  const toleranceY = Math.max(1e-6, Math.abs(stepY) * 1e-6);
  const allSame = layout.grid.every((row) =>
    row.every(
      (tile) =>
        closeEnough(tile.originX, first.originX, toleranceX) &&
        closeEnough(tile.originY, first.originY, toleranceY),
    ),
  );
  if (allSame) return;
  for (let row = 0; row < layout.rows; row += 1) {
    for (let col = 0; col < layout.cols; col += 1) {
      const tile = layout.grid[row]![col]!;
      const expectedX = first.originX + col * stepX;
      const expectedY = first.originY + row * stepY;
      if (
        !closeEnough(tile.originX, expectedX, toleranceX) ||
        !closeEnough(tile.originY, expectedY, toleranceY)
      ) {
        throw new Error(
          `${tile.name} reports origin (${tile.originX}, ${tile.originY}) but the ` +
            `${layout.rows} × ${layout.cols} layout puts its corner at ` +
            `(${expectedX}, ${expectedY}); the tiles' origins are inconsistent`,
        );
      }
    }
  }
}

/**
 * The duplicated edge rule: an east neighbour's first sample column repeats the
 * west tile's last one, and a north neighbour's first row repeats the south
 * tile's last row. Verify that before copying so a mismatched set fails with a
 * seam diagnostic instead of a subtly broken landscape.
 */
function validateSeams(layout: RegionLayout): void {
  const { rows, cols, grid } = layout;
  if (grid[0]![0]!.abutting) return; // abutting tiles share no samples
  for (let row = 0; row < rows; row += 1) {
    for (let col = 1; col < cols; col += 1) {
      const west = grid[row]![col - 1]!;
      const east = grid[row]![col]!;
      let differing = 0;
      let maxDelta = 0;
      for (let y = 0; y < east.height; y += 1) {
        const a = west.samples[y * west.width + (west.width - 1)]!;
        const b = east.samples[y * east.width]!;
        if (a !== b) {
          differing += 1;
          maxDelta = Math.max(maxDelta, Math.abs(a - b));
        }
      }
      if (differing > 0) {
        throw new Error(
          `${west.name} and ${east.name} disagree across their shared edge: ` +
            `${differing} of ${east.height} seam samples differ (max |Δ| = ${maxDelta} m); ` +
            'these are not tiles of one region',
        );
      }
    }
  }
  for (let row = 1; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      const south = grid[row - 1]![col]!;
      const north = grid[row]![col]!;
      let differing = 0;
      let maxDelta = 0;
      for (let x = 0; x < north.width; x += 1) {
        const a = south.samples[(south.height - 1) * south.width + x]!;
        const b = north.samples[x]!;
        if (a !== b) {
          differing += 1;
          maxDelta = Math.max(maxDelta, Math.abs(a - b));
        }
      }
      if (differing > 0) {
        throw new Error(
          `${south.name} and ${north.name} disagree across their shared edge: ` +
            `${differing} of ${north.width} seam samples differ (max |Δ| = ${maxDelta} m); ` +
            'these are not tiles of one region',
        );
      }
    }
  }
}

/**
 * Assemble the tiles into one sample raster, dropping each duplicated edge.
 *
 * For an M × N layout of W × H-sample tiles the result is
 * `(M − 1) · (W − 1) + W` by `(N − 1) · (H − 1) + H` samples — the legacy converter's
 * 257² tiles become `256 M + 1` by `256 N + 1`, the region's true extent. Only
 * each tile's duplicated last row/column is dropped; the far north/east edge
 * is kept (the renderer's Open Region also drops that one, a divergence the
 * port fixes so a single tile is a normal import).
 */
export function assembleRegion(tiles: readonly RegionTile[]): AssembledRegion {
  const layout = inferRegionLayout(tiles);
  const { rows, cols, grid } = layout;
  const first = grid[0]![0]!;
  const abutting = first.abutting === true;
  const stepX = abutting ? first.width : first.width - 1;
  const stepY = abutting ? first.height : first.height - 1;
  const width = (cols - 1) * stepX + first.width;
  const height = (rows - 1) * stepY + first.height;
  if (width > MAX_REGION_SAMPLES || height > MAX_REGION_SAMPLES) {
    throw new Error(
      `the assembled region is ${width} × ${height} samples; the largest landscape is ` +
        `${MAX_REGION_SAMPLES} × ${MAX_REGION_SAMPLES} — select fewer tiles`,
    );
  }
  validateSeams(layout);

  const samples = new Int16Array(width * height);
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      const tile = grid[row]![col]!;
      // Drop the duplicated last row/column between tiles; keep the region's
      // far north/east edge.
      const copyCols = col === cols - 1 || abutting ? tile.width : tile.width - 1;
      const copyRows = row === rows - 1 || abutting ? tile.height : tile.height - 1;
      const targetRow = row * stepY;
      const targetCol = col * stepX;
      for (let y = 0; y < copyRows; y += 1) {
        const from = y * tile.width;
        const to = (targetRow + y) * width + targetCol;
        samples.set(tile.samples.subarray(from, from + copyCols), to);
      }
    }
  }

  let min = 32767;
  let max = -32768;
  for (const value of samples) {
    if (value === NODATA_SAMPLE) continue;
    min = Math.min(min, value);
    max = Math.max(max, value);
  }
  if (min > max) {
    min = 0;
    max = 0;
  }

  const warnings: string[] = [];
  for (const tile of tiles) {
    for (const warning of tile.warnings) {
      if (!warnings.includes(warning)) warnings.push(warning);
    }
  }
  const formats = new Set(tiles.map((tile) => tile.format));
  const name = layout.base ?? fileBase(tiles[0]!.name);
  const located = tiles.filter((tile) => tile.geo);
  // The tiles sit on a regular lattice, so the mean of their centres is the
  // region's centre.
  const geo: RegionGeo | undefined =
    located.length === tiles.length
      ? {
          lat: located.reduce((sum, tile) => sum + tile.geo!.lat, 0) / located.length,
          lon: located.reduce((sum, tile) => sum + tile.geo!.lon, 0) / located.length,
          crs: located[0]!.geo!.crs,
          source: located.length === 1 ? located[0]!.geo!.source : `${located[0]!.geo!.source} …`,
        }
      : undefined;
  return {
    name,
    width,
    height,
    samples,
    cellX: first.cellX,
    cellY: first.cellY,
    originX: first.originX,
    originY: first.originY,
    unit: first.unit,
    format:
      layout.source === 'single'
        ? first.format
        : formats.size === 1
          ? `${first.format} region`
          : 'height-data region',
    warnings,
    layout,
    min,
    max,
    ...(geo ? { geo } : {}),
  };
}

/** A short status-bar summary of the assembly. */
export function describeRegion(region: AssembledRegion): string {
  const { layout } = region;
  const tiles =
    layout.rows === 1 && layout.cols === 1 ? '1 tile' : `${layout.cols} × ${layout.rows} tiles`;
  const how =
    layout.source === 'filename'
      ? 'by name'
      : layout.source === 'origin'
        ? 'by origin'
        : 'single tile';
  return (
    `${region.format}: ${tiles} (${how}), ${region.width} × ${region.height} samples, ` +
    `${region.cellX} m spacing, ${region.min} … ${region.max} m`
  );
}
