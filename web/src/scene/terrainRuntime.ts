/**
 * The derived terrain grid: the one place that turns `document.terrain`
 * (source + edit log) into the int16 grid the renderer, the topo map and the
 * tools read.
 *
 * Ownership (port-plan §4): the *document* owns the source and the log, so a landscape
 * survives save/load and undo across screens; this module owns only what is
 * derived — the grid, its hash, the replay cache and the transient
 * generating/editing status. Nothing here is stored.
 *
 * Two sources, one path:
 *  - `generated` → the fractal generator, then the log;
 *  - `imported`  → the elevation blob from the blob store, then the log.
 *
 * A fresh document has a generated source but no grid: the grid appears when
 * the user presses Generate (or opens a file), which is why the runtime keeps
 * an `armed` flag instead of deriving on every store change.
 */
import { useSyncExternalStore } from 'react';

import { getFeatureSettings, subscribeFeatureSettings } from '@/app/featureSettings';
import { sceneBlobStore } from '@/io/blobStore';
import { runsOnGenerationLane } from '@/kernel/editLanes';
import { getKernelClient } from '@/kernel/singleton';
import type { ElevationFormat } from '@/kernel/worker';
import { resolveFeatures, type FeatureFlags } from '@/render/features';

import type { DepositionMap } from './deposition';
import type { GeneratedSource, SceneDocument, TerrainEdit, TerrainSource } from './document';
import { generatedSourceFromSettings } from './document';
import { bakeVerticalScale } from './v4s';
import { finiteVerticalScale, rawSeaLevel, settingVerticalScale } from './verticalScale';
import { storedAutoTreeCodes } from './treeLayer';
import {
  selectCanRedoTerrain,
  selectCanUndoTerrain,
  useSceneStore,
  type SceneStoreState,
} from './store';
import {
  activeEdits,
  activeIndexOf,
  bufferSize,
  editLabel,
  effectiveGridSpacing,
  FEATURE_SIZES,
  gridRange,
  gridSpacing,
  hashGrid,
  importedGrid,
  replayTerrain,
  scriptSeed,
  TerrainReplayCache,
  editUsesSeed,
  terrainStateHash,
  withReplaySlot,
  type FeatureSize,
  type RefineEdit,
  type ThermalErosionEdit,
  type HydraulicErosionEdit,
  type StretchParams,
  type TerrainEntry,
  type TerrainGrid,
  type TerrainKernel,
  type ValleyParams,
} from './terrain';
import { setWaterDepth, waterDepthBytes } from './waterDepth';
import {
  HEADLESS_WATER_PROMPTER,
  makeLakeAt,
  makeRiverAt,
  waterToolPrompter,
  type WaterToolPrompter,
} from './waterTools';

export type TerrainStatus = 'idle' | 'generating' | 'editing' | 'error';

export interface TerrainRuntimeState {
  /** The derived grid, or null before Generate / before a file is opened. */
  grid: TerrainGrid | null;
  /** The applied source (mirrors `document.terrain.source`). */
  source: TerrainSource;
  /**
   * The stored edit log (mirrors `document.terrain.edits`), layer metadata and
   * disabled entries included. Replays read it through `activeEdits`.
   */
  edits: readonly TerrainEntry[];
  /**
   * The layer stack's "Solo up to here" preview: the number of stored entries
   * the displayed grid replays (the entries above are left out), or null. A
   * transient view like `stretchPreview`: never written to the document.
   */
  solo: number | null;
  /**
   * The generation parameters the Creation fields edit. They only reach the
   * document when Generate is pressed, so typing a seed does not regenerate.
   */
  draft: GeneratedSource;
  status: TerrainStatus;
  /** 0..1 while generating or running a long edit, once it reports. */
  progress: number | null;
  /**
   * True while the running derive can be stopped with
   * {@link cancelTerrainGeneration}: a generation, or a replay that includes a
   * long-running edit (`kernel/editLanes.ts`, e.g. Refine).
   */
  cancellable: boolean;
  error: string | null;
  message: string;
  /** sha256 of the exported grid (the R6 golden hash). */
  hash: string | null;
  /**
   * The derive key of `grid`: its `terrainStateHash` plus the raw sea level
   * and the imported colour map. Derived data keyed on the grid (the terrain
   * analysis, `scene/terrainAnalysis.ts`) starts from it. Null with no grid.
   */
  stateKey: string | null;
  /** The user's base spacing in metres, x (`settings.grid_spacing[0]`). */
  baseSpacing: number;
  /** The user's base spacing in metres, y (`settings.grid_spacing[1]`). */
  baseSpacingY: number;
  /**
   * Cell spacing after the log, x: Enlarge halves it, Shrink doubles it. The
   * same value as `baseSpacing` times the log's factor (terrain.md rule 8).
   */
  spacing: number;
  /** The derived spacing of both axes: the world-space consumers read these. */
  spacingX: number;
  spacingY: number;
  /** The valley-model parameters Stretch reads (a render-time parameter). */
  valley: ValleyParams;
  /**
   * The armed Stretch preview (its feature size), or null. A preview is a
   * *derived* state: `grid` above is the stretched grid while it is armed, but
   * the document's edit log does not contain the stretch until Apply
   * (`previewStretch`/`applyStretchPreview`, terrain.md rule 8).
   */
  stretchPreview: FeatureSize | null;
  /**
   * The document's persistent Enhanced Stretch parameter, or null. Mirrors
   * `document.terrain.stretch` and is applied by `derive` (never appended to
   * the edit log) when the `nonDestructiveStretch` feature is on.
   */
  stretch: StretchParams | null;
  /** True when `derive` is currently warping the grid with `stretch`. */
  stretchApplied: boolean;
  /** Elevation range of the derived grid. */
  minElevation: number;
  maxElevation: number;
  /**
   * The sea-level edit's water/beach slots (docs/architecture.md rule 6), or
   * null when the scene has no sea level. The colour map overlays them; the
   * grid above is already shifted, so nothing else reads them.
   */
  waterSlots: Uint8Array | null;
  /**
   * The imported landscape's whole stored colour map (one slot per buffer
   * sample), while it still describes the derived grid: no terrain edit and
   * no sea level. The renderer renders a loaded scene with the map it stored
   * and recomputes only once a colouring parameter changes (`colorMaps.ts`
   * decides that), so the land slots are the file's, not a fresh precompute.
   */
  storedColorMap: Uint8Array | null;
  /**
   * The auto-tree codes the imported colour map's **high** bytes carry
   * (`0x22..=0x25`), one per placement cell (`(h+1) * (w+1)`), while the stored
   * map is in use. The renderer draws these verbatim and never re-plants a
   * loaded scene's trees until an edit invalidates the map (`colours_at`,
   * open-questions-static §3, TR12). A Vista-format file's loader zeroes every
   * high byte, so this is all zero for one and no auto trees
   * appear. Null when the stored map is not in use (`colorMaps.ts` also gates
   * on the colouring settings).
   */
  storedTreeCodes: Uint8Array | null;
  /**
   * The hydraulic erosion's deposition map that describes `grid`
   * (`scene/deposition.ts`): derived, cached by state key next to the replay
   * cache's grids, never stored in the document. Null when the log has no
   * hydraulic edit, a later edit resized the grid, or the map is no longer
   * cached. Same layout as `grid.data`, aligned with the raw and the sunk grid
   * alike (the sea level shifts heights, not samples).
   */
  deposition: DepositionMap | null;
  /** Store history, so the tools' Undo/Redo buttons know when they are live. */
  canUndo: boolean;
  canRedo: boolean;
}

/**
 * The valley globals as the document holds them (they are one set, shared by
 * Stretch and the colour map; /`b4`/`b0`) plus the derived cell size.
 */
function valleyFrom(document: SceneDocument, cellX: number, cellY: number): ValleyParams {
  const settings = document.settings;
  return {
    effect: settings.valley_effect !== 0,
    width: Math.trunc(settings.valley_width),
    strength: Math.trunc(settings.valley_strength),
    cellX,
    cellY,
  };
}

function initialState(document: SceneDocument): TerrainRuntimeState {
  const [baseSpacing, baseSpacingY] = gridSpacing(document.settings);
  const [spacingX, spacingY] = effectiveGridSpacing(document);
  return {
    grid: null,
    source: document.terrain.source,
    edits: document.terrain.edits,
    draft: draftFrom(document),
    status: 'idle',
    progress: null,
    cancellable: false,
    error: null,
    message: 'No landscape yet — press Randomize and generate.',
    hash: null,
    stateKey: null,
    baseSpacing,
    baseSpacingY,
    spacing: spacingX,
    spacingX,
    spacingY,
    valley: valleyFrom(document, spacingX, spacingY),
    stretchPreview: null,
    solo: null,
    stretch: document.terrain.stretch ?? null,
    stretchApplied: false,
    minElevation: 0,
    maxElevation: 0,
    waterSlots: null,
    storedColorMap: null,
    storedTreeCodes: null,
    deposition: null,
    canUndo: false,
    canRedo: false,
  };
}

/** The Creation fields start from the document's applied source. */
function draftFrom(document: SceneDocument): GeneratedSource {
  const source = document.terrain.source;
  return source.kind === 'generated'
    ? { ...source }
    : generatedSourceFromSettings(document.settings);
}

let state: TerrainRuntimeState = initialState(useSceneStore.getState().document);
let kernel: TerrainKernel | null = null;
let cache = new TerrainReplayCache();
let nextToken = 1;
let activeToken: number | null = null;
/**
 * The store revision a just-appended long-running edit produced. If the derive
 * that applies it is cancelled while the document is still at that revision,
 * the edit is retracted, so a cancel leaves the document as it was.
 */
