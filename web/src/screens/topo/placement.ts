/**
 * What a topo map click does: placing the camera and the target
 * (docs/user-guide.md "Place camera / Place target",
 * docs/user-guide.md "Controls"), the water tools and the Placement
 * screen's object tools (docs/user-guide.md).
 *
 * The position is computed here (pure) and written through the scene store, so
 * a placement is one undoable step. The lock semantics are `scene/derived.ts`'s
 * — a locked axis keeps the camera–target offset instead of taking the clicked
 * value — so this module never re-implements them.
 *
 * The object tools write one grid cell per click: the clicked world point
 * truncates to a cell (`waterTools.cellAt`), a house/tree writes the cell's
 * colour-map *high* byte and the Road tool writes the whole word `0x0058` —
 * which is why a Road click erases the object on its cell, while a House click
 * on a road cell keeps the road's low byte (objects.md rules 1–2). The Water
 * and Beach tools also write the whole word (`0x0033`/`0x0032`, O5) and are
 * kept as a paint list rather than an object code.
 */
import {
  BEACH_PAINT_SLOT,
  CLEARED_PAINT_SLOT,
  DEFAULT_ROAD_SLOT,
  isModelType,
  sameCell,
  WATER_PAINT_SLOT,
  type SceneObject,
} from '@/scene/document';
import { houseCode } from '@/scene/houseLayer';
import {
  applyCameraPosition,
  applyTargetPosition,
  type CameraPatch,
  type Vec3,
} from '@/scene/derived';
import type { SceneSettings } from '@/scene/schema.gen';
import { useSceneStore, type SceneStoreState } from '@/scene/store';
import { cellMaxAt } from '@/scene/terrainSampling';
import { getTerrainRuntime, setSeaLevel, settleAppliedTerrain } from '@/scene/terrainRuntime';
import { useUiStore, type ObjectTool } from '@/scene/uiState';
import { settingVerticalScale } from '@/scene/verticalScale';
import { cellAt, makeLakeAt, makeRiverAt } from '@/scene/waterTools';

/** Which object a map click moves (`useUiStore.placement` without `'none'`). */
export type PlacementTarget = 'camera' | 'target' | 'tree-line' | 'snow-line';

/** The water tools that arm a topo-map click (docs/user-guide.md). */
export type WaterToolTarget = 'sea-level' | 'lake' | 'river';

/** The Placement screen's object tools (a house or tree type, or the Road tool). */
export type ObjectToolTarget = ObjectTool;

/** Every armed click mode a topo-map click handles. */
export type MapClickTarget = PlacementTarget | WaterToolTarget | ObjectToolTarget | 'select';

/**
 * The world position a click places. X and Y are the clicked point in whole
 * metres; the camera sits `camera_height` above the terrain, the target on it.
 *
 * `elevation` is the caller's bilinear `elevationAt` sample, already in world
 * metres (`settings.vertical_scale` applied, T17). Place camera does
 * **not** use it: `applyPlacement` replaces it with `cellMaxAt` (the renderer's
 * max-of-four-corners sampler, camera.md "Place camera", S12). Place target is
 * kept on the bilinear sample (not probed).
 */
export function placementPosition(
  mode: PlacementTarget,
  point: { x: number; y: number },
  elevation: number,
  cameraHeight: number,
): Vec3 {
  const z = mode === 'camera' ? elevation + cameraHeight : elevation;
  return [Math.round(point.x), Math.round(point.y), Math.round(z)];
}

/** True for the modes that set an altitude instead of moving a point. */
export function isLinePlacement(mode: PlacementTarget): boolean {
  return mode === 'tree-line' || mode === 'snow-line';
}

/** The settings patch a placement writes (heading and pitch re-derive). */
export function placementPatch(
  settings: SceneSettings,
  mode: PlacementTarget,
  position: Vec3,
): CameraPatch {
  return mode === 'camera'
    ? applyCameraPosition(settings, position)
    : applyTargetPosition(settings, position);
}

