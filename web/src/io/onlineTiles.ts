/**
 * Online elevation (File ▸ Import ▸ Online Elevation Tiles…).
 *
 * Given a latitude/longitude, a grid size and a cell spacing, this module
 * picks a Web-Mercator zoom level, plans the block of Terrarium tiles that
 * covers the area, downloads them and resamples the mosaic onto a square
 * metric grid centred on the point. The grid uses the same local
 * degrees ↔ metres mapping as `scene/geo.ts` (`latLonAt`), so the status bar
 * reads back the coordinates the user typed.
 *
 * The default tile source is the public AWS Terrain Tiles dataset (Terrarium
 * encoding, no key, cross-origin enabled). Any `{z}/{x}/{y}` Terrarium
 * template can be set in File ▸ Settings. Requests are credential-less and
 * send no referrer; nothing is fetched until the user runs the import.
 */
import type { OpenedFile } from '@/io/fileAccess';
import { readPngPixels } from '@/io/heightImage';
import { metresPerDegree } from '@/scene/geo';

/** The public AWS Terrain Tiles dataset, Terrarium encoding. */
export const DEFAULT_TILE_TEMPLATE =
  'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';

/** Shown wherever the default source is used (the dataset's licence asks for it). */
export const TERRAIN_TILES_ATTRIBUTION =
  'Elevation: AWS Terrain Tiles (Mapzen/Tilezen) from SRTM, GMTED2010, ETOPO1, ' +
  'USGS NED and other open national datasets.';

export const MAX_ONLINE_ZOOM = 15;
/** The most tiles one import downloads (≈ 256 × ~100 KB). */
export const MAX_ONLINE_TILES = 256;
/** Web-Mercator latitude limit. */
export const MAX_MERCATOR_LAT = 85.0511;
/** Sample counts per side, matching the landscape size tiers. */
export const ONLINE_SIZES = [257, 513, 1025, 2049, 4097] as const;
export const MIN_ONLINE_SPACING = 1;
export const MAX_ONLINE_SPACING = 2000;

/** Pixels per side of a standard Terrarium tile (zoom choice assumes it). */
const TILE_PIXELS = 256;
/** Equatorial circumference of the Web-Mercator sphere, metres. */
const EQUATOR = 40075016.686;
/** Downloads in flight at once. */
const DEFAULT_CONCURRENCY = 6;

/** What the import dialog asks for. */
export interface OnlineAreaRequest {
  /** Centre of the area, WGS84 degrees. */
  lat: number;
  lon: number;
  /** Samples per side (one of `ONLINE_SIZES`). */
  samples: number;
  /** Metres between samples. */
  spacing: number;
}

/** One tile address. */
export interface OnlineTileAddress {
  z: number;
  x: number;
  y: number;
}

/** The tiles an area needs and how they sit in the mosaic. */
export interface OnlineAreaPlan {
  zoom: number;
  /** Row-major, north row first, west column first; `x` is wrapped to the world. */
  tiles: OnlineTileAddress[];
  /** The mosaic's north-west tile in unwrapped tile coordinates. */
  tileX0: number;
  tileY0: number;
  columns: number;
  rows: number;
  /** Ground size of one source pixel at the centre latitude, metres. */
  sourceMetres: number;
  /** Side of the square area, metres. */
  extentMetres: number;
  warnings: string[];
}

// --- template ---------------------------------------------------------------

/** Why a template cannot be used, or null. */
export function templateProblem(template: string): string | null {
  const text = template.trim();
  if (text === '') return 'Enter a tile URL template first (File ▸ Settings…).';
  for (const key of ['{z}', '{x}', '{y}']) {
    if (!text.includes(key)) return `The template needs a ${key} placeholder.`;
  }
  let url: URL;
  try {
    url = new URL(text.replace('{z}', '0').replace('{x}', '0').replace('{y}', '0'));
  } catch {
    return 'The template is not a valid URL.';
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return 'The template must be an http or https URL.';
  }
  return null;
}

/** The URL of one tile. */
export function tileUrl(template: string, tile: OnlineTileAddress): string {
  return template
    .trim()
    .replaceAll('{z}', String(tile.z))
    .replaceAll('{x}', String(tile.x))
    .replaceAll('{y}', String(tile.y));
}

// --- coordinates --------------------------------------------------------------

/**
 * Parse a pasted coordinate pair: `46.5577, 7.9814`, `46.5577 7.9814`,
 * `46.5577°N 7.9814°E` or `7.98 E, 46.55 N`. Returns null when it is not a
 * valid latitude/longitude pair.
 */
