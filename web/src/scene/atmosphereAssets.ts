/**
 * The atmosphere assets the renderer needs: the star table, the cloud
 * density → colour table and the cloud density bitmap.
 *
 * The kernel owns the precomputes (`kernel/src/atmosphere.rs`); this module
 * decides when they are stale, caches them and notifies the preview — the
 * atmosphere counterpart of `colorMaps.ts`.
 *
 *  - the star table depends on the scene's `random_seed`;
 *  - the cloud table depends on coverage / sharpness / edge brightness / the
 *    cloud colour slot;
 *  - the cloud bitmap is the scene's imported `clouds` section (a blob) or,
 *    when the scene has none, the app's *startup* pattern — `Generate clouds`
 *    at the default size 8, seed 123456. `cloud_size` does not regenerate it
 *    (see `cloudPattern.ts`; the render fixtures are
 *    pixel-identical to `cloud-scene-base-b2`).
 */
import { sceneBlobStore } from '@/io/blobStore';
import { getKernelClient } from '@/kernel/singleton';
import {
  MULTI_SCATTER_SIZE,
  TRANSMITTANCE_HEIGHT,
  TRANSMITTANCE_WIDTH,
  atmosphereParams,
  atmosphereVector,
} from '@/render/skyModel';
import { CLOUD_NOISE_SEED, CLOUD_NOISE_SIZE } from '@/render/volumetricClouds';

import { createAssetQueue } from './assetQueue';
import type { SceneDocument } from './document';
import { CLOUD_GENERATE_SEED, CLOUD_PATTERN_BYTES, DEFAULT_CLOUD_SIZE } from './cloudPattern';
import { useSceneStore } from './store';

/** The 256-entry cloud colour slot (parameters.md §Colours). */
export const SLOT_CLOUD = 0x4c;

/** What the renderer uploads. */
export interface AtmosphereAssets {
  /** 10 000 × 10 bytes: `x,y,z` i16, pad, `r,g,b`. */
  stars: Uint8Array;
  /** 256 × 4 bytes `R,G,B,A`. */
  cloudTable: Uint8Array;
  /** 256 × 256 density bytes, row-major, or null when clouds are off. */
  cloudPattern: Uint8Array | null;
  /**
   * The physical sky's kernel tables (`sky_luts`: transmittance then
   * multi-scattering, RGBA binary16), or null/absent when `sky_model` is the
   * slot sky.
   */
  skyTables?: Uint16Array | null;
  /**
   * The volumetric clouds' tileable noise (`cloud_noise`, `CLOUD_NOISE_SIZE³`
   * RGBA8), or null/absent when the clouds are off or flat
   * (`cloud_thickness` 0).
   */
  cloudNoise?: Uint8Array | null;
}

export interface AtmosphereAssetsState {
  assets: AtmosphereAssets | null;
  status: 'idle' | 'working' | 'error';
  error: string | null;
}

/** The kernel calls this module needs (a test seam). */
export interface AtmosphereAssetsKernel {
  starMap(seed: number): Promise<Uint8Array>;
  cloudTable(
    coverage: number,
    sharpness: number,
    edgeBrightness: number,
    rgb: [number, number, number],
  ): Promise<Uint8Array>;
  cloudPattern(size: number, seed: number): Promise<Uint8Array>;
  /** Optional: a kernel without it never yields the volumetric-cloud noise. */
  cloudNoise?(size: number, seed: number): Promise<Uint8Array>;
  /** Optional: a kernel without it never yields physical-sky tables. */
  skyLuts?(
    atmosphere: number[],
    transmittanceWidth: number,
    transmittanceHeight: number,
    multiScatterSize: number,
  ): Promise<Uint16Array>;
}

let kernel: AtmosphereAssetsKernel | null = null;
/**
 * How often one key is re-run after the kernel rejected it with `cancelled`.
 * This module never cancels its own calls, so that rejection means a worker
 * was torn down under it (another feature's cancel): the load is retried
 * rather than recorded as a failure.
 */
const CANCEL_RETRIES = 3;
/** Cache of the individual pieces, keyed by their own parameters. */
const starCache = new Map<number, Uint8Array>();
const tableCache = new Map<string, Uint8Array>();
const patternCache = new Map<string, Uint8Array>();
const skyCache = new Map<string, Uint16Array>();
const noiseCache = new Map<string, Uint8Array>();

function getKernel(): AtmosphereAssetsKernel {
  kernel ??= getKernelClient();
  return kernel;
}

/** Test seam: swap the kernel (the app uses the worker client). */
export function setAtmosphereAssetsKernel(next: AtmosphereAssetsKernel | null): void {
  kernel = next;
  starCache.clear();
  tableCache.clear();
  patternCache.clear();
  skyCache.clear();
  noiseCache.clear();
}

/** The cache key for the document's atmosphere inputs. */
export function atmosphereAssetsKey(document: SceneDocument): string {
  const settings = document.settings;
  const rgb = document.colours.slots[SLOT_CLOUD]?.rgb ?? [0, 0, 0];
  const blob = document.cloudPatternBlobId ?? document.importV4s?.cloudBlobId ?? '';
  return [
    settings.random_seed,
    settings.cloud_coverage,
    settings.cloud_sharpness,
    settings.cloud_edge_brightness,
    settings.cloud_size,
    settings.clouds,
    rgb.join(','),
    blob,
    settings.sky_model,
    settings.sky_model === 1 ? settings.atmosphere.join(',') : '',
    settings.cloud_thickness > 0 ? 1 : 0,
  ].join('|');
}

