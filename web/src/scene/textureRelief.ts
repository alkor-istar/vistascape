/**
 * The relief layers of the resolved ground textures (Enhanced
 * `materialSplat`; `render/textureRelief.ts` documents the layer format).
 *
 * Derived data, built on demand: nothing loads unless the `materialSplat`
 * flag is on, so Classic (and Enhanced with the flag off) never fetch a relief
 * file. The result follows the resolved textures (`textureAssets.ts`): one
 * layer per textured slot, keyed by the textures' key, so the renderer only
 * uploads layers that describe the maps it has.
 *
 * A bundled map whose manifest entry has a `relief` file reads it (decoded by
 * the browser, upsampled to the map's size); every other map derives the
 * height from its own pixels. A relief file that fails to load falls back to
 * the derivation, so a slot is never left without a layer.
 */
import { subscribeFeatureSettings } from '@/app/featureSettings';
import { currentFeatures, type FeatureFlags } from '@/render/features';
import {
  heightFromAlbedo,
  heightFromReliefImage,
  reliefLayer,
  type HeightField,
} from '@/render/textureRelief';

import { bundledTexture, fetchBundledTexture } from './bundledAssets';
import type { TextureRef } from './document';
import { decodeBrowserImage } from './imageDecode';
import { useSceneStore } from './store';
import {
  getTextureAssets,
  subscribeTextureAssets,
  type TextureAsset,
  type TextureAssets,
} from './textureAssets';

/** The relief layers of one resolved texture set. */
export interface TextureRelief {
  /** The `TextureAssets.key` the layers belong to. */
  key: string;
  /** slot → RGBA8 relief layer at the slot texture's own size. */
  layers: Map<number, Uint8Array>;
}

/** The I/O the loader needs (a test seam). */
export interface ReliefSources {
  /** The decoded RGBA pixels of a bundled relief file. */
  reliefImage(file: string): Promise<{ width: number; height: number; pixels: Uint8Array }>;
}

const defaultSources: ReliefSources = {
  reliefImage: async (file) => decodeBrowserImage(await fetchBundledTexture(file), 'webp'),
};

/** The height field of one slot texture (module comment). */
async function heightOf(
  asset: TextureAsset,
  ref: TextureRef | undefined,
  sources: ReliefSources,
): Promise<HeightField> {
  const relief = !ref?.blobId && ref?.name ? bundledTexture(ref.name)?.relief : undefined;
  if (relief) {
    try {
      const image = await sources.reliefImage(relief.file);
      return heightFromReliefImage(
        image.pixels,
        image.width,
        image.height,
        asset.width,
        asset.height,
      );
    } catch {
      // Fall back to the derivation below.
    }
  }
  return heightFromAlbedo(asset.pixels, asset.width, asset.height);
}

/** Build the relief layers of every resolved texture. */
export async function loadTextureRelief(
  assets: TextureAssets,
  refs: readonly TextureRef[],
  sources: ReliefSources = defaultSources,
): Promise<TextureRelief> {
  const bySlot = new Map(refs.map((ref) => [ref.slot, ref]));
  const layers = new Map<number, Uint8Array>();
  /** Equal inputs (one file on several slots) share one layer. */
  const shared = new Map<string, Promise<Uint8Array>>();
  await Promise.all(
    [...assets.textures.values()].map(async (asset) => {
      const ref = bySlot.get(asset.slot);
      const id = ref?.blobId ? `blob:${ref.blobId}` : `name:${ref?.name ?? asset.slot}`;
      let layer = shared.get(id);
      if (!layer) {
        layer = heightOf(asset, ref, sources).then(reliefLayer);
        shared.set(id, layer);
      }
      layers.set(asset.slot, await layer);
    }),
  );
  return { key: assets.key, layers };
}

// --- the page singleton ------------------------------------------------------

let relief: TextureRelief | null = null;
const listeners = new Set<() => void>();
let inFlight: Promise<void> = Promise.resolve();
let pendingKey: string | null = null;
let featureOverride: FeatureFlags | null = null;

function emit(): void {
  for (const listener of listeners) listener();
}

/** The layers for the current textures, or null (not demanded or not ready). */
export function getTextureRelief(): TextureRelief | null {
  return relief;
}

export function subscribeTextureRelief(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Bring the layers in line with the resolved textures and the flag. */
export function syncTextureRelief(): void {
  const features = featureOverride ?? currentFeatures();
  const assets = getTextureAssets();
  if (!features.materialSplat || assets.status !== 'ready' || assets.textures.size === 0) {
    pendingKey = null;
    if (relief !== null) {
      relief = null;
      emit();
    }
    return;
  }
  if (relief?.key === assets.key || pendingKey === assets.key) return;
  const key = assets.key;
  pendingKey = key;
  const refs = useSceneStore.getState().document.textures;
  inFlight = loadTextureRelief(assets, refs).then(
    (loaded) => {
      if (pendingKey !== key) return;
      pendingKey = null;
      relief = loaded;
      emit();
    },
    () => {
      if (pendingKey === key) pendingKey = null;
    },
  );
}

/** Resolve once no relief load is running (the render hook, tests). */
export async function whenTextureReliefSettled(): Promise<void> {
  for (let attempt = 0; attempt < 10 && pendingKey !== null; attempt += 1) await inFlight;
}

/** Test seam: the flags the demand reads. */
export function setTextureReliefFeatures(features: FeatureFlags | null): void {
  featureOverride = features;
  syncTextureRelief();
}

/** Back to the initial state (tests). */
export function resetTextureRelief(): void {
  relief = null;
  pendingKey = null;
  emit();
}

subscribeTextureAssets(syncTextureRelief);
subscribeFeatureSettings(syncTextureRelief);
