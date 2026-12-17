/**
 * The water depth under the sea (Enhanced `waterShading`, plan section 7).
 *
 * The sea-level pass flattens every cell below the level up to it, so the
 * derived grid no longer knows how deep the sea is there. The depth is taken
 * from the raw (pre-sea) grid while the pass runs (`terrainRuntime.ts`
 * `applySeaLevel`) and kept beside the derived grid it belongs to: derived
 * data, never stored in the document, dropped with the grid.
 *
 * Encoding: one byte per buffer sample, `(h+2)*(w+2)` like the grid, in
 * 0.25 m steps (`0..=254` is 0–63.5 m). {@link WATER_DEPTH_UNKNOWN} (255)
 * marks a sample that is not below the sea level: land, or water the tools
 * placed above it (a lake), whose bottom is not recorded. The renderer reads
 * it only on water fragments, where 255 means "deep".
 */
import type { TerrainGrid } from './terrain';

/** Metres per depth step. */
export const WATER_DEPTH_STEP_M = 0.25;
/** The largest encoded depth (254 steps = 63.5 m). */
export const WATER_DEPTH_MAX_CODE = 254;
/** A sample with no known depth (not below the sea level). */
export const WATER_DEPTH_UNKNOWN = 255;

/**
 * The depth bytes of a raw grid buffer under a raw sea level `rawSea` (the
 * kernel's units), with `scale` metres per raw unit (`vertical_scale`). A
 * sample at or below the level is `(rawSea − h) · scale` metres deep, rounded
 * to the step and clamped to {@link WATER_DEPTH_MAX_CODE}; one above it is
 * {@link WATER_DEPTH_UNKNOWN}.
 */
export function waterDepthBytes(raw: ArrayLike<number>, rawSea: number, scale: number): Uint8Array {
  const out = new Uint8Array(raw.length);
  const metresPerUnit = Number.isFinite(scale) ? Math.abs(scale) : 1;
  const codePerUnit = metresPerUnit / WATER_DEPTH_STEP_M;
  for (let index = 0; index < raw.length; index += 1) {
    const height = raw[index]!;
    if (height > rawSea) {
      out[index] = WATER_DEPTH_UNKNOWN;
      continue;
    }
    out[index] = Math.min(WATER_DEPTH_MAX_CODE, Math.round((rawSea - height) * codePerUnit));
  }
  return out;
}

/** The depth in metres of one byte; {@link WATER_DEPTH_UNKNOWN} is `deep`. */
export function decodeWaterDepth(code: number, deep: number): number {
  return code >= WATER_DEPTH_UNKNOWN ? deep : code * WATER_DEPTH_STEP_M;
}

const depths = new WeakMap<TerrainGrid, Uint8Array>();

/** Record (or clear) the depth bytes of a derived grid. */
export function setWaterDepth(grid: TerrainGrid, depth: Uint8Array | null): void {
  if (depth && depth.length === grid.data.length) depths.set(grid, depth);
  else depths.delete(grid);
}

/** The depth bytes of a derived grid, or null when it has no sea. */
export function waterDepthOf(grid: TerrainGrid | null): Uint8Array | null {
  return grid ? (depths.get(grid) ?? null) : null;
}
