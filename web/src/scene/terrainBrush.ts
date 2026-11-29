/**
 * The Manipulation screen's sculpting brushes as strokes (T10,
 * docs/user-guide.md "Port notes", docs/user-guide.md
 * "Terrain brushes").
 *
 * The renderer's Raise / Lower / Smudge are **modes on the topographic map**
 * (, D7 §5), not a separate canvas: the armed tool takes every map
 * click and drag, and one application fires per *distinct* cursor cell (a drag
 * over five cells raises five cells; D7: "a cell under five centres gets
 * +125"). VistaScape keeps that: this module owns the stroke, and both map
 * surfaces (the topo map and the optional grayscale height map inset) feed it
 * cells. It does not touch the terrain itself — every application goes through
 * `terrainRuntime.applyTerrainEdit`, the one terrain-edit path.
 *
 * Two things the surfaces do not have to think about:
 *
 *  - **One undo step per stroke.** Every store update of a stroke passes the
 *    same coalesce key, so the scene history folds the drag into one entry
 *    (undo.md); a new stroke gets a new key, so two drags stay two steps.
 *  - **The busy guard.** The runtime derives asynchronously and
 *    `applyTerrainEdit` ignores an edit while it is not idle. A fast drag
 *    therefore queues its contacts and this module hands them over one idle
 *    window at a time (the subscription), instead of the drag silently losing
 *    cells.
 *
 * Smudge differs by design: its cells are one `smudge` log entry applied at
 * the end of the stroke (the kernel averages each cell against the previous
 * one, so the run must be replayed in order). Raise/Lower apply live, one
 * `brush` entry per contact — the same shapes the grayscale preview used.
 */
import type { Cell } from './terrain';
import { applyTerrainEdit, getTerrainRuntime, subscribeTerrainRuntime } from './terrainRuntime';

/** The three sculpting tools (Manipulation's Raise / Lower / Smudge). */
export type TerrainBrushKind = 'raise' | 'lower' | 'smudge';

interface Stroke {
  kind: TerrainBrushKind;
  /** The store coalesce key: one history step for the whole stroke. */
  coalesce: string;
  /** The last cell a contact fired for (a repeat inside it is no new contact). */
  last: string | null;
  /** Raise/Lower contacts still to hand to the runtime (busy windows). */
  contacts: Cell[];
  /** Smudge's visited cells, applied as one edit when the stroke ends. */
  smudge: Cell[];
}

let strokeCount = 0;
/** The stroke the pointer is in, or null. */
let open: Stroke | null = null;
/** Strokes whose pointer went up but whose edits are still being applied. */
const finished: Stroke[] = [];
let unsubscribe: (() => void) | null = null;
/**
 * Guard against re-entry: `applyTerrainEdit` emits a runtime state change, and
 * this module subscribes to that, so a drain that applies an edit would call
 * itself. The outer drain keeps going and picks up whatever is left.
 */
let pumping = false;

function makeStroke(kind: TerrainBrushKind): Stroke {
  strokeCount += 1;
  return {
    kind,
    coalesce: `terrain-brush:${strokeCount}`,
    last: null,
    contacts: [],
    smudge: [],
  };
}

function listen(): void {
  if (!unsubscribe) unsubscribe = subscribeTerrainRuntime(drain);
}

function stopListening(): void {
  unsubscribe?.();
  unsubscribe = null;
}

/** Hand the next contact(s) to the runtime while it is idle. */
function flushContacts(stroke: Stroke): void {
  while (stroke.contacts.length > 0) {
    const runtime = getTerrainRuntime();
    if (runtime.status !== 'idle' || !runtime.grid) return;
    const cell = stroke.contacts[0];
    if (!cell) return;
    stroke.contacts.shift();
    applyTerrainEdit(
      { kind: 'brush', brush: stroke.kind as 'raise' | 'lower', col: cell.col, row: cell.row },
      { coalesce: stroke.coalesce },
    );
  }
}

/**
 * Apply what can be applied now, then stop listening when nothing is left.
 * A no-op while the runtime derives; the subscription calls it again on idle.
 */
function drain(): void {
  if (pumping) return;
  pumping = true;
  try {
    drainOnce();
  } finally {
    pumping = false;
  }
}

function drainOnce(): void {
  if (!open && finished.length === 0) {
    stopListening();
    return;
  }
  const runtime = getTerrainRuntime();
  if (runtime.status !== 'idle') return;
  if (!runtime.grid) {
    // The landscape went away (a load, a reset): nothing to sculpt.
    open = null;
    finished.length = 0;
    stopListening();
    return;
  }
  if (open) {
    flushContacts(open);
    // A busy window interrupted the live contacts: resume on the next idle.
    if (open.contacts.length > 0) return;
  }
  while (finished.length > 0 && getTerrainRuntime().status === 'idle') {
    const stroke = finished[0];
    if (!stroke) break;
    if (stroke.kind === 'smudge') {
      if (stroke.smudge.length >= 2) {
        applyTerrainEdit(
          { kind: 'smudge', cells: [...stroke.smudge] },
          { coalesce: stroke.coalesce },
        );
      }
    } else {
      flushContacts(stroke);
      // A busy window interrupted the flush: keep the stroke at the head.
      if (stroke.contacts.length > 0) return;
    }
    finished.shift();
  }
  if (!open && finished.length === 0) stopListening();
}

/** Start a stroke (the map's pointer-down): a fresh coalesce key. */
export function beginBrushStroke(kind: TerrainBrushKind): void {
  if (open) endBrushStroke();
  open = makeStroke(kind);
  listen();
  drain();
}

/**
 * One brush contact — the cell under the cursor. The first contact of a stroke
 * starts it (`beginBrushStroke` is the explicit form the maps call on
 * pointer-down). A repeat of the immediately previous cell is not a new
 * contact: the renderer fires on cursor movement, not on time (D7 §5).
 */
export function addBrushCell(kind: TerrainBrushKind, cell: Cell): void {
  if (!open || open.kind !== kind) beginBrushStroke(kind);
  const stroke = open;
  if (!stroke) return;
  const key = `${cell.col},${cell.row}`;
  if (key === stroke.last) return;
  stroke.last = key;
  if (kind === 'smudge') stroke.smudge.push({ col: cell.col, row: cell.row });
  else stroke.contacts.push({ col: cell.col, row: cell.row });
  drain();
}

/**
 * The pointer went up (or the mode is about to disarm): apply the rest of the
 * stroke as part of the same history entry. Safe to call twice.
 */
export function endBrushStroke(): void {
  if (!open) return;
  const stroke = open;
  open = null;
  finished.push(stroke);
  listen();
  drain();
}

/** Drop all stroke state without applying it (tests, a runtime reset). */
export function resetTerrainBrush(): void {
  open = null;
  finished.length = 0;
  stopListening();
}
