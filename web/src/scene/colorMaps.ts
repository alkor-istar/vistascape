/**
 * The derived colour, shade, tree and house maps.
 *
 * The kernel owns the precomputes (`coloring.rs`, `shading.rs`, `trees/`); this
 * module decides *when* they are stale and feeds the renderer. It is the
 * colouring counterpart of `terrainRuntime.ts`:
 *
 *  - a new grid invalidates every map;
 *  - a colouring parameter (tree/snow line, dither, cliffs, strata…) only
 *    invalidates the colour map;
 *  - a light parameter (sun direction, shadows, exaggeration, contrast) only
 *    invalidates the shade map;
 *  - a tree parameter invalidates the tree layer, and with it the shade map
 *    (the tree stamp marks it) — the colour map is also an input, because the
 *    placement pass reads the under-tree slots;
 *  - a transient derivation override (`setColorMapsOverride`, a running
 *    animation's forced `polygon_size = 1`) is treated as that parameter's
 *    value, so it invalidates through the same keys and leaves with them;
 *  - the strata pattern is constant for the session.
 *
 * Work is serialised: a newer document change supersedes a running job, and
 * only the newest result is committed. The renderer falls back to its
 * placeholder shading until the first maps arrive.
 */
import { useSyncExternalStore } from 'react';

import { subscribeFeatureSettings } from '@/app/featureSettings';
import { GridRelay } from '@/kernel/relay';
import { getKernelClient } from '@/kernel/singleton';
import type { FeatureFlags } from '@/render/features';

import { colorInputsKey, storedElevationRange } from './colorInputs';
import type { PaintedCell, RoadCell, SceneDocument } from './document';
import type { SceneSettings } from './schema.gen';
import {
  emptyHouseLayer,
  houseCells,
  houseLayerKey,
  houseElevations,
  houseRotations,
  objectParams,
  HOUSE_INSTANCE_STRIDE,
  type HouseLayer,
  type ObjectParams,
} from './houseLayer';
import { useSceneStore } from './store';
import { effectiveGridSpacing, type TerrainGrid } from './terrain';
import { getTerrainAnalysis, subscribeTerrainAnalysis } from './terrainAnalysis';
import { getTerrainRuntime, subscribeTerrainRuntime } from './terrainRuntime';
import { ecologyWetness, type EcologyWetness } from './treeEcology';
import {
  emptyTreeLayer,
  treeLayerKey,
  treeParams,
  treeStampKey,
  treeTemplateKey,
  TREE_INSTANCE_STRIDE,
  type TreeLayer,
  type TreeParams,
} from './treeLayer';

/** The kernel's `ColorParams` (docs/architecture.md rule 1). */
export interface ColorMapParams {
  tree_line: number;
  snow_line: number;
  dither: number;
  valley_effect: number;
  valley_width: number;
  valley_strength: number;
  cliffs: number;
  cliff_threshold: number;
  cliff_strata: number;
  cliff_strata_thickness: number;
  cliff_strata_warp: number;
  strata_dir: [number, number, number];
  random_seed: number;
  grid_dx: number;
  grid_dy: number;
  /** The non-destructive vertical scale (the kernel bakes it like the renderer). */
  vertical_scale: number;
  /**
   * The elevation range the renderer's globals hold for this document when it
   * is not the grid's own (a loaded scene until the next rescan), or null.
   * `scene/colorInputs.ts` `storedElevationRange` owns the rule.
   */
  stored_range: [number, number] | null;
}

/** The kernel's `ShadeParams` (docs/architecture.md rule 3). */
export interface ShadeMapParams {
  sun_azimuth: number;
  sun_declination: number;
  shadows: number;
  lighting_roughness: number;
  exaggeration: number;
  contrast: number;
  grid_dx: number;
  grid_dy: number;
  vertical_scale: number;
  /**
   * The scene seed: the builder reseeds its irregularity-noise stream from it
   * at the top of every build, so a rebuilt map is byte-exact
   * with the renderer's.
   */
  random_seed: number;
}

/** The maps the renderer uploads, all for one grid. */
export interface DerivedMaps {
  grid: TerrainGrid;
  /** One colour slot per buffer sample, `(w+2)*(h+2)`. */
  color: Uint8Array;
  /** `shade | (shadowed << 8) | (tree stamp << 9)` per buffer sample. */
  shade: Uint16Array;
  /** The 256-entry strata pattern table. */
  strata: Uint8Array;
  /** The tree layer (placement codes + instance records), or null when off. */
  trees: TreeLayer | null;
  /** The packed mesh templates, or null when trees are off. */
  treeTemplates: Float32Array | null;
  /** What the templates were built from (the renderer's upload key). */
  treeTemplateKey: string;
  /** The house instance records, or null when the document has no houses. */
  houses: HouseLayer | null;
  /** The packed house templates (unit houses, one per code). */
  houseTemplates: Float32Array | null;
  /** The house templates' upload key (constant: they take no parameters). */
  houseTemplateKey: string;
}

/**
 * The house templates' renderer key. `objects::templates` builds one unit house
 * per code from nothing but the rules, so the set never changes within a
 * session — but it is still keyed, like the tree set, so `setTemplates` uploads
 * it exactly once.
 */
