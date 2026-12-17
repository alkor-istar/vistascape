/**
 * The FFT ocean tile (Enhanced `fftWaves`, plan section 7).
 *
 * Like `waterField.ts` this module owns *when* the tile is stale: the
 * `wave_spectrum`, the wave direction, the random seed or the live wave phase
 * changed, or the feature switched on. The kernel (`kernel/src/ocean.rs`)
 * evaluates one 256 m tile; a still computes it once, an animation once per
 * frame (the wave phase advances after every final render). Only the newest
 * result is committed. The tile is derived data and never enters the
 * document.
 *
 * Time: the wave phase is the animation clock. One frame advances it by
 * `100 / wave_speed` percent, and a frame is 1/25 s, so the ocean's time is
 * `phase% / 100 · wave_speed / 25` seconds: the waves move in real time at
 * 25 frames per second whatever the classic wave speed.
 */
import { useSyncExternalStore } from 'react';

import { subscribeFeatureSettings } from '@/app/featureSettings';
import { getKernelClient } from '@/kernel/singleton';
import { currentFeatures } from '@/render/features';

import type { SceneDocument } from './document';
import { useSceneStore } from './store';
import { getTerrainRuntime, subscribeTerrainRuntime } from './terrainRuntime';
import { subscribeWaveField, wavePhasePercent } from './waterField';

/** Texels per tile side. */
export const OCEAN_TILE_SIZE = 256;
/** The tile's side length in metres. */
export const OCEAN_TILE_METRES = 256;
/** Animation frames per second the wave phase is taken to advance at. */
export const OCEAN_FRAME_RATE = 25;

/** One evaluated tile, in the kernel's packed layout (`ocean_tile`). */
export interface OceanTile {
  size: number;
  /** Side length (m). */
  metres: number;
  /**
   * Three interleaved RG planes of `size²` texels: `(slope_x, slope_y)`,
   * `(height, jacobian)`, `(disp_x, disp_y)`.
   */
  data: Float32Array;
  /** The largest |height| in the tile (m): the reflection band's slack. */
  maxHeight: number;
  key: string;
}

export interface OceanFieldState {
  tile: OceanTile | null;
  status: 'idle' | 'working' | 'error';
  error: string | null;
}

/** The kernel call this module needs (a test seam). */
export interface OceanFieldKernel {
  oceanTile(params: number[], seed: number): Promise<Float32Array>;
}

let state: OceanFieldState = { tile: null, status: 'idle', error: null };
const listeners = new Set<() => void>();
let kernel: OceanFieldKernel | null = null;
let desired: { params: number[]; seed: number; key: string } | null = null;
let running = false;
let inFlight: Promise<void> = Promise.resolve();

export function setOceanFieldKernel(next: OceanFieldKernel | null): void {
  kernel = next;
}

export function getOceanField(): OceanFieldState {
  return state;
}

export function subscribeOceanField(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useOceanField(): OceanFieldState {
  return useSyncExternalStore(subscribeOceanField, getOceanField, getOceanField);
}

function setState(patch: Partial<OceanFieldState>): void {
  state = { ...state, ...patch };
  for (const listener of listeners) listener();
}

/** The ocean time (s) for a wave phase in percent and the classic wave speed. */
export function oceanTime(phasePercent: number, waveSpeed: number): number {
  const speed = Number.isFinite(waveSpeed) && waveSpeed !== 0 ? Math.abs(waveSpeed) : 1;
  const phase = Number.isFinite(phasePercent) ? phasePercent : 0;
  return ((phase / 100) * speed) / OCEAN_FRAME_RATE;
}

/**
 * The direction the waves travel toward (degrees counter-clockwise from +x)
 * for the classic `wave_source`, the compass bearing they come *from*
 * (0 = north, +y; 90 = east, +x).
 */
export function oceanDirection(waveSource: number): number {
  return 270 - (Number.isFinite(waveSource) ? waveSource : 0);
}

/** The kernel parameters `[size, tile_m, wind, fetch, direction, amplitude, choppiness, time]`. */
export function oceanParams(document: SceneDocument, phasePercent: number): number[] {
  const settings = document.settings;
  const spectrum = settings.wave_spectrum as readonly number[];
  const at = (index: number, fallback: number): number => {
    const value = spectrum[index];
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  };
  return [
    OCEAN_TILE_SIZE,
    OCEAN_TILE_METRES,
    at(2, 8),
    at(3, 50),
    oceanDirection(settings.wave_source),
    at(0, 1),
    at(1, 1),
    oceanTime(phasePercent, settings.wave_speed),
  ];
}

/** Whether the current scene wants a tile at all. */
function wanted(document: SceneDocument): boolean {
  return (
    currentFeatures().fftWaves &&
    getTerrainRuntime().grid !== null &&
    document.settings.waves !== 0 &&
    ((document.settings.wave_spectrum as readonly number[])[0] ?? 1) > 0
  );
}

/** Recompute the tile when its inputs changed. */
export function syncOceanField(): void {
  const document = useSceneStore.getState().document;
  if (!wanted(document)) {
    desired = null;
    if (state.tile || state.status !== 'idle')
      setState({ tile: null, status: 'idle', error: null });
    return;
  }
  const params = oceanParams(document, wavePhasePercent());
  const seed = document.settings.random_seed >>> 0;
  const key = `${params.join(',')}|${seed}`;
  if (state.tile?.key === key || desired?.key === key) return;
  desired = { params, seed, key };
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
      kernel ??= getKernelClient();
      const data = await kernel.oceanTile(job.params, job.seed);
      if (desired) continue;
      let maxHeight = 0;
      const size = Math.round(Math.sqrt(data.length / 6));
      const plane = size * size * 2;
      for (let index = plane; index < 2 * plane; index += 2) {
        maxHeight = Math.max(maxHeight, Math.abs(data[index]!));
      }
      setState({
        tile: { size, metres: job.params[1]!, data, maxHeight, key: job.key },
        status: 'idle',
        error: null,
      });
    }
  } catch (error) {
    setState({ status: 'error', error: error instanceof Error ? error.message : String(error) });
  } finally {
    running = false;
  }
}

/** Resolve once the tile matches the document and the feature flags. */
export async function whenOceanFieldSettled(): Promise<void> {
  syncOceanField();
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const run = inFlight;
    await run;
    if (!running && !desired && run === inFlight) return;
  }
}

/** Back to the initial state (tests, "new landscape"). */
export function resetOceanField(): void {
  desired = null;
  state = { tile: null, status: 'idle', error: null };
  for (const listener of listeners) listener();
}

useSceneStore.subscribe(syncOceanField);
subscribeTerrainRuntime(syncOceanField);
subscribeWaveField(syncOceanField);
subscribeFeatureSettings(syncOceanField);
