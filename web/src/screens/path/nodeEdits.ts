/**
 * The Path screen's node edits: add a node at the landscape's
 * centre, insert after the selected node, remove the selection and patch one
 * node. Every function is one store update on `document.path` (a drag or a run
 * of nudges coalesces through the `coalesce` key), so undo steps stay sane.
 *
 * The map tools (`screens/topo/pathTools.ts`) keep their own hit tests
 * for clicks; these are the numeric/list equivalents. The selection lives in
 * `uiState.selectedPathNode` and is re-clamped there after a removal.
 */
import type { PathNode } from '@/scene/document';
import {
  createPathNode,
  defaultPathNodeSpeed,
  insertPathNode,
  pathSetting,
  updatePathNode,
} from '@/scene/path';
import { pathNodeAltitude } from '@/scene/pathGeometry';
import { useSceneStore } from '@/scene/store';
import { getTerrainRuntime } from '@/scene/terrainRuntime';
import { useUiStore } from '@/scene/uiState';
import { settingVerticalScale } from '@/scene/verticalScale';

import { removePathNodeAt, selectPathNode } from '@/screens/topo/pathTools';

/** A world point and the altitude a new node starts at. */
export interface NewNodePoint {
  x: number;
  y: number;
  z: number;
}

/**
 * The middle of the landscape in world metres, with the renderer's node
 * altitude — the 5-cell ground max plus the path's node height (,
 * the Add-node handler ; a map click uses the same sampler). The
 * speed a node added here starts with is the global speed
 * (`defaultPathNodeSpeed`). Before a landscape exists the answer is the origin
 * at z = 0.
 */
export function pathMapCentre(): NewNodePoint {
  const runtime = getTerrainRuntime();
  const grid = runtime.grid;
  const document = useSceneStore.getState().document;
  const path = document.path;
  if (!grid) return { x: 0, y: 0, z: 0 };
  const x = (grid.width * runtime.spacing) / 2;
  const y = (grid.height * runtime.spacing) / 2;
  return {
    x,
    y,
    z: pathNodeAltitude(
      grid,
      runtime.spacing,
      x,
      y,
      runtime.minElevation,
      pathSetting(path, 'nodeHeight'),
      settingVerticalScale(document),
    ),
  };
}

/** Append a control node at the map centre and select it; returns its index. */
export function addPathNodeAtCentre(): number {
  const centre = pathMapCentre();
  let index = -1;
  useSceneStore.getState().update((document) => {
    index = document.path.nodes.length;
    document.path = insertPathNode(
      document.path,
      createPathNode(centre.x, centre.y, centre.z, defaultPathNodeSpeed(document.path)),
    );
  });
  useUiStore.getState().setSelectedPathNode(index);
  return index;
}

/**
 * Insert a control node after the selected one (halfway to the next node, or
 * on top of the selected one when it is last) with the selected node's speed.
 * Returns the new index, or null when nothing is selected.
 */
export function insertPathNodeAfterSelected(): number | null {
  const index = useUiStore.getState().selectedPathNode;
  const path = useSceneStore.getState().document.path;
  if (index === null || index < 0 || index >= path.nodes.length) return null;
  const node = path.nodes[index]!;
  const next = path.nodes[index + 1];
  const at = index + 1;
  const x = next ? (node.x + next.x) / 2 : node.x;
  const y = next ? (node.y + next.y) / 2 : node.y;
  const z = next ? (node.z + next.z) / 2 : node.z;
  useSceneStore.getState().update((document) => {
    document.path = insertPathNode(document.path, createPathNode(x, y, z, node.speed), at);
  });
  useUiStore.getState().setSelectedPathNode(at);
  return at;
}

/** Remove the selected control node and keep a valid selection. */
export function removeSelectedPathNode(): boolean {
  const index = useUiStore.getState().selectedPathNode;
  if (index === null) return false;
  const removed = removePathNodeAt(index);
  if (!removed) return false;
  // The node that followed the removed one takes its place; removing the last
  // node selects the new last one (or clears the selection for an empty path).
  const count = useSceneStore.getState().document.path.nodes.length;
  selectPathNode(count === 0 ? null : Math.min(index, count - 1));
  return true;
}

/**
 * Patch one control node as one undo step. `coalesce` groups a numeric field's
 * nudges (or a slider drag) into a single step.
 */
export function editPathNode(index: number, patch: Partial<PathNode>, coalesce?: string): void {
  useSceneStore.getState().update(
    (document) => {
      document.path = updatePathNode(document.path, index, patch);
    },
    coalesce === undefined ? undefined : { coalesce },
  );
}