/**
 * A water-tool click (D7 §6, D2 §3.1). The click picks the grid cell under it
 * (`ftol(x / cellX)`), and the tool disarms itself afterwards like the
 * original (`the implementation = 0` after modes 3, 4 and 7).
 *
 *  - Set sea level: the sunk grid's height at that cell is *added* to the sea
 *    level ( reads `G[row][col]` and sinks the current grid by it),
 *    so clicking a shore of an existing sea raises the water, never lowers it;
 *    the GUI path also lowers the camera and target and recomputes the lines.
 *  - Create lake / Create river: `scene/waterTools.ts`.
 */
export async function applyWaterClick(
  mode: WaterToolTarget,
  point: { x: number; y: number },
): Promise<void> {
  useUiStore.getState().setPlacement('none');
  // A water click reads heights and records them, so it runs on the applied
  // landscape: drop an armed Stretch preview first.
  await settleAppliedTerrain();
  const runtime = getTerrainRuntime();
  const grid = runtime.grid;
  if (!grid) return;
  const cell = cellAt(grid, runtime.spacing, point);
  if (!cell) return;
  if (mode === 'sea-level') {
    // The sea level is **world metres** (W10): the renderer's click reads the
    // baked row and adds it, so VistaScape scales the derived (sunk) raw sample
    // by the render-time setting. The runtime converts the world total back to
    // the raw sink the kernel applies.
    const document = useSceneStore.getState().document;
    const scale = settingVerticalScale(document);
    const height = grid.data[cell[1] * (grid.width + 2) + cell[0]] ?? 0;
    const sea = document.settings.sea_level;
    await setSeaLevel(sea + Math.trunc(height * scale), { shiftCamera: true });
    return;
  }
  await (mode === 'lake' ? makeLakeAt(cell) : makeRiverAt(cell));
}

/** True for the tools that place a house, a tree, a road or a paint (objects.md rules 1–2, O5). */
export function isObjectTool(mode: MapClickTarget): mode is ObjectToolTarget {
  return (
    mode === 'house1' ||
    mode === 'house2' ||
    mode === 'house3' ||
    mode === 'house4' ||
    mode === 'road' ||
    mode === 'water' ||
    mode === 'beach' ||
    mode === 'palm' ||
    mode === 'oak' ||
    mode === 'cactus' ||
    mode === 'pine' ||
    isModelType(mode)
  );
}

/**
 * The grid cell under a world point, or null before there is a landscape or
 * when the point is off the grid. The buffer cell `[column, row]` is the same
 * one the document and the colour map use.
 */
export function cellUnder(point: { x: number; y: number }): [number, number] | null {
  const runtime = getTerrainRuntime();
  if (!runtime.grid) return null;
  return cellAt(runtime.grid, runtime.spacing, point);
}

/**
 * One object tool click: a house/tree replaces the object on its cell (the
 * expected high-byte write keeps the cell's low byte), the Road tool replaces
 * the road on its cell *and* removes the object there (the road is the whole
 * colour-map word). The Water and Beach tools are paint slots — the whole word
 * `0x0033`/`0x0032`, so they clear the object and any road on the cell (O5) —
 * and a Road click replaces a paint the same way. One store update each, so the
 * click is one undoable step.
 */
function applyObjectTool(mode: ObjectToolTarget, cell: [number, number]): void {
  useSceneStore.getState().update((document) => {
    if (mode === 'road' || mode === 'water' || mode === 'beach') {
      document.objects = document.objects.filter((object) => !sameCell(object.cell, cell));
      document.roads = document.roads.filter((road) => !sameCell(road.cell, cell));
      if (mode === 'road') {
        document.roads.push({ cell, slot: DEFAULT_ROAD_SLOT });
        document.paints = document.paints.filter((paint) => !sameCell(paint.cell, cell));
      } else {
        const slot = mode === 'water' ? WATER_PAINT_SLOT : BEACH_PAINT_SLOT;
        const at = document.paints.findIndex((paint) => sameCell(paint.cell, cell));
        const paint = { cell, slot };
        if (at >= 0) document.paints[at] = paint;
        else document.paints.push(paint);
      }
      return;
    }
    const object: SceneObject = { type: mode, cell, rotation: 0 };
    const at = document.objects.findIndex((entry) => sameCell(entry.cell, cell));
    if (at >= 0) document.objects[at] = object;
    else document.objects.push(object);
  });
}

