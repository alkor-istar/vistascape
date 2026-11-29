/**
 * The projection's near plane, derived from the scene.
 *
 * A 24-bit depth buffer resolves `Δz ≈ z² / (near · 2²⁴)` at distance `z`
 * (far barely matters once it is ≫ near), so the old fixed `near = 1 m`
 * left 6 m steps at 10 km and 50 m at 30 km — enough for trees, houses and
 * water edges to fight with the terrain in the mid field. Reversed-Z does
 * not help in WebGL2: without clip control the `[−1, 1] → [0, 1]` window
 * transform adds 0.5 to every depth and throws the float precision away, and
 * the default framebuffer is 24-bit anyway. Raising near does help, by the
 * same factor it is raised.
 *
 * The renderer's near plane is `vz > 0`, so VistaScape may only raise near as
 * far as it can prove nothing drawn is closer. `sceneNearPlane` bounds the
 * distance to the nearest drawable thing from below — the terrain (plus its
 * detail kicks, waves, trees and houses) inside a window around the camera,
 * anything beyond that window by the window's radius, the horizon disc, the
 * cloud layer, the stars and the sky dome — and converts the distance to the
 * frustum's view depth (`vz ≥ dist / √(1 + 2/F²)` inside the square
 * pyramid). Half of that, clamped to `[1 m, NEAR_CAP]`, is the near plane:
 * a camera close to anything keeps the old 1 m exactly.
 */
import type { Vec3 } from './camera';
import { SKY_CENTRE_Z, SKY_RADIUS } from './atmosphere';
import { cloudDomeZ } from './clouds';
import type { TerrainGrid } from '@/scene/terrain';

/** The old fixed near plane, and the floor of the derived one (m). */
export const DEFAULT_NEAR = 1;
/** The far plane (m): beyond the dome, the horizon disc and the pulled-in discs. */
export const DEFAULT_FAR = 1e7;
/**
 * The largest derived near plane (m). 1 km already gives centimetre depth
 * steps at 10 km; a larger near would only risk clipping for no visible gain.
 */
export const NEAR_CAP = 1000;
/** Half-size of the terrain window scanned around the camera, in grid cells. */
export const NEAR_WINDOW_CELLS = 256;
/**
 * Vertical slack over the window's highest sample (m): the detail mesh's
 * kicks and jitter, its cull pad and the wave displacement all stay inside it.
 */
export const TERRAIN_PAD = 64;
/** The dome's chord sag inside its sphere, with margin (m). */
const DOME_FACET_SAG = 2000;
/** The star field's shortest vector (`star_map`: ~16 000, never below 15 000). */
const STAR_DISTANCE = 15000;

/** The scene inputs `sceneNearPlane` reads. */
export interface NearPlaneInputs {
  camera: Vec3;
  /** The lens factor `F` (clip x = F·vx). */
  factor: number;
  grid: TerrainGrid | null;
  dx: number;
  dy: number;
  verticalScale: number;
  /** The largest wave displacement (m) when the waves are on, else 0. */
  waveHeight?: number;
  /** Tree instances (`x, y, z, scale, …, species, …`) and each species' size. */
  trees?: {
    instances: Float32Array;
    count: number;
    stride: number;
    sizes: readonly number[];
  } | null;
  /** House instances (`x, y, z, a, b, h, …`). */
  houses?: { instances: Float32Array; count: number; stride: number } | null;
  /** The horizon disc's z (`min_elevation`), or null when it is off. */
  horizonZ?: number | null;
  /** The cloud layer, or null when it is off. */
  clouds?: { altitude: number; minElevation: number; spacingX: number } | null;
  starsOn?: boolean;
  skyOn?: boolean;
}

/** The distance from `value` to the interval `[low, high]` (0 inside). */
function gapTo(value: number, low: number, high: number): number {
  return value < low ? low - value : value > high ? value - high : 0;
}

/**
 * A lower bound on the distance from the camera to anything the frame draws.
 * Exported for the tests; `sceneNearPlane` is the consumer.
 */
