/**
 * The Image screen's background and foreground overlay images.
 *
 * The renderer draws the background before the sweep and the foreground after
 * it (docs/architecture.md rule 10, docs/user-guide.md):
 *
 *  - **background** — placed by `settings.background_placement` (X/Y offset
 *    in output pixels, scale where 1.00 spans the full output; the default
 *    0, 0, 1, 1 fits the whole frame), opaque, so it only shows where the
 *    sky/terrain do not cover it;
 *  - **foreground** — overlaid after the sweep, placed by
 *    `settings.foreground_placement` the same way, transparent where its
 *    alpha channel says so (PNG/WebP with real transparency) or where it is
 *    pure black (legacy keyed art).
 *
 * The document keeps one `SceneImageRef` per side (`images.background` /
 * `images.foreground`) pointing at the decoded RGBA pixels in the blob store,
 * plus the enable flags `settings.background` / `settings.foreground`. The
 * `.V4S` stores only the file *name*, so a ref also carries the name it was
 * loaded from: a bundled-library `file` path, which resolves through the
 * manifest even when the blob is gone.
 *
 * This module is the overlay counterpart of `textureAssets.ts`: it resolves
 * the refs into pixels, notifies the preview, and owns the loaders the Image
 * screen and the `BackgroundFile`/`ForegroundFile` script commands use.
 */
import { sceneBlobStore } from '@/io/blobStore';
import type { DecodedTextureImage } from '@/kernel/client';
import { getKernelClient } from '@/kernel/singleton';

import { createAssetQueue } from './assetQueue';
import { bundledTexture, fetchBundledTexture } from './bundledAssets';
import type { SceneDocument, SceneImageRef } from './document';
import { decodeBrowserImage, decodeWith, textureExtension } from './imageDecode';
import { createScriptFileReader, type ScriptFileReader } from './script/files';
import type { ScriptHook } from './script/interpreter';
import { useSceneStore } from './store';

/** Which overlay an operation applies to. */
export type ImageSide = 'background' | 'foreground';

/** One resolved overlay: RGBA8 pixels, top-down. */
export interface ImageAsset {
  width: number;
  height: number;
  /** RGBA8, top-down, `width * height * 4` bytes. */
  pixels: Uint8Array;
}

/** What the renderer composites; also the store's state. */
export interface ImageAssets {
  status: 'idle' | 'loading' | 'ready' | 'error';
  /** The `document.images` + flag key these images belong to. */
  key: string;
  background: ImageAsset | null;
  foreground: ImageAsset | null;
  /** Why the last load failed, or which side it could not resolve. */
  error: string | null;
}

/** The bytes and decoders the loader needs (a test seam). */
export interface ImageSources {
  /** The bytes of a document blob, or null when it is missing. */
  blob(id: string): Promise<Uint8Array | null>;
  /** The bytes of a bundled overlay file (a path under `public/textures/`). */
  bundledFile(file: string): Promise<Uint8Array>;
  /** Decode a PNG/JPEG/WebP with the browser. */
  browserImage(bytes: Uint8Array, ext: string): Promise<DecodedTextureImage>;
  /** Decode a BMP/TGA/PCX in the kernel. */
  kernelImage(bytes: Uint8Array, ext: string): Promise<DecodedTextureImage>;
}

/**
 * The image extensions the app can load, as a file-picker
 * `accept` string. Shared by the Image screen and the texture picker.
 */
export const IMAGE_FILE_ACCEPT = '.png,.jpg,.jpeg,.webp,.bmp,.tga,.pcx';

/** The file extension of an image path, lower-case and without the dot. */
export const imageExtension = textureExtension;

/** The enable flag for one side (the renderer's BackgroundOn/ForegroundOn). */
export function imageEnabled(document: SceneDocument, side: ImageSide): boolean {
  return (
    (side === 'background' ? document.settings.background : document.settings.foreground) !== 0
  );
}

/**
 * The cache key for the document's overlay inputs: both refs and both flags.
 * An edit that touches neither keeps the key, so nothing is decoded again.
 */
export function imageAssetsKey(document: SceneDocument): string {
  const entry = (ref: SceneImageRef | null) =>
    ref ? [ref.blobId, ref.name, ref.width, ref.height] : null;
  return JSON.stringify([
    entry(document.images.background),
    entry(document.images.foreground),
    document.settings.background !== 0,
    document.settings.foreground !== 0,
  ]);
}