/** The Select tool's click: the object on the cell, else the road, else nothing. */
function selectCell(cell: [number, number]): void {
  const document = useSceneStore.getState().document;
  const ui = useUiStore.getState();
  if (document.objects.some((object) => sameCell(object.cell, cell))) {
    ui.setSelection({ cell, kind: 'object' });
  } else if (document.roads.some((road) => sameCell(road.cell, cell))) {
    ui.setSelection({ cell, kind: 'road' });
  } else {
    ui.clearSelection();
  }
}

/**
 * Remove the selected object or road (the Placement screen's Delete and its
 * Delete button): one undoable step, then the selection is dropped because the
 * cell is empty again.
 *
 * The renderer's one-cell erase (`code == 0`, ) writes the **whole**
 * colour-map word to 0, so the cell loses not just the object but the road or
 * water/beach slot underneath it (O11). VistaScape records that as a paint with
 * slot 0, which reaches the colour map and the `.V4S` export like any other
 * paint.
 */
export function deleteSelection(): boolean {
  const ui = useUiStore.getState();
  const selection = ui.selection;
  if (!selection) return false;
  const document = useSceneStore.getState().document;
  const present =
    selection.kind === 'object'
      ? document.objects.some((object) => sameCell(object.cell, selection.cell))
      : document.roads.some((road) => sameCell(road.cell, selection.cell));
  if (!present) {
    ui.clearSelection();
    return false;
  }
  useSceneStore.getState().update((draft) => {
    draft.objects = draft.objects.filter((object) => !sameCell(object.cell, selection.cell));
    draft.roads = draft.roads.filter((road) => !sameCell(road.cell, selection.cell));
    draft.paints = draft.paints.filter((paint) => !sameCell(paint.cell, selection.cell));
    draft.paints.push({ cell: selection.cell, slot: CLEARED_PAINT_SLOT });
  });
  ui.clearSelection();
  return true;
}

/**
 * The house or bundled model on a cell (the Move tool's pick), or null. Trees
 * are not movable.
 */
export function houseAt(cell: [number, number]): SceneObject | null {
  const object = useSceneStore
    .getState()
    .document.objects.find((entry) => sameCell(entry.cell, cell));
  return object && (houseCode(object.type) !== null || isModelType(object.type)) ? object : null;
}

/**
 * Move the selected house or model to another cell (the Move tool's drag). Refused when
 * the target is the same cell or already holds another object. The UI
 * selection follows the house *before* the document changes, so
 * `reconcileSelection` still finds it. `options.coalesce` keeps one drag one
 * undo step. Returns true when the house moved.
 */
export function moveSelectedObject(to: [number, number], options?: { coalesce?: string }): boolean {
  const ui = useUiStore.getState();
  const selection = ui.selection;
  if (!selection || selection.kind !== 'object') return false;
  if (sameCell(selection.cell, to)) return false;
  const document = useSceneStore.getState().document;
  if (document.objects.some((object) => sameCell(object.cell, to))) return false;
  const from = selection.cell;
  ui.setSelection({ cell: to, kind: 'object' });
  useSceneStore.getState().update(
    (draft) => {
      const object = draft.objects.find((entry) => sameCell(entry.cell, from));
      if (object) object.cell = [to[0], to[1]];
    },
    { coalesce: options?.coalesce },
  );
  return true;
}

/**
 * Keep the Select tool's selection consistent with the document: a load
 * (`replaceDocument`, which bumps `loads`) always drops it — a cell in the new
 * scene is not the object the user selected — and any other change (undo,
 * redo, an edit) drops it when the selected object or road is no longer on its
 * cell. Otherwise Delete would remove whatever the new state has there.
 */