export function nearestDistanceBound(inputs: NearPlaneInputs): number {
  const { camera, grid, dx, dy, verticalScale } = inputs;
  const [cx, cy, cz] = camera;
  const spacing = Math.max(Math.abs(dx), Math.abs(dy), 1e-6);
  // Everything outside the window is at least its radius away horizontally.
  const radius = NEAR_WINDOW_CELLS * spacing;
  let bound = radius;
  let top = -Infinity;
  if (grid) {
    const stride = grid.width + 2;
    const col = Math.round(cx / dx);
    const row = Math.round(cy / dy);
    const c0 = Math.max(0, col - NEAR_WINDOW_CELLS);
    const c1 = Math.min(grid.width, col + NEAR_WINDOW_CELLS);
    const r0 = Math.max(0, row - NEAR_WINDOW_CELLS);
    const r1 = Math.min(grid.height, row + NEAR_WINDOW_CELLS);
    let high = -Infinity;
    for (let r = r0; r <= r1; r += 1) {
      const base = r * stride;
      for (let c = c0; c <= c1; c += 1) {
        const value = grid.data[base + c] ?? 0;
        if (value > high) high = value;
      }
    }
    if (high > -Infinity) {
      top = Math.max(top, high * verticalScale + TERRAIN_PAD + Math.abs(inputs.waveHeight ?? 0));
    }
  }
  const near = (x: number, y: number, reach: number) =>
    Math.abs(x - cx) <= radius + reach && Math.abs(y - cy) <= radius + reach;
  const trees = inputs.trees;
  if (trees) {
    for (let i = 0; i < trees.count; i += 1) {
      const o = i * trees.stride;
      const size =
        trees.instances[o + 3]! * (trees.sizes[Math.round(trees.instances[o + 8]!)] ?? 1);
      // `trees.ts`: a tree spans `1.5·size + 1` around its base.
      const reach = Math.abs(size) * 1.5 + 1;
      if (!near(trees.instances[o]!, trees.instances[o + 1]!, reach)) continue;
      top = Math.max(top, trees.instances[o + 2]! + reach);
    }
  }
  const houses = inputs.houses;
  if (houses) {
    for (let i = 0; i < houses.count; i += 1) {
      const o = i * houses.stride;
      const reach =
        Math.abs(houses.instances[o + 3]!) +
        Math.abs(houses.instances[o + 4]!) +
        Math.abs(houses.instances[o + 5]!) +
        1;
      if (!near(houses.instances[o]!, houses.instances[o + 1]!, reach)) continue;
      top = Math.max(top, houses.instances[o + 2]! + reach);
    }
  }
  if (top > -Infinity) bound = Math.min(bound, Math.max(0, cz - top));
  if (inputs.horizonZ !== null && inputs.horizonZ !== undefined) {
    bound = Math.min(bound, Math.abs(cz - inputs.horizonZ));
  }
  const clouds = inputs.clouds;
  if (clouds) {
    // Inside the window the sagging layer lies between its edge height and
    // its altitude; beyond it everything is `radius` away already.
    const edge = cloudDomeZ(
      cx + radius,
      cy,
      camera,
      clouds.altitude,
      clouds.minElevation,
      clouds.spacingX,
    );
    const low = Number.isNaN(edge)
      ? Math.min(clouds.altitude, clouds.minElevation)
      : Math.min(edge, clouds.altitude, clouds.minElevation);
    const high = Math.max(clouds.altitude, clouds.minElevation);
    bound = Math.min(bound, gapTo(cz, low, high));
  }
  if (inputs.starsOn) bound = Math.min(bound, STAR_DISTANCE);
  if (inputs.skyOn) {
    // The dome is the sphere of `SKY_RADIUS` around `(cx, cy, −SKY_CENTRE_Z)`;
    // its 1°×5° facets sit up to ~600 m inside it (DOME_FACET_SAG covers it).
    bound = Math.min(bound, Math.max(0, SKY_RADIUS - SKY_CENTRE_Z - Math.abs(cz) - DOME_FACET_SAG));
  }
  return Math.max(0, bound);
}

/** The near plane for a scene (m): see the module comment. */
export function sceneNearPlane(inputs: NearPlaneInputs): number {
  const distance = nearestDistanceBound(inputs);
  const factor = Math.max(1e-6, Math.abs(inputs.factor));
  // Inside the square pyramid |vx|, |vy| ≤ vz / F, so dist ≤ vz·√(1 + 2/F²).
  const depth = distance / Math.sqrt(1 + 2 / (factor * factor));
  const near = depth * 0.5;
  if (!Number.isFinite(near)) return DEFAULT_NEAR;
  return Math.min(NEAR_CAP, Math.max(DEFAULT_NEAR, near));
}
