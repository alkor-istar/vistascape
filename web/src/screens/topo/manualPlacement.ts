/**
 * Manual placement of a smaller landscape: the "Choose placement mode:
 * Manual / Auto" prompt and its tile picker, called from the landscape
 * loaders.
 *
 * Behaviour notes:
 *
 *  - The prompt appears only in **fixed** size mode (`landscape_size_mode = 2`)
 *    when the file is smaller than the current grid in **either** axis. The
 *    file's working region is its header width/height minus 2 (`w−2 × h−2`) —
 *    the last row and column are treated as the legacy converter tile overlap and dropped.
 *  - **Auto**: the cell offset is `ftol((file_origin − current_origin) / dx)`
 *    per axis (truncation toward zero). A negative offset, or one that runs
 *    past the grid, raises "Landscape outside of current region!" and aborts
 *    the load.
 *  - **Manual**: the topo map draws a `w × h`-cell tile grid and
 *    a click returns the **origin of the tile the click is in**, snapped down
 *    to a multiple of the tile size from the grid's lower-left corner
 *    (`col = (col / w) * w`), clamped to 0 and to the last tile origin
 *    (`if (gridW < col + w) col = ((gridW − 1) / w) * w`). So the click picks
 *    the placed landscape's **south-west (lower-left) corner**, at tile
 *    granularity — not the exact cell.
 *  - Either way the loader copies the file's `w × h` samples into the current
 *    grid at that offset (row-flipped: file row 0 is grid row 0, southwards),
 *    **clipped** to the grid (`min(w, gridW − col)`), and saves the whole
 *    current grid: the placement is baked, not stored.
 *  - If the resolved offset is `(0, 0)` the current map origin (metres) is
 *    replaced by the file's origin; otherwise it is kept.
 *
 * VistaScape reproduces the bake (`placeImportedLandscape`) and records the
 * offset in `document.terrain.origin` for the topo map and a `.vscape` round
 * trip. It shifts the camera/target by the same offset (the renderer loads
 * them in the file's own frame, which leaves them over the grid corner instead
 * of the placed landscape — a documented divergence).
 */
import { useSyncExternalStore } from 'react';

import type { BlobStore } from '@/io/blobStore';
import { colorInputsKey } from '@/scene/colorInputs';
import type { RoadCell, SceneDocument, SceneObject } from '@/scene/document';
import { importedGrid, type TerrainGrid } from '@/scene/terrain';
import { workingMinMax } from '@/scene/terrainRuntime';

/** What the tile picker needs to know. */
export interface LandscapePlacementRequest {
  fileName: string;
  /** The imported working region, cells: the file's width − 2 × height − 2. */
  tile: [number, number];
  /** The current working grid, cells: `grid_size` − 2. */
  grid: [number, number];
}

/** A cell rect in the working grid (inclusive start, exclusive end). */
export interface CellRect {
  col: number;
  row: number;
  width: number;
  height: number;
}

/**
 * the implementation's click → tile origin: snap down to the tile size, then clamp to
 * the last tile origin that still starts inside the grid (the renderer's
 * `((grid − 1) / tile) * tile` fallback, which can overhang for grids that are
 * not a tile multiple — the copy is clipped either way).
 */
export function snapPlacementOrigin(
  cell: readonly [number, number],
  tile: readonly [number, number],
  grid: readonly [number, number],
): [number, number] {
  const snap = (value: number, step: number, limit: number): number => {
    if (!(step > 0) || !(limit > 0)) return 0;
    let origin = Math.floor(Math.max(0, Math.trunc(value)) / step) * step;
    if (limit < origin + step) origin = Math.floor((limit - 1) / step) * step;
    return Math.max(0, Math.min(origin, Math.max(0, limit - 1)));
  };
  return [snap(cell[0], tile[0], grid[0]), snap(cell[1], tile[1], grid[1])];
}

/**
 * The part of the placed landscape that lands inside the grid: the tile at
 * `origin`, clipped to the working grid (the loader's copy length,
 * `min(w, gridW − col)`).
 */
export function placementCellRect(
  origin: readonly [number, number],
  tile: readonly [number, number],
  grid: readonly [number, number],
): CellRect {
  const col = Math.max(0, Math.trunc(origin[0]));
  const row = Math.max(0, Math.trunc(origin[1]));
  return {
    col,
    row,
    width: Math.max(0, Math.min(tile[0], grid[0] - col)),
    height: Math.max(0, Math.min(tile[1], grid[1] - row)),
  };
}