/** The physical sky's kernel tables, cached by the sanitised atmosphere. */
async function loadSkyTables(
  document: SceneDocument,
  client: AtmosphereAssetsKernel,
): Promise<Uint16Array | null> {
  if (document.settings.sky_model !== 1 || !client.skyLuts) return null;
  const vector = atmosphereVector(atmosphereParams(document.settings.atmosphere));
  const key = vector.join(',');
  const cached = skyCache.get(key);
  if (cached) return cached;
  const tables = await client.skyLuts(
    vector,
    TRANSMITTANCE_WIDTH,
    TRANSMITTANCE_HEIGHT,
    MULTI_SCATTER_SIZE,
  );
  skyCache.set(key, tables);
  return tables;
}

/** The volumetric clouds' noise volume (constant: one size and seed). */
async function loadCloudNoise(
  document: SceneDocument,
  client: AtmosphereAssetsKernel,
): Promise<Uint8Array | null> {
  const settings = document.settings;
  if (settings.clouds === 0 || !(settings.cloud_thickness > 0) || !client.cloudNoise) return null;
  const key = `${CLOUD_NOISE_SIZE}:${CLOUD_NOISE_SEED}`;
  const cached = noiseCache.get(key);
  if (cached) return cached;
  const noise = await client.cloudNoise(CLOUD_NOISE_SIZE, CLOUD_NOISE_SEED);
  noiseCache.set(key, noise);
  return noise;
}

/** The cloud bitmap: the imported section, or the generated pattern. */
async function loadCloudPattern(
  document: SceneDocument,
  client: AtmosphereAssetsKernel,
): Promise<Uint8Array | null> {
  const blobId = document.cloudPatternBlobId ?? document.importV4s?.cloudBlobId ?? null;
  if (blobId) {
    const key = `blob:${blobId}`;
    const cached = patternCache.get(key);
    if (cached) return cached;
    const bytes = await sceneBlobStore().get(blobId);
    // A missing or truncated blob is an error the status bar shows, not a
    // silently cloudless sky.
    if (!bytes) throw new Error(`Cloud pattern not found (blob ${blobId})`);
    if (bytes.length !== CLOUD_PATTERN_BYTES) {
      throw new Error(
        `Cloud pattern has ${bytes.length} bytes, expected ${CLOUD_PATTERN_BYTES} (256 × 256)`,
      );
    }
    patternCache.set(key, bytes);
    return bytes;
  }
  // No blob: the app's buffer still holds its startup pattern. `cloud_size`
  // only feeds a later *Generate clouds*, it never regenerates the buffer.
  const key = `gen:${DEFAULT_CLOUD_SIZE}`;
  const cached = patternCache.get(key);
  if (cached) return cached;
  const pattern = await client.cloudPattern(DEFAULT_CLOUD_SIZE, CLOUD_GENERATE_SEED);
  patternCache.set(key, pattern);
  return pattern;
}

async function loadAssets(document: SceneDocument): Promise<AtmosphereAssets> {
  const client = getKernel();
  const settings = document.settings;
  const seed = settings.random_seed;

  let stars = starCache.get(seed);
  if (!stars) {
    stars = await client.starMap(seed);
    starCache.set(seed, stars);
  }

  const rgb = document.colours.slots[SLOT_CLOUD]?.rgb ?? [0, 0, 0];
  const tableKey = [
    settings.cloud_coverage,
    settings.cloud_sharpness,
    settings.cloud_edge_brightness,
    rgb.join(','),
  ].join('|');
  let cloudTable = tableCache.get(tableKey);
  if (!cloudTable) {
    cloudTable = await client.cloudTable(
      settings.cloud_coverage,
      settings.cloud_sharpness,
      settings.cloud_edge_brightness,
      rgb as [number, number, number],
    );
    tableCache.set(tableKey, cloudTable);
  }

  const cloudPattern = settings.clouds !== 0 ? await loadCloudPattern(document, client) : null;
  const skyTables = await loadSkyTables(document, client);
  const cloudNoise = await loadCloudNoise(document, client);
  return { stars, cloudTable, cloudPattern, skyTables, cloudNoise };
}

const queue = createAssetQueue<AtmosphereAssetsState, AtmosphereAssets>({
  initialState: () => ({ assets: null, status: 'idle', error: null }),
  busy: { status: 'working', error: null },
  keyOf: atmosphereAssetsKey,
  load: loadAssets,
  commit: (assets) => ({ assets, status: 'idle', error: null }),
  // A foreign cancel leaves the key unfailed, so the next change retries.
  cancelRetry: { attempts: CANCEL_RETRIES, exhausted: { status: 'idle', error: null } },
});

export function getAtmosphereAssets(): AtmosphereAssetsState {
  return queue.get();
}

export function subscribeAtmosphereAssets(listener: () => void): () => void {
  return queue.subscribe(listener);
}

/** Recompute whatever the document invalidated; cheap when nothing did. */
export function syncAtmosphereAssets(): void {
  queue.sync();
}

/** Resolve once the assets match the current document (tests, parity). */
export function whenAtmosphereAssetsSettled(): Promise<void> {
  return queue.whenSettled();
}

/** Back to the initial state (tests, "new landscape"). */
export function resetAtmosphereAssets(): void {
  queue.reset();
}

// Page singleton: follow every document change, like `colorMaps.ts`.
useSceneStore.subscribe(syncAtmosphereAssets);
