/**
 * The terrain analysis (Enhanced `terrainAux`): flow, wetness, slope,
 * curvature and deposition per grid sample, packed into the `uTerrainAux`
 * layers (`render/terrainAux.ts` documents the channels,
 * `kernel/src/terrain/analysis.rs` the algorithms).
 *
 * Derived data, never stored in the scene JSON (docs/architecture.md,
 * "Terrain analysis"):
 *
 *  - **Input**: the final derived grid (`TerrainRuntimeState.grid`, after the
 *    whole edit log and the sea level), its water slots (the sea's samples are
 *    flow outlets), the hydraulic erosion's deposition map when one describes
 *    the grid (otherwise the kernel writes a curvature × flow proxy), the
 *    vertical scale and the effective spacing.
 *  - **Key** ({@link analysisKey}): the grid's derive key
 *    (`TerrainRuntimeState.stateKey`: `terrainStateHash` + raw sea level) plus
 *    the vertical scale, the sea level, the spacing and the deposition map's
 *    key. Equal keys mean equal layers, so an undo back to an analysed state
 *    is a cache hit.
 *  - **Cache**: an in-memory LRU of the last few results ({@link CACHE_LIMIT});
 *    the analysis is cheap enough (well under a second at 1025²) that it is
 *    not persisted.
 *  - **Job**: a generation-lane kernel call (`KernelClient.terrainAnalysis`)
 *    with its own cancellation token. A newer grid cancels a stale job; a
 *    short delay ({@link ANALYSIS_DELAY_MS}) lets a burst of brush strokes
 *    settle before anything runs.
 *  - **Demand**: nothing runs unless the `terrainAux` flag is on *and*
 *    something reads the layers: the preview's Analysis view
 *    ({@link setAnalysisView}) or a consumer feature listed in
 *    {@link TERRAIN_AUX_CONSUMERS}. Classic, and Enhanced with no consumer,
 *    never pay for it.
 */
import { useSyncExternalStore } from 'react';

import { subscribeFeatureSettings } from '@/app/featureSettings';
import { getKernelClient } from '@/kernel/singleton';
import type { KernelClient } from '@/kernel/client';
import { currentFeatures, type EnhancedFeatureId, type FeatureFlags } from '@/render/features';
import {
  ANALYSIS_LAYERS,
  HORIZON_LAYERS,
  type AnalysisView,
  type TerrainAuxMaps,
} from '@/render/terrainAux';

import type { DepositionMap } from './deposition';
import { addRenderInputWait } from './renderInputWaits';
import { useSceneStore } from './store';
import type { TerrainGrid } from './terrain';
import {
  getTerrainRuntime,
  subscribeTerrainRuntime,
  type TerrainRuntimeState,
} from './terrainRuntime';
import { finiteVerticalScale } from './verticalScale';

/**
 * Enhanced features that read `uTerrainAux` and therefore need the analysis
 * whenever they are on. Ecological trees demand the layers only while their
 * pass runs ({@link ecologyDemandsAnalysis}).
 */
export const TERRAIN_AUX_CONSUMERS: readonly EnhancedFeatureId[] = [
  'terrainAo',
  'materialSplat',
  'cascadedShadows',
];

/**
 * The ecological tree placement reads the analysis' wetness
 * (scene/treeEcology.ts), but only while its pass runs: trees on, Poisson
 * placement and the ecology flag. Trees off costs no analysis.
 */
export function ecologyDemandsAnalysis(
  features: FeatureFlags,
  settings: { trees: number } | undefined,
): boolean {
  return (
    settings !== undefined &&
    settings.trees !== 0 &&
    features.poissonTrees &&
    features.ecologicalTrees
  );
}

/**
 * Features that need the horizon bake (terrain AO in 0.A, the eight horizon
 * angles in layers 2–3, `kernel/src/terrain/horizon.rs`): terrain AO and the
 * cascaded shadows' far-field horizon shadow.
 */
export const HORIZON_CONSUMERS: readonly EnhancedFeatureId[] = ['terrainAo', 'cascadedShadows'];

/** Analysis results kept in memory. */
export const CACHE_LIMIT = 3;
/** Quiet time after a change before a job starts, ms. */
export const ANALYSIS_DELAY_MS = 200;
/** Tokens live in their own range so they never collide with the terrain runtime's. */
const TOKEN_BASE = 0x4000_0000;

export type TerrainAnalysisKernel = Pick<KernelClient, 'terrainAnalysis' | 'cancelGeneration'>;

export interface TerrainAnalysisState {
  /** The layers describing the current grid, or null. */
  maps: TerrainAuxMaps | null;
  status: 'idle' | 'running' | 'error';
  /** 0..1 while a job reports. */
  progress: number | null;
  error: string | null;
}

/** Everything a job reads, plus its key. */
export interface AnalysisRequest {
  key: string;
  grid: TerrainGrid;
  spacingX: number;
  spacingY: number;
  verticalScale: number;
  water: Uint8Array | null;
  deposition: DepositionMap | null;
  /** Also bake the terrain AO and the horizon angles (four layers, not two). */
  horizon: boolean;
}

