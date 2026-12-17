/**
 * The edit log as a layer stack: pure helpers behind the Manipulation screen's
 * `LayerStack` (rows, reorder rules, toggles, renames, re-tuning).
 *
 * Everything here maps a stored log (`TerrainEntry[]`, layer metadata
 * included) to a new one; nothing touches the store, so the rules are testable
 * on their own. A *row* is what the UI shows: one entry, or a run of entries
 * that behave as a unit (the contacts of a brush stroke, a water tool's
 * `carve` + `water` pair), or the marker of the non-destructive stretch.
 *
 * The non-destructive stretch (`terrain.stretch`) sits at a gap in the log:
 * `stretchAt` is its `afterEdit` over the **full** log (disabled entries
 * count). Reorders and deletes keep it pointing at the same gap.
 */

import {
  FEATURE_SIZES,
  editLabel,
  type FeatureSize,
  type TerrainEdit,
  type TerrainEntry,
} from './terrain';

/**
 * How an edit relates to the grid's resolution.
 *
 * - `barrier`: changes the grid size (Enlarge, Shrink, Refine).
 * - `addressed`: its parameters belong to one grid size: cell coordinates
 *   (brush, smudge, carve, water) or a captured cell spacing (stretch,
 *   thermal and hydraulic erosion). Conservative: when in doubt an edit is
 *   `addressed`, never `global`.
 * - `global`: valid at any resolution (roughen, smooth, erode, vertical scale).
 */
export type EditClass = 'barrier' | 'addressed' | 'global';

export function editClass(edit: TerrainEdit): EditClass {
  switch (edit.kind) {
    case 'enlargeAll':
    case 'enlargeSection':
    case 'shrink':
    case 'refine':
      return 'barrier';
    case 'fractalize':
    case 'smooth':
    case 'erode':
    case 'verticalScale':
    case 'offset':
      return 'global';
    case 'stretch':
    case 'brush':
    case 'smudge':
    case 'carve':
    case 'water':
    case 'thermalErosion':
    case 'hydraulicErosion':
      return 'addressed';
  }
}

/** The log plus where the non-destructive stretch sits (null: none). */
export interface LayerLog {
  edits: readonly TerrainEntry[];
  stretchAt: number | null;
}

/** One line of the stack. `start..end` (exclusive) index the stored log. */
export interface LayerRow {
  type: 'edit' | 'stretch';
  start: number;
  end: number;
  class: EditClass;
}

/** Normalise `StretchParams.afterEdit` (absent = after every edit, clamped). */
export function stretchPosition(
  stretch: { afterEdit?: number } | null | undefined,
  editCount: number,
): number | null {
  if (!stretch) return null;
  return Math.min(stretch.afterEdit ?? editCount, editCount);
}

/** True when entry `index` continues the group that started at `start`. */
function groups(edits: readonly TerrainEntry[], start: number, index: number): boolean {
  const first = edits[start]!;
  const next = edits[index]!;
  if (first.kind === 'brush') return next.kind === 'brush';
  // A water tool's result: a carve immediately followed by a non-empty water
  // edit (`scene/waterTools.ts`); they only make sense together.
  if (first.kind === 'carve' && index === start + 1) {
    return next.kind === 'water' && next.cells.length > 0;
  }
  return false;
}

/** The rows of a log, bottom (oldest) first, with the stretch marker in place. */
export function layerRows(log: LayerLog): LayerRow[] {
  const { edits, stretchAt } = log;
  const rows: LayerRow[] = [];
  const marker = (): void => {
    rows.push({ type: 'stretch', start: stretchAt!, end: stretchAt!, class: 'global' });
  };
  let index = 0;
  if (stretchAt === 0) marker();
  while (index < edits.length) {
    const start = index;
    index += 1;
    while (
      index < edits.length &&
      index !== stretchAt &&
      groups(edits, start, index) &&
      // A carve + water pair is exactly two entries.
      (edits[start]!.kind !== 'carve' || index === start + 1)
    ) {
      index += 1;
    }
    rows.push({ type: 'edit', start, end: index, class: rowClass(edits, start, index) });
    if (index === stretchAt && stretchAt !== 0) marker();
  }
  return rows;
}

function rowClass(edits: readonly TerrainEntry[], start: number, end: number): EditClass {
  // A group is as restrictive as its most restrictive entry.
  let out: EditClass = 'global';
  for (let index = start; index < end; index += 1) {
    const cls = editClass(edits[index]!);
    if (cls === 'barrier') return 'barrier';
    if (cls === 'addressed') out = 'addressed';
  }
  return out;
}

