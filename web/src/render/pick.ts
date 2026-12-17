/**
 * Viewport picking: a ray against the terrain heightfield.
 *
 * Pure and CPU-only (no GL), so a click, a hover or a wheel gesture can ask
 * "what ground is under the cursor" without a frame. The ray comes from
 * `pixelRay` (`render/camera.ts`); the grid, spacing and vertical scale are
 * the ones the renderer draws with, so a hit lands on the surface the user
 * sees (`scene/terrainSampling.ts`: the same bilinear `elevationAt`).
 *
 * The ray is walked cell by cell (a 2-D DDA over the grid's footprint). A cell
 * whose highest corner is below the ray over the whole span is rejected
 * without sampling (`cellMaxAt`); otherwise the span is sampled a few times
 * and the first above-to-below crossing is bisected on the exact bilinear
 * surface. Nothing outside the grid's footprint is hit: the renderer clamps
 * elevation there, but there is no ground to pick.
 */
import { cellMaxAt, elevationAt } from '@/scene/terrainSampling';
import type { TerrainGrid } from '@/scene/terrain';
import { finiteVerticalScale } from '@/scene/verticalScale';

import type { Ray, Vec3 } from './camera';

/** A terrain hit. */
export interface PickHit {
  /** World position of the hit (X east, Y north, Z up, metres). */
  point: Vec3;
  /** The grid cell containing the hit: `[column, row]`. */
  cell: [number, number];
  /** Distance from the ray origin along the (normalised) direction. */
  distance: number;
}

export interface PickOptions {
  /** Ignore hits farther than this (the frustum far plane); default unbounded. */
  maxDistance?: number;
}

/** Samples per cell when looking for the surface crossing. */
const SAMPLES_PER_CELL = 4;
const BISECTIONS = 52;

/**
 * Intersect `ray` with the heightfield. `dx`/`dy` are the cell spacing in
 * metres and `verticalScale` is `settings.vertical_scale` (the raw int16 rows
 * are multiplied by it, as in the mesh). Returns the nearest hit or null.
 *
 * A ray that starts below the surface (inside the ground) reports the point
 * where it enters the grid's footprint.
 */
export function pickTerrain(
  ray: Ray,
  grid: TerrainGrid,
  dx: number,
  dy: number,
  verticalScale = 1,
  options: PickOptions = {},
): PickHit | null {
  if (!(grid.width > 0 && grid.height > 0 && dx > 0 && dy > 0)) return null;
  const scale = finiteVerticalScale(verticalScale);
  const [ox, oy, oz] = ray.origin;
  const length = Math.hypot(...ray.direction);
  if (!(length > 0) || !Number.isFinite(length)) return null;
  const vx = ray.direction[0] / length;
  const vy = ray.direction[1] / length;
  const vz = ray.direction[2] / length;
  if (![ox, oy, oz].every(Number.isFinite)) return null;

  const maxX = grid.width * dx;
  const maxY = grid.height * dy;
  // Clip the ray to the footprint (slab test) and to the distance limit.
  let t0 = 0;
  let t1 = options.maxDistance ?? Infinity;
  const slab = (origin: number, dir: number, max: number): boolean => {
    if (Math.abs(dir) < 1e-12) return origin >= 0 && origin <= max;
    const a = (0 - origin) / dir;
    const b = (max - origin) / dir;
    t0 = Math.max(t0, Math.min(a, b));
    t1 = Math.min(t1, Math.max(a, b));
    return true;
  };
  if (!slab(ox, vx, maxX) || !slab(oy, vy, maxY) || !(t0 <= t1)) return null;

  const height = (t: number): number =>
    oz + vz * t - elevationAt(grid, ox + vx * t, oy + vy * t, dx, dy, scale);
  const hitAt = (t: number): PickHit => {
    const x = ox + vx * t;
    const y = oy + vy * t;
    return {
      point: [x, y, elevationAt(grid, x, y, dx, dy, scale)],
      cell: [
        Math.min(grid.width - 1, Math.max(0, Math.floor(x / dx))),
        Math.min(grid.height - 1, Math.max(0, Math.floor(y / dy))),
      ],
      distance: t,
    };
  };

  // Starting inside the ground: the entry point is the answer.
  if (height(t0) <= 0) return hitAt(t0);
  // A vertical ray has no footprint exit: stop at the lowest possible ground.
  const unbounded = !Number.isFinite(t1);
  if (unbounded && vz < 0) t1 = (oz + 32768 * scale) / -vz;
  // A ray that only climbs from above the ground never meets it.
  if (unbounded && !(vz < 0)) return null;

  // 2-D DDA over the cells the ray's footprint crosses.
  const px = ox + vx * t0;
  const py = oy + vy * t0;
  let cx = Math.min(grid.width - 1, Math.max(0, Math.floor(px / dx)));
  let cy = Math.min(grid.height - 1, Math.max(0, Math.floor(py / dy)));
  const stepX = vx > 0 ? 1 : -1;
  const stepY = vy > 0 ? 1 : -1;
  const boundary = (cell: number, step: number, size: number) =>
    (step > 0 ? cell + 1 : cell) * size;
  let nextX = Math.abs(vx) < 1e-12 ? Infinity : (boundary(cx, stepX, dx) - ox) / vx;
  let nextY = Math.abs(vy) < 1e-12 ? Infinity : (boundary(cy, stepY, dy) - oy) / vy;
  const deltaX = Math.abs(vx) < 1e-12 ? Infinity : Math.abs(dx / vx);
  const deltaY = Math.abs(vy) < 1e-12 ? Infinity : Math.abs(dy / vy);

  let tIn = t0;
  const limit = grid.width + grid.height + 4;
  for (let guard = 0; guard < limit && tIn < t1; guard += 1) {
    const tOut = Math.min(nextX, nextY, t1);
    // Coarse reject: the ray stays above the cell's highest corner.
    const top = cellMaxAt(grid, (cx + 0.5) * dx, (cy + 0.5) * dy, dx, dy, scale);
    const zIn = oz + vz * tIn;
    const zOut = oz + vz * tOut;
    if (Math.min(zIn, zOut) > top) {
      // fall through to the advance below
    } else {
      let a = tIn;
      let fa = height(a);
      for (let i = 1; i <= SAMPLES_PER_CELL; i += 1) {
        const b = tIn + ((tOut - tIn) * i) / SAMPLES_PER_CELL;
        const fb = height(b);
        if (fa > 0 && fb <= 0) {
          let lo = a;
          let hi = b;
          for (let k = 0; k < BISECTIONS; k += 1) {
            const mid = (lo + hi) / 2;
            if (height(mid) > 0) lo = mid;
            else hi = mid;
          }
          return hitAt(hi);
        }
        a = b;
        fa = fb;
      }
    }
    tIn = tOut;
    if (tOut >= t1) break;
    if (nextX < nextY) {
      cx += stepX;
      nextX += deltaX;
    } else {
      cy += stepY;
      nextY += deltaY;
    }
    if (cx < 0 || cy < 0 || cx >= grid.width || cy >= grid.height) break;
  }
  return null;
}
