/**
 * Path geometry: the expanded path's point layout and the pure
 * queries the topo map's path tools need.
 *
 * Everything here is arithmetic only — no kernel, no store, no DOM — so the
 * click tests run without a worker. The expansion itself is the kernel's
 * (`kernel/src/path.rs`, docs/architecture.md rules 3–10); this module
 * decodes its output and mirrors the two lookups the renderer's node tools do:
 *
 *  - `terrainMaxAt` is the renderer's ground sampler  (rule 6): the
 *    max of the 5-cell cross at `(trunc(x/cell), trunc(y/cell))`, and
 *    `pathNodeAltitude` is the node sampler  built on it (the ground
 *    max + the path's node height; `min_elev` off the grid), which is where a
 *    new or moved node's z comes from (G2);
 *  - `nearestPathNode` / `segmentInsertIndex` are the map-tool hit tests: a
 *    click finds a control node (or the segment to insert one into).
 */
import type { TerrainGrid } from './terrain';
import { finiteVerticalScale } from './verticalScale';

/** Floats per expanded point (`kernel/src/api.rs` `expand_path`). */
export const PATH_POINT_STRIDE = 12;

/**
 * One expanded animation point — one per frame (docs/architecture.md
 * rule 1). The kernel returns these as 12 interleaved float32 values.
 */
export interface PathPoint {
  /** Camera world position, metres. */
  x: number;
  y: number;
  z: number;
  /** Bank in degrees (rule 8). */
  bank: number;
  /** Heading in degrees, `[0, 360)` (rule 7). */
  heading: number;
  /** Pitch in degrees (rule 9). */
  pitch: number;
  /** Look-at point, meaningful only when `hasTarget`. */
  targetX: number;
  targetY: number;
  targetZ: number;
  hasTarget: boolean;
  /**
   * The index of the node that starts the segment (rule 3): an open path's
   * points in segment `s` run from control node `s+1` to `s+2`.
   */
  segment: number;
}

/**
 * Decode the kernel's 12-float stride into point objects. A short tail (not a
 * whole point) is ignored rather than read past the buffer.
 */
export function decodePathPoints(floats: Float32Array): PathPoint[] {
  const count = Math.floor(floats.length / PATH_POINT_STRIDE);
  const points: PathPoint[] = new Array(count);
  for (let index = 0; index < count; index += 1) {
    const at = index * PATH_POINT_STRIDE;
    points[index] = {
      x: floats[at]!,
      y: floats[at + 1]!,
      z: floats[at + 2]!,
      bank: floats[at + 3]!,
      heading: floats[at + 4]!,
      pitch: floats[at + 5]!,
      targetX: floats[at + 6]!,
      targetY: floats[at + 7]!,
      targetZ: floats[at + 8]!,
      hasTarget: floats[at + 9]! !== 0,
      segment: Math.trunc(floats[at + 10]!),
    };
  }
  return points;
}

/**
 * The camera state of one expanded point, in the shape the renderer's camera
 * code takes. The renderer's frame loop writes exactly these six globals
 * (rule 11): position, bank, heading, pitch.
 */
export function pathFrameCamera(point: PathPoint): {
  position: [number, number, number];
  bank: number;
  heading: number;
  pitch: number;
} {
  return {
    position: [point.x, point.y, point.z],
    bank: point.bank,
    heading: point.heading,
    pitch: point.pitch,
  };
}

/**
 * The renderer's ground sampler  as the kernel implements it
 * (`path::terrain_at`): the max of the 5-cell cross (centre, N, S, W, E) of the
 * raw int16 grid at the cell `(trunc(x/spacing), trunc(y/spacing))`.
 *
 * The cell must be inside `0..=width` / `0..=height`; anything else answers
 * `offGrid`, which is `0` for the plain sampler and the scene's `min_elev`
 * for node placement — the renderer  returns
 * `min_elev` there. Neighbours are only read when they are inside those same
 * bounds, so the edges use fewer than five samples.
 *
 * `scale` is `settings.vertical_scale` (T17): the answer is a world elevation,
 * so both the cross max and `offGrid` are multiplied by it. Leave it at 1 to
 * read raw units.
 */