/** The entries of an `edit` row. */
export function rowEntries(log: LayerLog, row: LayerRow): readonly TerrainEntry[] {
  return log.edits.slice(row.start, row.end);
}

/** True when every entry of the row is disabled. */
export function rowDisabled(log: LayerLog, row: LayerRow): boolean {
  const entries = rowEntries(log, row);
  return entries.length > 0 && entries.every((entry) => entry.disabled === true);
}

/** The text a row shows: the user's name, or a generated label. */
export function rowLabel(log: LayerLog, row: LayerRow): string {
  if (row.type === 'stretch') return 'Stretch (non-destructive)';
  const first = log.edits[row.start]!;
  if (first.label) return first.label;
  const count = row.end - row.start;
  if (first.kind === 'brush') return count > 1 ? `Brush ×${count}` : editLabel(first);
  if (first.kind === 'carve' && count === 2) {
    const water = log.edits[row.start + 1]!;
    if (water.kind === 'water') return `Water tool (${water.cells.length / 2} cells)`;
  }
  return editLabel(first);
}

/** Whether a later row is cell-addressed (a barrier below it must stay put). */
function addressedAbove(rows: readonly LayerRow[], index: number): boolean {
  for (let next = index + 1; next < rows.length; next += 1) {
    if (rows[next]!.class === 'addressed') return true;
  }
  return false;
}

/**
 * Why row `index` cannot be switched, renamed-away or deleted, or null. A
 * resizing edit gives every cell-addressed entry above it (enabled or not) its
 * meaning, so it stays while any such entry exists.
 */
export function canRemoveRow(log: LayerLog, index: number): string | null {
  const rows = layerRows(log);
  const row = rows[index];
  if (!row || row.type !== 'edit') return null;
  if (row.class === 'barrier' && addressedAbove(rows, index)) {
    return 'Later edits use this grid size. Remove or disable them first.';
  }
  return null;
}

/** Same rule as {@link canRemoveRow}: toggling a barrier changes the grid size too. */
export const canToggleRow = canRemoveRow;

/**
 * Why row `from` cannot move to position `to` (a row index in the same
 * list), or null when it can. Cell-addressed rows cannot cross a resizing row
 * and resizing rows keep their order among themselves and against
 * cell-addressed rows (their coordinates belong to one grid size); global rows
 * and the stretch marker's neighbours move freely.
 */
export function canMove(log: LayerLog, from: number, to: number): string | null {
  const rows = layerRows(log);
  const row = rows[from];
  if (!row || to < 0 || to >= rows.length) return 'There is nowhere to move it.';
  if (from === to) return 'Already there.';
  if (row.type === 'stretch') {
    return 'The non-destructive stretch is set in the Stretch controls.';
  }
  const lo = from < to ? from + 1 : to;
  const hi = from < to ? to : from - 1;
  for (let index = lo; index <= hi; index += 1) {
    const passed = rows[index]!;
    if (row.class === 'barrier' && passed.class !== 'global') {
      return passed.class === 'barrier'
        ? 'Resizing edits keep their order.'
        : 'A resizing edit cannot move across edits made on one grid size.';
    }
    if (row.class === 'addressed' && passed.class === 'barrier') {
      return 'This edit belongs to one grid size and cannot cross a resizing edit.';
    }
  }
  return null;
}

/** Rebuild a log from reordered rows. */
function fromRows(log: LayerLog, rows: readonly LayerRow[]): LayerLog {
  const edits: TerrainEntry[] = [];
  let stretchAt: number | null = null;
  for (const row of rows) {
    if (row.type === 'stretch') {
      stretchAt = edits.length;
    } else {
      edits.push(...log.edits.slice(row.start, row.end));
    }
  }
  return { edits, stretchAt };
}

/** Move row `from` to row position `to`; null when {@link canMove} refuses. */
export function moveRow(log: LayerLog, from: number, to: number): LayerLog | null {
  if (canMove(log, from, to) !== null) return null;
  const rows = layerRows(log).slice();
  const [row] = rows.splice(from, 1);
  rows.splice(to, 0, row!);
  return fromRows(log, rows);
}

/** Remove row `index`; null when it is the stretch marker or {@link canRemoveRow} refuses. */
export function removeRow(log: LayerLog, index: number): LayerLog | null {
  const rows = layerRows(log);
  const row = rows[index];
  if (!row || row.type !== 'edit' || canRemoveRow(log, index) !== null) return null;
  rows.splice(index, 1);
  return fromRows(log, rows);
}

