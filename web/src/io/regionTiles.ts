/**
 * Parsing the files a File ▸ Open Region… pick returns into `RegionTile`
 * rasters (`region.ts` owns the layout and assembly).
 *
 * Two content families are accepted, distinguished by `sniffHeightFile`:
 *
 * - **Vista DEM containers** (magic `Vista DEM File` / `VP4 DEM File`) — what
 *   `the legacy converter` actually writes (`base_RRR_CCC.dem`, 257² heights, no colours).
 *   The kernel's `.V4S` reader decodes the rows; this module takes the heights
 *   grid, the header's spacing and origin.
 * - **The height-import sources** — USGS ASCII DEM, ESRI ASCII grid, 16-bit PNG,
 *   GeoTIFF — via `parseHeightFile`. They become a sample raster in the same
 *   shape (row 0 = south, NODATA sentinel).
 */
import type { OpenedFile } from '@/io/fileAccess';
import { parseHeightFile } from '@/io/heightImport';
import { mercatorMetresPerPixel, terrariumPlacement } from '@/io/terrarium';
import { sniffHeightFile, type RegionFileKind, type RegionTile } from '@/io/region';
import { getKernelClient } from '@/kernel/singleton';
import { parseContainer } from '@/scene/v4s';

/** A header number, defaulted when the file does not carry one. */
function headerNumber(value: number | string | undefined, fallback: number): number {
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Read a Vista container's heights grid as int16 samples (LE payload). */
function vistaTile(name: string, parsed: ReturnType<typeof parseContainer>): RegionTile {
  const grid = parsed.grids.find((entry) => entry.name === 'heights');
  if (!grid) {
    throw new Error(`${name}: the landscape has no elevation data`);
  }
  if (grid.dtype !== 'i16') {
    throw new Error(`${name}: the elevation grid is not 16-bit`);
  }
  const view = new DataView(grid.data.buffer, grid.data.byteOffset, grid.data.byteLength);
  const count = grid.width * grid.height;
  const samples = new Int16Array(count);
  for (let index = 0; index < count; index += 1) {
    samples[index] = view.getInt16(index * 2, true);
  }
  const header = parsed.meta.header;
  // A missing/zero spacing means the loader's 30 m default (dem.md § Vista
  // header: grid spacing 0 ⇒ 30 m).
  const cellX = headerNumber(header.grid_dx, 0);
  const cellY = headerNumber(header.grid_dy, 0);
  const warnings: string[] = [];
  if (!(cellX > 0) || !(cellY > 0)) {
    warnings.push('the tile declares no grid spacing; 30 m cells are assumed');
  }
  return {
    name,
    width: grid.width,
    height: grid.height,
    samples,
    cellX: cellX > 0 ? cellX : 30,
    cellY: cellY > 0 ? cellY : 30,
    originX: headerNumber(header.origin_x, 0),
    originY: headerNumber(header.origin_y, 0),
    unit: 'metres',
    format: 'Vista DEM tile',
    warnings,
  };
}

/** Take the actual samples (without the replicated border) out of a height import. */
function tileFromParsedHeight(
  name: string,
  kind: RegionFileKind,
  parsed: Awaited<ReturnType<typeof parseHeightFile>>,
): RegionTile {
  // `ParsedHeight` carries the working grid: width×height cells and a
  // (width+2)×(height+2) buffer whose last row/column replicate the edge. The
  // samples are the (width+1)×(height+1) block at its south-west corner.
  const width = parsed.width + 1;
  const height = parsed.height + 1;
  const stride = parsed.width + 2;
  const samples = new Int16Array(width * height);
  for (let row = 0; row < height; row += 1) {
    const from = row * stride;
    samples.set(parsed.data.subarray(from, from + width), row * width);
  }
  return {
    name,
    width,
    height,
    samples,
    cellX: parsed.meta.cellX,
    cellY: parsed.meta.cellY,
    originX: parsed.meta.originX,
    originY: parsed.meta.originY,
    unit: 'metres',
    format: parsed.meta.format || kind,
    warnings: parsed.meta.warnings,
    ...(parsed.geo ? { geo: parsed.geo } : {}),
    ...(parsed.abutting ? { abutting: true } : {}),
    ...(parsed.mercator ? { mercator: parsed.mercator } : {}),
  };
}

/**
 * Terrarium tiles at different latitudes have slightly different ground
 * spacings. A tile set is one landscape, so give every tile the spacing at the
 * set's mean latitude and re-lay the lattice origins to match.
 */
export function harmoniseTerrariumTiles(tiles: RegionTile[]): void {
  const mercator = tiles.filter((tile) => tile.mercator);
  if (mercator.length < 2 || mercator.length !== tiles.length) return;
  const zoom = mercator[0]!.mercator!.z;
  if (mercator.some((tile) => tile.mercator!.z !== zoom)) {
    throw new Error('the Terrarium tiles are at different zoom levels; open one zoom at a time');
  }
  const meanLat = mercator.reduce((sum, tile) => sum + (tile.geo?.lat ?? 0), 0) / mercator.length;
  for (const tile of mercator) {
    const cell = mercatorMetresPerPixel(zoom, tile.width, meanLat);
    tile.cellX = cell;
    tile.cellY = cell;
    const placement = terrariumPlacement(tile.mercator!, tile.width, tile.height, cell);
    tile.originX = placement.originX;
    tile.originY = placement.originY;
  }
}

/** Decode one picked file as a region tile. */
async function parseRegionTileFile(name: string, bytes: Uint8Array): Promise<RegionTile> {
  const kind = sniffHeightFile(bytes);
  if (!kind) {
    throw new Error(
      `${name}: not a supported region tile — expected a VistaScape .DEM/.V4S ` +
        '(legacy converter output), a USGS ASCII DEM, an ESRI ASCII grid, a 16-bit PNG or a GeoTIFF',
    );
  }
  try {
    if (kind === 'vista') {
      const container = await getKernelClient().parseV4s(bytes);
      return vistaTile(name, parseContainer(container));
    }
    const parsed = await parseHeightFile(bytes, kind, name);
    return tileFromParsedHeight(name, kind, parsed);
  } catch (error) {
    const text = errorText(error);
    throw new Error(text.startsWith(`${name}:`) ? text : `${name}: ${text}`, { cause: error });
  }
}

/** Decode every picked file, in picker order. */
export async function parseRegionTileFiles(files: readonly OpenedFile[]): Promise<RegionTile[]> {
  const tiles: RegionTile[] = [];
  for (const file of files) {
    tiles.push(await parseRegionTileFile(file.name, file.bytes));
  }
  harmoniseTerrariumTiles(tiles);
  return tiles;
}

/** True when `bytes` is a Landscape container (not USGS ASCII). */
export function isVistaTile(bytes: Uint8Array): boolean {
  return sniffHeightFile(bytes) === 'vista';
}
