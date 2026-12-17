/**
 * Transient UI state shared between screens and the layout: the click-mode
 * toggles, the Placement screen's selected cell and the topo map's cursor
 * readout.
 *
 * None of this is part of the scene document — it is not saved, not undoable
 * and not exported. It lives here (rather than in a screen) because the
 * Camera screen arms "Place camera"/"Place target" (and the Placement screen
 * the object tools) while the topo map and the viewport consume the click, the
 * map draws the selection, and the status bar shows what the topo map's cursor
 * is over. The Sky screen's stars-on sky-haze swap uses it for the same reason:
 * the renderer's saved colour is a process global, not a document field, and it
 * must outlive the screen.
 */
import { create } from 'zustand';

import type { SceneObject } from './document';

/**
 * The Place tools that write a `document.objects` entry or a road cell
 * (objects.md rule 1): a house or a tree type, or the Road tool.
 */
/**
 * The Placement screen's object tools: a house or tree type, the Road tool, or
 * a water/beach paint. The last two write a terrain colour slot rather than an
 * object code (O5: water `0x33`, beach `0x32`).
 */
export type ObjectTool = SceneObject['type'] | 'road' | 'water' | 'beach';

/**
 * The armed click mode (camera.md "Place camera / Place target",
 * terrain.md "Set tree line / Set snow line", docs/architecture.md "Create river / Create
 * lake / Set sea level", features/placement.md for the object tools): arming
 * one disarms the others, and a placement does *not* disarm it — only the water
 * tools release themselves after a click.
 * tools release themselves after a click. `'move'` is the drag tool: it has no
 * click placement, so the topo map takes its pointer itself.
 */
export type PlacementMode =
  | 'none'
  | 'camera'
  | 'target'
  | 'tree-line'
  | 'snow-line'
  | 'sea-level'
  | 'lake'
  | 'river'
  | ObjectTool
  | 'select'
  | 'move';

/**
 * The map marker the Move tool acts on (docs/user-guide.md "Place camera /
 * Place target"): a click selects the marker under it, a drag moves the
 * selected marker. The topo map owns the hit test; this state is transient
 * like the armed mode — not saved, not undoable.
 */
export type MapMarker = 'camera' | 'target';

/**
 * What a Select-tool click found: one grid cell and which list it came from.
 * Transient like the armed mode — it is not saved and not undoable.
 */
export interface TopoSelection {
  /** Grid cell `[column, row]`, in buffer coordinates. */
  cell: [number, number];
  kind: 'object' | 'road';
}

/** What the topo map's cursor is over. */
export interface TopoCursor {
  /** World metres east. */
  x: number;
  /** World metres north. */
  y: number;
  /** Terrain elevation under the cursor, metres. */
  elevation: number;
}

/**
 * The Path screen's armed map tool. Separate from `placement`:
 * the path tools edit `document.path.nodes`, not a camera/water/object
 * placement, and the renderer keeps them in the same "active map tool" slot
 * only because it has one.
 */
export type PathTool = 'none' | 'add' | 'move' | 'remove';

/**
 * The Manipulation screen's sculpting tools (T10): the renderer arms Raise /
 * Lower / Smudge as a *mode on the topo map*, so the mode lives
 * here next to the other map tools rather than in the screen. Arming one
 * disarms the click modes below and the path tools; the map gives it the click
 * while it is armed.
 */
export type TerrainBrush = 'none' | 'raise' | 'lower' | 'smudge';

/** An RGB triple, kept local so this module is free of the screens layer. */
export type UiRgb = [number, number, number];

/**
 * What a left-drag on the 3D preview does when no placement mode is armed
 * (U4): `orbit` circles the target, `fly` leaves the left button idle (WASD and
 * right-drag look still work) and `sun` drags the sun. Transient UI state.
 */
export type ViewportTool = 'orbit' | 'fly' | 'sun';

export interface UiState {
  viewportTool: ViewportTool;
  setViewportTool: (tool: ViewportTool) => void;
  placement: PlacementMode;
  /** Arm/disarm a placement mode (arming one disarms the other). */
  togglePlacement: (mode: Exclude<PlacementMode, 'none'>) => void;
  setPlacement: (mode: PlacementMode) => void;
  /**
   * The map marker the Move tool selected (the marker a drag moves), or
   * null. Cleared whenever a mode other than `'move'` is armed. Transient:
   * not saved, not undoable.
   */
  markerSelection: MapMarker | null;
  setMarkerSelection: (marker: MapMarker | null) => void;
  /**
   * The Placement screen's current selection (the Select tool's click), shown
   * on the topo map and removed by Delete. Transient: not saved, not undoable.
   */
  selection: TopoSelection | null;
  setSelection: (selection: TopoSelection | null) => void;
  clearSelection: () => void;
  /** The topo map's cursor readout, or null when the pointer is off the map. */
  topoCursor: TopoCursor | null;
  setTopoCursor: (cursor: TopoCursor | null) => void;
  /** The armed path tool on the topo map (`'none'` = the map pans). */
  pathTool: PathTool;
  setPathTool: (tool: PathTool) => void;
  /**
   * The armed sculpting brush (the Manipulation screen's Raise / Lower /
   * Smudge). Only one map mode is armed at a time: arming a brush clears
   * `placement` and `pathTool`, and arming either of those clears the brush.
   */
  brush: TerrainBrush;
  setBrush: (brush: TerrainBrush) => void;
  /**
   * The path node the Path screen has selected, or null. It is the node the
   * map rings and the numeric fields edit; a removal re-clamps it.
   */
  selectedPathNode: number | null;
  setSelectedPathNode: (index: number | null) => void;
  /** The scrubbed animation frame (`0` = the first expanded point), or none. */
  pathFrame: number | null;
  setPathFrame: (frame: number | null) => void;
  /** The keyframe timeline is open: animatable fields show their key button (U8). */
  trackEditorOpen: boolean;
  setTrackEditorOpen: (open: boolean) => void;
  /**
   * A screen's link to another tab (the Animation screen's "add nodes on the
   * Path screen"). The shell switches to it and clears the request; a string
   * rather than `ScreenId` keeps this module free of the screens layer.
   */
  requestedScreen: string | null;
  requestScreen: (screen: string | null) => void;

