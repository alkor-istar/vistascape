/**
 * The wave height field.
 *
 * `docs/architecture.md` rules 2–5 displace every water corner by
 * `wave(x, y)`, a sum of four sines whose distance term is truncated to
 * float32. At the three distant sources `d ≈ 1e7`, where float32 has a 1.0
 * spacing *and* the squared terms lose their precision, so a GLSL
 * implementation cannot reproduce the staircase the renderer produces. The
 * kernel therefore evaluates the field per grid sample (f64 with the
 * documented `fround` points) and the shader only adds the value.
 *
 * This module owns *when* the field is stale, like `colorMaps.ts`:
 *  - a new grid, a wave parameter or a phase advance invalidates it;
 *  - the phase starts at the document's `wave_phase` and advances one frame
 *    per completed render (rule 5), exactly like the renderer — a preview
 *    frame does not advance it, so a still render is reproducible;
 *  - a save reads the live phase (`withLiveWavePhase`) instead of writing it
 *    into the document: a render is not an undoable edit;
 *  - work is serialised and only the newest result is committed.
 */
import { useSyncExternalStore } from 'react';

import { GridRelay } from '@/kernel/relay';
import { getKernelClient } from '@/kernel/singleton';

import type { SceneDocument } from './document';
import { useSceneStore } from './store';
import { SCENE_DEFAULTS } from './schema.gen';
import { effectiveGridSpacing, type TerrainGrid } from './terrain';
import { getTerrainRuntime, subscribeTerrainRuntime } from './terrainRuntime';

/** The kernel's `WaveParams` (docs/architecture.md §3). */
export interface WaveParams {
  length: number;
  speed: number;
  amplitude: number;
  /** Phase in percent of a cycle. */
  phase: number;
  source: number;
  cell_x: number;
  cell_y: number;
  /** Enhanced mode: no float32 truncation. */
  smooth: boolean;
  /** The distant sources still at the origin (`waveSourcesAtOrigin`). */
  sources_at_origin: boolean;
}

/** The displacement field the renderer uploads. */
export interface WaveField {
  grid: TerrainGrid;
  /** One height per buffer sample, row-major `(h+2)*(w+2)`. */
  heights: Float32Array;
  /** The phase (radians) the field was evaluated at. */
  phi: number;
}

export interface WaveFieldState {
  field: WaveField | null;
  status: 'idle' | 'working' | 'error';
  error: string | null;
}

/** The kernel calls this module needs (a test seam). */
export interface WaveFieldKernel {
  waveHeights(grid: TerrainGrid, params: string): Promise<Float32Array>;
  /**
   * The grid the kernel call takes ownership of (`KernelClient.privateGrid`) —
   * one copy per grid version instead of a clone per frame (an animation
   * re-evaluates the field on every phase advance). A fake may omit it: the
   * relay then passes the grid itself, which is cloned as before.
   */
  privateGrid?(grid: TerrainGrid): TerrainGrid;
}

const TWO_PI = Math.PI * 2;

let state: WaveFieldState = { field: null, status: 'idle', error: null };
const listeners = new Set<() => void>();
let kernel: WaveFieldKernel | null = null;
/**
 * The grid the kernel call moves into the worker (`KernelClient`'s private grid
 * contract): the copy is made once per grid version, so an animation's
 * per-frame re-evaluations transfer it instead of cloning it.
 */
const relay = new GridRelay();
let desired: Job | null = null;
let running = false;
let inFlight: Promise<void> = Promise.resolve();
let committedKey = '';
/** The current (live) phase in radians (rule 5: it advances one frame per render). */
let phi = 0;
/**
 * The document's `wave_phase` the live phase was last reset from. It is the
 * *document* value, never the advanced one: a render advances `phi` but leaves
 * this alone, so the next sync sees no document change and keeps the advance;
 * a typed, loaded or undone `wave_phase` differs and resets `phi`.
 */
let documentPhase: number | null = null;
/** The store's load counter at the last sync: a file load resets the phase too. */
let documentLoads = -1;