export function terrainMaxAt(
  grid: TerrainGrid,
  spacing: number,
  x: number,
  y: number,
  offGrid = 0,
  scale = 1,
): number {
  const factor = finiteVerticalScale(scale);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return offGrid * factor;
  const cellX = spacing > 0 && Number.isFinite(spacing) ? spacing : 1;
  const col = Math.trunc(x / cellX);
  const row = Math.trunc(y / cellX);
  const width = grid.width;
  const height = grid.height;
  if (col < 0 || row < 0 || col > width || row > height) return offGrid * factor;
  const stride = width + 2;
  let value = grid.data[row * stride + col] ?? 0;
  const neighbours: readonly (readonly [number, number])[] = [
    [row - 1, col],
    [row + 1, col],
    [row, col - 1],
    [row, col + 1],
  ];
  for (const [r, c] of neighbours) {
    if (r < 0 || c < 0 || r > height || c > width) continue;
    const sample = grid.data[r * stride + c] ?? 0;
    if (sample > value) value = sample;
  }
  return value * factor;
}

/**
 * A control node's altitude: the 5-cell ground max under
 * `(x, y)` **plus** the path's node height (`+0x38`). The renderer stores this
 * on Create path, Add node and Move node; G2's nodes are ground max + 100
 * exactly (the Jet node height).
 *
 * Off the grid the ground term is `min_elev` (, the derived grid's
 * working minimum) rather than zero —  answers `min_elev` there, and
 *  adds the node height to it.
 *
 * `scale` is `settings.vertical_scale` (T17): the ground is sampled in world
 * metres like the drawn surface, while the node height is a world offset and is
 * not scaled.
 */
export function pathNodeAltitude(
  grid: TerrainGrid,
  spacing: number,
  x: number,
  y: number,
  minElevation: number,
  nodeHeight: number,
  scale = 1,
): number {
  const ground = terrainMaxAt(grid, spacing, x, y, minElevation, scale);
  return ground + nodeHeight;
}

/** Anything with a world position: a control node or an expanded point. */
export interface PathPosition {
  x: number;
  y: number;
}

/**
 * The index of the control node nearest `(x, y)` in world distance, or null
 * when the nearest one is farther than `maxDistance` metres (or there are no
 * nodes).
 *
 * The map tools pass a pixel radius converted at the current zoom, so a click
 * still has to land on the node at high magnification. Only x/y count: the
 * altitude is the altitude display's business.
 */
export function nearestPathNode(
  nodes: readonly PathPosition[],
  x: number,
  y: number,
  maxDistance = Number.POSITIVE_INFINITY,
): number | null {
  let best: number | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes[index]!;
    const dx = node.x - x;
    const dy = node.y - y;
    const distance = dx * dx + dy * dy;
    if (distance < bestDistance) {
      bestDistance = distance;
      best = index;
    }
  }
  if (best === null) return null;
  const limit = maxDistance * maxDistance;
  return Number.isFinite(maxDistance) && bestDistance > limit ? null : best;
}

/**
 * The control-node index after which a new node belongs, for a click at
 * `(x, y)`: the nearest expanded point's `segment` tag plus one.
 *
 * The tag is the segment's *n1* (rule 3), and an open segment `s` draws from
 * node `s+1` to `s+2`, so a click between nodes 2 and 3 (1-based) — segment 0 —
 * inserts after index 1. With no points (`< 4` nodes) the answer is `nodeCount`
 * (append), and the result never exceeds it.
 */
export function segmentInsertIndex(
  points: readonly PathPoint[],
  x: number,
  y: number,
  nodeCount = Number.POSITIVE_INFINITY,
): number {
  const limit = Number.isFinite(nodeCount) ? Math.max(0, Math.trunc(nodeCount)) : Infinity;
  if (points.length === 0) return limit;
  let best = 0;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (let index = 0; index < points.length; index += 1) {
    const point = points[index]!;
    const dx = point.x - x;
    const dy = point.y - y;
    const distance = dx * dx + dy * dy;
    if (distance < bestDistance) {
      bestDistance = distance;
      best = index;
    }
  }
  // Nearest point is in segment `s`, which runs node `s+1` → `s+2`.
  const after = Math.trunc(points[best]!.segment) + 1;
  return Math.max(0, Math.min(after, limit));
}
