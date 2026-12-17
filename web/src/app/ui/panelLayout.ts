/**
 * Where a `FloatingPanel` sits: a free position or an edge of its container.
 *
 * The layout is a user preference, not scene data: it lives in localStorage
 * next to the theme and the feature switches (`app/featureSettings.ts`), so it
 * applies before a landscape is open and never enters the document or its undo
 * history.
 */

export type PanelDock = 'float' | 'top' | 'bottom' | 'left' | 'right';

export const PANEL_DOCKS: readonly PanelDock[] = ['float', 'top', 'bottom', 'left', 'right'];

export interface PanelLayout {
  dock: PanelDock;
  /** Free position inside the container, in pixels (used when `dock` is `float`). */
  x: number;
  y: number;
}

/** A drag that ends this close to a container edge docks the panel there. */
export const DOCK_SNAP_PX = 24;

const STORAGE_PREFIX = 'vistascape.panel.';

function isDock(value: unknown): value is PanelDock {
  return typeof value === 'string' && (PANEL_DOCKS as readonly string[]).includes(value);
}

/** The stored layout of panel `id`, or `fallback` when none is usable. */
export function readPanelLayout(id: string, fallback: PanelLayout): PanelLayout {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_PREFIX + id);
    if (!raw) return fallback;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return fallback;
    const record = parsed as Record<string, unknown>;
    if (!isDock(record.dock)) return fallback;
    const x = Number(record.x);
    const y = Number(record.y);
    return {
      dock: record.dock,
      x: Number.isFinite(x) ? x : fallback.x,
      y: Number.isFinite(y) ? y : fallback.y,
    };
  } catch {
    // No storage (private mode) or malformed JSON: use the default.
    return fallback;
  }
}

/** Remember the layout of panel `id`; storage failures are ignored. */
export function writePanelLayout(id: string, layout: PanelLayout): void {
  try {
    globalThis.localStorage?.setItem(STORAGE_PREFIX + id, JSON.stringify(layout));
  } catch {
    // Private mode / disabled storage: the in-memory layout still applies.
  }
}

/** Keep a free panel of `width × height` inside a `containerWidth × containerHeight` box. */
export function clampFloat(
  x: number,
  y: number,
  width: number,
  height: number,
  containerWidth: number,
  containerHeight: number,
): { x: number; y: number } {
  const maxX = Math.max(0, containerWidth - width);
  const maxY = Math.max(0, containerHeight - height);
  return { x: Math.min(maxX, Math.max(0, x)), y: Math.min(maxY, Math.max(0, y)) };
}

/**
 * The edge a drag released at `(pointerX, pointerY)` docks to, or `float`
 * when it is not near one. Coordinates are relative to the container; the
 * nearest edge within `DOCK_SNAP_PX` wins, ties going to top, bottom, left,
 * right in that order.
 */
export function dockForDrop(
  pointerX: number,
  pointerY: number,
  containerWidth: number,
  containerHeight: number,
  snap = DOCK_SNAP_PX,
): PanelDock {
  const candidates: [PanelDock, number][] = [
    ['top', pointerY],
    ['bottom', containerHeight - pointerY],
    ['left', pointerX],
    ['right', containerWidth - pointerX],
  ];
  let best: PanelDock = 'float';
  let bestDistance = Infinity;
  for (const [dock, distance] of candidates) {
    if (distance <= snap && distance < bestDistance) {
      best = dock;
      bestDistance = distance;
    }
  }
  return best;
}
