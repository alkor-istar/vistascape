/**
 * The Path screen's altitude display: the side view of the camera path over
 * the terrain profile under it (docs/user-guide.md, "altitude display").
 *
 * Pure arithmetic — no DOM, no store — so the geometry is unit-tested without a
 * canvas. It mirrors the renderer's routines:
 *
 *  -  draws a 240×112 px box: one pixel column per expanded frame,
 *    the current frame on the cursor column 120 (frames `f−120 … f+119`), the
 *    terrain line from the 5-cell ground sampler  under each frame,
 *    the path line from each frame's z, and a 6×6 square per control node at
 *    the node's own z on the frame where its segment starts;
 *  - the vertical mapping is `scale = zoom · 140 / speed` px per metre (speed
 *    in cm/frame, so the default zoom is a 1.4× vertical exaggeration of the
 *    `speed/100` m per column), anchored so the current frame's z sits 74 px
 *    above the bottom: `offset = trunc(z − 74/scale)`,
 *    `row = 112 − trunc((v − offset) · scale)`;
 *  - the readout is `" Z = %-8d   H = %d"`: the frame's z and z
 *    minus the ground under it;
 *  - `+` doubles the path's zoom word (`+0x4c`) up to 32768, `=`
 *    writes 1.0, `−` halves it down to 2⁻¹⁵;
 *  - dragging a node square moves its z by `Δrow / scale`, never
 *    below the ground under the node.
 *
 * The renderer paints a path segment in one colour when either end is above
 * the ground and another when both are at or under it; VistaScape keeps that
 * split and calls the second case a collision.
 */

/** The renderer's box size in its own pixels. */
export const PROFILE_WIDTH = 240;
export const PROFILE_HEIGHT = 112;
/** The column that shows the current frame (`f − 0x78`). */
export const PROFILE_CURSOR = 120;
/** Rows above the bottom where the current frame's z is drawn. */
export const PROFILE_CAMERA_ROW = 74;
/** : the vertical scale's numerator. */
export const PROFILE_SCALE_NUMERATOR = 140;
/** Half the node square (the renderer draws `x−3 … x+3`). */
export const PROFILE_NODE_HALF = 3;

/** The zoom word's limits ( / 's neighbour). */
export const PROFILE_ZOOM_MAX = 32768;
export const PROFILE_ZOOM_MIN = 1 / 32768;

/** `+`: double the zoom, clamped at 32768. */
export function zoomIn(zoom: number): number {
  const base = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  return Math.min(PROFILE_ZOOM_MAX, base * 2);
}

/** `−`: halve the zoom, clamped at 2⁻¹⁵. */
export function zoomOut(zoom: number): number {
  const base = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  return Math.max(PROFILE_ZOOM_MIN, base / 2);
}

/**
 * Vertical pixels per metre: `zoom · 140 / speed`, and 1 when that is zero or
 * not a number (the renderer only guards the exact zero).
 */
export function profileScale(zoom: number, speed: number): number {
  const scale = (zoom * PROFILE_SCALE_NUMERATOR) / speed;
  return Number.isFinite(scale) && scale !== 0 ? scale : 1;
}

/** Anything with a world position and an altitude (an expanded point). */
export interface ProfilePoint {
  x: number;
  y: number;
  z: number;
  segment: number;
}

/** Anything with an altitude (a control node). */
export interface ProfileNode {
  z: number;
}

/** The ground sampler: world `(x, y)` → world elevation in metres. */
export type GroundSampler = (x: number, y: number) => number;

/**
 * The frame each control node is drawn on, or null when it has none (the
 * expected  table, read the way  and  read it).
 *
 * A segment's tag is the node that starts it, so node `k` sits on the first
 * frame tagged `k`. An open path never starts a segment at node 0 or at the
 * last two nodes: node 0 and node n−1 are off the path, and node n−2 — where
 * the camera stops — is the last frame. A closed path shows every node.
 */
export function nodeProfileFrames(
  points: readonly ProfilePoint[],
  nodeCount: number,
  closed: boolean,
): (number | null)[] {
  const frames: (number | null)[] = new Array(Math.max(0, nodeCount)).fill(null);
  if (points.length === 0) return frames;
  const first = new Map<number, number>();
  points.forEach((point, index) => {
    if (!first.has(point.segment)) first.set(point.segment, index);
  });
  for (let node = 0; node < nodeCount; node += 1) {
    if (!closed && (node === 0 || node === nodeCount - 1)) continue;
    if (!closed && node === nodeCount - 2) {
      frames[node] = points.length - 1;
      continue;
    }
    frames[node] = first.get(node) ?? null;
  }
  return frames;
}

/** One frame's column in the box. */
export interface ProfileColumn {
  /** Expanded frame index. */
  frame: number;
  /** Column, `0 … 239` (the cursor is 120). */
  column: number;
  /** World ground elevation under the frame. */
  ground: number;
  /** The frame's camera altitude. */
  z: number;
  /** Rows from the top for the ground and the path (may be outside the box). */
  groundRow: number;
  pathRow: number;
  /** True when the camera is above the ground at this frame. */
  clear: boolean;
}