export function parseCoordinates(text: string): { lat: number; lon: number } | null {
  const tokens = [...text.matchAll(/([+-]?\d+(?:\.\d+)?)\s*°?\s*([NSEW])?\b/gi)].map((match) => ({
    value: Number(match[1]),
    hemi: match[2]?.toUpperCase() ?? '',
  }));
  if (tokens.length !== 2) return null;
  let [first, second] = tokens as [(typeof tokens)[0], (typeof tokens)[0]];
  // `7.98 E, 46.55 N`: longitude written first.
  if (first.hemi === 'E' || first.hemi === 'W' || second.hemi === 'N' || second.hemi === 'S') {
    [first, second] = [second, first];
  }
  if (!['', 'N', 'S'].includes(first.hemi) || !['', 'E', 'W'].includes(second.hemi)) return null;
  const sign = (hemi: string, value: number): number =>
    hemi === 'S' || hemi === 'W' ? -Math.abs(value) : value;
  const lat = sign(first.hemi, first.value);
  const lon = sign(second.hemi, second.value);
  if (!(Math.abs(lat) <= 90) || !(Math.abs(lon) <= 180)) return null;
  return { lat, lon };
}

/** Fractional Web-Mercator tile coordinates of a point (longitude is not wrapped). */
export function mercatorTileXY(lat: number, lon: number, zoom: number): { x: number; y: number } {
  const count = 2 ** zoom;
  const phi = (lat * Math.PI) / 180;
  return {
    x: ((lon + 180) / 360) * count,
    y: ((1 - Math.asinh(Math.tan(phi)) / Math.PI) / 2) * count,
  };
}

/** The area's half-extent in degrees of latitude and longitude. */
function halfExtentDegrees(request: OnlineAreaRequest): { lat: number; lon: number } {
  const half = ((request.samples - 1) / 2) * request.spacing;
  const per = metresPerDegree(request.lat);
  return { lat: half / per.lat, lon: half / per.lon };
}

/** The tile range at `zoom`, with half a pixel of margin for interpolation. */
function tileRange(
  request: OnlineAreaRequest,
  zoom: number,
): { x0: number; x1: number; y0: number; y1: number } {
  const half = halfExtentDegrees(request);
  const margin = 1 / TILE_PIXELS;
  const north = mercatorTileXY(request.lat + half.lat, request.lon - half.lon, zoom);
  const south = mercatorTileXY(request.lat - half.lat, request.lon + half.lon, zoom);
  const last = 2 ** zoom - 1;
  return {
    x0: Math.floor(north.x - margin),
    x1: Math.floor(south.x + margin),
    y0: Math.max(0, Math.floor(north.y - margin)),
    y1: Math.min(last, Math.floor(south.y + margin)),
  };
}

function rangeCount(range: { x0: number; x1: number; y0: number; y1: number }): number {
  return (range.x1 - range.x0 + 1) * (range.y1 - range.y0 + 1);
}

/** Ground metres per pixel of a 256-px tile at `zoom` and `lat`. */
export function sourceMetresAt(zoom: number, lat: number): number {
  return (EQUATOR * Math.cos((lat * Math.PI) / 180)) / (2 ** zoom * TILE_PIXELS);
}

/** The request's problem (out-of-range numbers), or null. */
export function requestProblem(request: OnlineAreaRequest): string | null {
  if (!(Math.abs(request.lat) <= MAX_MERCATOR_LAT)) {
    return `The latitude must be within ±${MAX_MERCATOR_LAT}° (the tiles' Mercator limit).`;
  }
  if (!(Math.abs(request.lon) <= 180)) return 'The longitude must be within ±180°.';
  if (!(ONLINE_SIZES as readonly number[]).includes(request.samples)) {
    return `The size must be one of ${ONLINE_SIZES.join(', ')} samples.`;
  }
  if (
    !Number.isFinite(request.spacing) ||
    request.spacing < MIN_ONLINE_SPACING ||
    request.spacing > MAX_ONLINE_SPACING
  ) {
    return `The spacing must be ${MIN_ONLINE_SPACING} to ${MAX_ONLINE_SPACING} m.`;
  }
  const half = halfExtentDegrees(request);
  if (Math.abs(request.lat) + half.lat > MAX_MERCATOR_LAT) {
    return 'The area reaches past the tiles’ ±85° limit: move it or make it smaller.';
  }
  if (half.lon >= 180) return 'The area is wider than the world: make it smaller.';
  return null;
}

/**
 * Choose the zoom whose pixels are no larger than the spacing (capped at
 * `MAX_ONLINE_ZOOM`), dropping a level while the block would exceed
 * `MAX_ONLINE_TILES`, and list the tiles.
 */
