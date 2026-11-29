/**
 * The RenderRange window and the bounding box (docs/architecture.md rule 4).
 *
 * The renderer culls *cells* by distance from the camera when the scene's
 * `render_range` is non-zero: a positive value is a far limit (draw only cells
 * within it), a negative one a near cull (draw only cells beyond `-range`), and
 * `|range| < 1` means "no limit on that side". The distance is measured from the
 * camera to the cell's `(col,row)` corner — the near corner of the renderer's
 * sweep (`cellRenderDistance`) — never to the 64×64 chunk that contains it,
 * which would draw or drop a boundary cell with its whole chunk.
 *
 * The adaptive detail mesh (`detailMesh.ts`), the coarse chunk mesh's per-cell fragment gate
 * (`shaders/terrain.ts`, `uRenderRange`/`uBBox`) and the object passes (`trees.ts`
 * and `houses.ts`, rule 4's R6 paragraph) all evaluate these predicates, so
 * they live here rather than inside the renderer (which the passes import).
 */

import type { Vec3 } from './camera';

/**
 * True when the RenderRange window keeps a cell at distance `d`.
 *
 * D9: keep iff `(r < 1 || d ≤ r) && (r > −1 || −r ≤ d)`; a boundary distance is
 * inside the window on either side.
 */
export function inRenderRange(range: number, distance: number): boolean {
  if (range === 0) return true;
  const near = range < 1 ? true : distance <= range;
  const far = range > -1 ? true : -range <= distance;
  return near && far;
}

/**
 * The RenderRange distance of a cell: camera → the cell's `(col,row)` corner in
 * world metres, i.e. the near corner the renderer's sweep tests before it draws
 * the cell. The corner's world position is passed in rather than derived, so the
 * detail builder's jittered grid corners and the shader's lattice corners both
 * share this one metric.
 */
export function cellRenderDistance(camera: Vec3, x: number, y: number, z: number): number {
  return Math.hypot(x - camera[0], y - camera[1], z - camera[2]);
}

/** Distance from `camera` to the nearest point of an AABB (its near corner). */
export function aabbNearDistance(camera: Vec3, min: Vec3, max: Vec3): number {
  const dx = Math.max(min[0] - camera[0], 0, camera[0] - max[0]);
  const dy = Math.max(min[1] - camera[1], 0, camera[1] - max[1]);
  const dz = Math.max(min[2] - camera[2], 0, camera[2] - max[2]);
  return Math.hypot(dx, dy, dz);
}

/** Distance from `camera` to the farthest point of an AABB (its far corner). */
export function aabbFarDistance(camera: Vec3, min: Vec3, max: Vec3): number {
  const dx = Math.max(Math.abs(min[0] - camera[0]), Math.abs(max[0] - camera[0]));
  const dy = Math.max(Math.abs(min[1] - camera[1]), Math.abs(max[1] - camera[1]));
  const dz = Math.max(Math.abs(min[2] - camera[2]), Math.abs(max[2] - camera[2]));
  return Math.hypot(dx, dy, dz);
}

/**
 * The chunk-level pre-pass for RenderRange: true when the chunk's AABB can
 * still contain a cell the per-cell test keeps.
 *
 * This must be conservative (`visibleChunks` only uses it to skip chunks, and
 * the per-cell gate decides the boundary): a far limit rejects a chunk only
 * when even its *nearest* point is outside, while a near cull rejects one only
 * when even its *farthest* point is inside — a straddling chunk has a near
 * corner inside the near cull and cells beyond it, which is exactly the case a
 * near-corner-only test got wrong.
 */
export function chunkInRenderRange(range: number, camera: Vec3, min: Vec3, max: Vec3): boolean {
  if (range === 0) return true;
  if (range >= 1) return aabbNearDistance(camera, min, max) <= range;
  if (range <= -1) return aabbFarDistance(camera, min, max) >= -range;
  // |range| < 1: no limit on either side (inRenderRange keeps every distance).
  return true;
}

