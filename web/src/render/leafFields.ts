/**
 * The valley term `[0xe]` of the renderer's corner record (the corner fill
 * computes it, integer-averages it at midpoints with no noise, and the leaf
 * picker tests it; b6-shading §1–3): `valleyTerm(col, row, valley_width)`. The
 * leaf picker tests `avg[0xb] − d` against the snow line and `avg[0xb] + d`
 * against the tree line, with `d` the leaf quad's first corner's value, so
 * ridges and peaks (d > 0) lose snow and valleys keep it.
 *
 * The record's other leaf field, the material code `[0xd]`, is
 * `detailMesh.ts` `depthBiasCode` (water/beach class per leaf triangle).
 */
import type { TerrainGrid } from '@/scene/terrain';

/** The valley term's parameters (effect, width, strength). */
export interface ValleyInputs {
  effect: boolean;
  width: number;
  strength: number;
}

/**
 * `valleyTerm(x, y, width)`: the valley term of a grid point (the same function
 * the kernel's Stretch uses, `generation::slope`). With `rx = ftol(width/dx)`,
 * `ry = ftol(width/dy)` and the window clamped to `[0, w] × [0, h]`, sum
 * `h(x,y) − h(n)` over the eight window corners/edge midpoints (skipping
 * `−0x8000`), then
 *
 * ```
 * s = ftol(sum · (dx + dy) / width)
 * d = (trunc(s · (max − min) / 128) · strength) >> 11
 * ```
 *
 * `elevationAt` returns the (scaled) elevation at a grid point; `range` is
 * `max − min` of the same domain.
 */
export function valleyTerm(
  grid: TerrainGrid,
  elevationAt: (index: number) => number,
  col: number,
  row: number,
  dx: number,
  dy: number,
  range: number,
  valley: ValleyInputs,
): number {
  if (!valley.effect || valley.width === 0) return 0;
  const stride = grid.width + 2;
  const rx = Math.trunc(valley.width / dx);
  const ry = Math.trunc(valley.width / dy);
  const xl = Math.max(col - rx, 0);
  const xr = Math.min(col + rx, grid.width);
  const yu = Math.max(row - ry, 0);
  const yd = Math.min(row + ry, grid.height);
  const centre = elevationAt(row * stride + col);
  let sum = 0;
  const add = (x: number, y: number): void => {
    const index = y * stride + x;
    if (grid.data[index] !== -0x8000) sum += centre - elevationAt(index);
  };
  add(xr, row);
  add(xl, row);
  add(col, yd);
  add(col, yu);
  add(xl, yu);
  add(xl, yd);
  add(xr, yd);
  add(xr, yu);
  const s = Math.trunc((sum * (dx + dy)) / valley.width) | 0;
  const t = Math.trunc(Math.imul(s, range | 0) / 128);
  return Math.imul(t, valley.strength) >> 11;
}
