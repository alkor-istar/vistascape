/**
 * Store actions behind the layer stack (`screens/terrain/LayerStack.tsx`).
 *
 * Each action is one `update` on the document's edit log (terrain area), so it
 * is one undo step, and the runtime re-derives from the replay cache (only the
 * tail after the first changed entry is replayed). The pure rules live in
 * `scene/terrainLayers.ts`; these functions only guard against a busy runtime,
 * apply a rule's result and keep `terrain.stretch.afterEdit` pointing at the
 * same gap.
 */

import { getTerrainRuntime, setSolo } from './terrainRuntime';
import { useSceneStore } from './store';
import {
  canMove,
  canRemoveRow,
  layerRows,
  moveRow,
  newLayerId,
  removeRow,
  setRowDisabled,
  setRowLabel,
  stretchPosition,
  withIds,
  withParam,
  type LayerLog,
} from './terrainLayers';
import type { SceneDocument } from './document';
import type { TerrainEntry } from './terrain';

/** The current log as the layer rules see it. */
export function currentLayerLog(
  document: SceneDocument = useSceneStore.getState().document,
): LayerLog {
  const { edits, stretch } = document.terrain;
  return { edits, stretchAt: stretchPosition(stretch, edits.length) };
}

function ready(): boolean {
  return getTerrainRuntime().status === 'idle';
}

/** Run `change` on the stored log as one undo step; ends a solo view first. */
function updateLog(
  change: (log: LayerLog) => LayerLog | null,
  options: { coalesce?: string; assign?: { index: number; id: string } } = {},
): boolean {
  if (!ready()) return false;
  const log = currentLayerLog();
  const next = change(log);
  if (!next) return false;
  setSolo(null);
  useSceneStore.getState().update(
    (document) => {
      // The entry the coalesce key names gets that id first, so the next step
      // of the same drag derives the same key.
      const assign = options.assign;
      let edits: TerrainEntry[] = [...next.edits];
      if (assign && edits[assign.index] && edits[assign.index]!.id === undefined) {
        edits = edits.map((entry, index) =>
          index === assign.index ? { ...entry, id: assign.id } : entry,
        );
      }
      edits = withIds(edits, newLayerId);
      document.terrain.edits = edits;
      if (document.terrain.stretch && next.stretchAt !== null) {
        document.terrain.stretch.afterEdit = next.stretchAt;
      }
    },
    options.coalesce === undefined ? undefined : { coalesce: options.coalesce },
  );
  return true;
}

/** Why a row cannot be switched/deleted, or null. */
export function removeBlocker(index: number): string | null {
  return canRemoveRow(currentLayerLog(), index);
}

/** Why a row cannot move, or null. */
export function moveBlocker(from: number, to: number): string | null {
  return canMove(currentLayerLog(), from, to);
}

/** Enable or disable a row (a group toggles as a unit). */
export function setLayerEnabled(rowIndex: number, enabled: boolean): boolean {
  return updateLog((log) => {
    const row = layerRows(log)[rowIndex];
    if (!row || row.type !== 'edit' || canRemoveRow(log, rowIndex) !== null) return null;
    return { ...log, edits: setRowDisabled(log.edits, row, !enabled) };
  });
}

/** Delete a row's entries. */
export function removeLayer(rowIndex: number): boolean {
  return updateLog((log) => removeRow(log, rowIndex));
}

/** Move a row to another row position (see `canMove`). */
export function moveLayer(from: number, to: number): boolean {
  return updateLog((log) => moveRow(log, from, to));
}

/** Rename a row; an empty name restores the generated label. */
export function renameLayer(rowIndex: number, label: string): boolean {
  return updateLog((log) => {
    const row = layerRows(log)[rowIndex];
    if (!row || row.type !== 'edit') return null;
    return { ...log, edits: setRowLabel(log.edits, row, label) };
  });
}

/**
 * Re-tune one parameter of the entry at `index` (a stored-log index). A drag of
 * one field is one undo step: the coalesce key is `layer-<id>-<param>`.
 */
export function retuneLayer(index: number, key: string, value: number): boolean {
  const log = currentLayerLog();
  const entry = log.edits[index];
  if (!entry) return false;
  const id = entry.id ?? newLayerId();
  return updateLog(
    (current) => {
      const target = current.edits[index];
      const tuned = target ? withParam(target, key, value) : null;
      if (!tuned) return null;
      return { ...current, edits: current.edits.map((e, i) => (i === index ? tuned : e)) };
    },
    { coalesce: `layer-${id}-${key}`, assign: { index, id } },
  );
}