const HOUSE_TEMPLATE_KEY = 'houses-1';

export interface ColorMapsState {
  maps: DerivedMaps | null;
  status: 'idle' | 'working' | 'error';
  error: string | null;
}

/**
 * An `int` parameter as the renderer holds it: truncated toward zero (C's
 * float→int conversion). The kernel's params are `i32`, which serde rejects
 * for `908.5`, so a fractional value typed into a field must not reach it.
 */
function int(value: number): number {
  const truncated = Math.trunc(value);
  return Number.isFinite(truncated) ? truncated : 0;
}

/** A finite float parameter (NaN/∞ fall back to `fallback`). */
function finite(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

/**
 * The colouring parameters the kernel needs, from the document.
 *
 * `previewing` says an armed Stretch preview is being derived: a preview is a
 * terrain edit, and the renderer rescans the landscape after Stretch, so the
 * loader's stale elevation range no longer applies. Passing it keeps the
 * preview's colour map equal to the map Apply will derive (terrain.md rule 8).
 */
export function colorParams(document: SceneDocument, previewing = false): ColorMapParams {
  const settings = document.settings;
  // The edit-derived spacing: Enlarge/Shrink move the cells, the document's
  // `grid_spacing` stays the base (terrain.md rule 8).
  const [dx, dy] = effectiveGridSpacing(document);
  // The loader's stale range, while nothing has rescanned the landscape
  // (`scene/colorInputs.ts`): the colour pass shades against it exactly as the
  // expected globals do.
  const stored = previewing ? null : storedElevationRange(document);
  return {
    tree_line: int(settings.tree_line),
    snow_line: int(settings.snow_line),
    dither: int(settings.dither),
    valley_effect: int(settings.valley_effect),
    valley_width: int(settings.valley_width),
    valley_strength: int(settings.valley_strength),
    cliffs: int(settings.cliffs),
    cliff_threshold: int(settings.cliff_threshold),
    cliff_strata: int(settings.cliff_strata),
    cliff_strata_thickness: int(settings.cliff_strata_thickness),
    cliff_strata_warp: int(settings.cliff_strata_warp),
    strata_dir: settings.strata_dir.map((value) => finite(value, 0)) as [number, number, number],
    random_seed: int(settings.random_seed),
    grid_dx: dx,
    grid_dy: dy,
    vertical_scale: finite(settings.vertical_scale, 1),
    stored_range: stored ? [stored[0], stored[1]] : null,
  };
}

/** The light parameters the shade map needs, from the document. */
export function shadeParams(document: SceneDocument): ShadeMapParams {
  const settings = document.settings;
  const [dx, dy] = effectiveGridSpacing(document);
  return {
    sun_azimuth: finite(settings.sun_azimuth, 0),
    sun_declination: finite(settings.sun_declination, 0),
    shadows: int(settings.shadows),
    lighting_roughness: int(settings.lighting_roughness),
    exaggeration: int(settings.exaggeration),
    contrast: int(settings.contrast),
    grid_dx: dx,
    grid_dy: dy,
    vertical_scale: finite(settings.vertical_scale, 1),
    random_seed: int(settings.random_seed),
  };
}

/** The kernel calls this module needs (a test seam). */
export interface ColorMapsKernel {
  colorMap(grid: TerrainGrid, params: string, overlay?: Uint8Array): Promise<Uint8Array>;
  shadeMap(
    grid: TerrainGrid,
    params: string,
    treeCodes?: Uint8Array,
    treeParams?: string,
    objects?: Int32Array,
  ): Promise<Uint16Array>;
  strataPattern(): Promise<Uint8Array>;
  /**
   * `colorParams`/`overlay` given: the kernel places from the pre-cliff colour
   * map it builds itself (the renderer's tree pass runs before the cliff pass);
   * omitted: it reads `colorMap` as is. `storedCodes` (a loaded scene's
   * auto-tree codes) is drawn verbatim instead of planting (TR12).
   */
  treePlacement(
    grid: TerrainGrid,
    colorMap: Uint8Array,
    params: string,
    colorParams?: string,
    overlay?: Uint8Array,
    storedCodes?: Uint8Array,
    wetness?: Uint8Array,
  ): Promise<Uint8Array>;
  treeInstances(grid: TerrainGrid, codes: Uint8Array, params: string): Promise<Float32Array>;
  treeExtraInstances?(
    grid: TerrainGrid,
    colorMap: Uint8Array,
    codes: Uint8Array,
    params: string,
    colorParams?: string,
    overlay?: Uint8Array,
  ): Promise<Float32Array>;
  treeTemplates(params: string): Promise<Float32Array>;
  houseInstances(grid: TerrainGrid, objects: Int32Array, params: string): Promise<Float32Array>;
  houseTemplates(): Promise<Float32Array>;
  /**
   * The grid the kernel calls take ownership of (`KernelClient.privateGrid`) —
   * one copy per drain instead of one 8.4/33.6 MB clone per call. A fake may
   * omit it: the relay then passes the grid itself, which is cloned as before.
   */
  privateGrid?(grid: TerrainGrid): TerrainGrid;
}

interface Job {
  grid: TerrainGrid;
  color: ColorMapParams;
  shade: ShadeMapParams;
  /**
   * The colour map's slot overlay: the sea-level edit's water/beach slots with
   * the document's roads painted over them (roads win), or null when there is
   * neither. The renderer's water pass keeps using the runtime's own
   * `waterSlots`; this array exists only for the precompute.
   */
  overlay: Uint8Array | null;
  /**
   * The one-cell deletes' force-zero mask (O11): 1 where a deleted cell must
   * commit colour slot 0 (the renderer zeroes the whole word), null when there
   * are none.
   */
  cleared: Uint8Array | null;
  /**
   * The imported file's own colour map, used as is while the colouring
   * settings still match the import (`colorInputs.ts`); null = compute.
   */
  stored: Uint8Array | null;
  /**
   * The auto-tree codes that stored colour map's high bytes carry, drawn
   * verbatim instead of re-planting (TR12); null when there is no stored map.
   */
  storedCodes: Uint8Array | null;
  trees: TreeParams;
  /**
   * The ecological placement's wetness layer (`treeEcology.ts`), or null when
   * the pass is off or the analysis does not describe this grid yet.
   */
  wetness: EcologyWetness | null;
  /**
   * The document's placed objects as `[col, row, code]` triples (houses and
   * placed trees): the house layer's input and the house stamp's placement
   * list (objects.md rule 9).
   */
  objects: Int32Array;
  /**
   * The placed houses' rotations in degrees, aligned with the kernel's house
   * instance records (`houseRotations`, O8). All zero in a Classic scene.
   */
  rotations: Float32Array;
  /** Per-house vertical offsets in metres, aligned like `rotations`. */
  elevations: Float32Array;
  /** The kernel's `ObjectParams` for the house instances. */
  objectParams: ObjectParams;
  /** `revisions.objects` when the job was built (the placed objects' input). */
  objectsRevision: number;
  colorKey: string;
  treeKey: string;
  /** The house layer's inputs (spacing, vertical scale, object revision). */
  houseInputs: string;
  /** `grid|houseInputs` (the layer the renderer keys its upload on). */
  houseKey: string;
  shadeKey: string;
  /** The mesh templates' inputs ('' when trees are off). */
  templateKey: string;
}

/**
 * A transient override applied to the derivation, instead of the document's
 * own values. It never touches the store, the undo history or the saved
 * scene. Each owner (the animation run, a look preview, a render-queue job)
 * installs its own entry; the entries merge, later owners winning per field.
 *
 *  - `polygonSize`: the one setting a render *forces* for its frames
 *    (docs/architecture.md rule 11: every animation frame draws with 1). It
 *    reaches the derivation through `treeParams` - the tree shade stamp is
 *    gated on it - so the shade map is built for the value the frame is drawn
 *    with.
 *  - `settings`: setting values the kernel maps read (sun, shadows, contrast,
 *    tree and snow lines...). A look preview uses it so the colour, tree and
 *    shade maps follow the previewed look (`render/lookOverride.ts`).
 */
export interface ColorMapsOverride {
  /** The `polygon_size` to derive with (the animation's forced 1). */
  polygonSize?: number;
  /** Setting values to derive with instead of the document's. */
  settings?: Partial<SceneSettings>;
}

let state: ColorMapsState = { maps: null, status: 'idle', error: null };
const listeners = new Set<() => void>();
let kernel: ColorMapsKernel | null = null;
/**
 * The grid the kernel calls move into the worker (see `KernelClient`'s private
 * grid contract): the drain's five calls share one copy instead of cloning the
 * grid into the worker five times.
 */
const relay = new GridRelay();
let desired: Job | null = null;
/** Each owner's override entry, in installation order (see `setColorMapsOverride`). */
const overrideEntries = new Map<object, ColorMapsOverride>();
/** The merged override in force, or null (the document's own settings). */
let override: ColorMapsOverride | null = null;
/** The job whose kernel calls are in flight (so an identical re-sync is a no-op). */
let pending: Job | null = null;
let running = false;
let inFlight: Promise<void> = Promise.resolve();
let committedColorKey = '';
let committedTreeKey = '';
let committedHouseKey = '';
let committedShadeKey = '';
/** The shade parameters the committed map was built with (JSON). */
let committedShadeParams = '';
/** The stamp gate (`treeStampKey`) the committed shade map was built with. */
let committedStamp = '';
/** The template key the committed maps carry. */
let committedTemplateKey = '';
/** The placement codes the committed shade map was stamped from. */
let committedCodes: Uint8Array | null = null;
/** The last tree template set, keyed by what the geometry depends on. */
let templates: { key: string; packed: Float32Array } | null = null;
/** The house template set (loaded once: the unit houses take no parameters). */
let houseTemplateSet: Float32Array | null = null;
let strata: Uint8Array | null = null;
let strataRequest: Promise<Uint8Array> | null = null;

/** A stable id per grid or overlay array (identity is the invalidation signal). */
const objectIds = new WeakMap<object, number>();
let nextObjectId = 1;

function identityId(value: object): number {
  let id = objectIds.get(value);
  if (id === undefined) {
    id = nextObjectId;
    nextObjectId += 1;
    objectIds.set(value, id);
  }
  return id;
}

/**
 * The composed slot overlay and the inputs it was built from. One entry is
 * enough: composed arrays are replaced (never mutated), so a job that is still
 * running keeps the buffer it started with, and the identity that keys the
 * colour map stays stable while the inputs do — see `identityId`.
 */
let composedOverlay: {
  water: Uint8Array | null;
  roads: readonly RoadCell[];
  paints: readonly PaintedCell[];
  grid: TerrainGrid;
  result: ComposedOverlay;
} | null = null;

/** The overlay slots plus the one-cell deletes' force-zero mask (O11). */
interface ComposedOverlay {
  /** Non-zero slots written over the water/base slots; null = nothing painted. */
  slots: Uint8Array | null;
  /** 1 per cleared cell (a paint slot 0), same shape as the grid; null = none. */
  cleared: Uint8Array | null;
}

/**
 * The colour map's overlay for a grid: the sea-level edit's water/beach slots
 * with the document's road cells and the Placement Water/Beach paints over
 * them, because both are terrain colour slots and their clicks write the whole
 * colour-map word (objects.md rules 1–2, O5).
 *
 * A paint whose slot is 0 is the one-cell delete (O11): the overlay cannot
 * carry it (0 is "no overlay"), so it is returned as a separate `cleared` mask
 * that `drain` applies to the committed colour map and the tree codes. Returns
 * the runtime's own array when there is nothing painted over it (so its
 * identity, and the colour map it keys, is unchanged), and an all-null result
 * when there is neither.
 */
function combinedOverlay(
  water: Uint8Array | null,
  roads: readonly RoadCell[],
  paints: readonly PaintedCell[],
  grid: TerrainGrid,
): ComposedOverlay {
  const memo = composedOverlay;
  if (
    memo &&
    memo.water === water &&
    memo.roads === roads &&
    memo.paints === paints &&
    memo.grid === grid
  ) {
    return memo.result;
  }
  const stride = grid.width + 2;
  const rows = grid.height + 2;
  let slots: Uint8Array | null = water;
  let cleared: Uint8Array | null = null;
  if (roads.length > 0 || paints.length > 0) {
    slots =
      water && water.length === grid.data.length ? water.slice() : new Uint8Array(grid.data.length);
    for (const road of roads) {
      const [col, row] = road.cell;
      if (col < 0 || row < 0 || col >= stride || row >= rows) continue;
      slots[row * stride + col] = road.slot & 0xff;
    }
    for (const paint of paints) {
      const [col, row] = paint.cell;
      if (col < 0 || row < 0 || col >= stride || row >= rows) continue;
      if (paint.slot === 0) {
        cleared ??= new Uint8Array(grid.data.length);
        cleared[row * stride + col] = 1;
      } else {
        slots[row * stride + col] = paint.slot & 0xff;
      }
    }
  }
  const result: ComposedOverlay = { slots, cleared };
  composedOverlay = { water, roads, paints, grid, result };
  return result;
}

/**
 * `base` with an overlay's non-zero slots written over it, copied only when a
 * slot differs (the imported colour map already carries its own water).
 */
function applyOverlay(base: Uint8Array, overlay: Uint8Array | null): Uint8Array {
  if (!overlay || overlay.length !== base.length) return base;
  let out: Uint8Array | null = null;
  for (let index = 0; index < overlay.length; index += 1) {
    const slot = overlay[index]!;
    if (slot === 0 || base[index] === slot) continue;
    out ??= base.slice();
    out[index] = slot;
  }
  return out ?? base;
}

/**
 * The one-cell delete's force-zero pass (O11): colour slot 0 where a deleted
 * cell must lose its ground/water slot. The overlay encoding cannot carry it
 * (0 is "no overlay"), so it is applied after the kernel/overlay result.
 */
function clearSlots(base: Uint8Array, cleared: Uint8Array | null): Uint8Array {
  if (!cleared || cleared.length !== base.length) return base;
  let out: Uint8Array | null = null;
  for (let index = 0; index < cleared.length; index += 1) {
    if (cleared[index] === 0 || base[index] === 0) continue;
    out ??= base.slice();
    out[index] = 0;
  }
  return out ?? base;
}

/**
 * Zero the placement codes on cells the one-cell delete cleared (O11). The
 * code map is `(h+1) × (w+1)` with a `w+1` stride, one byte narrower than the
 * grid's `w+2`; the cleared mask is grid-shaped.
 */
function clearTreeCodes(
  codes: Uint8Array,
  cleared: Uint8Array | null,
  grid: TerrainGrid,
): Uint8Array {
  if (!cleared) return codes;
  const codeCols = grid.width + 1;
  if (codes.length !== (grid.height + 1) * codeCols) return codes;
  const maskStride = grid.width + 2;
  let out: Uint8Array | null = null;
  for (let row = 0; row <= grid.height; row += 1) {
    for (let col = 0; col <= grid.width; col += 1) {
      if (cleared[row * maskStride + col] !== 1) continue;
      const index = row * codeCols + col;
      if (codes[index] === 0) continue;
      out ??= codes.slice();
      out[index] = 0;
    }
  }
  return out ?? codes;
}

function getKernel(): ColorMapsKernel {
  kernel ??= getKernelClient();
  return kernel;
}

/** Test seam: swap the kernel (the app uses the worker client). */
export function setColorMapsKernel(next: ColorMapsKernel | null): void {
  kernel = next;
}

export function getColorMaps(): ColorMapsState {
  return state;
}

export function subscribeColorMaps(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** React binding: re-renders when the maps change. */
export function useColorMaps(): ColorMapsState {
  return useSyncExternalStore(subscribeColorMaps, getColorMaps, getColorMaps);
}

/** The merged derivation override in force, or null (the document's own settings). */
export function getColorMapsOverride(): ColorMapsOverride | null {
  return override;
}

/**
 * Set (or clear) the derivation override of `owner`.
 *
 * `owner` is a token the caller holds for the duration (the animation run, a
 * look preview): only an owner's own `null` removes its entry, so an older
 * run's teardown arriving after a newer run has started (the Animation screen
 * cancels the previous run and starts the next immediately) cannot lift the
 * newer run's override. Entries of different owners merge: `polygonSize` takes
 * the latest owner's value and `settings` merge key by key.
 *
 * A change re-derives whatever it invalidated - `syncColorMaps` recomputes
 * from the *effective* parameters, so going in and out of an animation or a
 * look preview rebuilds the tree stamp and shade map - and a no-op change does
 * nothing. Called by the animation frame loop (docs/architecture.md rule 11)
 * and by `render/lookOverride.ts`.
 */
export function setColorMapsOverride(next: ColorMapsOverride | null, owner: object): void {
  overrideEntries.delete(owner);
  // Re-inserted last so the latest owner wins a merge.
  if (next !== null) overrideEntries.set(owner, next);
  applyOverride();
}

/** Merge the entries and re-sync when the effective value moved. */
function applyOverride(): void {
  let polygonSize: number | null = null;
  let settings: Partial<SceneSettings> | null = null;
  for (const entry of overrideEntries.values()) {
    if (entry.polygonSize !== undefined) polygonSize = int(entry.polygonSize);
    if (entry.settings) settings = { ...(settings ?? {}), ...entry.settings };
  }
  const merged: ColorMapsOverride | null =
    polygonSize === null && settings === null
      ? null
      : {
          ...(polygonSize === null ? {} : { polygonSize }),
          ...(settings === null ? {} : { settings }),
        };
  if (sameJson(override, merged)) return;
  override = merged;
  syncColorMaps();
}

/** The document the derivation reads: the store's with the override's settings applied. */
function derivationDocument(document: SceneDocument): SceneDocument {
  const settings = override?.settings;
  if (!settings) return document;
  return { ...document, settings: { ...document.settings, ...settings } };
}

function emit(): void {
  for (const listener of listeners) listener();
}

function setState(patch: Partial<ColorMapsState>): void {
  state = { ...state, ...patch };
  emit();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Byte equality, for "did the tree stamp actually move?" (see `drain`). */
function sameBytes(a: Uint8Array | undefined, b: Uint8Array | undefined): boolean {
  if (!a || !b || a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

/**
 * The tree parameters the derivation uses for a document and grid: the
 * document's own, with a running animation's forced `polygon_size` in place of
 * `settings.polygon_size` (docs/architecture.md rule 11). Every place that
 * builds or re-checks the tree params goes through here, so the queue and the
 * keys always agree with what the frame line draws. `features` is for tests and
 * previews that force a flag; production reads the live Enhanced table.
 */
export function derivedTreeParams(
  document: SceneDocument,
  grid: TerrainGrid,
  features?: FeatureFlags,
): TreeParams {
  return treeParams(document, grid, override?.polygonSize, features);
}

/**
 * The job the current document and grid call for, or null when there is no
 * grid. Shared by `syncColorMaps` and `drain`'s stale-result re-queue.
 */
function currentJob(): Job | null {
  const runtime = getTerrainRuntime();
  const grid = runtime.grid;
  if (!grid) return null;
  const document = derivationDocument(useSceneStore.getState().document);
  const color = colorParams(document, runtime.stretchPreview !== null || runtime.stretchApplied);
  const shade = shadeParams(document);
  const overlay = combinedOverlay(runtime.waterSlots, document.roads, document.paints, grid);
  const slots = overlay.slots;
  const cleared = overlay.cleared;
  const storedMap = getTerrainRuntime().storedColorMap;
  const stored =
    storedMap &&
    storedMap.length === grid.data.length &&
    document.importV4s?.colorInputs !== undefined &&
    document.importV4s.colorInputs === colorInputsKey(document.settings)
      ? storedMap
      : null;
  // The loaded scene's auto-tree codes are only used while its colour map is
  // (TR12): once a colouring edit invalidates the map, the placement pass runs
  // and re-plants from the fresh slots.
  const storedCodes = stored ? getTerrainRuntime().storedTreeCodes : null;
  const trees = derivedTreeParams(document, grid);
  // Ecological placement reads the analysis' wetness once it describes this
  // grid (null before: the moisture term is 1 until it lands).
  const wetness =
    trees.trees !== 0 && trees.ecology && !storedCodes
      ? ecologyWetness(getTerrainAnalysis().maps, grid)
      : null;
  const objectParamsForDocument = objectParams(document);
  const objects = houseCells(document);
  // The house layer's rotations: the document's per-house field, aligned
  // with the kernel's instance records. A placement or rotation edit bumps
  // `revisions.objects`, so the house key already covers it.
  const rotations = houseRotations(document, grid);
  const elevations = houseElevations(document, grid);
  const objectsRevision = useSceneStore.getState().revisions.objects;
  const key = identityId(grid);
  const colorKey = `${key}|${slots ? identityId(slots) : 0}|${cleared ? identityId(cleared) : 0}|${stored ? `stored:${identityId(stored)}` : JSON.stringify(color)}`;
  // The placement reads the colour map, so the tree layer is stale whenever
  // the colour map is — and otherwise only when an input of placement or the
  // prologue changes (a lens change must not re-place), or a
  // placement edit changed the user trees. `polygon_size` is deliberately not
  // in the colour key: the colour and placement passes do not read it, only the
  // shade stamp does (see `shadeKey`). The stored codes ride along: they are
  // the layer itself while the stored map is in use (TR12).
  const treeKey = `${colorKey}|${storedCodes ? `codes:${identityId(storedCodes)}` : 0}|${treeLayerKey(trees, objectsRevision)}${wetness ? `|wet:${wetness.key}` : ''}`;
  // The house layer reads only the placed houses, the cell spacing and the
  // vertical scale, so a camera or colouring edit leaves it alone.
  const houseInputs = houseLayerKey(objectParamsForDocument, objectsRevision);
  const houseKey = `${key}|${houseInputs}`;
  // The tree and house stamps mark the shade map, so a layer change invalidates
  // it, and so does a change of what gates the stamp (`polygon_size`). The
  // stamp key is built from the *effective* params, so a run's forced
  // `polygon_size = 1` (animation.md rule 11) is an input of the shade key too.
  // The object revision already covers a placement edit; the house key is
  // in the shade key so a house4 placement — the one house code that casts an
  // object shadow — is visibly an input of the stamp.
  const shadeKey = `${key}|${JSON.stringify(shade)}|${treeKey}|${treeStampKey(trees)}|${houseKey}`;
  const templateKey = trees.trees !== 0 ? treeTemplateKey(trees) : '';
  return {
    grid,
    color,
    shade,
    overlay: slots,
    cleared,
    stored,
    storedCodes,
    trees,
    wetness,
    objects,
    rotations,
    elevations,
    objectParams: objectParamsForDocument,
    objectsRevision,
    colorKey,
    treeKey,
    houseInputs,
    houseKey,
    shadeKey,
    templateKey,
  };
}

/** The committed maps already match `job`. */
function isCommitted(job: Job): boolean {
  return (
    job.colorKey === committedColorKey &&
    job.treeKey === committedTreeKey &&
    job.houseKey === committedHouseKey &&
    job.shadeKey === committedShadeKey &&
    job.templateKey === committedTemplateKey &&
    state.maps?.grid === job.grid
  );
}

function sameRequest(a: Job | null, b: Job): boolean {
  return (
    a !== null &&
    a.colorKey === b.colorKey &&
    a.houseKey === b.houseKey &&
    a.shadeKey === b.shadeKey &&
    a.templateKey === b.templateKey
  );
}

/** Recompute whatever the document invalidated; cheap when nothing did. */
export function syncColorMaps(): void {
  const job = currentJob();
  if (!job) {
    desired = null;
    if (state.maps) {
      // No landscape: drop the kernel's private grid copy with the maps.
      relay.reset();
      committedColorKey = '';
      committedTreeKey = '';
      committedShadeKey = '';
      setState({ maps: null, status: 'idle', error: null });
    }
    return;
  }
  if (isCommitted(job)) {
    // Back to what is on screen (A→B→A): whatever is queued is now stale.
    desired = null;
    return;
  }
  if (sameRequest(pending, job)) {
    // The running job is this request again (B→C→B): drop the queued C, so
    // the running result commits instead of being superseded.
    desired = null;
    return;
  }
  if (sameRequest(desired, job)) {
    // Already queued (a store change that only touched the undo history).
    return;
  }
  desired = job;
  if (!running) {
    running = true;
    inFlight = drain();
  }
}

/** The per-house instance records (the emitter prologue, objects.md rule 3). */
async function computeHouses(
  client: ColorMapsKernel,
  grid: TerrainGrid,
  objects: Int32Array,
  params: ObjectParams,
  rotations: Float32Array,
  elevations: Float32Array,
): Promise<HouseLayer> {
  const instances = await client.houseInstances(
    relay.kernelGrid(client, grid),
    objects,
    JSON.stringify(params),
  );
  const count = Math.floor(instances.length / HOUSE_INSTANCE_STRIDE);
  if (elevations.length === count) {
    for (let index = 0; index < count; index += 1) {
      instances[index * HOUSE_INSTANCE_STRIDE + 2]! += elevations[index]!;
    }
  }
  return {
    grid,
    instances,
    // `houseRotations` replays the kernel's last-row/column gate, so a length
    // mismatch means the two filters drifted: draw unrotated rather than turn
    // the wrong house.
    rotations: rotations.length === count ? rotations : new Float32Array(count),
    count,
  };
}

/**
 * Placement then the per-tree prologue: the tree layer for one colour map.
 *
 * The renderer plants at the end of the colour pass, before the cliff pass
 * ( → , then ), so placement reads the pre-cliff
 * map: with `zone` the kernel rebuilds it from the colouring parameters and the
 * water/road overlay. An imported colour map has no pre-cliff form, so a
 * stored map is read as is (`zone` null) — and its high bytes' auto-tree codes
 * are drawn verbatim (`storedCodes`, TR12), never re-planted from the
 * post-cliff slots.
 */
async function computeTrees(
  client: ColorMapsKernel,
  grid: TerrainGrid,
  color: Uint8Array,
  params: TreeParams,
  zone: { color: ColorMapParams; overlay: Uint8Array | null } | null,
  storedCodes: Uint8Array | null,
  cleared: Uint8Array | null,
  wetness: Uint8Array | null = null,
): Promise<TreeLayer> {
  const json = JSON.stringify(params);
  const kernelGrid = relay.kernelGrid(client, grid);
  const placed = storedCodes
    ? await client.treePlacement(kernelGrid, color, json, '', undefined, storedCodes)
    : zone
      ? wetness
        ? await client.treePlacement(
            kernelGrid,
            color,
            json,
            JSON.stringify(zone.color),
            zone.overlay ?? undefined,
            undefined,
            wetness,
          )
        : await client.treePlacement(
            kernelGrid,
            color,
            json,
            JSON.stringify(zone.color),
            zone.overlay ?? undefined,
          )
      : wetness
        ? await client.treePlacement(kernelGrid, color, json, '', undefined, undefined, wetness)
        : await client.treePlacement(kernelGrid, color, json);
  // A deleted cell draws no tree, exactly as its slot-0 colour map does in the
  // original (O11).
  const codes = clearTreeCodes(placed, cleared, grid);
  let instances = await client.treeInstances(kernelGrid, codes, json);
  // Multi-tree cells: a zone density above 256 (Poisson only) adds trees the
  // one-code-per-cell map cannot hold.
  if (
    params.poisson &&
    !storedCodes &&
    client.treeExtraInstances &&
    params.tree_density.some((density) => density > 256)
  ) {
    const extra = await client.treeExtraInstances(
      kernelGrid,
      color,
      codes,
      json,
      zone ? JSON.stringify(zone.color) : undefined,
      zone?.overlay ?? undefined,
    );
    if (extra.length > 0) {
      const merged = new Float32Array(instances.length + extra.length);
      merged.set(instances);
      merged.set(extra, instances.length);
      instances = merged;
    }
  }
  return {
    grid,
    codes,
    instances,
    count: Math.floor(instances.length / TREE_INSTANCE_STRIDE),
  };
}

async function drain(): Promise<void> {
  try {
    while (desired) {
      const job = desired;
      desired = null;
      pending = job;
      setState({ status: 'working', error: null });
      const client = getKernel();
      const reuse = state.maps !== null && state.maps.grid === job.grid;
      const color = clearSlots(
        reuse && job.colorKey === committedColorKey
          ? state.maps!.color
          : job.stored
            ? applyOverlay(job.stored, job.overlay)
            : await client.colorMap(
                relay.kernelGrid(client, job.grid),
                JSON.stringify(job.color),
                job.overlay ?? undefined,
              ),
        job.cleared,
      );
      const trees =
        job.trees.trees === 0
          ? emptyTreeLayer(job.grid)
          : reuse && job.treeKey === committedTreeKey && state.maps!.trees
            ? state.maps!.trees
            : await computeTrees(
                client,
                job.grid,
                color,
                job.trees,
                job.stored ? null : { color: job.color, overlay: job.overlay },
                job.storedCodes,
                job.cleared,
                job.wetness?.data ?? null,
              );
      // The house layer reads the document's placements, not the colour map, so
      // it is rebuilt only when a placement, the spacing or the vertical scale
      // changed — and it is the cheap pass (no colour map, no sweep).
      const houses =
        job.objects.length === 0
          ? emptyHouseLayer(job.grid)
          : reuse && job.houseKey === committedHouseKey && state.maps!.houses
            ? state.maps!.houses
            : await computeHouses(
                client,
                job.grid,
                job.objects,
                job.objectParams,
                job.rotations,
                job.elevations,
              );
      // The shade map only needs recomputing when the light changed or the
      // tree stamp moved. A colouring change (tree line, dither, cliffs) is an
      // input of the placement pass, but if the codes come out identical the
      // stamp — and therefore the shade map — is unchanged.
      const shadeJson = JSON.stringify(job.shade);
      const stampMoved = !sameBytes(trees.codes, committedCodes ?? undefined);
      // `stamp_shadow` is gated on the trees flag and `polygon_size == 1`.
      const stampGate = treeStampKey(job.trees);
      const shade =
        reuse &&
        shadeJson === committedShadeParams &&
        !stampMoved &&
        stampGate === committedStamp &&
        job.houseKey === committedHouseKey
          ? state.maps!.shade
          : await client.shadeMap(
              relay.kernelGrid(client, job.grid),
              shadeJson,
              trees.codes,
              JSON.stringify(job.trees),
              job.objects,
            );
      const key = job.templateKey;
      if (job.trees.trees !== 0 && templates?.key !== key) {
        templates = { key, packed: await client.treeTemplates(JSON.stringify(job.trees)) };
      }
      if (houses.count > 0 && !houseTemplateSet) {
        houseTemplateSet = await client.houseTemplates();
      }
      if (!strata) {
        strataRequest ??= client.strataPattern();
        try {
          strata = await strataRequest;
        } catch (error) {
          strataRequest = null;
          throw error;
        }
      }
      // A newer document change queued another job: drop this result.
      if (desired) {
        pending = null;
        continue;
      }
      const currentGrid = getTerrainRuntime().grid;
      const currentDocument = derivationDocument(useSceneStore.getState().document);
      const currentRuntime = getTerrainRuntime();
      if (
        currentGrid !== job.grid ||
        !sameJson(
          colorParams(
            currentDocument,
            currentRuntime.stretchPreview !== null || currentRuntime.stretchApplied,
          ),
          job.color,
        ) ||
        !sameJson(shadeParams(currentDocument), job.shade) ||
        !sameJson(derivedTreeParams(currentDocument, job.grid), job.trees) ||
        houseLayerKey(objectParams(currentDocument), useSceneStore.getState().revisions.objects) !==
          job.houseInputs ||
        useSceneStore.getState().revisions.objects !== job.objectsRevision
      ) {
        // Stale on arrival with nothing queued: the document moved on without
        // a sync reaching the queue. Re-queue what it asks for now.
        pending = null;
        const next = currentJob();
        if (next && !isCommitted(next)) desired = next;
        continue;
      }
      committedColorKey = job.colorKey;
      committedTreeKey = job.treeKey;
      committedHouseKey = job.houseKey;
      committedShadeKey = job.shadeKey;
      committedShadeParams = shadeJson;
      committedStamp = stampGate;
      committedTemplateKey = job.templateKey;
      committedCodes = trees.codes;
      pending = null;
      setState({
        maps: {
          grid: job.grid,
          color,
          shade,
          strata: strata ?? new Uint8Array(256),
          trees: trees.count > 0 ? trees : null,
          treeTemplates: job.trees.trees !== 0 ? (templates?.packed ?? null) : null,
          treeTemplateKey: job.trees.trees !== 0 ? (templates?.key ?? '') : '',
          houses: houses.count > 0 ? houses : null,
          houseTemplates: houses.count > 0 ? houseTemplateSet : null,
          houseTemplateKey: houses.count > 0 ? HOUSE_TEMPLATE_KEY : '',
        },
        status: 'idle',
        error: null,
      });
    }
    // The last job was dropped (stale, nothing queued): the committed maps
    // still stand, so the queue is idle rather than stuck on 'working'.
    if (state.status === 'working') setState({ status: 'idle' });
  } catch (error) {
    // Drop the whole queue: a kept `desired` would make the next sync with the
    // same key a no-op, and the job would be lost.
    pending = null;
    desired = null;
    setState({ status: 'error', error: errorMessage(error) });
  } finally {
    running = false;
    pending = null;
  }
}

/**
 * Resolve once the maps match the current document. The parity harness and the
 * tests use it instead of polling; it is a no-op when nothing is running.
 */
export async function whenColorMapsSettled(): Promise<void> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const run = inFlight;
    await run;
    if (!running && !desired && run === inFlight) return;
  }
}

/** Back to the initial state (tests, "new landscape"). */
export function resetColorMaps(): void {
  desired = null;
  pending = null;
  composedOverlay = null;
  committedColorKey = '';
  committedTreeKey = '';
  committedHouseKey = '';
  committedShadeKey = '';
  committedShadeParams = '';
  committedStamp = '';
  committedTemplateKey = '';
  committedCodes = null;
  templates = null;
  houseTemplateSet = null;
  // A hard reset also drops a run's derivation override (the run's own
  // teardown owns the normal path; this is for a new landscape or a test).
  override = null;
  overrideEntries.clear();
  state = { maps: null, status: 'idle', error: null };
  emit();
}

// Page singleton: follow the store, the terrain runtime and the Enhanced
// feature switches (the Poisson-disk flag changes the tree placement input).
useSceneStore.subscribe(syncColorMaps);
subscribeTerrainRuntime(syncColorMaps);
subscribeFeatureSettings(syncColorMaps);
// Ecological tree placement reads the analysis' wetness (`treeEcology.ts`).
subscribeTerrainAnalysis(syncColorMaps);
