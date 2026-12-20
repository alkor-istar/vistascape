/**
 * The house layer: the per-house instance records.
 *
 * Houses are the document's `objects` entries whose type is a house
 * (`objects.md` rule 1: colour-map codes `0x48..=0x4b`, colour slots
 * `0x44..=0x47`). The renderer bakes them into the colour map's high byte; the
 * port keeps them as a document list (`objects.md` *Improvements*) and hands the
 * cells to the kernel, which runs the emitter prologue (rule 3) and the size
 * derivation (rule 4) — a house is a pure function of its cell centre and
 * colour slot, so the layer needs no colour map.
 *
 * Derived state: `colorMaps.ts` computes it with the colour map and the tree
 * layer, and the renderer draws from it.
 *
 * The layer also carries each house's rotation in degrees (`houseRotations`):
 * the document's Enhanced-only field, aligned with the kernel's instance
 * order. The kernel never sees it — the rotation is a renderer-side
 * per-instance transform — so the record stride and the kernel fixtures stay
 * as they were.
 */
import type { SceneDocument, SceneObject } from './document';
import { effectiveGridSpacing, type TerrainGrid } from './terrain';

/** The house object types in code order: `0x48..=0x4b` = house1..house4. */
export const HOUSE_TYPES = ['house1', 'house2', 'house3', 'house4'] as const;
/** First house object code (house1); the four are `0x48..=0x4b`. */
export const HOUSE_BASE = 0x48;

/**
 * The object code a house type places, or null for a placed tree (the trees
 * are `0x3c..=0x3f`, `treeLayer.ts`).
 */
export function houseCode(type: SceneObject['type']): number | null {
  const index = (HOUSE_TYPES as readonly string[]).indexOf(type);
  return index < 0 ? null : HOUSE_BASE + index;
}

/**
 * `document.objects`' houses as the kernel's `[col, row, code]` triples — the
 * shape `houseInstances` takes and the house stamp reads.
 */
export function houseCells(document: SceneDocument): Int32Array {
  const out: number[] = [];
  for (const object of document.objects) {
    const code = houseCode(object.type);
    if (code !== null) out.push(object.cell[0], object.cell[1], code);
  }
  return Int32Array.from(out);
}

/** Wrap a rotation into the document's `0..359` degrees. */
export function normalizeRotation(degrees: number): number {
  if (!Number.isFinite(degrees)) return 0;
  return ((Math.round(degrees) % 360) + 360) % 360;
}

/**
 * The placed houses' rotations in degrees, aligned with the kernel's instance
 * records.
 *
 * The kernel's `objects::instances` drops a house whose cell is on the grid's
 * last row/column (there is no `+1` corner to take the height from), so the
 * rotation list replays the same gate: `houseInstances` then returns one
 * record per entry here, in the same order. A drift between the two filters is
 * caught in `colorMaps.computeHouses` by a length check, which falls back to
 * no rotation rather than turning the wrong house.
 */
export function houseRotations(
  document: SceneDocument,
  grid: { width: number; height: number },
): Float32Array {
  const out: number[] = [];
  for (const object of document.objects) {
    if (houseCode(object.type) === null) continue;
    const [col, row] = object.cell;
    if (!(col >= 0 && row >= 0 && col < grid.width && row < grid.height)) continue;
    out.push(normalizeRotation(object.rotation));
  }
  return Float32Array.from(out);
}

/** The per-house vertical offset limit, metres. */
export const MAX_HOUSE_ELEVATION = 1000;

/** Clamp a vertical offset into `±MAX_HOUSE_ELEVATION` metres (non-finite → 0). */
export function clampElevation(metres: number): number {
  if (!Number.isFinite(metres)) return 0;
  return Math.max(-MAX_HOUSE_ELEVATION, Math.min(MAX_HOUSE_ELEVATION, metres));
}

/**
 * The placed houses' vertical offsets in metres, aligned with the kernel's
 * instance records (same last-row/column gate as `houseRotations`).
 */
export function houseElevations(
  document: SceneDocument,
  grid: { width: number; height: number },
): Float32Array {
  const out: number[] = [];
  for (const object of document.objects) {
    if (houseCode(object.type) === null) continue;
    const [col, row] = object.cell;
    if (!(col >= 0 && row >= 0 && col < grid.width && row < grid.height)) continue;
    out.push(clampElevation(object.elevation ?? 0));
  }
  return Float32Array.from(out);
}

/** The kernel's `ObjectParams` (docs/architecture.md rules 3–4). */
export interface ObjectParams {
  grid_dx: number;
  grid_dy: number;
  /** The non-destructive vertical scale: the house base sits on the scaled grid. */
  vertical_scale: number;
}

/**
 * Floats per instance: `x, y, z, a, b, h, code, r1, r2, r3` (the kernel's
 * `objects::INSTANCE_STRIDE`).
 */
export const HOUSE_INSTANCE_STRIDE = 10;

/** One house layer for one grid. */
export interface HouseLayer {
  grid: TerrainGrid;
  /** `count * HOUSE_INSTANCE_STRIDE` floats. */
  instances: Float32Array;
  /**
   * One rotation in degrees per instance, in the kernel's record order (the
   * Enhanced-only field). All zero in a Classic scene, which is the exact
   * unrotated draw; see `render/houses.ts`.
   */
  rotations: Float32Array;
  count: number;
}

/** The kernel parameters for a document and its grid. */
export function objectParams(document: SceneDocument): ObjectParams {
  const settings = document.settings;
  const [dx, dy] = effectiveGridSpacing(document);
  return {
    grid_dx: dx,
    grid_dy: dy,
    vertical_scale: Number.isFinite(settings.vertical_scale) ? settings.vertical_scale : 1,
  };
}

/**
 * Everything the instance records depend on: the cell spacing and the vertical
 * scale (the base height and the footprint are derived from them).
 *
 * `objectsRevision` is the store's `revisions.objects`, which houses share with
 * the placed trees: placing a tree therefore rebuilds this layer too. That is
 * the cheap pass (one hash and a few draws per house — no colour map, no
 * placement sweep), so the shared revision is not worth a second counter.
 */
export function houseLayerKey(params: ObjectParams, objectsRevision: number): string {
  return JSON.stringify([params.grid_dx, params.grid_dy, params.vertical_scale, objectsRevision]);
}

/** An empty layer for a grid (no houses). */
export function emptyHouseLayer(grid: TerrainGrid): HouseLayer {
  return { grid, instances: new Float32Array(0), rotations: new Float32Array(0), count: 0 };
}