/**
 * Decoded overlays keyed by blob id or install path, so a change to one side
 * does not decode the other again. Only successful loads are kept: a missing
 * file is retried on the next load.
 */
const cache = new Map<string, Promise<ImageAsset>>();

/** Drop the decode cache (tests, "new landscape"). */
export function clearImageCache(): void {
  cache.clear();
}

function cached(key: string, load: () => Promise<ImageAsset>): Promise<ImageAsset> {
  const existing = cache.get(key);
  if (existing) return existing;
  const pending = load();
  cache.set(key, pending);
  pending.catch(() => cache.delete(key));
  return pending;
}

/** Decode image bytes: the browser for PNG/JPEG/WebP, the kernel otherwise. */
export async function decodeImageBytes(
  bytes: Uint8Array,
  name: string,
  sources: ImageSources,
): Promise<ImageAsset> {
  const image = await decodeWith(bytes, name, sources);
  return { width: image.width, height: image.height, pixels: image.pixels };
}

/** The pixels of one side, or null when it has no source at all. */
function sourceOf(
  ref: SceneImageRef | null,
  sources: ImageSources,
): { key: string; load: () => Promise<ImageAsset> } | null {
  if (!ref) return null;
  if (ref.blobId) {
    const blobId = ref.blobId;
    return {
      key: `blob:${blobId}`,
      load: async () => {
        const bytes = await sources.blob(blobId);
        if (!bytes) throw new Error(`blob ${blobId} is missing`);
        if (bytes.length !== ref.width * ref.height * 4) {
          throw new Error(
            `overlay pixels are ${bytes.length} bytes, expected ${ref.width}×${ref.height} RGBA`,
          );
        }
        return { width: ref.width, height: ref.height, pixels: bytes };
      },
    };
  }
  if (!ref.name) return null;
  const bundled = bundledTexture(ref.name);
  if (!bundled) return null;
  return {
    key: `bundled:${bundled.file}`,
    load: async () =>
      decodeImageBytes(await sources.bundledFile(bundled.file), bundled.file, sources),
  };
}

/** The decoded overlays plus one message per side that could not be resolved. */
export interface LoadedImages {
  background: ImageAsset | null;
  foreground: ImageAsset | null;
  failures: string[];
}

