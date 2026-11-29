/**
 * The ground/water texture maps the renderer samples.
 *
 * The document keeps one `TextureRef` per colour slot (the `.V4S` texture
 * table, docs/architecture.md rule 1). This module turns those references
 * into RGBA pixels plus the kernel's nine-level mip chain, and notifies the
 * preview — the texture counterpart of `atmosphereAssets.ts`.
 *
 * Resolution order per reference (dev reads the install directory, production
 * ships no textures):
 *
 *  1. `blobId` — pixels embedded in the imported `.V4S`, kept in the blob store;
 *  2. in development, the install-directory file the name points at
 *     (`Texture\Ground\Grass2.tga` → `Texture/Ground/Grass2.tga` under the dev
 *     route);
 *  3. otherwise the slot is skipped, and the terrain draws its plain colour.
 *
 * PNG/JPEG/WebP decode through the browser (`createImageBitmap`), BMP/TGA/PCX
 * through the kernel. A texture that fails to decode is
 * reported, not fatal: the rest of the scene still renders.
 */
import { sceneBlobStore } from '@/io/blobStore';
import type { DecodedTextureImage, TextureMipChain } from '@/kernel/client';
import { getKernelClient } from '@/kernel/singleton';

import { createAssetQueue } from './assetQueue';
import { bundledTexture, fetchBundledTexture } from './bundledAssets';
import type { SceneDocument, TextureRef } from './document';
import { decodeBrowserImage, decodeWith } from './imageDecode';
import { useSceneStore } from './store';
import { textureTableKey } from './v4s';

export { textureExtension } from './imageDecode';

/** One resolved texture: RGBA level 0 plus the kernel's mip chain. */
export interface TextureAsset {
  /** Colour slot the texture belongs to (the table index). */
  slot: number;
  width: number;
  height: number;
  /** RGBA8, top-down, `width * height * 4` bytes. */
  pixels: Uint8Array;
  /** The kernel chain, or null when it could not be built (the GPU then generates it). */
  mips: TextureMipChain | null;
}

/** What the renderer uploads; also the store's state. */
export interface TextureAssets {
  status: 'idle' | 'loading' | 'ready' | 'error';
  /** The `document.textures` key these textures belong to. */
  key: string;
  /** slot → texture, for the slots that resolved. */
  textures: Map<number, TextureAsset>;
  /** Why the last load failed, or which slots it could not resolve. */
  error: string | null;
}

/** The bytes and decoders the loader needs (a test seam). */
export interface TextureSources {
  /** The bytes of a document blob, or null when it is missing. */
  blob(id: string): Promise<Uint8Array | null>;
  /** The bytes of a bundled texture file (a path under `public/textures/`). */
  bundledFile(file: string): Promise<Uint8Array>;
  /** Decode a PNG/JPEG/WebP with the browser. */
  browserImage(bytes: Uint8Array, ext: string): Promise<DecodedTextureImage>;
  /** Decode a BMP/TGA/PCX in the kernel. */
  kernelImage(bytes: Uint8Array, ext: string): Promise<DecodedTextureImage>;
  /** The nine-level mip chain, or null when the kernel refuses. */
  mips(pixels: Uint8Array, width: number, height: number): Promise<TextureMipChain | null>;
}

/**
 * The cache key for the document's texture inputs. A document edit that does
 * not touch the table keeps the key, so nothing is decoded again.
 */
export function textureAssetsKey(document: SceneDocument): string {
  return textureTableKey(document.textures);
}

/**
 * Decoded textures keyed by blob id or install path, so a change to one slot
 * does not decode the others again. Only successful loads are kept: a missing
 * file is retried on the next load.
 */
const cache = new Map<string, Promise<TextureAsset>>();

/** Drop the decode cache (tests, "new landscape"). */
export function clearTextureCache(): void {
  cache.clear();
}

function cached(key: string, load: () => Promise<TextureAsset>): Promise<TextureAsset> {
  const existing = cache.get(key);
  if (existing) return existing;
  const pending = load();
  cache.set(key, pending);
  pending.catch(() => cache.delete(key));
  return pending;
}

/** The pixels of one reference, or null when it has no source at all. */
function sourceOf(
  texture: TextureRef,
  sources: TextureSources,
): { key: string; load: () => Promise<TextureAsset> } | null {
  if (texture.blobId) {
    const blobId = texture.blobId;
    return { key: `blob:${blobId}`, load: () => fromBlob(texture, blobId, sources) };
  }
  if (!texture.name) return null;
  const asset = bundledTexture(texture.name);
  if (!asset) return null;
  return { key: `bundled:${asset.file}`, load: () => fromBundled(texture, asset.file, sources) };
}