let pendingLongEdit: number | null = null;
/** True once the current document's grid should be derived. */
let armed = false;
/** Bumped by `resetTerrainRuntime` so in-flight work cannot resurrect a state. */
let epoch = 0;
/** Bumped per derive so a slow replay cannot overwrite a newer one. */
let deriveSeq = 0;
/** The state key of the grid in `state.grid` (skip redundant replays). */
let gridKey: string | null = null;
/**
 * The replayed grid *before* the sea level (the raw grid the log produces,
 * with the water tools' carves sealed to the sunk frame), with its terrain key:
 * the sea-level actions derive the sunk grid for a new level from it without
 * replaying the log.
 */
let rawGrid: { key: string; grid: TerrainGrid } | null = null;
/**
 * The imported colour map by blob id: every slot (the low bytes), its
 * water/beach slots (null when it has none), and the section's raw words (the
 * high bytes carry the object/tree codes), or all null when the blob is
 * missing.
 */
let importedColormap: {
  blobId: string;
  raw: Uint8Array | null;
  slots: Uint8Array | null;
  water: Uint8Array | null;
} | null = null;
/** The document the runtime last saw, to notice a whole-document load. */
let lastDocument: SceneDocument = useSceneStore.getState().document;
let lastLoads = useSceneStore.getState().loads;
let lastSeed = useSceneStore.getState().document.settings.random_seed;
/** The sea level the current grid was derived with (it shifts the grid). */
let lastSea = useSceneStore.getState().document.settings.sea_level;
/** The raw sink that level produced (W10: it depends on the vertical scale). */
let lastRawSea = rawSeaLevel(lastSea, settingVerticalScale(useSceneStore.getState().document));
/** The derivation currently running, so callers can await it. */
let inFlight: Promise<void> | null = null;
/**
 * The armed Stretch preview's feature size, or null. `derive` appends a
 * `stretch` edit with it to the *replayed* log (never to the document), so the
 * displayed grid — and everything derived from it — is exactly the grid Apply
 * will produce (terrain.md rule 8). It lives outside the store: a preview must
 * not dirty the document, the undo history or a saved scene.
 */
let stretchPreview: FeatureSize | null = null;
/** The solo prefix length (`TerrainRuntimeState.solo`); transient like the preview. */
let soloPrefix: number | null = null;
/**
 * The Enhanced feature flags a test (or the UI's settings) resolves, or null
 * to read the live File ▸ Settings switch. `setTerrainFeatureOverride` is the
 * seam tests use with `resolveFeatures(true, { nonDestructiveStretch: true })`
 * before the feature's default flips on.
 */
let featureOverride: FeatureFlags | null = null;
const featureOverrideListeners = new Set<() => void>();