/** The cache key of an analysis (module comment). */
export function analysisKey(parts: {
  stateKey: string;
  verticalScale: number;
  seaLevel: number;
  spacingX: number;
  spacingY: number;
  depositionKey: string | null;
  horizon?: boolean;
}): string {
  const keyParts = [
    parts.stateKey,
    `vs:${parts.verticalScale}`,
    `sea:${parts.seaLevel}`,
    `dx:${parts.spacingX}`,
    `dy:${parts.spacingY}`,
    `dep:${parts.depositionKey ?? 'proxy'}`,
  ];
  // The horizon bake changes the layers; the plain key is unchanged without it.
  if (parts.horizon) keyParts.push('hz');
  return keyParts.join('|');
}

/** The request for the runtime's grid, or null when there is none to analyse. */
export function analysisRequest(
  runtime: Pick<
    TerrainRuntimeState,
    'grid' | 'stateKey' | 'spacingX' | 'spacingY' | 'waterSlots' | 'deposition'
  >,
  settings: { vertical_scale: number; sea_level: number },
  horizon = false,
): AnalysisRequest | null {
  const grid = runtime.grid;
  if (!grid || !runtime.stateKey || grid.width === 0 || grid.height === 0) return null;
  const samples = (grid.width + 2) * (grid.height + 2);
  const deposition =
    runtime.deposition &&
    runtime.deposition.width === grid.width &&
    runtime.deposition.height === grid.height &&
    runtime.deposition.data.length === samples
      ? runtime.deposition
      : null;
  const water =
    runtime.waterSlots && runtime.waterSlots.length === samples ? runtime.waterSlots : null;
  const verticalScale = finiteVerticalScale(settings.vertical_scale);
  return {
    key: analysisKey({
      stateKey: runtime.stateKey,
      verticalScale,
      seaLevel: settings.sea_level,
      spacingX: runtime.spacingX,
      spacingY: runtime.spacingY,
      depositionKey: deposition?.key ?? null,
      horizon,
    }),
    grid,
    spacingX: runtime.spacingX,
    spacingY: runtime.spacingY,
    verticalScale,
    water,
    deposition,
    horizon,
  };
}

/** True when the flags ask for the horizon bake. */
export function horizonDemanded(features: FeatureFlags): boolean {
  return HORIZON_CONSUMERS.some((id) => features[id]);
}

/** True when the flags and the view ask for the analysis. */
export function analysisDemanded(
  features: FeatureFlags,
  view: AnalysisView,
  settings?: { trees: number },
): boolean {
  if (!features.terrainAux) return false;
  return (
    view !== 'off' ||
    TERRAIN_AUX_CONSUMERS.some((id) => features[id]) ||
    ecologyDemandsAnalysis(features, settings)
  );
}

// --- the Analysis view (transient UI state, not saved, not undoable) -------

let view: AnalysisView = 'off';
const viewListeners = new Set<() => void>();

export function getAnalysisView(): AnalysisView {
  return view;
}

/** Pick the channel the preview drapes over the terrain ('off' for none). */
export function setAnalysisView(next: AnalysisView): void {
  if (next === view) return;
  view = next;
  for (const listener of viewListeners) listener();
  syncTerrainAnalysis();
}

export function subscribeAnalysisView(listener: () => void): () => void {
  viewListeners.add(listener);
  return () => {
    viewListeners.delete(listener);
  };
}

export function useAnalysisView(): AnalysisView {
  return useSyncExternalStore(subscribeAnalysisView, getAnalysisView, getAnalysisView);
}

// --- the runtime ------------------------------------------------------------

let state: TerrainAnalysisState = { maps: null, status: 'idle', progress: null, error: null };
const listeners = new Set<() => void>();
let kernel: TerrainAnalysisKernel | null = null;
/** Results by key, oldest first. */
const cache = new Map<string, TerrainAuxMaps>();
let delayMs = ANALYSIS_DELAY_MS;
let nextToken = TOKEN_BASE;
/** The scheduled or running job. */
let pending: {
  request: AnalysisRequest;
  token: number;
  timer: ReturnType<typeof setTimeout> | null;
} | null = null;
let inFlight: Promise<void> = Promise.resolve();
let featureOverride: FeatureFlags | null = null;

function emit(): void {
  for (const listener of listeners) listener();
}

function setState(patch: Partial<TerrainAnalysisState>): void {
  state = { ...state, ...patch };
  emit();
}

function getKernel(): TerrainAnalysisKernel {
  kernel ??= getKernelClient();
  return kernel;
}

function remember(maps: TerrainAuxMaps): void {
  cache.delete(maps.key);
  cache.set(maps.key, maps);
  while (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    cache.delete(oldest.value);
  }
}

