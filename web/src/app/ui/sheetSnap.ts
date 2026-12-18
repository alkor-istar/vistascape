/** Pure snap-point maths for `Sheet`. Heights are CSS px; velocity is px/ms, positive = up. */

export type SheetSnap = 'peek' | 'half' | 'full';

export const SHEET_SNAPS: readonly SheetSnap[] = ['peek', 'half', 'full'];

/** Visible height at `peek`: the drag handle and the title row. */
export const PEEK_HEIGHT_PX = 72;

/** How far ahead a fling is projected when choosing the target snap. */
export const FLING_PROJECTION_MS = 120;

export interface SnapHeights {
  peek: number;
  half: number;
  full: number;
}

/** Sheet heights inside a container of the given height. */
export function snapHeights(containerHeight: number, peek = PEEK_HEIGHT_PX): SnapHeights {
  const full = Math.max(peek, Math.round(containerHeight));
  const half = Math.min(full, Math.max(peek, Math.round(full / 2)));
  return { peek: Math.min(peek, full), half, full };
}

/** The sheet height while dragging: the start height moved up by `dy`, kept in range. */
export function dragHeight(startHeight: number, dy: number, heights: SnapHeights): number {
  return Math.min(heights.full, Math.max(0, startHeight + dy));
}

/**
 * Where a released drag settles. The height is projected forward by the fling
 * velocity and the nearest snap wins; a sheet that can close closes when the
 * projection ends up below half of the peek height.
 */
export function resolveSnap(
  height: number,
  velocity: number,
  heights: SnapHeights,
  canClose: boolean,
): SheetSnap | 'close' {
  const projected = height + velocity * FLING_PROJECTION_MS;
  if (canClose && projected < heights.peek / 2) return 'close';
  let best: SheetSnap = 'peek';
  let bestDistance = Infinity;
  for (const snap of SHEET_SNAPS) {
    const distance = Math.abs(projected - heights[snap]);
    if (distance < bestDistance) {
      best = snap;
      bestDistance = distance;
    }
  }
  return best;
}

/** The next snap up (`1`) or down (`-1`); stays put at the ends. */
export function stepSnap(snap: SheetSnap, direction: 1 | -1): SheetSnap {
  const index = SHEET_SNAPS.indexOf(snap) + direction;
  return SHEET_SNAPS[Math.min(SHEET_SNAPS.length - 1, Math.max(0, index))] ?? snap;
}
