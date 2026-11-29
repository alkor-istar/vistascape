/**
 * The topo map's path-node tools: add, move and remove a control
 * node of `document.path`.
 *
 * The document keeps the control nodes (docs/architecture.md rule 1), so
 * every edit here is a store update — one undoable step, coalesced for a drag —
 * and the expanded path follows through `scene/pathRuntime.ts`. The hit tests
 * and the altitude lookup are `scene/pathGeometry.ts`'s pure functions.
 *
 * Original behaviour (G2, static §11): a new or moved node's altitude is the
 * **5-cell terrain max plus the path's node height** (, `+0x38`), and
 * a new node's speed starts at the global speed. VistaScape appends at the end
 * (the renderer's Create tool also appends; there is no insert-at-click tool —
 * `segmentInsertIndex` is for the Path screen's node list).
 */
import {
  createPathNode,
  defaultPathNodeSpeed,
  insertPathNode,
  pathSetting,
  removePathNode,
  updatePathNode,
} from '@/scene/path';
import { nearestPathNode, pathNodeAltitude } from '@/scene/pathGeometry';
import { useSceneStore } from '@/scene/store';
import { getTerrainRuntime } from '@/scene/terrainRuntime';
import { useUiStore } from '@/scene/uiState';
import { settingVerticalScale } from '@/scene/verticalScale';

/**
 * The world position of the nearest control node to `point`, or null when none
 * is within `maxDistance` metres. The map converts its ~8 px hit radius with
 * the current zoom, so the tool feels the same at every magnification.
 */
export function nearestPathNodeIndex(
  point: { x: number; y: number },
  maxDistance: number,
): number | null {
  return nearestPathNode(
    useSceneStore.getState().document.path.nodes,
    point.x,
    point.y,
    maxDistance,
  );
}

/** Select `index` if it is a real node, otherwise clear the selection. */
export function selectPathNode(index: number | null): void {
  const count = useSceneStore.getState().document.path.nodes.length;
  useUiStore
    .getState()
    .setSelectedPathNode(index === null || index < 0 || index >= count ? null : index);
}

/**
 * Append a control node at a clicked world point and select it. The altitude
 * is the renderer's node altitude (the 5-cell ground max + the path's node
 * height,  — not the bilinear cursor readout) and the speed is the
 * path's global speed. Returns the new index, or null when there is no
 * landscape yet.
 */
export function addPathNodeAt(point: { x: number; y: number }): number | null {
  const runtime = getTerrainRuntime();
  const grid = runtime.grid;
  if (!grid) return null;
  let index = -1;
  useSceneStore.getState().update((document) => {
    const path = document.path;
    // The node height is read from the path being edited, so a preset picked
    // after the terrain still applies to nodes added later.
    const z = pathNodeAltitude(
      grid,
      runtime.spacing,
      point.x,
      point.y,
      runtime.minElevation,
      pathSetting(path, 'nodeHeight'),
      settingVerticalScale(document),
    );
    index = path.nodes.length;
    document.path = insertPathNode(
      path,
      createPathNode(point.x, point.y, z, defaultPathNodeSpeed(path)),
    );
  });
  if (index < 0) return null;
  useUiStore.getState().setSelectedPathNode(index);
  return index;
}

/**
 * Move a node's x/y **and re-place its altitude**, exactly as the renderer's
 * Move-node drag does ( recomputes the node's z through ):
 * a node dragged onto a ridge rises by the ridge's height. The altitude
 * display's own vertical drag (the Path screen's Node Z field) is a direct z
 * edit and does not come through here, so a hand-set altitude survives until
 * the node is moved on the map, like the renderer. The coalesce key collapses a
 * whole drag into one undo step.
 */
export function movePathNode(index: number, x: number, y: number): void {
  const runtime = getTerrainRuntime();
  const grid = runtime.grid;
  useSceneStore.getState().update(
    (document) => {
      const patch: { x: number; y: number; z?: number } = { x, y };
      if (grid) {
        patch.z = pathNodeAltitude(
          grid,
          runtime.spacing,
          x,
          y,
          runtime.minElevation,
          pathSetting(document.path, 'nodeHeight'),
          settingVerticalScale(document),
        );
      }
      document.path = updatePathNode(document.path, index, patch);
    },
    { coalesce: `path-node:${index}` },
  );
}

/**
 * Remove one control node. Returns false when the index is out of range. The
 * selection is re-clamped conservatively: the removed node clears it, a later
 * node shifts it down one, an earlier one leaves it alone.
 */
export function removePathNodeAt(index: number): boolean {
  const path = useSceneStore.getState().document.path;
  if (index < 0 || index >= path.nodes.length) return false;
  useSceneStore.getState().update((document) => {
    document.path = removePathNode(document.path, index);
  });
  const ui = useUiStore.getState();
  const selected = ui.selectedPathNode;
  if (selected === null) return true;
  if (selected === index) ui.setSelectedPathNode(null);
  else if (selected > index) ui.setSelectedPathNode(selected - 1);
  return true;
}