/** One control node's square. */
export interface ProfileNodeMark {
  /** Control-node index. */
  index: number;
  frame: number;
  column: number;
  row: number;
}

export interface ProfileLayout {
  /** px per metre (`profileScale`). */
  scale: number;
  /** The altitude at the box's bottom row, metres. */
  offset: number;
  /** The visible columns, left to right (frames outside the path are absent). */
  columns: ProfileColumn[];
  /** Node squares inside the drawable band. */
  nodes: ProfileNodeMark[];
  /** The readout: `Z` and `H` of the current frame, integers. */
  readout: { z: number; h: number } | null;
}

export interface ProfileInput {
  points: readonly ProfilePoint[];
  /** Current frame (clamped into the path). */
  frame: number;
  nodes: readonly ProfileNode[];
  closed: boolean;
  zoom: number;
  /** Global speed, cm/frame. */
  speed: number;
  ground: GroundSampler;
  /**
   * Pin the bottom altitude instead of anchoring on the current frame — the
   * node drag freezes it so the view does not slide while the dragged node
   * changes the frame's own z.
   */
  offset?: number;
}

/** Row (from the top) of an altitude at `scale`/`offset`. */
export function profileRow(value: number, offset: number, scale: number): number {
  return PROFILE_HEIGHT - Math.trunc((value - offset) * scale);
}

/** The anchoring altitude: `trunc(z − 74 / scale)`. */
export function profileOffset(z: number, scale: number): number {
  return Math.trunc(z - PROFILE_CAMERA_ROW / scale);
}

/** Lay out the box for one frame. */
export function layoutProfile(input: ProfileInput): ProfileLayout {
  const { points, nodes, closed, ground } = input;
  const scale = profileScale(input.zoom, input.speed);
  const count = points.length;
  if (count === 0) return { scale, offset: 0, columns: [], nodes: [], readout: null };
  const frame = Math.min(Math.max(0, Math.trunc(input.frame)), count - 1);
  const current = points[frame]!;
  const offset = input.offset ?? profileOffset(current.z, scale);

  const columns: ProfileColumn[] = [];
  for (let column = 0; column < PROFILE_WIDTH; column += 1) {
    const index = frame - PROFILE_CURSOR + column;
    if (index < 0 || index >= count) continue;
    const point = points[index]!;
    const groundAt = ground(point.x, point.y);
    columns.push({
      frame: index,
      column,
      ground: groundAt,
      z: point.z,
      groundRow: profileRow(groundAt, offset, scale),
      pathRow: profileRow(point.z, offset, scale),
      clear: groundAt < point.z,
    });
  }

  const marks: ProfileNodeMark[] = [];
  nodeProfileFrames(points, nodes.length, closed).forEach((nodeFrame, index) => {
    if (nodeFrame === null) return;
    const column = nodeFrame - frame + PROFILE_CURSOR;
    //  skips the outer three columns and squares that would cross
    // the top or bottom edge.
    if (column <= PROFILE_NODE_HALF || column >= PROFILE_WIDTH - PROFILE_NODE_HALF) return;
    const height = Math.trunc((nodes[index]!.z - offset) * scale);
    if (height <= 2 || height >= PROFILE_HEIGHT - 2) return;
    marks.push({ index, frame: nodeFrame, column, row: PROFILE_HEIGHT - height });
  });

  const z = Math.trunc(current.z);
  const h = z - Math.trunc(ground(current.x, current.y));
  return { scale, offset, columns, nodes: marks, readout: { z, h } };
}

/** The node square under a box point, or null ('s ±3 px hit test). */
export function hitProfileNode(
  layout: ProfileLayout,
  column: number,
  row: number,
  slop = PROFILE_NODE_HALF,
): ProfileNodeMark | null {
  let best: ProfileNodeMark | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const mark of layout.nodes) {
    const dx = Math.abs(mark.column - column);
    const dy = Math.abs(mark.row - row);
    if (dx > slop || dy > slop) continue;
    const distance = dx + dy;
    if (distance < bestDistance) {
      best = mark;
      bestDistance = distance;
    }
  }
  return best;
}

/**
 * A dragged node's new altitude: the start z plus the rows it moved up over
 * the scale, never below `ground` ( clamps to the sampler).
 */
export function draggedNodeZ(
  startZ: number,
  rowsUp: number,
  scale: number,
  ground: number,
): number {
  const z = startZ + rowsUp / scale;
  return Number.isFinite(ground) && z < ground ? ground : z;
}

/** The frame under a box column, clamped into the path. */
export function frameAtColumn(frame: number, column: number, count: number): number {
  if (count <= 0) return 0;
  const index = Math.round(frame + column - PROFILE_CURSOR);
  return Math.min(count - 1, Math.max(0, index));
}