export function reconcileSelection(
  state: Pick<SceneStoreState, 'document' | 'loads'>,
  previous: Pick<SceneStoreState, 'document' | 'loads'>,
): void {
  const ui = useUiStore.getState();
  const selection = ui.selection;
  if (!selection) return;
  if (state.loads !== previous.loads) {
    ui.clearSelection();
    return;
  }
  if (state.document === previous.document) return;
  const present =
    selection.kind === 'object'
      ? state.document.objects.some((object) => sameCell(object.cell, selection.cell))
      : state.document.roads.some((road) => sameCell(road.cell, selection.cell));
  if (!present) ui.clearSelection();
}

// Installed once with the module (the only place a selection is ever made).
useSceneStore.subscribe(reconcileSelection);

/**
 * Erase all: drop every placed object (houses and placed trees) **and every
 * road** — in the renderer one button clears both (: every high byte
 * to 0, then road low bytes `0x58..=0x5b` to 0), then recalculates the colour
 * map and re-plants the auto trees (O6). Water and beach paints are terrain
 * slots, not user objects, and survive. The auto-tree recalculation has no
 * port state to clear: its trees are derived at render time.
 */
export function eraseAllObjects(): void {
  const store = useSceneStore.getState();
  if (store.document.objects.length === 0 && store.document.roads.length === 0) return;
  store.update((document) => {
    document.objects = [];
    document.roads = [];
  });
  useUiStore.getState().clearSelection();
}

/** Clear roads alone (a port-only convenience; the renderer has one Erase all). */
export function clearAllRoads(): void {
  const store = useSceneStore.getState();
  if (store.document.roads.length === 0) return;
  store.update((document) => {
    document.roads = [];
  });
  useUiStore.getState().clearSelection();
}

/**
 * The elevation Place camera writes: the renderer's max-of-four-corners
 * sampler on the applied grid (`cellMaxAt`, S12), in world metres
 * (`settings.vertical_scale`, T17). Before a landscape exists — and for Place
 * target, which was not probed — the caller's bilinear sample is used.
 */
function cameraElevationAt(
  mode: PlacementTarget,
  point: { x: number; y: number },
  elevation: number,
): number {
  if (mode !== 'camera') return elevation;
  const runtime = getTerrainRuntime();
  if (!runtime.grid) return elevation;
  return cellMaxAt(
    runtime.grid,
    point.x,
    point.y,
    runtime.spacingX,
    runtime.spacingY,
    settingVerticalScale(useSceneStore.getState().document),
  );
}

/**
 * Run an armed mode at a clicked world point. The armed mode stays armed after
 * the click (camera.md: neither place mode releases itself; only the water
 * tools do). Returns the cell the click acted on, or null when the mode writes
 * no cell (or the click was off the grid).
 *
 * `options.coalesce` is the Move tool's drag key: every pointer event of one
 * drag passes the same key, so the whole drag is one undoable step (the same
 * contract as the path-node drag).
 */
export function applyPlacement(
  mode: MapClickTarget,
  point: { x: number; y: number },
  elevation: number,
  options?: { coalesce?: string },
): [number, number] | null {
  const store = useSceneStore.getState();
  const settings = store.document.settings;
  if (mode === 'sea-level' || mode === 'lake' || mode === 'river') {
    void applyWaterClick(mode, point);
    return null;
  }
  if (mode === 'select') {
    const cell = cellUnder(point);
    if (cell) selectCell(cell);
    return cell;
  }
  if (isObjectTool(mode)) {
    const cell = cellUnder(point);
    if (cell) applyObjectTool(mode, cell);
    return cell;
  }
  if (isLinePlacement(mode)) {
    // terrain.md: the Set buttons write the clicked point's altitude.
    const value = Math.round(elevation);
    store.update((document) => {
      if (mode === 'tree-line') document.settings.tree_line = value;
      else document.settings.snow_line = value;
    });
    return null;
  }
  const patch = placementPatch(
    settings,
    mode,
    placementPosition(
      mode,
      point,
      cameraElevationAt(mode, point, elevation),
      settings.camera_height,
    ),
  );
  store.update(
    (document) => {
      document.settings.camera_position = patch.camera_position;
      document.settings.target_position = patch.target_position;
      document.settings.heading = patch.heading;
      document.settings.pitch = patch.pitch;
    },
    { coalesce: options?.coalesce },
  );
  return null;
}