/** Enable or disable every entry of an `edit` row (new array, same structure). */
export function setRowDisabled(
  edits: readonly TerrainEntry[],
  row: Pick<LayerRow, 'start' | 'end'>,
  disabled: boolean,
): TerrainEntry[] {
  return edits.map((entry, index) => {
    if (index < row.start || index >= row.end) return entry;
    const { disabled: _drop, ...rest } = entry;
    void _drop;
    return (disabled ? { ...rest, disabled: true } : rest) as TerrainEntry;
  });
}

/**
 * Name a row. The name lives on its first entry (a group shows one name); an
 * empty or blank name clears it, restoring the generated label.
 */
export function setRowLabel(
  edits: readonly TerrainEntry[],
  row: Pick<LayerRow, 'start' | 'end'>,
  label: string,
): TerrainEntry[] {
  const trimmed = label.trim();
  return edits.map((entry, index) => {
    if (index < row.start || index >= row.end) return entry;
    const { label: _drop, ...rest } = entry;
    void _drop;
    return (
      index === row.start && trimmed !== '' ? { ...rest, label: trimmed } : rest
    ) as TerrainEntry;
  });
}

/** Give every entry of the rows an id (existing ids are kept). */
export function withIds(edits: readonly TerrainEntry[], makeId: () => string): TerrainEntry[] {
  return edits.map((entry) => (entry.id ? entry : { ...entry, id: makeId() }));
}

let idCounter = 0;

/** A short id for a layer; unique within a session and almost surely across them. */
export function newLayerId(): string {
  idCounter += 1;
  const random = Math.floor(Math.random() * 0x7fffffff).toString(36);
  return `l${Date.now().toString(36)}${random}${idCounter.toString(36)}`;
}

// --- Re-tune ---------------------------------------------------------------

/** A numeric parameter the layer stack can edit in place. */
export interface TuneParam {
  key: string;
  label: string;
  min?: number;
  max?: number;
  step: number;
  /** Stored as a whole number. */
  integer?: boolean;
}

/** The parameters of an edit that can be re-tuned (empty: toggle/delete only). */
export function tunableParams(edit: TerrainEdit): TuneParam[] {
  switch (edit.kind) {
    case 'fractalize':
      return [
        { key: 'roughness', label: 'Roughness', step: 1, integer: true },
        { key: 'divisor', label: 'Feature size', min: 1, max: 8, step: 1, integer: true },
      ];
    case 'erode':
      return [{ key: 'iterations', label: 'Iterations', min: 1, step: 1, integer: true }];
    case 'verticalScale':
      return [{ key: 'factor', label: 'Factor', step: 0.1 }];
    case 'offset':
      return [{ key: 'metres', label: 'Offset (m)', step: 1, integer: true }];
    case 'stretch':
      return [
        { key: 'divisor', label: 'Feature size', min: 1, max: 8, step: 1, integer: true },
        { key: 'valley.width', label: 'Valley width', min: 0, step: 1, integer: true },
        { key: 'valley.strength', label: 'Valley strength', min: 0, step: 1, integer: true },
      ];
    case 'thermalErosion':
      return [
        { key: 'iterations', label: 'Passes', min: 1, max: 2000, step: 1, integer: true },
        { key: 'talusDeg', label: 'Talus angle', min: 1, max: 89, step: 1 },
        { key: 'rate', label: 'Rate', min: 0.01, max: 1, step: 0.05 },
      ];
    default:
      return [];
  }
}

/** The current value of a tunable parameter (NaN for an unknown key). */
export function paramValue(edit: TerrainEdit, key: string): number {
  if (key === 'valley.width' && edit.kind === 'stretch') return edit.valley.width;
  if (key === 'valley.strength' && edit.kind === 'stretch') return edit.valley.strength;
  const value = (edit as unknown as Record<string, unknown>)[key];
  return typeof value === 'number' ? value : Number.NaN;
}

/**
 * `entry` with one parameter set, or null when the key is unknown or the value
 * is not acceptable (non-finite, out of range, or not a feature size). The
 * layer metadata is kept.
 */
export function withParam(entry: TerrainEntry, key: string, raw: number): TerrainEntry | null {
  const spec = tunableParams(entry).find((param) => param.key === key);
  if (!spec || !Number.isFinite(raw)) return null;
  let value = spec.integer ? Math.trunc(raw) : raw;
  if (spec.min !== undefined && value < spec.min) value = spec.min;
  if (spec.max !== undefined && value > spec.max) value = spec.max;
  if (key === 'divisor' && !FEATURE_SIZES.includes(value as FeatureSize)) return null;
  if (entry.kind === 'stretch' && key.startsWith('valley.')) {
    const field = key.slice('valley.'.length) as 'width' | 'strength';
    return { ...entry, valley: { ...entry.valley, [field]: value } };
  }
  return { ...entry, [key]: value } as TerrainEntry;
}