interface Job {
  grid: TerrainGrid;
  params: WaveParams;
  key: string;
}

const gridIds = new WeakMap<TerrainGrid, number>();
let nextGridId = 1;

function gridKey(grid: TerrainGrid): number {
  let id = gridIds.get(grid);
  if (id === undefined) {
    id = nextGridId;
    nextGridId += 1;
    gridIds.set(grid, id);
  }
  return id;
}

function getKernel(): WaveFieldKernel {
  kernel ??= getKernelClient();
  return kernel;
}

/** Test seam: swap the kernel (the app uses the worker client). */
export function setWaveFieldKernel(next: WaveFieldKernel | null): void {
  kernel = next;
}

export function getWaveField(): WaveFieldState {
  return state;
}

export function subscribeWaveField(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** React binding: re-renders when the field changes. */
export function useWaveField(): WaveFieldState {
  return useSyncExternalStore(subscribeWaveField, getWaveField, getWaveField);
}

function emit(): void {
  for (const listener of listeners) listener();
}

function setState(patch: Partial<WaveFieldState>): void {
  state = { ...state, ...patch };
  emit();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * : the phase in radians from the stored percent — `P·2π/100`
 * stored into the **float32** global . The wave function reads that
 * float32 (docs/architecture.md rule 3), so the live phase here is float32 too.
 */
export function phaseFromPercent(percent: number): number {
  return Math.fround((percent * TWO_PI) / 100);
}

/**
 * : one frame's phase step `dphi = 2π / speed`, speed 0 mapped to 1,
 * also a **float32** global.
 */
export function phaseStep(speed: number): number {
  return Math.fround(TWO_PI / (speed === 0 ? 1 : speed));
}

/** The current phase in percent of a cycle (rule 5 stores it that way). */
export function wavePhasePercent(): number {
  return (phi * 100) / TWO_PI;
}

/**
 * A copy of `document` whose `wave_phase` is the live phase — the document a
 * save writes.
 *
 * The renderer's savers copy the post-advance percent global into
 * the header, but a render must not be an undoable edit and a store write per
 * frame would flood the history and re-trigger the preview, so the live phase
 * stays out of the document. The save therefore swaps the typed value for the
 * live one in a copy; the store, its history and the field job queue are
 * untouched. With no advance the *same* document is returned, which keeps an
 * untouched scene's export byte-identical.
 *
 * Syncing first covers a save that is the first reader after a load or a typed
 * value; for the usual case (the store subscription already synced) it is a
 * no-op.
 */
export function withLiveWavePhase(document: SceneDocument): SceneDocument {
  syncPhase(document);
  if (phi === phaseFromPercent(document.settings.wave_phase)) return document;
  // The percent the f32 global would hold; the header stores it as f32 too.
  return { ...document, settings: { ...document.settings, wave_phase: wavePhasePercent() } };
}

/** Reset the phase to the document's `wave_phase` (a load, an undo, a typed value). */
function syncPhase(document: SceneDocument): void {
  const source = document.settings.wave_phase;
  const loads = useSceneStore.getState().loads;
  if (documentPhase === source && documentLoads === loads) return;
  documentPhase = source;
  documentLoads = loads;
  phi = phaseFromPercent(source);
  committedKey = '';
}

/** The wave parameters the kernel needs, from the document. */
export function waveParams(document: SceneDocument): WaveParams {
  const settings = document.settings;
  // The edit-derived cell size: resizing edits move the cells, not the
  // document's base spacing (terrain.md rule 8).
  const [cellX, cellY] = effectiveGridSpacing(document);
  return {
    length: settings.wave_length,
    speed: settings.wave_speed,
    amplitude: settings.wave_amplitude,
    // The kernel derives `phi = P * 2*pi / 100`, so the live phase goes back
    // through the same percent conversion the renderer stores.
    phase: wavePhasePercent(),
    source: settings.wave_source,
    cell_x: cellX,
    cell_y: cellY,
    smooth: false,
    sources_at_origin: waveSourcesAtOrigin(document),
  };
}

/**
 * Whether the renderer would still have its distant wave sources at the origin
 * (`render/wave.ts` `WaveInputs.sources_at_origin`): the document came from a Vista-format file,
 * which carries no wave fields, and the wave source is still the default the
 * import gave it. Setting the source (the renderer's WaveSource setter) moves
 * them out to 10 000 km. A source explicitly set back to the default value is
 * indistinguishable here — a known approximation of the renderer's session
 * state.
 */
export function waveSourcesAtOrigin(document: SceneDocument): boolean {
  return (
    document.importV4s?.variant === 'vista' &&
    document.settings.wave_source === SCENE_DEFAULTS.wave_source
  );
}

/** Recompute the field when the grid, a wave parameter or the phase changed. */
export function syncWaveField(): void {
  const grid = getTerrainRuntime().grid;
  const document = useSceneStore.getState().document;
  syncPhase(document);
  if (!grid || document.settings.waves === 0) {
    if (state.field) {
      committedKey = '';
      // Drop the kernel's private grid copy too: nothing will read it until a
      // grid is back (8.4 MB at 2050², 33.6 MB at 4098²).
      relay.reset();
      setState({ field: null, status: 'idle', error: null });
    }
    return;
  }
  const params = waveParams(document);
  const key = `${gridKey(grid)}|${JSON.stringify(params)}`;
  if (key === committedKey && state.field?.grid === grid) return;
  if (desired?.key === key) return;
  desired = { grid, params, key };
  if (!running) {
    running = true;
    inFlight = drain();
  }
}

async function drain(): Promise<void> {
  try {
    while (desired) {
      const job = desired;
      desired = null;
      setState({ status: 'working', error: null });
      const client = getKernel();
      const heights = await client.waveHeights(
        relay.kernelGrid(client, job.grid),
        JSON.stringify(job.params),
      );
      // A newer document change queued another job: drop this result.
      if (desired) continue;
      committedKey = job.key;
      setState({
        field: { grid: job.grid, heights, phi: (job.params.phase * TWO_PI) / 100 },
        status: 'idle',
        error: null,
      });
    }
  } catch (error) {
    setState({ status: 'error', error: errorMessage(error) });
  } finally {
    running = false;
  }
}

/**
 * Advance the phase by one frame (, rule 5): `phi += 2*pi / speed`.
 * Called after a completed *final* render, never for a preview frame.
 *
 * The renderer writes the post-advance percent back into the global the `.V4S`
 * saves. VistaScape keeps the live phase here instead of writing the document:
 * a render is not an undoable edit, and a store write per frame would flood
 * the history and re-trigger the preview. A save reads the live phase through
 * `withLiveWavePhase`, so the exported `wave_phase` is the advanced one.
 */
export function advanceWavePhase(): void {
  const document = useSceneStore.getState().document;
  // Start from the document's phase if it changed since the last sync.
  syncPhase(document);
  const settings = document.settings;
  //  is a float32 ( is `fadd dword`), so the advance is
  // rounded every frame — a double accumulator drifts from the renderer's
  // staircase after a long animation (docs/architecture.md rule 5).
  phi = Math.fround(phi + phaseStep(settings.wave_speed));
  committedKey = '';
  syncWaveField();
}

/** Resolve once the field matches the document (the parity harness awaits it). */
export async function whenWaveFieldSettled(): Promise<void> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const run = inFlight;
    await run;
    if (!running && !desired && run === inFlight) return;
  }
}

/** Back to the initial state (tests, "new landscape"). */
export function resetWaveField(): void {
  desired = null;
  committedKey = '';
  documentPhase = null;
  documentLoads = -1;
  phi = 0;
  state = { field: null, status: 'idle', error: null };
  emit();
}

useSceneStore.subscribe(syncWaveField);
subscribeTerrainRuntime(syncWaveField);