/**
 * True when a cell is inside the scene's bounding box: the half-open interval
 * `[min(x0,x1), max(x0,x1)) × [min(y0,y1), max(y0,y1))` (the two map clicks
 * sorted), the same rule as the terrain gate and `chunkInRenderBox`.
 */
export function cellInRenderBox(bbox: CellBox, col: number, row: number): boolean {
  const [on, x0, y0, x1, y1] = bbox;
  if (!on) return true;
  return (
    col >= Math.min(x0, x1) &&
    col < Math.max(x0, x1) &&
    row >= Math.min(y0, y1) &&
    row < Math.max(y0, y1)
  );
}

/**
 * The whole per-cell gate an object shared with its terrain cell: the bounding
 * box (half-open) and then the RenderRange window on the distance from the
 * camera to the cell's `(col,row)` corner at `cornerZ` (the scaled terrain
 * height the terrain gate reads, terrain.md rule 4).
 *
 * `range === 0` skips the distance entirely, so the off state costs one box
 * test per object and, with the box off too, changes nothing.
 */
export function cellInSceneGate(
  range: number,
  bbox: CellBox,
  camera: Vec3,
  col: number,
  row: number,
  spacingX: number,
  spacingY: number,
  cornerZ: number,
): boolean {
  if (!cellInRenderBox(bbox, col, row)) return false;
  if (range === 0) return true;
  return inRenderRange(range, cellRenderDistance(camera, col * spacingX, row * spacingY, cornerZ));
}

/** A per-cell visibility mask: `(width+1) × (height+1)` cells, row-major. */
export interface CellVisibilityMask {
  cols: number;
  rows: number;
  /** 1 = the cell's trees/houses pass both gates, 0 = culled. */
  visible: Uint8Array;
}

/**
 * The per-cell mask the tree pass gates its instances with (terrain.md rule 4,
 * row R6): one byte per placement cell, in world `(col,row)` order, from the
 * same corner metric the terrain builder uses (`col·dx, row·dy` at the grid
 * corner's scaled height). Rows/cols run `0..=height` / `0..=width` because a
 * user-placed tree or house may sit on the last row/column.
 */
export function cellVisibilityMask(
  range: number,
  bbox: CellBox,
  camera: Vec3,
  grid: { width: number; height: number; data: Int16Array | Float32Array },
  spacingX: number,
  spacingY: number,
  verticalScale: number,
): CellVisibilityMask {
  const cols = grid.width + 1;
  const rows = grid.height + 1;
  const stride = grid.width + 2;
  const visible = new Uint8Array(cols * rows);
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      const z = (grid.data[row * stride + col] ?? 0) * verticalScale;
      if (cellInSceneGate(range, bbox, camera, col, row, spacingX, spacingY, z)) {
        visible[row * cols + col] = 1;
      }
    }
  }
  return { cols, rows, visible };
}

/** A scene's `bbox` setting: `[on, x0, y0, x1, y1]`, corners in grid cells. */
export type CellBox = readonly [number, number, number, number, number];

/**
 * True when the cell rectangles overlap: the box's `[minCol, maxCol) ×
 * [minRow, maxRow)` (the corners sorted, so the order of the two map clicks
 * does not matter) and a chunk's `[col0, col1) × [row0, row1)` cells.
 *
 * The per-cell rule is the same half-open interval, so this chunk pre-pass can
 * only drop chunks whose every cell the shader would discard. `col1`/`row1` are
 * exclusive cell ends (`col0 + CHUNK_QUADS`).
 */
export function chunkInRenderBox(
  bbox: CellBox,
  col0: number,
  row0: number,
  col1: number,
  row1: number,
): boolean {
  const [on, x0, y0, x1, y1] = bbox;
  if (!on) return true;
  if (col1 <= Math.min(x0, x1) || col0 >= Math.max(x0, x1)) return false;
  if (row1 <= Math.min(y0, y1) || row0 >= Math.max(y0, y1)) return false;
  return true;
}