  /**
   * The sky-haze slot colour the Sky screen's Stars and moon switch saved when
   * it turned the flag on (features/sky.md, parameters.md §Sun and moon). The
   * original keeps it in a global that is not a `.V4S` field, so it lives here:
   * transient session state that survives a screen switch but not a reload.
   * `null` means nothing is remembered (e.g. a reload with stars already on);
   * the switch then leaves the stored colour alone instead of restoring a
   * fabricated one.
   */
  starsMoonSkyHaze: UiRgb | null;
  setStarsMoonSkyHaze: (rgb: UiRgb | null) => void;

  /**
   * The seed the Sky screen's cloud generator will use next, or null until the
   * user changes it (`CLOUD_GENERATE_SEED` is the renderer's seed). Transient
   * like the saved sky-haze colour: the generated bitmap is stored in the
   * document, but the seed is only an input to Generate, not a `.V4S` field.
   */
  cloudSeed: number | null;
  setCloudSeed: (seed: number) => void;

  /**
   * Answer the renderer's "Embed textures or only their names?" save question:
   * write the texture pixels into a `.V4S` instead of names only. Transient —
   * the document keeps its pixels in the blob store either way.
   */
  embedTextures: boolean;
  setEmbedTextures: (embed: boolean) => void;
  /** Preview viewport FPS, shown in the status bar; null when not rendering. */
  fps: number | null;
  setFps: (fps: number | null) => void;
  /** True while the viewport is drawing at the reduced (dynamic) resolution. */
  reducedResolution: boolean;
  setReducedResolution: (reduced: boolean) => void;
}

export const useUiStore = create<UiState>()((set, get) => ({
  viewportTool: 'orbit',
  setViewportTool: (tool) => set({ viewportTool: tool }),
  placement: 'none',
  togglePlacement: (mode) => {
    const placement = get().placement === mode ? 'none' : mode;
    set({
      placement,
      brush: 'none',
      // Only the Move tool keeps a selected marker; arming anything else
      // (or disarming) drops it.
      ...(placement === 'move' ? {} : { markerSelection: null }),
    });
  },
  setPlacement: (mode) =>
    set({
      placement: mode,
      ...(mode === 'none' ? {} : { brush: 'none' }),
      ...(mode === 'move' ? {} : { markerSelection: null }),
    }),
  markerSelection: null,
  setMarkerSelection: (markerSelection) => set({ markerSelection }),
  selection: null,
  setSelection: (selection) => set({ selection }),
  clearSelection: () => set({ selection: null }),
  topoCursor: null,
  setTopoCursor: (cursor) => set({ topoCursor: cursor }),
  pathTool: 'none',
  setPathTool: (pathTool) =>
    set({
      pathTool,
      ...(pathTool === 'none' ? {} : { brush: 'none', markerSelection: null }),
    }),
  brush: 'none',
  setBrush: (brush) =>
    set(
      brush === 'none'
        ? { brush }
        : // A brush owns the map click: no placement or path tool stays armed.
          { brush, placement: 'none', pathTool: 'none', markerSelection: null },
    ),
  selectedPathNode: null,
  setSelectedPathNode: (selectedPathNode) => set({ selectedPathNode }),
  pathFrame: null,
  setPathFrame: (pathFrame) => set({ pathFrame }),
  trackEditorOpen: false,
  setTrackEditorOpen: (trackEditorOpen) => set({ trackEditorOpen }),
  requestedScreen: null,
  requestScreen: (requestedScreen) => set({ requestedScreen }),
  starsMoonSkyHaze: null,
  setStarsMoonSkyHaze: (starsMoonSkyHaze) => set({ starsMoonSkyHaze }),
  cloudSeed: null,
  setCloudSeed: (cloudSeed) => set({ cloudSeed: Math.trunc(cloudSeed) >>> 0 }),
  embedTextures: false,
  setEmbedTextures: (embedTextures) => set({ embedTextures }),
  fps: null,
  setFps: (fps) => set({ fps }),
  reducedResolution: false,
  setReducedResolution: (reduced) => set({ reducedResolution: reduced }),
}));