async function fromBlob(
  texture: TextureRef,
  blobId: string,
  sources: TextureSources,
): Promise<TextureAsset> {
  const bytes = await sources.blob(blobId);
  if (!bytes)
    throw new Error(`${texture.name || `slot ${texture.slot}`}: blob ${blobId} is missing`);
  const { width, height } = texture;
  if (width <= 0 || height <= 0 || bytes.length !== width * height * 4) {
    throw new Error(
      `slot ${texture.slot}: embedded pixels are ${bytes.length} bytes, expected ${width}×${height} RGBA`,
    );
  }
  return {
    slot: texture.slot,
    width,
    height,
    pixels: bytes,
    mips: await sources.mips(bytes, width, height),
  };
}

async function fromBundled(
  texture: TextureRef,
  file: string,
  sources: TextureSources,
): Promise<TextureAsset> {
  const image = await decodeWith(await sources.bundledFile(file), file, sources);
  return {
    slot: texture.slot,
    width: image.width,
    height: image.height,
    pixels: image.pixels,
    mips: await sources.mips(image.pixels, image.width, image.height),
  };
}

/** The decoded textures plus one message per slot that could not be resolved. */
export interface LoadedTextures {
  textures: Map<number, TextureAsset>;
  failures: string[];
}

/**
 * Resolve every reference. A slot with no source (no blob, no name, or no
 * install route) is silent; a slot whose source fails to decode is reported.
 */
export async function loadTextureAssets(
  textures: readonly TextureRef[],
  sources: TextureSources,
): Promise<LoadedTextures> {
  const resolved = new Map<number, TextureAsset>();
  const failures: string[] = [];
  await Promise.all(
    textures.map(async (texture) => {
      const source = sourceOf(texture, sources);
      if (!source) return;
      try {
        // The decode is cached per *file*, so the cached asset carries the slot
        // of whichever reference loaded it first. Re-stamp it with this slot:
        // the renderer places textures by `asset.slot`, and a stale one left
        // every other slot sharing the file (Under tree 1–4 with one map, or a
        // map reused from an earlier scene) without an index entry.
        const asset = await cached(source.key, source.load);
        resolved.set(
          texture.slot,
          asset.slot === texture.slot ? asset : { ...asset, slot: texture.slot },
        );
      } catch (error) {
        failures.push(error instanceof Error ? error.message : String(error));
      }
    }),
  );
  return { textures: resolved, failures };
}

/**
 * Decode a texture file the user picked (the Texture screen's picker): the
 * browser for PNG/JPEG/WebP, the kernel for BMP/TGA/PCX. Level 0 only — the
 * mip chain is built when the library loads the slot.
 */
export async function decodeTextureFile(
  bytes: Uint8Array,
  name: string,
): Promise<DecodedTextureImage> {
  return decodeWith(bytes, name, {
    browserImage: decodeBrowserImage,
    kernelImage: (data, ext) => getKernelClient().decodeTextureImage(data, ext),
  });
}

/** The app's sources: the blob store, the dev install route and the kernel. */
function defaultSources(): TextureSources {
  const kernel = getKernelClient();
  return {
    blob: (id) => sceneBlobStore().get(id),
    bundledFile: (file) => fetchBundledTexture(file),
    browserImage: decodeBrowserImage,
    kernelImage: (bytes, ext) => kernel.decodeTextureImage(bytes, ext),
    mips: async (pixels, width, height) => {
      try {
        return await kernel.textureMips(pixels, width, height);
      } catch {
        // The GPU can generate the chain; the renderer's alpha-weighted box is
        // only worth an error when the pixels are invalid, which the decode
        // already checked.
        return null;
      }
    },
  };
}

let sources: TextureSources | null = null;

function getSources(): TextureSources {
  sources ??= defaultSources();
  return sources;
}

const queue = createAssetQueue<TextureAssets, LoadedTextures>({
  initialState: () => ({ status: 'idle', key: '', textures: new Map(), error: null }),
  busy: { status: 'loading', error: null },
  keyOf: textureAssetsKey,
  // Immer keeps `document.textures`' identity across edits that do not touch
  // it, so the table key is only rebuilt when the array changes.
  identityOf: (document) => document.textures,
  load: (document) => loadTextureAssets(document.textures, getSources()),
  commit: (loaded, key) => ({
    status: 'ready',
    key,
    textures: loaded.textures,
    error:
      loaded.failures.length === 0
        ? null
        : `${loaded.failures.length} texture(s) could not be loaded: ${loaded.failures[0]}`,
  }),
});

export function getTextureAssets(): TextureAssets {
  return queue.get();
}

export function subscribeTextureAssets(listener: () => void): () => void {
  return queue.subscribe(listener);
}

/** Recompute whatever the document invalidated; cheap when nothing did. */
export function syncTextureAssets(): void {
  queue.sync();
}

/** Resolve once the textures match the current document (tests, render hook). */
export function whenTextureAssetsSettled(): Promise<void> {
  return queue.whenSettled();
}

/** Back to the initial state (tests, "new landscape"). */
export function resetTextureAssets(): void {
  queue.reset();
}

// Page singleton: follow every document change, like `colorMaps.ts`.
useSceneStore.subscribe(syncTextureAssets);
// Load the compiled-in default scene's textures on first paint.
syncTextureAssets();