/** Resolve both sides. A side with no source is silent; a decode failure is reported. */
export async function loadImageAssets(
  document: SceneDocument,
  sources: ImageSources,
): Promise<LoadedImages> {
  const failures: string[] = [];
  const resolve = async (side: ImageSide): Promise<ImageAsset | null> => {
    const source = sourceOf(document.images[side], sources);
    if (!source) return null;
    try {
      return await cached(source.key, source.load);
    } catch (error) {
      failures.push(`${side}: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  };
  const [background, foreground] = await Promise.all([
    resolve('background'),
    resolve('foreground'),
  ]);
  return { background, foreground, failures };
}

/** The app's sources: the blob store, the dev install route and the kernel. */
function defaultSources(): ImageSources {
  const kernel = getKernelClient();
  return {
    blob: (id) => sceneBlobStore().get(id),
    bundledFile: (file) => fetchBundledTexture(file),
    browserImage: decodeBrowserImage,
    kernelImage: (bytes, ext) => kernel.decodeTextureImage(bytes, ext),
  };
}

let sources: ImageSources | null = null;

/** Test seam: swap the sources (the app uses the blob store and the worker). */
export function setImageSources(next: ImageSources | null): void {
  sources = next;
  clearImageCache();
}

function getSources(): ImageSources {
  sources ??= defaultSources();
  return sources;
}

const queue = createAssetQueue<ImageAssets, LoadedImages>({
  initialState: () => ({
    status: 'idle',
    key: '',
    background: null,
    foreground: null,
    error: null,
  }),
  busy: { status: 'loading', error: null },
  keyOf: imageAssetsKey,
  load: (document) => loadImageAssets(document, getSources()),
  commit: (loaded, key) => ({
    status: 'ready',
    key,
    background: loaded.background,
    foreground: loaded.foreground,
    error:
      loaded.failures.length === 0
        ? null
        : `${loaded.failures.length} overlay image(s) could not be loaded: ${loaded.failures[0]}`,
  }),
});

export function getImageAssets(): ImageAssets {
  return queue.get();
}

export function subscribeImageAssets(listener: () => void): () => void {
  return queue.subscribe(listener);
}

/** Recompute whatever the document invalidated; cheap when nothing did. */
export function syncImageAssets(): void {
  queue.sync();
}

/** Resolve once the overlays match the current document (tests, parity). */
export function whenImageAssetsSettled(): Promise<void> {
  return queue.whenSettled();
}

/** Back to the initial state (tests, "new landscape"). */
export function resetImageAssets(): void {
  queue.reset();
}

// --- loading ---------------------------------------------------------------

/** Store one decoded overlay in the blob store and point the document at it. */
export async function applyImage(side: ImageSide, name: string, image: ImageAsset): Promise<void> {
  const blobId = await sceneBlobStore().put(image.pixels);
  useSceneStore.getState().update((draft) => {
    draft.images[side] = { blobId, width: image.width, height: image.height, name };
    if (side === 'background') draft.settings.background = 1;
    else draft.settings.foreground = 1;
  });
}

/**
 * Load an overlay from the bundled library (the Image screen's gallery picks).
 * `name` is a manifest `file` path, optionally wrapped in a dev-route URL or
 * Windows separators.
 */
export async function loadBundledImage(side: ImageSide, name: string): Promise<void> {
  const bundled = bundledTexture(name);
  if (!bundled) throw new Error(`${name}: not in the bundled image library`);
  const imageSources = getSources();
  const bytes = await imageSources.bundledFile(bundled.file);
  await applyImage(side, bundled.file, await decodeImageBytes(bytes, bundled.file, imageSources));
}

async function loadPickedImage(
  side: ImageSide,
  file: { name: string; bytes: Uint8Array },
): Promise<void> {
  await applyImage(side, file.name, await decodeImageBytes(file.bytes, file.name, getSources()));
}

/** Load a user-picked (or script-picked) file as one overlay and switch it on. */
export function loadImageFile(side: ImageSide, file: { name: string; bytes: Uint8Array }) {
  return loadPickedImage(side, file);
}

/** Load a user-picked file as the background (Image › Select background). */
export function loadBackgroundImage(file: { name: string; bytes: Uint8Array }): Promise<void> {
  return loadPickedImage('background', file);
}

/** Load a user-picked file as the foreground (Image › Select foreground). */
export function loadForegroundImage(file: { name: string; bytes: Uint8Array }): Promise<void> {
  return loadPickedImage('foreground', file);
}

/**
 * Resolve the overlay names a `.V4S` carries into blobs through the bundled
 * library: the file stores just the name (`BackGr/Sunset1.webp`), and a name
 * the manifest knows is read from `public/textures/`. A name that cannot be
 * read stays a hint (the Image screen can load the file again).
 */
export async function resolveImportedImages(document: SceneDocument): Promise<SceneDocument> {
  const imported = document.importV4s;
  if (!imported) return document;
  const imageSources = getSources();
  for (const side of ['background', 'foreground'] as const) {
    const name = side === 'background' ? imported.backgroundName : imported.foregroundName;
    if (!name) continue;
    const bundled = bundledTexture(name);
    if (!bundled) continue;
    try {
      const bytes = await imageSources.bundledFile(bundled.file);
      const image = await decodeImageBytes(bytes, bundled.file, imageSources);
      const blobId = await sceneBlobStore().put(image.pixels);
      document.images[side] = {
        blobId,
        width: image.width,
        height: image.height,
        name: bundled.file,
      };
    } catch {
      // The name stays the hint; opening a scene must not fail over an image.
    }
  }
  return document;
}

/**
 * The script hooks for `BackgroundFile` / `ForegroundFile` (and the F10 picker
 * fallback: the reader tries the install directory first, then asks the user
 * for the referenced file).
 */
export function imageScriptHooks(
  readFile: ScriptFileReader = createScriptFileReader(),
): Record<string, ScriptHook> {
  const load =
    (side: ImageSide): ScriptHook =>
    async (args, context) => {
      const file = await readFile({
        path: context.path || args[0] || '',
        command: context.command,
        accept: IMAGE_FILE_ACCEPT,
        description: side === 'background' ? 'Background image' : 'Foreground image',
        report: context.report,
      });
      await loadImageFile(side, file);
    };
  return {
    BackgroundFile: load('background'),
    ForegroundFile: load('foreground'),
  };
}

// Page singleton: follow every document change, like `textureAssets.ts`.
useSceneStore.subscribe(syncImageAssets);