const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function setState(patch: Partial<TerrainRuntimeState>): void {
  state = { ...state, ...patch };
  emit();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function getKernel(): TerrainKernel {
  kernel ??= getKernelClient();
  return kernel;
}

/** The kernel the runtime uses (the water tools share it, and its test seam). */
export function getTerrainKernel(): TerrainKernel {
  return getKernel();
}

/** Test seam: swap the kernel (the app uses the worker client). */
export function setTerrainKernel(next: TerrainKernel | null): void {
  kernel = next;
}

/**
 * The Enhanced feature flags the terrain derivation reads. A test override
 * wins over the live switch; otherwise this is the File ▸ Settings state.
 */
function terrainFeatures(): FeatureFlags {
  return featureOverride ?? resolveFeatures(getFeatureSettings().enhanced);
}

/** True when Enhanced's non-destructive Stretch is active. */
export function isNonDestructiveStretchEnabled(): boolean {
  return terrainFeatures().nonDestructiveStretch;
}

/**
 * Test seam (and a preview of the feature before its default flips): force the
 * resolved flags, or pass null to follow File ▸ Settings again. A change
 * re-derives the open landscape so the mode switch is live.
 */
export function setTerrainFeatureOverride(next: FeatureFlags | null): void {
  featureOverride = next;
  dropPreviewIfNonDestructive();
  for (const listener of featureOverrideListeners) listener();
  if (armed && state.grid) scheduleDerive();
}

/**
 * The Classic Stretch preview has no Apply/Cancel in the non-destructive UI, so
 * it must not outlive the switch to that mode.
 */
function dropPreviewIfNonDestructive(): void {
  if (stretchPreview === null || !terrainFeatures().nonDestructiveStretch) return;
  stretchPreview = null;
  setState({ stretchPreview: null });
}

function subscribeTerrainFeatureOverride(listener: () => void): () => void {
  featureOverrideListeners.add(listener);
  return () => {
    featureOverrideListeners.delete(listener);
  };
}

function getTerrainFeatureOverride(): FeatureFlags | null {
  return featureOverride;
}

/** React binding for the Stretch control: the active non-destructive mode. */
export function useNonDestructiveStretch(): boolean {
  const settings = useSyncExternalStore(
    subscribeFeatureSettings,
    getFeatureSettings,
    getFeatureSettings,
  );
  const override = useSyncExternalStore(
    subscribeTerrainFeatureOverride,
    getTerrainFeatureOverride,
    getTerrainFeatureOverride,
  );
  return (override ?? resolveFeatures(settings.enhanced)).nonDestructiveStretch;
}

// The switch is a preference, not document state: re-derive an open landscape
// when it (or the feature's resolved flag) changes.
subscribeFeatureSettings(() => {
  dropPreviewIfNonDestructive();
  if (armed && state.grid) scheduleDerive();
});

export function getTerrainRuntime(): TerrainRuntimeState {
  return state;
}

export function subscribeTerrainRuntime(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** React binding: re-renders when the derived terrain changes. */
export function useTerrainRuntime(): TerrainRuntimeState {
  return useSyncExternalStore(subscribeTerrainRuntime, getTerrainRuntime, getTerrainRuntime);
}

// --- store wiring ----------------------------------------------------------

function storeState(): SceneStoreState {
  return useSceneStore.getState();
}

/** Pull the document's terrain into the runtime and derive when needed. */
function syncFromStore(): void {
  const current = storeState();
  const document = current.document;
  // Only `replaceDocument` (a file load or a new document) counts as a load:
  // every Immer edit makes a new document object, so identity is no signal.
  const loaded = current.loads !== lastLoads;
  lastLoads = current.loads;
  lastDocument = document;
  if (loaded) {
    // A file load or a "new document": the grid is wanted immediately, and a
    // preview of the previous landscape must not follow it.
    armed = true;
    stretchPreview = null;
    soloPrefix = null;
    setState({ stretchPreview: null, solo: null });
  }
  const [baseSpacing, baseSpacingY] = gridSpacing(document.settings);
  const terrain = document.terrain;
  const canUndo = selectCanUndoTerrain(current);
  const canRedo = selectCanRedoTerrain(current);
  const sourceChanged = terrain.source !== state.source;
  // The sea level is part of the derived grid, so a new value re-derives
  // — from the replay cache, not from the generator. The level is world
  // metres (W10); the raw sink it produces is `round(sea / vertical_scale)`, so
  // a scale change at a non-zero sea re-derives too (and one that lands on the
  // same raw sink does not).
  const sea = document.settings.sea_level;
  const rawSea = rawSeaLevel(sea, settingVerticalScale(document));
  const seaChanged = sea !== lastSea || rawSea !== lastRawSea;
  lastSea = sea;
  lastRawSea = rawSea;
  // Fractalize/Erode read the scene seed, so a new seed is a new grid for them;
  // so does the sea level's shore jitter (the water1/water2 slots) — but only
  // when the pass actually runs (raw sink non-zero, W10).
  const seedChanged =
    document.settings.random_seed !== lastSeed &&
    (activeEdits(terrain.edits).some(editUsesSeed) || rawSea !== 0);
  lastSeed = document.settings.random_seed;
  // Any change to the log (toggle, reorder, rename, new edit, undo) ends a solo
  // preview: it described a prefix of the previous log.
  if (soloPrefix !== null && terrain.edits !== state.edits) {
    soloPrefix = null;
    setState({ solo: null });
  }
  const sameTerrain = !sourceChanged && !seedChanged && terrain.edits === state.edits;
  // The Enhanced Stretch parameter is derived state too: setting, changing or
  // clearing it re-derives (the log itself does not move).
  const stretch = terrain.stretch ?? null;
  const stretchChanged =
    (stretch?.divisor ?? null) !== (state.stretch?.divisor ?? null) ||
    (stretch?.afterEdit ?? null) !== (state.stretch?.afterEdit ?? null) ||
    (stretch === null) !== (state.stretch === null);
  // The valley globals are scene settings (shared with the colour pass), so the
  // Stretch parameters follow the document; a change re-derives while a
  // preview is armed, which is what makes the preview live.
  const valley = valleyFrom(document, state.spacingX, state.spacingY);
  const valleyChanged =
    valley.effect !== state.valley.effect ||
    valley.width !== state.valley.width ||
    valley.strength !== state.valley.strength;
  if (
    !loaded &&
    sameTerrain &&
    !seaChanged &&
    !valleyChanged &&
    !stretchChanged &&
    baseSpacing === state.baseSpacing &&
    baseSpacingY === state.baseSpacingY &&
    canUndo === state.canUndo &&
    canRedo === state.canRedo
  ) {
    // A change that does not touch the terrain (a camera field, a colour):
    // nothing to re-render here.
    return;
  }
  const [spacingX, spacingY] = effectiveGridSpacing(document);
  const patch: Partial<TerrainRuntimeState> = {
    source: terrain.source,
    edits: terrain.edits,
    stretch,
    baseSpacing,
    baseSpacingY,
    spacing: spacingX,
    spacingX,
    spacingY,
    // The valley model's world terms: a Stretch edit bakes these, so it takes
    // the current grid's cell size like every other world-space consumer.
    valley: { ...valley, cellX: spacingX, cellY: spacingY },
    canUndo,
    canRedo,
  };
  // Only a new *applied* source resets the Creation fields; a change elsewhere
  // must not discard parameters the user is typing.
  if (sourceChanged && terrain.source.kind === 'generated') patch.draft = { ...terrain.source };
  setState(patch);
  // A fresh document stays un-armed until Generate or a load, whatever field
  // changes — the sea level included (no surprise generation).
  if (armed) scheduleDerive();
}

/** Start a derivation and remember it for `whenTerrainSettled`. */
function scheduleDerive(): void {
  const run = derive().catch((error: unknown) => {
    // `derive` reports its own kernel failures; this catches anything thrown
    // before that (the state hash), which would otherwise leave an empty
    // viewport with no explanation.
    if (inFlight !== run) return;
    console.error('VistaScape terrain: derivation failed', error);
    setState({
      status: 'error',
      progress: null,
      cancellable: false,
      error: errorMessage(error),
      message: `Terrain failed: ${errorMessage(error)}`,
    });
  });
  inFlight = run;
  void run.finally(() => {
    if (inFlight === run) inFlight = null;
  });
}

/**
 * Resolve when the grid matches the document again. The parity harness and the
 * tests use it instead of polling; it is a no-op when nothing is running.
 */
export function whenTerrainSettled(): Promise<void> {
  return inFlight ?? Promise.resolve();
}

// --- derivation ------------------------------------------------------------

function baseLoader(source: TerrainSource) {
  if (source.kind === 'generated') {
    return (options: { onProgress?: (fraction: number) => void; token?: number }) =>
      getKernel().generate(source, options);
  }
  return async (): Promise<TerrainGrid> => {
    const bytes = await sceneBlobStore().get(source.blobId);
    if (!bytes) throw new Error(`the elevation blob ${source.blobId.slice(0, 8)} is missing`);
    return importedGrid(source, bytes);
  };
}

/** Recompute the grid for the document's current terrain state. */
async function derive(): Promise<void> {
  const startedAt = epoch;
  const seq = ++deriveSeq;
  const document = lastDocument;
  const terrain = document.terrain;
  const sea = document.settings.sea_level;
  const scale = settingVerticalScale(document);
  const seed = document.settings.random_seed;
  // The persistent Enhanced Stretch is one extra edit at the end of the
  // *replayed* log (never the document's), exactly like a preview: the derived
  // grid, its hash and every map are the warped landscape while the edit log
  // and Undo stay untouched. It sits at the log position the stretch was set
  // at (`StretchParams.afterEdit`), so later edits are not warped again. A
  // stored field is applied in Classic too (the document decides the terrain,
  // not the viewer's setting); Classic simply cannot add a destructive Stretch
  // on top of it.
  const persistentEdit = persistentStretchEditFor(document);
  // The edits that count: the active ones (disabled layers are skipped), cut to
  // the solo prefix while one is shown.
  const docEdits = soloEditsFor(document, soloPrefix);
  const derivedEdits = effectiveEdits(document, persistentEdit, soloPrefix);
  // The armed Stretch preview is one extra edit at the end of the *replayed*
  // log (never the document's): appending it there is exactly what Apply does
  // (`stretchEditFor` is the one builder for both), so the preview grid and the
  // applied grid are the same state — one key, one cache entry (terrain.md
  // rule 8). A preview cannot be armed while a persistent stretch is set.
  const previewEdit = stretchPreview === null ? null : stretchEditFor(stretchPreview);
  const stretchEdit = previewEdit ?? persistentEdit;
  const logEdits = previewEdit ? [...derivedEdits, previewEdit] : derivedEdits;
  // The sea level is part of the derived grid (the renderer bakes it in), so
  // it belongs in the key: changing it re-derives from the replay cache, which
  // is a no-op for the base grid, not a regeneration. Its shore jitter reads
  // the seed, and the imported colour map seeds the water overlay. The raw
  // sink (`round(sea / scale)`, W10) is what the kernel's pass actually reads,
  // so it is the part of the level the grid depends on. A raw sink of 0 has not
  // touched the grid at all — the pass is skipped — so the key is the no-sea
  // one (and a seed change does not re-derive for the shore jitter either).
  const rawSea = rawSeaLevel(sea, scale);
  const rawKey = await terrainStateHash(terrain.source, logEdits, seed);
  // The imported colour map's water slots still seed the overlay (a Stretch
  // does not clear them, exactly like the destructive edit), but the map's
  // land colours no longer describe a warped grid (see `storedColorMap`).
  const colormapBlobId = importedColormapBlob(document);
  const key = `${rawKey}|sea:${rawSea}${rawSea !== 0 ? `|seed:${seed}` : ''}|cm:${colormapBlobId ?? ''}`;
  if (seq !== deriveSeq) return;
  if (key === gridKey && state.grid) {
    // Back to the grid already shown (an undo while a derive was running):
    // that newer derive is superseded, so clear its busy status here.
    if (state.status === 'generating' || state.status === 'editing') {
      activeToken = null;
      setState({
        status: 'idle',
        progress: null,
        cancellable: false,
        message: 'Terrain unchanged',
      });
    }
    const applied = persistentEdit !== null && previewEdit === null;
    if (state.stretchApplied !== applied) setState({ stretchApplied: applied });
    return;
  }

  // "Generating" is the fractal generator with no edits; everything else is
  // loading a blob or replaying a log. A Stretch (preview or persistent) is a
  // replay, never a generation (the landscape it stretches already exists).
  const generating = !stretchEdit && terrain.source.kind === 'generated' && docEdits.length === 0;
  // A replay that includes a long-running edit (Refine, …) runs it on the
  // generation lane under this token, so it can be cancelled like Generate. A
  // cached state makes the replay quick anyway; the token then goes unused.
  const longEdit = logEdits.some(runsOnGenerationLane);
  const token = nextToken;
  nextToken += 1;
  activeToken = generating || longEdit ? token : null;
  setState({
    status: generating ? 'generating' : 'editing',
    progress: generating ? 0 : null,
    cancellable: generating || longEdit,
    error: null,
    message: generating ? `Generating ${describeSource(terrain.source)}…` : 'Building the grid…',
  });

  try {
    // The water tools' carves were made on the sunk grid, so they are replayed
    // *after* the sea (`applySeaLevel`), not in the raw frame: a lake below the
    // sea surface would otherwise be clamped back to the level, and the sea
    // would re-classify the sea cells a tool's bank pass raised.
    const sealed = postSeaCarveIndexes(derivedEdits);
    const replayEdits =
      sealed.size === 0 ? derivedEdits : derivedEdits.filter((_, index) => !sealed.has(index));
    // A preview's stretch is the last entry: Apply appends it after the
    // (possibly filtered) log, so the preview replays the very same list.
    const result = await replayTerrain(
      terrain.source,
      previewEdit ? [...replayEdits, previewEdit] : replayEdits,
      {
        kernel: getKernel(),
        cache,
        loadBase: baseLoader(terrain.source),
        seed: document.settings.random_seed,
      },
      {
        token,
        onProgress: (fraction) => {
          if (startedAt === epoch && activeToken === token) setState({ progress: fraction });
        },
      },
    );
    if (startedAt !== epoch || seq !== deriveSeq) return;
    rawGrid = { key: rawKey, grid: result.grid };
    const derived = await applySeaLevel(
      result.grid,
      sea,
      seed,
      derivedEdits,
      colormapBlobId,
      scale,
    );
    // The raw grid is published from here on (`rawGrid`, the replay cache and,
    // when the sea level is a no-op, `state.grid`): the kernel must clone it
    // rather than move it, or a renderer could read a detached grid. The sea
    // level pass above ran *before* this, while the grid was still the replay
    // chain's private result, so its one call moved the grid instead of cloning
    // it (KernelClient's private-grid contract).
    getKernel().shareGrid?.(result.grid);
    if (startedAt !== epoch || seq !== deriveSeq) return;
    // A preview or persistent Stretch is an edit of the landscape, so the
    // imported file's colour map no longer describes it: derive the colours
    // like any edited landscape. A sea level only invalidates it when the
    // kernel pass actually ran (raw sink non-zero, W10): a sub-raw sea leaves
    // the imported grid untouched.
    const storedColorMap =
      colormapBlobId && docEdits.length === 0 && rawSea === 0 && !stretchEdit
        ? await importedColorSlots(colormapBlobId, derived.grid)
        : null;
    // The file's stored auto trees travel with the colour map: the renderer
    // draws its high bytes verbatim and only re-plants once an edit invalidates
    // the map (open-questions-static §3, TR12). A Vista-format map has every
    // high byte zeroed by its loader, so this is all zero.
    const storedTreeCodes =
      storedColorMap && colormapBlobId
        ? await importedTreeCodes(
            colormapBlobId,
            derived.grid,
            document.importV4s?.variant === 'vista',
          )
        : null;
    if (startedAt !== epoch || seq !== deriveSeq) return;
    const hash = await hashGrid(derived.grid);
    if (startedAt !== epoch || seq !== deriveSeq) return;
    const range = gridRange(derived.grid);
    gridKey = key;
    // The pending long edit (if any) has landed: a later cancel must not take it out.
    pendingLongEdit = null;
    setState({
      grid: derived.grid,
      waterSlots: derived.slots,
      storedColorMap,
      storedTreeCodes,
      deposition: result.deposition,
      hash,
      stateKey: key,
      status: 'idle',
      progress: null,
      cancellable: false,
      stretchApplied: persistentEdit !== null && previewEdit === null,
      minElevation: range.min,
      maxElevation: range.max,
      message: generating
        ? `Generated ${describeSource(terrain.source)}`
        : previewEdit
          ? `Stretch preview (feature size ${previewEdit.divisor}) — Apply to keep it, Cancel to discard`
          : persistentEdit
            ? `Non-destructive stretch (feature size ${persistentEdit.divisor})`
            : result.applied === 0
              ? `Restored ${docEdits.length} edit${docEdits.length === 1 ? '' : 's'} from cache`
              : `Replayed ${result.applied} edit${result.applied === 1 ? '' : 's'}`,
    });
  } catch (error) {
    if (startedAt !== epoch || seq !== deriveSeq) return;
    const cancelled = errorMessage(error) === 'cancelled';
    // A cancelled long edit the user just made is taken back out of the
    // document: the grid on screen is still the state before it, so its key
    // stays valid and the re-derive the retraction triggers is a no-op.
    const retract =
      cancelled && pendingLongEdit !== null && storeState().revision === pendingLongEdit;
    pendingLongEdit = null;
    if (!retract) gridKey = null;
    if (cancelled) {
      // A user cancel is not a failure. Return to idle so the tools accept
      // edits, undo and the Stretch preview again (they refuse while busy) and
      // keep the previous grid on screen. `error` clears so no error notice
      // lingers; the message still says the generation did not complete.
      setState({
        status: 'idle',
        progress: null,
        cancellable: false,
        error: null,
        message: retract
          ? 'Edit cancelled — the landscape is unchanged.'
          : generating
            ? 'Generation cancelled — press Randomize and generate to try again.'
            : 'Cancelled — the landscape shows the last completed state.',
      });
      if (retract) storeState().retract();
      return;
    }
    setState({
      status: 'error',
      progress: null,
      cancellable: false,
      error: errorMessage(error),
      message: `Terrain failed: ${errorMessage(error)}`,
    });
  } finally {
    if (activeToken === token) activeToken = null;
  }
}

/**
 * The colour-map blob whose water slots seed the overlay: an imported
 * landscape's own colour map, while it still describes the grid. The renderer
 * keeps the colour map through Smooth, Erode and the brushes and clears it on
 * Enlarge all / Enlarge section / Shrink (auto size) (G3 §1–2), so a resizing
 * edit in the log drops it.
 */
function importedColormapBlob(document: SceneDocument): string | null {
  const blobId = document.importV4s?.colormapBlobId ?? null;
  if (!blobId || document.terrain.source.kind !== 'imported') return null;
  return activeEdits(document.terrain.edits).some(clearsColourMap) ? null : blobId;
}

/** Edits after which the renderer's colour map no longer describes the grid. */
function clearsColourMap(edit: TerrainEdit): boolean {
  return (
    edit.kind === 'enlargeAll' ||
    edit.kind === 'refine' ||
    edit.kind === 'enlargeSection' ||
    (edit.kind === 'shrink' && edit.autoSize)
  );
}

/** The imported colour map's slots, decoded once per blob id. */
async function importedColormapSlots(
  blobId: string,
): Promise<NonNullable<typeof importedColormap>> {
  if (importedColormap?.blobId !== blobId) {
    const bytes = await sceneBlobStore().get(blobId);
    let slots: Uint8Array | null = null;
    let water: Uint8Array | null = null;
    if (bytes) {
      slots = new Uint8Array(bytes.length >> 1);
      water = new Uint8Array(slots.length);
      let any = false;
      for (let index = 0; index < slots.length; index += 1) {
        // Little-endian int16: the low byte is the slot, the high byte the object.
        const slot = bytes[index * 2] ?? 0;
        slots[index] = slot;
        if (slot >= 0x32 && slot <= 0x37) {
          water[index] = slot;
          any = true;
        }
      }
      if (!any) water = null;
    }
    importedColormap = { blobId, raw: bytes, slots, water };
  }
  return importedColormap;
}

/**
 * The water and beach slots (0x32–0x37, docs/architecture.md) of an imported colour map:
 * the oceans a `.V4S` stores with sea level 0 (Half Moon Bay, Alcatraz). Null
 * when the map has none or does not match the grid.
 */
async function importedWaterSlots(blobId: string, grid: TerrainGrid): Promise<Uint8Array | null> {
  const slots = (await importedColormapSlots(blobId)).water;
  return slots && slots.length === grid.data.length ? slots : null;
}

/**
 * Every slot of an imported colour map (the low bytes), or null when the map
 * does not match the grid. See `storedColorMap`.
 */
async function importedColorSlots(blobId: string, grid: TerrainGrid): Promise<Uint8Array | null> {
  const slots = (await importedColormapSlots(blobId)).slots;
  return slots && slots.length === grid.data.length ? slots : null;
}

/**
 * The stored auto-tree codes of an imported colour map's high bytes
 * (`0x22..=0x25`), one per placement cell, or null when the map does not match
 * the grid. A loaded VP4 scene draws them verbatim instead of re-planting
 * (`colorMaps.ts`, open-questions-static §3, TR12).
 *
 * A Vista-format file's loader zeroes every high byte, so that
 * variant gets an all-zero map: its auto trees are not drawn, matching the
 * original. The stored blob itself is left untouched (the export writes the
 * file's bytes back).
 */
async function importedTreeCodes(
  blobId: string,
  grid: TerrainGrid,
  vista: boolean,
): Promise<Uint8Array | null> {
  const raw = (await importedColormapSlots(blobId)).raw;
  const rows = grid.height + 1;
  const cols = grid.width + 1;
  const stride = grid.width + 2;
  if (!raw || raw.length !== stride * (rows + 1) * 2) return null;
  if (vista) return new Uint8Array(rows * cols);
  return storedAutoTreeCodes(raw, stride, rows, cols);
}

/**
 * The sea level applied to a derived grid (, non-destructively).
 *
 * The renderer edits the grid in place; VistaScape keeps the raw grid in the
 * document and derives the sunk one here, so the sea level stays a live
 * parameter. The heights and the water/beach slots come from the same kernel
 * pass, so the colour map cannot disagree with the mesh.
 *
 * The water overlay is layered like the renderer's colour map: the imported
 * file's water first, the sea's slots over it (only cells at or below the sea
 * get one), then the river/lake marks, which the tools wrote last. An
 * "Erase old Rivers/Lakes/Seas?" Yes is an empty `water` edit (a marker,
 * `waterMarks`) that drops the imported water and the older marks.
 *
 * The water tools' carves run **after** the sea (see `postSeaCarveIndexes`):
 * `grid` is the raw replay with them left out, so the sea's flattening and
 * slot pass see the landscape as it was before the tool, and each sealed cell
 * takes its recorded raw height minus the raw level with no clamp. That makes a
 * lake whose floor is below the sea surface and a sea cell a bank pass raised
 * replay exactly, and moving the sea later shifts the lake with the land.
 *
 * `sea` is world metres (W10); `scale` is `settings.vertical_scale`, and the
 * kernel receives `round(sea / scale)` — the sink the raw rows take. A uniform
 * conversion leaves the slot classification unchanged (the kernel compares the
 * level and the heights in one unit), apart from the raw quantisation of the
 * level and its raw beach height `1`.
 */
async function applySeaLevel(
  grid: TerrainGrid,
  sea: number,
  seed: number,
  edits: readonly TerrainEdit[],
  colormapBlobId: string | null = null,
  scale = 1,
): Promise<{ grid: TerrainGrid; slots: Uint8Array | null }> {
  const kernel = getKernel();
  let heights = grid;
  let slots: Uint8Array | null = null;
  let depth: Uint8Array | null = null;
  // The level is world metres (W10): the kernel's  compares it with
  // heights and sizes its depth bands in the same units, so it gets the raw
  // sink the rows take — `round(sea / settings.vertical_scale)`.
  const rawSea = rawSeaLevel(sea, scale);
  const marks = waterMarks(edits, grid.width, grid.height);
  const imported =
    colormapBlobId && !marks.erased ? await importedWaterSlots(colormapBlobId, grid) : null;
  if (imported) slots = imported.slice();
  // A non-zero world level can round to a raw sink of 0 at a large vertical
  // scale (sea 1 at scale 4). The kernel's pass with `sea = 0` is **not** a
  // no-op — it flattens every cell below 0 and rewrites water slots — so skip
  // it: the derived grid stays the raw grid (W10).
  if (rawSea !== 0) {
    const seaLevel = kernel.seaLevel;
    if (!seaLevel) {
      throw new Error('the kernel does not implement the sea-level edit');
    }
    // The pass moves the replay's result (private until `derive` publishes it
    // with `shareGrid`), and that grid is a replay-cache entry too: take the
    // replay slot so a queued replay cannot copy it mid-call.
    const result = await withReplaySlot(() => seaLevel(grid, rawSea, seed >>> 0));
    heights = { width: grid.width, height: grid.height, data: result.heights };
    // The sea's depth for the Enhanced water shading, from the raw heights
    // the pass flattened (`grid.data` is back once the call settles).
    depth = waterDepthBytes(grid.data, rawSea, scale);
    if (slots) {
      for (let index = 0; index < slots.length; index += 1) {
        const slot = result.slots[index] ?? 0;
        if (slot !== 0) slots[index] = slot;
      }
    } else {
      slots = result.slots;
    }
  }
  // The tool carves are sealed to the sunk frame: subtract the raw level, no
  // below-level clamp (`heights` is a fresh buffer unless the sea is 0).
  const sealed = postSeaCarveIndexes(edits);
  if (sealed.size > 0) {
    const data = heights === grid ? grid.data.slice() : heights.data;
    const stride = grid.width + 2;
    for (const index of sealed) {
      const edit = edits[index];
      if (edit?.kind !== 'carve') continue;
      for (let i = 0; i + 2 < edit.cells.length; i += 3) {
        const col = edit.cells[i] as number;
        const row = edit.cells[i + 1] as number;
        const raw = edit.cells[i + 2] as number;
        const at = row * stride + col;
        if (at >= 0 && at < data.length) data[at] = raw - rawSea;
      }
    }
    heights = heights === grid ? { width: grid.width, height: grid.height, data } : heights;
  }
  // The river/lake tools mark their cells explicitly (`kind: 'water'`), so the
  // colour map knows they are water whatever the sea level does.
  if (marks.marks.length > 0) {
    slots ??= new Uint8Array(grid.data.length);
    for (const [index, slot] of marks.marks) {
      if (index >= 0 && index < slots.length) slots[index] = slot;
    }
  }
  setWaterDepth(heights, depth);
  return { grid: heights, slots };
}

/**
 * The `carve` edits of water-tool results, which replay after the sea.
 *
 * `scene/waterTools.ts` records a tool result as a `carve` immediately followed
 * by a non-empty `water` edit. A lone `carve` is `SetAltitude` (raw frame), and
 * an empty `water` edit is the erase marker, so neither qualifies. A resizing
 * edit resamples the grid: a group before the last one stays in the raw replay
 * (its cells refer to the old grid), and only groups after it are sealed.
 */
function postSeaCarveIndexes(edits: readonly TerrainEdit[]): Set<number> {
  let lastResize = -1;
  edits.forEach((edit, index) => {
    if (clearsColourMap(edit)) lastResize = index;
  });
  const out = new Set<number>();
  for (let index = 0; index + 1 < edits.length; index += 1) {
    const carve = edits[index];
    const water = edits[index + 1];
    if (
      index > lastResize &&
      carve?.kind === 'carve' &&
      water?.kind === 'water' &&
      water.cells.length > 0
    ) {
      out.add(index);
    }
  }
  return out;
}

/** True when the derived overlay holds any water or beach cell (old water). */
function hasOldWater(slots: Uint8Array | null): boolean {
  if (!slots) return false;
  for (const slot of slots) if (slot >= 0x32 && slot <= 0x37) return true;
  return false;
}

/**
 * The buffer index and slot of every cell the water tools marked, plus whether
 * an erase marker reset the overlay. A resizing edit clears the colour map in
 * the renderer (G3), so only the marks after the last one count; a mark outside
 * the grid is dropped. An **empty** `water` edit is the "Erase old
 * Rivers/Lakes/Seas?" marker: it resets the earlier marks and the imported
 * water overlay (`scene/waterTools.ts` never emits an empty tool result).
 */
function waterMarks(
  edits: readonly TerrainEdit[],
  width: number,
  height: number,
): { marks: Array<[number, number]>; erased: boolean } {
  const stride = width + 2;
  let out: Array<[number, number]> = [];
  let erased = false;
  for (const edit of edits) {
    if (clearsColourMap(edit)) {
      out = [];
      continue;
    }
    if (edit.kind !== 'water') continue;
    if (edit.cells.length === 0) {
      erased = true;
      out = [];
      continue;
    }
    for (let i = 0, cell = 0; i + 1 < edit.cells.length; i += 2, cell += 1) {
      const col = edit.cells[i] as number;
      const row = edit.cells[i + 1] as number;
      if (col < 0 || row < 0 || col > width || row > height) continue;
      out.push([row * stride + col, edit.slots?.[cell] ?? 0x33]);
    }
  }
  return { marks: out, erased };
}

/**
 *  over the working area: the smallest sample that is neither 0 nor
 * -0x8000 (so the sea floor does not count) and the largest.
 */
export function workingMinMax(grid: TerrainGrid): { min: number; max: number } {
  const stride = grid.width + 2;
  let min = 0x7fff;
  let max = -0x7fff;
  for (let row = 0; row <= grid.height; row += 1) {
    for (let col = 0; col <= grid.width; col += 1) {
      const value = grid.data[row * stride + col] ?? 0;
      if (value < min && value !== 0 && value > -0x8000) min = value;
      if (max < value) max = value;
    }
  }
  if (max < min) min = max;
  return { min, max };
}

/**
 * : the tree and snow lines at 1/3 and 2/3 of the grid's range, in
 * **world metres** (W10).
 *
 * The shader and the CPU colour pass compare the lines against
 * `height · settings.vertical_scale`, and the renderer's  runs after
 * its Scale action has baked the rows, so both endpoints are the baked
 * (`ftol(z · scale)`) world heights. VistaScape's grid is raw, so the endpoints
 * are scaled first; at scale 1 this is the old raw result bit for bit.
 */
export function linesForGrid(grid: TerrainGrid, scale = 1): { treeLine: number; snowLine: number } {
  const { min, max } = workingMinMax(grid);
  const factor = finiteVerticalScale(scale);
  const low = Math.trunc(min * factor);
  const high = Math.trunc(max * factor);
  const span = high - low;
  return {
    treeLine: low + Math.trunc(span / 3),
    snowLine: low + Math.trunc((span * 2) / 3),
  };
}

/** How a sea-level change was asked for (D2 §3.1). */
export interface SeaLevelOptions {
  /**
   * The GUI paths (the Sea level field 0x4ad and Set sea level + a topo click)
   * go through the shared sea-level routine, which also lowers the camera and
   * the target by the sinking. The `SeaLevel` script command (case 0x414)
   * applies the edit directly and leaves them alone.
   */
  shiftCamera: boolean;
  /** Coalesce key for the undo step (typing in the field). */
  coalesce?: string;
  /**
   * The confirmations to use. The GUI paths leave it out (the mounted
   * `WaterToolPrompts` dialog answers, or its defaults when none is up); a
   * script passes `HEADLESS_WATER_PROMPTER` so it never waits for a dialog.
   */
  prompter?: WaterToolPrompter;
  /**
   * Skip the "Erase old Rivers/Lakes/Seas?" question and keep the old water
   * overlay. The `SeaLevel` script command calls  directly (no
   *  colour-map clear), so it sets this; the GUI paths ask.
   */
  preserveOldWater?: boolean;
}

/**
 * Change the sea level the way the renderer applies one (D2 §3.1, G3 §4):
 * the landscape sinks to the new level and, on every path, the tree and snow
 * lines are recomputed from the sunk grid's range ( + );
 * the GUI paths also lower the camera and the target by the change. One undo
 * step. On a fresh document with no landscape only the value changes (no
 * generation starts).
 *
 *  asks "Erase old Rivers/Lakes/Seas?" (Yes clears the colour map).
 * VistaScape asks only when the derived overlay actually holds old water
 * (`hasOldWater`), and answers *before* the store update, so a "No" aborts with no
 * document change and no redo entry. "Yes" to erase records the empty `water`
 * marker `waterMarks` treats as a colour-map clear.
 */
export async function setSeaLevel(sea: number, options: SeaLevelOptions): Promise<void> {
  // The level applies to the landscape the document holds, not to a preview:
  // drop the preview first (its sunk slots would otherwise be asked about).
  await settleAppliedTerrain();
  const document = storeState().document;
  const level = Math.trunc(sea);
  if (!Number.isFinite(level)) return;
  const delta = level - document.settings.sea_level;
  // Nothing to sink and nothing to confirm (the old `update` was a no-op too).
  if (delta === 0) return;
  const hasLandscape = state.grid !== null;
  const startedAtRevision = storeState().revision;
  let erase = false;
  if (hasLandscape) {
    const prompts = waterToolPrompter(options.prompter);
    if (!options.preserveOldWater && hasOldWater(state.waterSlots)) {
      if (!(await prompts.eraseOld())) return;
      erase = true;
    }
    // A dialog is not modal to the store: if anything changed while it was up,
    // the level and lines computed here would be stale.
    if (storeState().revision !== startedAtRevision) return;
  }
  let lines: { treeLine: number; snowLine: number } | null = null;
  const raw = rawGrid;
  const scale = settingVerticalScale(document);
  // The derived grid's log includes the persistent Enhanced Stretch (if any):
  // the raw key must match `derive`'s, and the sunk range must be scanned from
  // the warped grid the same way.
  const derivedEdits = effectiveEdits(document, persistentStretchEditFor(document));
  if (armed && hasLandscape && raw) {
    const key = await terrainStateHash(
      document.terrain.source,
      derivedEdits,
      document.settings.random_seed,
    );
    if (key === raw.key) {
      const sunk = await applySeaLevel(
        raw.grid,
        level,
        document.settings.random_seed,
        derivedEdits,
        null,
        scale,
      );
      // The lines are world metres: the shader compares them with
      // `height · settings.vertical_scale` (W10).
      lines = linesForGrid(sunk.grid, scale);
    }
  }
  storeState().update(
    (draft) => {
      const settings = draft.settings;
      settings.sea_level = level;
      if (lines) {
        settings.tree_line = lines.treeLine;
        settings.snow_line = lines.snowLine;
      }
      if (options.shiftCamera && hasLandscape) {
        settings.camera_position[2] -= delta;
        settings.target_position[2] -= delta;
      }
      // "Erase old Rivers/Lakes/Seas?" Yes: an empty `water` edit is the
      // colour-map clear the renderer's  performs (waterMarks).
      if (erase) draft.terrain.edits = [...draft.terrain.edits, { kind: 'water', cells: [] }];
    },
    options.coalesce === undefined ? undefined : { coalesce: options.coalesce },
  );
  await whenTerrainSettled();
}

function describeSource(source: TerrainSource): string {
  if (source.kind === 'imported') return `imported ${source.width}×${source.height}`;
  const island = source.island ? ', island' : '';
  return `${source.size} · seed ${source.seed} · feature size ${source.featureSize} · roughness ${source.roughness}${island}`;
}

// --- actions ---------------------------------------------------------------

/** Patch the *draft* generation parameters (no regeneration until Generate). */
export function updateSource(patch: Partial<GeneratedSource>): void {
  setState({ draft: { ...state.draft, ...patch } });
  // The feature size also selects the Stretch preview's divisor; while a
  // preview is armed, typing a new one re-derives it live.
  if (stretchPreview !== null && patch.featureSize !== undefined) {
    stretchPreview = patch.featureSize;
    setState({ stretchPreview });
    if (armed) scheduleDerive();
  }
}

/**
 * Patch the valley parameters Stretch reads. They are the scene's valley
 * globals (`valley_effect`/`valley_width`/`valley_strength`), shared with the
 * colour pass — as in the renderer, where one global set feeds
 * both — so this is a document edit (undoable) and the runtime's `valley`
 * view follows it in `syncFromStore`. The cell spacing is separate.
 */
export function updateValley(patch: Partial<Omit<ValleyParams, 'cellX' | 'cellY'>>): void {
  storeState().update((document) => {
    if (patch.effect !== undefined) document.settings.valley_effect = patch.effect ? 1 : 0;
    if (patch.width !== undefined) document.settings.valley_width = Math.trunc(patch.width);
    if (patch.strength !== undefined)
      document.settings.valley_strength = Math.trunc(patch.strength);
  });
}

/**
 * Set the cell spacing (metres per sample). It is a real setting
 * (`grid_spacing`), so it lives in the document as the *base*: the renderer
 * places the grid in world space with the edit-derived spacing
 * (`effectiveGridSpacing`, terrain.md rule 8).
 */
export function setBaseSpacing(value: number): void {
  if (!Number.isFinite(value) || value <= 0) return;
  storeState().update((document) => {
    document.settings.grid_spacing = [value, value, document.settings.grid_spacing[2] ?? 1];
  });
}

/** Commit the draft parameters as the document's terrain source. */
export function generateTerrain(): void {
  const draft = { ...state.draft };
  armed = true;
  gridKey = null;
  if (stretchPreview !== null) {
    stretchPreview = null;
    setState({ stretchPreview: null });
  }
  // The message comes from the derivation, so a Generate with unchanged
  // parameters (which is a cache hit) does not leave "Generating…" behind.
  storeState().update((document) => {
    document.terrain = { source: draft, edits: [] };
    // The settings describe the landscape too (the `.V4S` header carries
    // them, and `generatedSourceFromSettings` reads them back on load).
    const settings = document.settings;
    const buffer = bufferSize(draft.size);
    settings.random_seed = draft.seed;
    settings.grid_size = [buffer, buffer];
    settings.fractal_dimension = draft.roughness;
    settings.fractal_divisor = draft.featureSize;
    settings.island_mode = draft.island ? 1 : 0;
  });
}

/** Stop the running generation (the kernel reports `cancelled`). */
export function cancelTerrainGeneration(): void {
  const token = activeToken;
  if (token === null) return;
  void getKernel().cancelGeneration?.(token);
}

/**
 * The stretch edit a preview (and its Apply) runs with. Built from the same
 * document inputs `derive` reads, so the two canonical keys cannot drift.
 */
function stretchEditFor(divisor: FeatureSize): Extract<TerrainEdit, { kind: 'stretch' }> {
  return stretchEditForDocument(storeState().document, divisor);
}

function stretchEditForDocument(
  document: SceneDocument,
  divisor: FeatureSize,
): Extract<TerrainEdit, { kind: 'stretch' }> {
  const [spacingX, spacingY] = effectiveGridSpacing(document);
  return { kind: 'stretch', divisor, valley: valleyFrom(document, spacingX, spacingY) };
}

/**
 * The persistent Stretch as the one extra edit `derive` replays inside the
 * document's log, or null when the field is unset. It is never stored in
 * `document.terrain.edits`, and it applies in Classic and Enhanced alike.
 */
function persistentStretchEditFor(
  document: SceneDocument,
): Extract<TerrainEdit, { kind: 'stretch' }> | null {
  const stretch = document.terrain.stretch;
  return stretch ? stretchEditForDocument(document, stretch.divisor) : null;
}

/**
 * The log `derive` replays: the document's edits with the persistent stretch
 * inserted after the edits that existed when it was set (`afterEdit`; absent
 * in older documents = after every edit, and clamped if the log has shrunk).
 */
function effectiveEdits(
  document: SceneDocument,
  stretchEdit: Extract<TerrainEdit, { kind: 'stretch' }> | null,
  solo: number | null = null,
): readonly TerrainEdit[] {
  const stored = document.terrain.edits;
  const edits = soloEditsFor(document, solo);
  if (!stretchEdit) return edits;
  // `afterEdit` counts stored entries (disabled ones included); the replayed
  // log only has the active ones. A solo prefix that ends before the stretch
  // leaves the stretch out too.
  const position = Math.min(document.terrain.stretch?.afterEdit ?? stored.length, stored.length);
  if (solo !== null && position > solo) return edits;
  const at = activeIndexOf(stored, position);
  return [...edits.slice(0, at), stretchEdit, ...edits.slice(at)];
}

/** The active edits, cut to the first `solo` stored entries when a solo is shown. */
function soloEditsFor(document: SceneDocument, solo: number | null): readonly TerrainEdit[] {
  const stored = document.terrain.edits;
  return activeEdits(solo === null ? stored : stored.slice(0, solo));
}

/**
 * Arm (or refresh) the Stretch preview: `grid` and every map derived from it
 * show the landscape with one `stretch` edit at the current valley settings,
 * while the document — and its undo history — stay untouched. Nothing is
 * committed until {@link applyStretchPreview}; {@link cancelStretchPreview}
 * throws the preview away (terrain.md rule 8).
 */
export function previewStretch(divisor: FeatureSize): void {
  if (!state.grid || state.status !== 'idle') return;
  if (!FEATURE_SIZES.includes(divisor)) return;
  // A persistent stretch is already warping the grid; baking another on top
  // would stack the two. Clear it first.
  if (storeState().document.terrain.stretch) return;
  stretchPreview = divisor;
  setState({ stretchPreview: divisor });
  if (armed) scheduleDerive();
}

/**
 * Show the landscape as the first `count` stored entries of the log make it
 * (the layer stack's "Solo up to here"), or the whole log again for null. The
 * document, its undo history and its saved form are untouched; Apply is
 * {@link applySolo}, Cancel is `setSolo(null)`.
 */
export function setSolo(count: number | null): void {
  if (!state.grid || state.status !== 'idle') return;
  const length = storeState().document.terrain.edits.length;
  const next = count === null || count >= length ? null : Math.max(0, Math.trunc(count));
  if (next === soloPrefix) return;
  // A solo is a view of one prefix: it replaces a Classic stretch preview.
  stretchPreview = null;
  soloPrefix = next;
  setState({ solo: next, stretchPreview: null });
  if (armed) scheduleDerive();
}

/**
 * Commit the solo: every entry above the prefix is disabled (one undo step), so
 * the displayed grid stays and the layers remain available to re-enable.
 */
export function applySolo(): void {
  const count = soloPrefix;
  if (count === null || !state.grid || state.status !== 'idle') return;
  soloPrefix = null;
  setState({ solo: null });
  storeState().update((document) => {
    document.terrain.edits.forEach((entry, index) => {
      if (index >= count) entry.disabled = true;
    });
  });
}

/** Discard the preview and show the applied grid again (a cache lookup). */
export function cancelStretchPreview(): void {
  if (stretchPreview === null) return;
  stretchPreview = null;
  setState({ stretchPreview: null });
  if (armed) scheduleDerive();
}

/**
 * Commit the preview: one `stretch` edit in the document's log, exactly the
 * edit the derive has been running as a preview — so the grid, its hash and
 * the derived maps do not change, only the document (and Undo now has a step
 * to revert it).
 */
export function applyStretchPreview(): void {
  const divisor = stretchPreview;
  if (divisor === null) return;
  if (!state.grid || state.status !== 'idle') return;
  // Clear the preview before the store update: the document's new key *is* the
  // preview's key, so the derive is a cache hit and the grid stays on screen.
  stretchPreview = null;
  setState({ stretchPreview: null });
  applyTerrainEdit(stretchEditFor(divisor));
}

/**
 * Set the Enhanced, non-destructive Stretch parameter: one document edit (one
 * undo step) that `derive` replays as a temporary `stretch` at the end of the
 * log. The edit log itself does not move, and the valley model stays live, so
 * later valley changes re-warp the same grid. Classic keeps the preview/Apply
 * flow above (`applyStretchPreview` appends a destructive edit).
 */
export function setStretch(divisor: FeatureSize): void {
  if (!state.grid || state.status !== 'idle') return;
  if (!FEATURE_SIZES.includes(divisor)) return;
  const current = storeState().document.terrain.stretch;
  const afterEdit = storeState().document.terrain.edits.length;
  // Re-setting the same size on an unchanged log is a no-op; a new size, or
  // edits made since, move the stretch to the end of the log again.
  if (current?.divisor === divisor && (current.afterEdit ?? afterEdit) === afterEdit) return;
  storeState().update((document) => {
    document.terrain.stretch = { divisor, afterEdit: document.terrain.edits.length };
  });
}

/** Clear the non-destructive Stretch parameter (one undo step). */
export function clearStretch(): void {
  if (!state.grid || state.status !== 'idle') return;
  if (!storeState().document.terrain.stretch) return;
  storeState().update((document) => {
    delete document.terrain.stretch;
  });
}

/**
 * Drop a preview and settle on the applied grid. A file export calls this so a
 * save never writes an uncommitted view (the saved scene carries only applied
 * edits).
 */
export async function settleAppliedTerrain(): Promise<void> {
  if (stretchPreview !== null || soloPrefix !== null) {
    stretchPreview = null;
    soloPrefix = null;
    setState({ stretchPreview: null, solo: null });
    if (armed) scheduleDerive();
  }
  await whenTerrainSettled();
}

/**
 * Append one edit to the document's log; the runtime derives the result.
 *
 * `coalesce` folds a run of edits into one undo step (the store's drag key):
 * the brushes pass one key per stroke (scene/terrainBrush.ts), so a Raise drag
 * is a single history entry while its contacts stay separate log entries.
 */
export function applyTerrainEdit(edit: TerrainEdit, options: { coalesce?: string } = {}): void {
  if (!state.grid || state.status !== 'idle') return;
  // Any real edit ends a preview: the log is about to change, and a preview is
  // a view of one specific prospective log. (The preview's own Apply clears it
  // before calling here; the store update then lands on the same grid key.)
  if (stretchPreview !== null) {
    stretchPreview = null;
    setState({ stretchPreview: null });
  }
  if (soloPrefix !== null) {
    soloPrefix = null;
    setState({ solo: null });
  }
  setState({ message: editLabel(edit) });
  storeState().update(
    (document) => {
      document.terrain.edits = [...document.terrain.edits, edit];
    },
    options.coalesce === undefined ? undefined : { coalesce: options.coalesce },
  );
  pendingLongEdit = runsOnGenerationLane(edit) ? storeState().revision : null;
}

/** The Refine controls; `spacing` is captured from the current grid. */
export type RefineOptions = Omit<RefineEdit, 'kind' | 'spacing'>;

/**
 * Refine the landscape (Enhanced, `kernel/src/terrain/refine.rs`): one
 * `refine` edit with the current cell spacing captured, so the replay stays a
 * pure function of the log. It runs on the kernel's generation lane:
 * {@link cancelTerrainGeneration} stops it and takes the edit back out.
 */
export function refineTerrain(options: RefineOptions): void {
  applyTerrainEdit({ kind: 'refine', ...options, spacing: state.spacing });
}

/** The thermal erosion controls; `spacing` is captured from the current grid. */
export type ThermalErosionOptions = Omit<ThermalErosionEdit, 'kind' | 'spacing'>;

/**
 * Thermal (talus) erosion (Enhanced, `kernel/src/terrain/erosion.rs`): one
 * `thermalErosion` edit with the current cell spacing captured. It runs on the
 * generation lane like Refine: {@link cancelTerrainGeneration} stops it and
 * takes the edit back out.
 */
export function thermalErodeTerrain(options: ThermalErosionOptions): void {
  applyTerrainEdit({ kind: 'thermalErosion', ...options, spacing: state.spacing });
}

/**
 * The hydraulic erosion controls; `spacing` is captured from the current grid.
 * The droplets' start positions hash the scene seed.
 */
export type HydraulicErosionOptions = Omit<HydraulicErosionEdit, 'kind' | 'spacing'>;

/**
 * Hydraulic (droplet) erosion (Enhanced, `kernel/src/terrain/erosion.rs`): one
 * `hydraulicErosion` edit with the current cell spacing captured. It runs on
 * the generation lane like Refine and Thermal: {@link cancelTerrainGeneration}
 * stops it and takes the edit back out. Its deposition map then appears in
 * `TerrainRuntimeState.deposition` ({@link getTerrainDeposition}).
 */
export function hydraulicErodeTerrain(options: HydraulicErosionOptions): void {
  applyTerrainEdit({ kind: 'hydraulicErosion', ...options, spacing: state.spacing });
}

/**
 * The deposition map that describes the derived grid, or null
 * (`TerrainRuntimeState.deposition`, `scene/deposition.ts`). Subscribe with
 * {@link subscribeTerrainRuntime} to follow it.
 */
export function getTerrainDeposition(): DepositionMap | null {
  return state.deposition;
}

/**
 * Undo/redo go through the store, so terrain edits share one history with the
 * rest of the document; the runtime re-derives from the
 * resulting log, which is a cache lookup for a state it has already visited.
 */
export function undoTerrainEdit(): void {
  if (state.status !== 'idle' || !state.canUndo) return;
  storeState().undo();
}

export function redoTerrainEdit(): void {
  if (state.status !== 'idle' || !state.canRedo) return;
  storeState().redo();
}

/** File names the elevation exports download as (docs/formats/dem.md). */
const EXPORT_FILE_NAMES: Record<ElevationFormat, string> = {
  'ascii-z': 'elevations.txt',
  grd: 'elevations.grd',
  dxf: 'elevations.dxf',
};

function downloadText(text: string, fileName: string): void {
  const blob = new Blob([text], { type: 'text/plain' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  anchor.click();
  URL.revokeObjectURL(url);
}

/**
 * Export the current grid through the kernel's ASCII Z / GRD / DXF writers and
 * hand it to the browser as a download (File ▶ Export ▶ Elevations); resolves to
 * the message it also shows.
 *
 * The renderer's writers print the *stored* int16 heights and apply no scale
 * (, ,  — dem.md), because in the renderer the
 * Scale action has already edited the grid in place. VistaScape
 * keeps `vertical_scale` as a render-time parameter over a raw grid
 * (terrain.md rule 2), so the text export applies the same `ftol(z · k)` bake
 * as the `.V4S`/`.DEM` export (`bakeVerticalScale`, sentinel kept, int16 wrap)
 * and then prints those rows. The sea level needs no arithmetic: the derived
 * grid already carries it.
 */
export async function exportTerrain(format: ElevationFormat): Promise<string> {
  // An export writes the applied landscape, never an uncommitted preview.
  await settleAppliedTerrain();
  const grid = state.grid;
  if (!grid) {
    const message = 'Nothing to export — generate a landscape first.';
    setState({ message });
    return message;
  }
  const fileName = EXPORT_FILE_NAMES[format];
  const scale = storeState().document.settings.vertical_scale;
  // The same incremental factor the `.V4S` bake uses (the imported rows are
  // already at `importV4s.applied.verticalScale`, so applying that would
  // double-bake). A no-op scale passes the grid through untouched.
  const exportGrid =
    scale === 1 || !Number.isFinite(scale)
      ? grid
      : {
          width: grid.width,
          height: grid.height,
          data: new Int16Array(
            bakeVerticalScale(
              new Uint8Array(grid.data.buffer, grid.data.byteOffset, grid.data.byteLength),
              scale,
            ).buffer,
          ),
        };
  try {
    const text = await getKernelClient().exportElevations(exportGrid, format, {
      cellX: state.spacingX,
      cellY: state.spacingY,
      originX: 0,
      originY: 0,
      originZ: 0,
    });
    downloadText(text, fileName);
    const message = `Exported ${fileName} (${text.length} bytes)`;
    setState({ message });
    return message;
  } catch (error) {
    const message = `Export failed: ${errorMessage(error)}`;
    setState({ error: errorMessage(error), message });
    return message;
  }
}

/**
 * Back to the initial state (tests, and "new landscape"): no grid, no cache,
 * the document's terrain as the starting point.
 */
export function resetTerrainRuntime(): void {
  epoch += 1;
  deriveSeq += 1;
  cache = new TerrainReplayCache();
  activeToken = null;
  pendingLongEdit = null;
  gridKey = null;
  armed = false;
  stretchPreview = null;
  soloPrefix = null;
  lastDocument = useSceneStore.getState().document;
  lastLoads = useSceneStore.getState().loads;
  lastSea = lastDocument.settings.sea_level;
  lastRawSea = rawSeaLevel(lastSea, settingVerticalScale(lastDocument));
  rawGrid = null;
  importedColormap = null;
  state = initialState(lastDocument);
  emit();
}

/** Force a derive of the current document (the parity harness uses this). */
export async function refreshTerrain(): Promise<void> {
  armed = true;
  gridKey = null;
  // A forced derive is the document's landscape: never an armed preview.
  if (stretchPreview !== null || soloPrefix !== null) {
    stretchPreview = null;
    soloPrefix = null;
    setState({ stretchPreview: null, solo: null });
  }
  lastDocument = storeState().document;
  await derive();
}

// The runtime is a page singleton like the store: a document change (Generate,
// a file load, undo) always reaches the derivation.
useSceneStore.subscribe(syncFromStore);

// --- script hooks -----------------------------------------------------------

/** The script-hook shape (kept structural so this module does not import the interpreter). */
type TerrainScriptHook = (
  args: string[],
  context: { report(level: 'error' | 'warning' | 'info', text: string): void },
) => Promise<void>;

/** Apply one edit from a script once the grid is ready; reports instead of throwing. */
async function scriptEdit(
  edit: TerrainEdit,
  report: (level: 'error' | 'warning' | 'info', text: string) => void,
): Promise<void> {
  await whenTerrainSettled();
  if (!state.grid || state.status !== 'idle') {
    report('error', 'no landscape to edit — load or generate one first');
    return;
  }
  applyTerrainEdit(edit);
  await whenTerrainSettled();
}

/**
 * `.SCR` terrain commands (script-commands.md) as edits of the
 * document's log, so a script's landscape is undoable and saved like one made
 * in the UI.
 *
 * The five position commands take world metres, which the renderer divides by
 * the *current* cell size (`grid_dx`/`grid_dy`, halved after Enlarge) and
 * truncates toward zero (`ftol(x/cellX)`) — so they use the runtime's derived
 * `spacingX`/`spacingY`, not the document's base. `Enlarge` magnifies a section
 * of the same size (, not Enlarge all), `SetAltitude` records a
 * `carve` so the height is one cell of the log, and the water tools run on the
 * sunk grid exactly like the topo clicks (`scene/waterTools.ts`).
 *
 * A position outside the grid is ignored with a warning, like the renderer
 * (`SetAltitude` case 0x498 is gated on `0 <= col <= W`; `Enlarge` clamps to
 * `[0, W/2-1]`; the lake flood validates the same bounds). Missing or
 * non-numeric arguments are errors: the renderer would read whatever the stack
 * held, which VistaScape must not reproduce.
 */
export function terrainScriptHooks(): Record<string, TerrainScriptHook> {
  const intArg = (args: string[], index: number): number | null => {
    const value = Number.parseInt(args[index] ?? '', 10);
    return Number.isFinite(value) ? value : null;
  };
  /** `sscanf("%f")`: a finite float, or null for a missing/blank argument. */
  const floatArg = (args: string[], index: number): number | null => {
    const text = args[index];
    if (text === undefined || text.length === 0) return null;
    const value = Number.parseFloat(text);
    return Number.isFinite(value) ? value : null;
  };
  /** The cell under a world point, or null when the point is off the grid. */
  const cellAt = async (
    x: number,
    y: number,
    command: string,
    context: { report(level: 'error' | 'warning' | 'info', text: string): void },
  ): Promise<[number, number] | null> => {
    await whenTerrainSettled();
    if (!state.grid || state.status !== 'idle') {
      context.report('error', `${command}: no landscape to edit — load or generate one first`);
      return null;
    }
    // `ftol(x/cellX)`: truncation toward zero, both axes.
    const col = Math.trunc(x / state.spacingX);
    const row = Math.trunc(y / state.spacingY);
    if (!(col >= 0 && row >= 0 && col <= state.grid.width && row <= state.grid.height)) {
      context.report('warning', `${command}: (${x}, ${y}) is outside the landscape — ignored`);
      return null;
    }
    return [col, row];
  };
  return {
    GenerateFractal: async (args, context) => {
      // The renderer reads the argument with `sscanf("%s %f")` (a float), so
      // parse it as one and only then take the script seed path.
      const typed = Number.parseFloat(args[0] ?? '');
      if (!Number.isFinite(typed)) {
        context.report('error', 'GenerateFractal needs a seed');
        return;
      }
      // The script text path rounds through f32 (rule 11); the UI field does
      // not.
      const settings = { ...storeState().document.settings, random_seed: scriptSeed(typed) };
      setState({ draft: generatedSourceFromSettings(settings) });
      generateTerrain();
      await whenTerrainSettled();
    },
    Fractalize: (_args, context) => {
      const { fractal_dimension: roughness, fractal_divisor: divisor } =
        storeState().document.settings;
      if (divisor !== 1 && divisor !== 2 && divisor !== 4 && divisor !== 8) {
        context.report('error', `Fractalize: feature size ${divisor} is not 1, 2, 4 or 8`);
        return Promise.resolve();
      }
      return scriptEdit({ kind: 'fractalize', roughness, divisor }, context.report);
    },
    // `Stretch` (case 0x40c) takes no arguments and reads
    // the feature size and the valley globals, which are scene settings. The
    // UI's Stretch uses `session.valley` (the same three values, cell size from
    // the derived spacing), so the capture is identical (terrain.md rule 8).
    Stretch: (_args, context) => {
      const settings = storeState().document.settings;
      const divisor = FEATURE_SIZES.find((size) => size === settings.fractal_divisor);
      if (!divisor) {
        context.report(
          'error',
          `Stretch: feature size ${settings.fractal_divisor} is not 1, 2, 4 or 8`,
        );
        return Promise.resolve();
      }
      return scriptEdit(
        {
          kind: 'stretch',
          divisor,
          valley: {
            effect: settings.valley_effect !== 0,
            width: settings.valley_width,
            strength: settings.valley_strength,
            cellX: state.spacingX,
            cellY: state.spacingY,
          },
        },
        context.report,
      );
    },
    Smooth: (_args, context) => scriptEdit({ kind: 'smooth' }, context.report),
    // `Enlarge x y [z]` (case 0x406) calls Enlarge *section*
    // only — the third value is read and unused. The renderer's call site
    // pushes the two cell coordinates as doubles into an int-argument function
    // (the UI passes three ints), so the shipped command is ABI-broken; the
    // port keeps the intended meaning: world (x, y), the Interpolate fill (the
    // prompt's first button and VistaScape's default), clamped to
    // [0, W/2-1] x [0, H/2-1] like the section edit itself.
    Enlarge: async (args, context) => {
      const x = floatArg(args, 0);
      const y = floatArg(args, 1);
      if (x === null || y === null) {
        context.report('error', 'Enlarge needs x y');
        return;
      }
      await whenTerrainSettled();
      const grid = state.grid;
      if (!grid || state.status !== 'idle') {
        context.report('error', 'Enlarge: no landscape to edit — load or generate one first');
        return;
      }
      //  clamps the window's corner (negatives to 0, past half the
      // grid to W/2-1), so no coordinate is rejected.
      const col = Math.max(0, Math.trunc(x / state.spacingX));
      const row = Math.max(0, Math.trunc(y / state.spacingY));
      const maxCol = Math.max(0, Math.trunc(grid.width / 2) - 1);
      const maxRow = Math.max(0, Math.trunc(grid.height / 2) - 1);
      await scriptEdit(
        {
          kind: 'enlargeSection',
          x: Math.min(col, maxCol),
          y: Math.min(row, maxRow),
          interpolate: true,
        },
        context.report,
      );
    },
    // `SetAltitude x y z` (case 0x498, handled inline): `G[row][col] = ftol(z)`
    // as an int16 (wrap, no clamp), ignoring a cell outside the grid. The grid
    // the renderer writes is the sunk one — its rows already baked, so `z` is
    // **world metres** (W10). The log (always the raw grid) therefore stores
    // `ftol(z / scale) + rawSea`; the `carve` edit is the same entry the water
    // tools use to set elevations.
    SetAltitude: async (args, context) => {
      const x = floatArg(args, 0);
      const y = floatArg(args, 1);
      const z = floatArg(args, 2);
      if (x === null || y === null || z === null) {
        context.report('error', 'SetAltitude needs x y z');
        return;
      }
      const cell = await cellAt(x, y, 'SetAltitude', context);
      if (!cell) return;
      const [col, row] = cell;
      const settings = storeState().document.settings;
      // A zero scale flattens the world to 0; keep the raw conversion finite.
      const scale = settingVerticalScale(storeState().document) || 1;
      const rawSea = rawSeaLevel(settings.sea_level, scale);
      applyTerrainEdit({ kind: 'carve', cells: [col, row, Math.trunc(z / scale) + rawSea] });
      await whenTerrainSettled();
    },
    // `MakeRiver x y` (case 0x41b): the topo river tool
    // at the cell, stopping at existing water (the tool reads the visible
    // slots). No prompts: a script has no dialog to answer, so the headless
    // prompter takes "Accept = Yes".
    MakeRiver: async (args, context) => {
      const x = floatArg(args, 0);
      const y = floatArg(args, 1);
      if (x === null || y === null) {
        context.report('error', 'MakeRiver needs x y');
        return;
      }
      const cell = await cellAt(x, y, 'MakeRiver', context);
      if (!cell) return;
      const result = await makeRiverAt(cell, { prompter: HEADLESS_WATER_PROMPTER });
      if (!result.ok) context.report('error', result.message);
    },
    // `MakeLake x y [z]` (case 0x41c): level `z` when
    // given (sscanf's 3-value form), else the clicked cell's height (the
    // "Desired lake level:" default). The renderer ignores a cell outside the
    // grid; so does `cellAt` above.
    MakeLake: async (args, context) => {
      const x = floatArg(args, 0);
      const y = floatArg(args, 1);
      const typedLevel = floatArg(args, 2);
      if (x === null || y === null || (args.length > 2 && typedLevel === null)) {
        context.report('error', 'MakeLake needs x y [level]');
        return;
      }
      const cell = await cellAt(x, y, 'MakeLake', context);
      if (!cell) return;
      const level = typedLevel === null ? undefined : Math.trunc(typedLevel);
      const result = await makeLakeAt(cell, level, { prompter: HEADLESS_WATER_PROMPTER });
      if (!result.ok) context.report('error', result.message);
    },
    // `SeaLevel N` sinks the landscape by N metres (case 0x414). The command
    // edits the *current* grid in place and resets the global to 0,
    // so two commands add up; VistaScape keeps the total as a live parameter
    // and applies it in the derived grid. Like the renderer
    // it recomputes the tree and snow lines but does not move the camera.
    SeaLevel: async (args, context) => {
      const sea = intArg(args, 0);
      if (sea === null) {
        context.report('error', 'SeaLevel needs a value');
        return;
      }
      await setSeaLevel(storeState().document.settings.sea_level + sea, {
        shiftCamera: false,
        prompter: HEADLESS_WATER_PROMPTER,
        //  directly: no "Erase old Rivers/Lakes/Seas?" colour-map
        // clear on the script path.
        preserveOldWater: true,
      });
    },
    Erode: async (args, context) => {
      const iterations = intArg(args, 0) ?? 1;
      await scriptEdit({ kind: 'erode', iterations }, context.report);
    },
  };
}