/**
 * The Auto offset: `(file origin − current origin) / spacing`, truncated per
 * axis (`ftol`). Origins are the header's map origin in metres (display-only
 * in VistaScape, so this follows the renderer's numbers).
 */
export function autoPlacementOrigin(
  fileOrigin: readonly [number, number, number],
  currentOrigin: readonly [number, number, number],
  spacing: readonly [number, number],
): [number, number] {
  const trunc = (value: number): number => (Number.isFinite(value) ? Math.trunc(value) : 0);
  return [
    trunc((fileOrigin[0] - currentOrigin[0]) / (spacing[0] || 1)),
    trunc((fileOrigin[1] - currentOrigin[1]) / (spacing[1] || 1)),
  ];
}

/**
 * The renderer's Auto bounds check, with its y-axis bug fixed: it compares
 * `x + w` against the width twice and never tests the height (D9 §6). Both
 * axes are checked here.
 */
export function placementFits(
  origin: readonly [number, number],
  tile: readonly [number, number],
  grid: readonly [number, number],
): boolean {
  const [col, row] = origin;
  return col >= 0 && row >= 0 && col + tile[0] <= grid[0] && row + tile[1] <= grid[1];
}

// --- the pending request ------------------------------------------------------
//
// The File menu's open flow awaits the click, so the request lives outside
// React: one pending picker at a time, resolved by the map (or cancelled by
// Escape / the map's Cancel button). `useSyncExternalStore` keeps every mounted
// map (and the session's hint) in step.

interface PendingPlacement {
  request: LandscapePlacementRequest;
  resolve: (origin: [number, number] | null) => void;
}

let pending: PendingPlacement | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function onKeyDown(event: KeyboardEvent): void {
  if (event.key !== 'Escape') return;
  event.preventDefault();
  cancelLandscapePlacement();
}

/** Ask the topo map for a placement origin; resolves null when cancelled. */
export function requestLandscapePlacement(
  request: LandscapePlacementRequest,
): Promise<[number, number] | null> {
  // One at a time: a second request cancels the first (its file is not loaded).
  cancelLandscapePlacement();
  return new Promise((resolve) => {
    pending = { request, resolve };
    globalThis.addEventListener?.('keydown', onKeyDown);
    emit();
  });
}

/** The pending request, or null (a plain getter for tests). */
export function getLandscapePlacementRequest(): LandscapePlacementRequest | null {
  return pending?.request ?? null;
}

/** The map's click: resolve with the tile origin. */
export function resolveLandscapePlacement(origin: readonly [number, number]): void {
  settle([Math.max(0, Math.trunc(origin[0])), Math.max(0, Math.trunc(origin[1]))]);
}

/** Escape, the map's Cancel button or a newer request. */
export function cancelLandscapePlacement(): void {
  settle(null);
}

function settle(origin: [number, number] | null): void {
  if (!pending) return;
  const { resolve } = pending;
  pending = null;
  globalThis.removeEventListener?.('keydown', onKeyDown);
  emit();
  resolve(origin);
}

/** Subscribe a component to the pending request. */
export function useLandscapePlacementRequest(): LandscapePlacementRequest | null {
  return useSyncExternalStore(
    subscribe,
    getLandscapePlacementRequest,
    getLandscapePlacementRequest,
  );
}

// --- baking the placement into the grid ---------------------------------------

/**
 * Copy the imported grid's working region into the current grid at `origin`,
 * exactly like the loader's row loop: the first `rect.width` samples of the
 * first `rect.height` rows, leaving everything else untouched. Both grids use
 * the `(width + 2) × (height + 2)` buffer layout.
 */
export function compositeTerrainGrid(
  base: TerrainGrid,
  incoming: TerrainGrid,
  origin: readonly [number, number],
): TerrainGrid {
  const rect = placementCellRect(
    origin,
    [incoming.width, incoming.height],
    [base.width, base.height],
  );
  const data = base.data.slice();
  const baseStride = base.width + 2;
  const incomingStride = incoming.width + 2;
  for (let row = 0; row < rect.height; row += 1) {
    const from = row * incomingStride;
    const to = (rect.row + row) * baseStride + rect.col;
    for (let col = 0; col < rect.width; col += 1) {
      data[to + col] = incoming.data[from + col] ?? 0;
    }
  }
  return { width: base.width, height: base.height, data };
}