export function planArea(request: OnlineAreaRequest): OnlineAreaPlan {
  const problem = requestProblem(request);
  if (problem) throw new Error(problem);
  const cos = Math.cos((request.lat * Math.PI) / 180);
  const ideal = Math.log2((EQUATOR * cos) / (TILE_PIXELS * request.spacing));
  const wanted = Math.max(0, Math.min(MAX_ONLINE_ZOOM, Math.ceil(ideal - 1e-9)));
  let zoom = wanted;
  let range = tileRange(request, zoom);
  while (zoom > 0 && rangeCount(range) > MAX_ONLINE_TILES) {
    zoom -= 1;
    range = tileRange(request, zoom);
  }
  const count = 2 ** zoom;
  const tiles: OnlineTileAddress[] = [];
  for (let y = range.y0; y <= range.y1; y += 1) {
    for (let x = range.x0; x <= range.x1; x += 1) {
      tiles.push({ z: zoom, x: ((x % count) + count) % count, y });
    }
  }
  const sourceMetres = sourceMetresAt(zoom, request.lat);
  const warnings: string[] = [];
  if (zoom < wanted) {
    warnings.push(
      `tiles limited to zoom ${zoom} (${sourceMetres.toFixed(0)} m pixels) to stay within ` +
        `${MAX_ONLINE_TILES} downloads; the ${request.spacing} m grid is interpolated`,
    );
  } else if (sourceMetres > request.spacing * 1.05) {
    warnings.push(
      `the finest tiles have ${sourceMetres.toFixed(1)} m pixels here; ` +
        `the ${request.spacing} m grid is interpolated`,
    );
  }
  return {
    zoom,
    tiles,
    tileX0: range.x0,
    tileY0: range.y0,
    columns: range.x1 - range.x0 + 1,
    rows: range.y1 - range.y0 + 1,
    sourceMetres,
    extentMetres: (request.samples - 1) * request.spacing,
    warnings,
  };
}

// --- download -------------------------------------------------------------------

/** The fetch function the downloader uses (the browser's `fetch` in the app). */
export type TileFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface FetchTilesOptions {
  signal?: AbortSignal;
  /** Downloads in flight at once (default 6). */
  concurrency?: number;
  /** Called after each finished tile. */
  onProgress?: (done: number, total: number) => void;
}

/**
 * Download the tiles, in order, as files named `z_x_y.png` (the name the
 * Terrarium file parser reads a location from). Any failure aborts the whole
 * fetch with the tile and the reason; a partial area is never assembled.
 */
