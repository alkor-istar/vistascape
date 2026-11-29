/**
 * Sampling the derived grid in world space — the one place that turns
 * "metres east/north" into an elevation.
 *
 * Used by the topo map (cursor readout, click placement), the Camera screen
 * (Place camera = terrain + Height, editing Height) and the renderer's
 * navigation (keeping the camera above the ground). The grid layout is
 * `scene/terrain.ts`'s: `data[row·(width+2) + col]`, row/column 0 at world
 * origin, `x = col·dx`, `y = row·dy` (terrain.md rule 1).
 *
 * The derived grid stores **raw** int16 heights. The preview and the final
 * render multiply them by `settings.vertical_scale` in the mesh, so every
 * caller that treats a sample as a **world elevation** must pass the same
 * factor (`settingVerticalScale`, T17, terrain.md rule 2). The default is 1 for
 * unit tests and for callers that only need raw values; production callers pass
 * the setting explicitly.
 */
import type { TerrainGrid } from './terrain';
import { finiteVerticalScale } from './verticalScale';

/**
 * Bilinear elevation at a world point (metres east/north). Outside the grid
 * the nearest edge sample is used, which is what the renderer's terrain
 * sampling does at the landscape border (camera.md "Place camera").
 *
 * `scale` is `settings.vertical_scale` when the answer is a world elevation
 * (the readout, placement, navigation); leave it at 1 to read raw units.
 */
export function elevationAt(
  grid: TerrainGrid,
  x: number,
  y: number,
  dx: number,
  dy: number,
  scale = 1,
): number {
  const stride = grid.width + 2;
  const maxCol = grid.width;
  const maxRow = grid.height;
  const fx = Math.min(maxCol, Math.max(0, x / dx));
  const fy = Math.min(maxRow, Math.max(0, y / dy));
  const c0 = Math.min(maxCol - 1, Math.floor(fx));
  const r0 = Math.min(maxRow - 1, Math.floor(fy));
  const tx = fx - c0;
  const ty = fy - r0;
  const c1 = Math.min(maxCol, c0 + 1);
  const r1 = Math.min(maxRow, r0 + 1);
  const h00 = grid.data[r0 * stride + c0] ?? 0;
  const h10 = grid.data[r0 * stride + c1] ?? 0;
  const h01 = grid.data[r1 * stride + c0] ?? 0;
  const h11 = grid.data[r1 * stride + c1] ?? 0;
  const top = h00 + (h10 - h00) * tx;
  const bottom = h01 + (h11 - h01) * tx;
  return (top + (bottom - top) * ty) * finiteVerticalScale(scale);
}

/**
 * The highest of the four corner heights of the cell whose south-west corner
 * is the clicked node (camera.md "Place camera", S12).
 *
 * The renderer's Place camera and its Height edit use
 * `max(h[j][i], h[j][i+1], h[j+1][i], h[j+1][i+1])` for the node `(i, j)`
 * (`ftol(x / grid_x)`, `ftol(y / grid_y)`), not the bilinear `elevationAt` the
 * cursor readout and the navigation use. The 0…+27 m "sampling offset" the
 * older notes mention was this max over the node's cell; on rough ground it
 * reaches ~120 m. The cell is clamped to the last row/column at the grid
 * border, like [`elevationAt`].
 *
 * `scale` is `settings.vertical_scale`: the max is a world elevation for Place
 * camera and the Height edit (T17).
 */
export function cellMaxAt(
  grid: TerrainGrid,
  x: number,
  y: number,
  dx: number,
  dy: number,
  scale = 1,
): number {
  const stride = grid.width + 2;
  const maxCol = grid.width;
  const maxRow = grid.height;
  // The renderer's `ftol(x / grid_x)`, i.e. the cell the point is in.
  const col = Math.min(maxCol, Math.max(0, Math.trunc(x / dx)));
  const row = Math.min(maxRow, Math.max(0, Math.trunc(y / dy)));
  const c1 = Math.min(maxCol, col + 1);
  const r1 = Math.min(maxRow, row + 1);
  const h00 = grid.data[row * stride + col] ?? 0;
  const h10 = grid.data[row * stride + c1] ?? 0;
  const h01 = grid.data[r1 * stride + col] ?? 0;
  const h11 = grid.data[r1 * stride + c1] ?? 0;
  return Math.max(h00, h10, h01, h11) * finiteVerticalScale(scale);
}