/**
 * The same copy for a colour map, as 16-bit words (`slot | code << 8`). High
 * bytes only matter on export, where they are repainted from the document's
 * object list; the renderer reads the low byte. Null inputs leave the other
 * side's words.
 */
export function compositeColormapWords(
  base: Uint16Array | null,
  incoming: Uint16Array | null,
  origin: readonly [number, number],
  grid: readonly [number, number],
  tile: readonly [number, number],
): Uint16Array | null {
  if (!base && !incoming) return null;
  const words = base ? base.slice() : new Uint16Array((grid[0] + 2) * (grid[1] + 2));
  if (!incoming) return words;
  const rect = placementCellRect(origin, tile, grid);
  const baseStride = grid[0] + 2;
  const incomingStride = tile[0] + 2;
  for (let row = 0; row < rect.height; row += 1) {
    for (let col = 0; col < rect.width; col += 1) {
      words[(rect.row + row) * baseStride + rect.col + col] =
        incoming[row * incomingStride + col] ?? 0;
    }
  }
  return words;
}

/** Keep the objects outside the placed region; the file's replace those inside. */
export function placeObjects(
  base: readonly SceneObject[],
  incoming: readonly SceneObject[],
  rect: CellRect,
): SceneObject[] {
  const insideBase = (cell: readonly [number, number]): boolean =>
    cell[0] >= rect.col &&
    cell[0] < rect.col + rect.width &&
    cell[1] >= rect.row &&
    cell[1] < rect.row + rect.height;
  // The file's own cells are file-local: only those inside the copied region
  // land in the grid (the rest fall in the dropped overlap rows/columns).
  const insideTile = (cell: readonly [number, number]): boolean =>
    cell[0] >= 0 && cell[0] < rect.width && cell[1] >= 0 && cell[1] < rect.height;
  return [
    ...base.filter((object) => !insideBase(object.cell)),
    ...incoming
      .filter((object) => insideTile(object.cell))
      .map((object) => ({
        ...object,
        cell: [object.cell[0] + rect.col, object.cell[1] + rect.row] as [number, number],
      })),
  ];
}

/** The same for road cells (`objects.md` rule 2). */
export function placeRoads(
  base: readonly RoadCell[],
  incoming: readonly RoadCell[],
  rect: CellRect,
): RoadCell[] {
  const insideBase = (cell: readonly [number, number]): boolean =>
    cell[0] >= rect.col &&
    cell[0] < rect.col + rect.width &&
    cell[1] >= rect.row &&
    cell[1] < rect.row + rect.height;
  const insideTile = (cell: readonly [number, number]): boolean =>
    cell[0] >= 0 && cell[0] < rect.width && cell[1] >= 0 && cell[1] < rect.height;
  return [
    ...base.filter((road) => !insideBase(road.cell)),
    ...incoming
      .filter((road) => insideTile(road.cell))
      .map((road) => ({
        ...road,
        cell: [road.cell[0] + rect.col, road.cell[1] + rect.row] as [number, number],
      })),
  ];
}

/** The int16 words a colour-map blob stores (little-endian). */
export function colormapWords(bytes: Uint8Array): Uint16Array {
  return new Uint16Array(
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    0,
    bytes.byteLength >> 1,
  );
}

/** A blob's bytes for an int16/uint16 array (host order: the targets are LE). */
export function wordsToBytes(words: Uint16Array): Uint8Array {
  return new Uint8Array(words.slice().buffer);
}

function samplesToBytes(data: Int16Array): Uint8Array {
  return new Uint8Array(data.slice().buffer);
}

/** Everything the bake needs, assembled by the caller (`useSceneFile`). */
export interface PlaceImportedInput {
  /** The document decoded from the file (its terrain source is the file's grid). */
  incoming: SceneDocument;
  /** The document whose grid stays (the world). */
  base: SceneDocument;
  /** The derived grid of `base`. */
  baseGrid: TerrainGrid;
  /** `base`'s derived colour map, one slot per buffer sample, or null. */
  baseColor: Uint8Array | null;
  /** The tile-aligned origin the user picked (or Auto resolved). */
  origin: readonly [number, number];
  /** `effectiveGridSpacing(base)`: the world metres per cell of `base`. */
  spacing: readonly [number, number];
  blobs: BlobStore;
}

/**
 * Bake a smaller imported landscape into the bigger current grid and return the
 * document to open: the current grid size, the composite elevation and colour
 * map, the placed landscape's objects/roads (shifted), and the camera/target
 * moved with the landscape.
 */