export async function fetchTiles(
  template: string,
  tiles: readonly OnlineTileAddress[],
  fetchImpl: TileFetch = (url, init) => fetch(url, init),
  options: FetchTilesOptions = {},
): Promise<OpenedFile[]> {
  const problem = templateProblem(template);
  if (problem) throw new Error(problem);
  const files: OpenedFile[] = new Array<OpenedFile>(tiles.length);
  const stop = new AbortController();
  const onOuterAbort = () => stop.abort(options.signal?.reason);
  options.signal?.addEventListener('abort', onOuterAbort);
  let next = 0;
  let done = 0;

  const fetchOne = async (tile: OnlineTileAddress): Promise<OpenedFile> => {
    const label = `${tile.z}/${tile.x}/${tile.y}`;
    let response: Response;
    try {
      response = await fetchImpl(tileUrl(template, tile), {
        mode: 'cors',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        signal: stop.signal,
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        `could not fetch tile ${label}: ${reason} ` +
          '(check the connection; the server must allow cross-origin requests)',
        { cause: error },
      );
    }
    if (!response.ok) throw new Error(`tile ${label} returned HTTP ${response.status}`);
    return {
      name: `${tile.z}_${tile.x}_${tile.y}.png`,
      bytes: new Uint8Array(await response.arrayBuffer()),
    };
  };

  const worker = async (): Promise<void> => {
    while (next < tiles.length && !stop.signal.aborted) {
      const index = next;
      next += 1;
      files[index] = await fetchOne(tiles[index]!);
      done += 1;
      options.onProgress?.(done, tiles.length);
    }
  };

  try {
    const lanes = Math.max(1, Math.min(options.concurrency ?? DEFAULT_CONCURRENCY, tiles.length));
    await Promise.all(
      Array.from({ length: lanes }, () =>
        worker().catch((error: unknown) => {
          stop.abort();
          throw error;
        }),
      ),
    );
  } finally {
    options.signal?.removeEventListener('abort', onOuterAbort);
  }
  if (options.signal?.aborted) throw new Error('download cancelled');
  return files;
}

// --- decode and resample --------------------------------------------------------

/** A decoded tile: float metres, image order (row 0 = north). */
export interface TerrariumPixels {
  size: number;
  values: Float32Array;
}

/** Decode one square Terrarium tile without rounding (resampling rounds once). */
export async function decodeTerrariumPixels(
  bytes: Uint8Array,
  name = 'tile',
): Promise<TerrariumPixels> {
  const { width, height, bytesPerPixel, pixels } = await readPngPixels(bytes, 'colour');
  if (width !== height) throw new Error(`${name}: tile is ${width}×${height}, not square`);
  const values = new Float32Array(width * height);
  for (let index = 0; index < values.length; index += 1) {
    const at = index * bytesPerPixel;
    values[index] = pixels[at]! * 256 + pixels[at + 1]! + pixels[at + 2]! / 256 - 32768;
  }
  return { size: width, values };
}

/**
 * Resample the planned mosaic onto the request's square grid, bilinearly.
 * Returns int16 metres, row 0 = south, `samples × samples`; the centre sample
 * sits on the requested point.
 */
export function resampleArea(
  request: OnlineAreaRequest,
  plan: OnlineAreaPlan,
  tiles: readonly TerrariumPixels[],
): Int16Array {
  if (tiles.length !== plan.tiles.length) {
    throw new Error(`expected ${plan.tiles.length} tiles, got ${tiles.length}`);
  }
  const size = tiles[0]?.size ?? TILE_PIXELS;
  if (tiles.some((tile) => tile.size !== size)) throw new Error('the tiles differ in size');

  // Stitch the tiles into one image (row 0 = north).
  const mosaicWidth = plan.columns * size;
  const mosaicHeight = plan.rows * size;
  const mosaic = new Float32Array(mosaicWidth * mosaicHeight);
  tiles.forEach((tile, index) => {
    const left = (index % plan.columns) * size;
    const top = Math.floor(index / plan.columns) * size;
    for (let row = 0; row < size; row += 1) {
      mosaic.set(
        tile.values.subarray(row * size, (row + 1) * size),
        (top + row) * mosaicWidth + left,
      );
    }
  });

  // The local grid is separable: longitude depends only on the column and
  // latitude only on the row, so the pixel positions are precomputed per axis.
  const n = request.samples;
  const centre = (n - 1) / 2;
  const per = metresPerDegree(request.lat);
  const columnPx = new Float64Array(n);
  const rowPx = new Float64Array(n);
  for (let index = 0; index < n; index += 1) {
    const offset = (index - centre) * request.spacing;
    const lon = request.lon + offset / per.lon;
    const lat = request.lat + offset / per.lat;
    columnPx[index] = (mercatorTileXY(0, lon, plan.zoom).x - plan.tileX0) * size - 0.5;
    rowPx[index] = (mercatorTileXY(lat, 0, plan.zoom).y - plan.tileY0) * size - 0.5;
  }

  const out = new Int16Array(n * n);
  const clampX = (value: number) => Math.max(0, Math.min(mosaicWidth - 1, value));
  const clampY = (value: number) => Math.max(0, Math.min(mosaicHeight - 1, value));
  for (let row = 0; row < n; row += 1) {
    const py = rowPx[row]!;
    const y0 = Math.floor(py);
    const fy = py - y0;
    const top = clampY(y0) * mosaicWidth;
    const bottom = clampY(y0 + 1) * mosaicWidth;
    for (let col = 0; col < n; col += 1) {
      const px = columnPx[col]!;
      const x0 = Math.floor(px);
      const fx = px - x0;
      const left = clampX(x0);
      const right = clampX(x0 + 1);
      const upper = mosaic[top + left]! * (1 - fx) + mosaic[top + right]! * fx;
      const lower = mosaic[bottom + left]! * (1 - fx) + mosaic[bottom + right]! * fx;
      const metres = Math.round(upper * (1 - fy) + lower * fy);
      // -32768 is the no-data sentinel; real terrain never reaches it.
      out[row * n + col] = Math.max(-32767, Math.min(32767, metres));
    }
  }
  return out;
}

/** A short ASCII name for the landscape, e.g. `N46.558 E7.981`. */
export function onlineAreaName(request: OnlineAreaRequest): string {
  const ns = request.lat < 0 ? 'S' : 'N';
  const ew = request.lon < 0 ? 'W' : 'E';
  return `${ns}${Math.abs(request.lat).toFixed(3)} ${ew}${Math.abs(request.lon).toFixed(3)}`;
}