/** Stop the scheduled or running job. */
function cancelPending(): void {
  const job = pending;
  if (!job) return;
  pending = null;
  if (job.timer !== null) clearTimeout(job.timer);
  else void getKernel().cancelGeneration(job.token);
}

function start(job: NonNullable<typeof pending>): void {
  job.timer = null;
  const { request, token } = job;
  setState({ status: 'running', progress: 0, error: null });
  inFlight = (async () => {
    try {
      const data = await getKernel().terrainAnalysis(
        request.grid,
        {
          spacingX: request.spacingX,
          spacingY: request.spacingY,
          verticalScale: request.verticalScale,
          horizon: request.horizon,
        },
        request.water,
        request.deposition?.data ?? null,
        {
          token,
          onProgress: (fraction) => {
            if (pending === job) setState({ progress: fraction });
          },
        },
      );
      if (pending !== job) return;
      pending = null;
      const maps: TerrainAuxMaps = {
        key: request.key,
        grid: request.grid,
        width: request.grid.width,
        height: request.grid.height,
        layers: request.horizon ? ANALYSIS_LAYERS + HORIZON_LAYERS : ANALYSIS_LAYERS,
        data,
        deposition: request.deposition ? 'erosion' : 'proxy',
      };
      remember(maps);
      setState({ maps, status: 'idle', progress: null, error: null });
    } catch (error) {
      if (pending !== job) return;
      pending = null;
      const message = error instanceof Error ? error.message : String(error);
      if (message === 'cancelled') {
        setState({ status: 'idle', progress: null });
      } else {
        setState({ status: 'error', progress: null, error: message });
      }
    }
  })();
}

/**
 * Bring the published layers in line with the grid, the settings, the flags
 * and the view. Cheap when nothing changed; called on every store, terrain
 * runtime, feature-switch and view change.
 */
export function syncTerrainAnalysis(): void {
  const features = featureOverride ?? currentFeatures();
  const request = analysisDemanded(features, view, useSceneStore.getState().document.settings)
    ? analysisRequest(
        getTerrainRuntime(),
        useSceneStore.getState().document.settings,
        horizonDemanded(features),
      )
    : null;
  if (!request) {
    cancelPending();
    if (state.maps !== null || state.status !== 'idle') {
      setState({ maps: null, status: 'idle', progress: null, error: null });
    }
    return;
  }
  if (state.maps && state.maps.key === request.key && state.maps.grid === request.grid) return;
  const cached = cache.get(request.key);
  if (cached) {
    cancelPending();
    // Equal keys describe equal grids; re-point the result at this grid object.
    const maps = cached.grid === request.grid ? cached : { ...cached, grid: request.grid };
    remember(maps);
    setState({ maps, status: 'idle', progress: null, error: null });
    return;
  }
  if (pending && pending.request.key === request.key && pending.request.grid === request.grid) {
    return;
  }
  cancelPending();
  // The old layers no longer describe the grid on screen.
  if (state.maps !== null) setState({ maps: null });
  const job: NonNullable<typeof pending> = { request, token: nextToken, timer: null };
  nextToken = nextToken >= 0x7fff_fff0 ? TOKEN_BASE : nextToken + 1;
  pending = job;
  if (delayMs <= 0) start(job);
  else job.timer = setTimeout(() => start(job), delayMs);
}

export function getTerrainAnalysis(): TerrainAnalysisState {
  return state;
}

export function subscribeTerrainAnalysis(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useTerrainAnalysis(): TerrainAnalysisState {
  return useSyncExternalStore(subscribeTerrainAnalysis, getTerrainAnalysis, getTerrainAnalysis);
}

/** Resolve once no analysis is scheduled or running (tests, the parity harness). */
export async function whenTerrainAnalysisSettled(): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (!pending) return;
    if (pending.timer !== null) {
      await new Promise((resolve) => setTimeout(resolve, delayMs + 1));
      continue;
    }
    await inFlight;
  }
}

/** Test seams: the kernel, the quiet delay and the feature flags. */
export function setTerrainAnalysisKernel(next: TerrainAnalysisKernel | null): void {
  kernel = next;
}

export function setTerrainAnalysisDelay(ms: number | null): void {
  delayMs = ms ?? ANALYSIS_DELAY_MS;
}

export function setTerrainAnalysisFeatures(features: FeatureFlags | null): void {
  featureOverride = features;
}

/** Back to the initial state (tests, a new landscape). */
export function resetTerrainAnalysis(): void {
  cancelPending();
  cache.clear();
  view = 'off';
  state = { maps: null, status: 'idle', progress: null, error: null };
  emit();
}

// Page singleton: follow the store (vertical scale, sea level), the terrain
// runtime (the grid) and the Enhanced switch.
useSceneStore.subscribe(syncTerrainAnalysis);
// A final render waits for the layers terrain AO reads (app/renderHook.ts).
addRenderInputWait(whenTerrainAnalysisSettled);
subscribeTerrainRuntime(syncTerrainAnalysis);
subscribeFeatureSettings(syncTerrainAnalysis);