export async function placeImportedLandscape(input: PlaceImportedInput): Promise<SceneDocument> {
  const { incoming, base, baseGrid, baseColor, spacing, blobs } = input;
  const source = incoming.terrain.source;
  if (source.kind !== 'imported') {
    throw new Error('only an imported landscape can be placed');
  }
  const bytes = await blobs.get(source.blobId);
  if (!bytes)
    throw new Error(`the imported elevation blob ${source.blobId.slice(0, 8)} is missing`);
  const incomingGrid = importedGrid(source, bytes);
  const [gridW, gridH] = [baseGrid.width, baseGrid.height];
  // The part of the tile that lands inside the grid (a tile that overhangs is
  // clipped, as the loader's `min(w, gridW − col)` does).
  const rect = placementCellRect(
    input.origin,
    [incomingGrid.width, incomingGrid.height],
    [gridW, gridH],
  );
  const tile: [number, number] = [incomingGrid.width, incomingGrid.height];

  const composite = compositeTerrainGrid(baseGrid, incomingGrid, input.origin);
  const range = workingMinMax(composite);
  const blobId = await blobs.put(samplesToBytes(composite.data));

  // The colour map: the current grid's low bytes (its stored map while it still
  // matches, else the derived one) with the file's region copied over it.
  const incomingColormapId = incoming.importV4s?.colormapBlobId ?? null;
  const incomingColormap = incomingColormapId ? await blobs.get(incomingColormapId) : null;
  const baseWords = baseColor
    ? Uint16Array.from(baseColor)
    : await storedColormapWords(base, blobs, [gridW, gridH]);
  const words = compositeColormapWords(
    baseWords,
    incomingColormap ? colormapWords(incomingColormap) : null,
    input.origin,
    [gridW, gridH],
    tile,
  );
  const colormapBlobId = words ? await blobs.put(wordsToBytes(words)) : null;

  const document = structuredClone(incoming);
  document.settings.grid_size = [gridW + 2, gridH + 2];
  document.terrain = {
    source: {
      kind: 'imported',
      blobId,
      width: gridW + 2,
      height: gridH + 2,
      minElevation: range.min,
      maxElevation: range.max,
    },
    edits: [],
    origin: [rect.col, rect.row],
  };
  // The placed landscape's colour map replaces the region's objects and roads;
  // everything outside it stays (the renderer keeps the grid's colour map).
  document.objects = placeObjects(base.objects, incoming.objects, rect);
  document.roads = placeRoads(base.roads, incoming.roads, rect);
  // The file's camera is in its own grid frame: move it with the landscape.
  if (rect.col !== 0 || rect.row !== 0) {
    const [dx, dy] = spacing;
    const shift = (position: readonly [number, number, number]): [number, number, number] => [
      position[0] + rect.col * dx,
      position[1] + rect.row * dy,
      position[2],
    ];
    document.settings.camera_position = shift(document.settings.camera_position);
    document.settings.target_position = shift(document.settings.target_position);
    // The render bounding box is in file cells too: move it and clip it to the
    // grid, so an armed box does not crop the world's lower-left corner.
    const [on, x0, y0, x1, y1] = document.settings.bbox;
    if (on !== 0) {
      const clamp = (value: number, max: number): number => Math.max(0, Math.min(max, value));
      document.settings.bbox = [
        on,
        clamp(x0 + rect.col, gridW),
        clamp(y0 + rect.row, gridH),
        clamp(x1 + rect.col, gridW),
        clamp(y1 + rect.row, gridH),
      ] as [number, number, number, number, number];
    }
  }
  if (document.importV4s) {
    document.importV4s = {
      ...document.importV4s,
      colormapBlobId,
      colorInputs: colormapBlobId ? colorInputsKey(document.settings) : undefined,
      sections: { ...document.importV4s.sections, colormap: colormapBlobId !== null },
    };
  }
  return document;
}

/** A document's own stored colour-map words, when its blob matches the grid. */
async function storedColormapWords(
  base: SceneDocument,
  blobs: BlobStore,
  grid: readonly [number, number],
): Promise<Uint16Array | null> {
  const blobId = base.importV4s?.colormapBlobId ?? null;
  if (!blobId) return null;
  const bytes = await blobs.get(blobId);
  if (!bytes || bytes.byteLength !== (grid[0] + 2) * (grid[1] + 2) * 2) return null;
  return colormapWords(bytes);
}
