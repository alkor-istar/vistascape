/**
 * The cloud density bitmap: loading a `.CLD`, generating one, and the
 * script hooks that do either.
 *
 * The bitmap is 256 × 256 bytes of density (docs/formats/cld.md). It lives in
 * the blob store and the document keeps its id in `cloudPatternBlobId`; an
 * imported `.V4S` keeps its own in `importV4s.cloudBlobId` (the loader puts it
 * there), and `atmosphereAssets.ts` prefers the explicit field.
 *
 * Two behaviours are the renderer's:
 *
 *  - With no pattern in the document the app's buffer still holds its
 *    *startup* pattern, `Generate clouds` at the default feature size 8 and
 *    seed 123456 — `cloud_size` only feeds a later *Generate*, it never
 *    regenerates the buffer (a scene that sets `cloud_size` renders the
 *    startup pattern; the render fixtures are pixel-identical to
 *    `cloud-scene-base-b2`).
 *  - Loading a `.CLD` `_read`s at most 65536 bytes **straight into
 *    that buffer** — there is no PCX decode anywhere on that path, so only the
 *    bytes the file actually has are replaced and the tail keeps what was
 *    there.
 *
 * `landscapeCloudPattern` is the Cloud Texture dialog's *Landscape -> Cloud*
 *: the height grid resampled into the same 64 KiB buffer against
 * the stored elevation range, with no RNG or blur (docs/architecture.md
 * rule 7.5).
 */
import { sceneBlobStore } from '@/io/blobStore';
import { getKernelClient } from '@/kernel/singleton';

import { storedElevationRange } from './colorInputs';
import type { SceneDocument } from './document';
import type { ScriptHook } from './script/interpreter';
import { createScriptFileReader, type ScriptFileReader } from './script/files';
import { useSceneStore } from './store';
import { useUiStore } from './uiState';
import type { TerrainGrid } from './terrain';

/** The renderer's Generate-clouds seed (`0x1e240`). */
export const CLOUD_GENERATE_SEED = 123456;
/** The largest seed the kernel's 32-bit render LCG accepts. */
export const CLOUD_SEED_MAX = 0xffff_ffff;
/** The default cloud feature divisor (medium, `cloud_size` 8). */
export const DEFAULT_CLOUD_SIZE = 8;
/** The pattern buffer's size: 256 × 256 density bytes. */
export const CLOUD_PATTERN_BYTES = 256 * 256;

/** Store a decoded/generated pattern and point the document at it. */
export async function applyCloudPattern(pixels: Uint8Array): Promise<void> {
  if (pixels.length !== CLOUD_PATTERN_BYTES) {
    throw new Error(`cloud pattern is ${pixels.length} bytes, expected ${CLOUD_PATTERN_BYTES}`);
  }
  const id = await sceneBlobStore().put(pixels);
  useSceneStore.getState().update((draft) => {
    draft.cloudPatternBlobId = id;
  });
}

/**
 * What a `.CLD` load leaves in the pattern buffer: the file's
 * first 65536 bytes written over the current buffer, everything after them
 * unchanged. The bundled samples are PCX images (51 830 bytes for
 * `LargeJagged`), so loading one this way turns rows 0..201 of the pattern into
 * that PCX header + RLE stream — exactly what the renderer does
 * (the render fixtures); see docs/formats/cld.md.
 */
export function cloudFilePattern(file: Uint8Array, current: Uint8Array): Uint8Array {
  const next = current.slice();
  next.set(file.subarray(0, CLOUD_PATTERN_BYTES));
  return next;
}

/** Apply a `.CLD`'s bytes over the current pattern buffer. */
export async function loadCloudBytes(bytes: Uint8Array): Promise<void> {
  await applyCloudPattern(cloudFilePattern(bytes, await currentCloudPattern()));
}

/** Generate a cloud pattern for `size` (the feature divisor; 0 → 8). */
export async function generateCloudPattern(
  size: number,
  seed = CLOUD_GENERATE_SEED,
): Promise<void> {
  await applyCloudPattern(await generatedCloudPattern(size, seed));
}

/**
 * A fresh random seed for the Sky screen's Randomize button: a `u32`, the
 * range the render LCG reads.
 */
export function randomCloudSeed(): number {
  const values = new Uint32Array(1);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(values);
  } else {
    values[0] = Math.floor(Math.random() * 0x1_0000_0000);
  }
  return values[0]!;
}

/**
 * The pattern bytes the document currently uses: its blob, or — with none —
 * the startup pattern the renderer draws (`atmosphereAssets.ts`). Rejects when
 * the blob is missing.
 */
export async function currentCloudPattern(): Promise<Uint8Array> {
  const document = useSceneStore.getState().document;
  const id = document.cloudPatternBlobId ?? document.importV4s?.cloudBlobId ?? null;
  if (id) {
    const bytes = await sceneBlobStore().get(id);
    if (!bytes) throw new Error(`cloud pattern not found (blob ${id})`);
    return bytes;
  }
  return defaultCloudPattern();
}

/** The pattern *Generate clouds* makes for `size` (0 → 8), without storing it. */
export function generatedCloudPattern(
  size: number,
  seed = CLOUD_GENERATE_SEED,
): Promise<Uint8Array> {
  return getKernelClient().cloudPattern(size || DEFAULT_CLOUD_SIZE, seed >>> 0);
}

/**
 * The app's startup cloud pattern: *Generate clouds* at the default size and
 * seed. This is what the buffer holds until a scene section or a `.CLD` load
 * replaces it, and what a document without a pattern blob renders
 * (`atmosphereAssets.ts`).
 */
export function defaultCloudPattern(): Promise<Uint8Array> {
  return generatedCloudPattern(DEFAULT_CLOUD_SIZE);
}

/**
 * The elevation range the *Landscape -> Cloud* conversion normalises against:
 * the stored globals pair while the loader's stale range still applies (the
 * same rule as the colour pass, `scene/colorInputs.ts::storedElevationRange`),
 * else the live grid's own range.
 *
 * The vertical scale is deliberately not folded in, unlike
 * `currentElevationRange`: the kernel resamples the heights it is handed, so
 * the unscaled grid must be paired with its own unscaled range. Scaling is
 * linear, so the byte output differs from the renderer's baked scaled grid
 * only through int16 truncation of the scaled samples.
 */
export function landscapeCloudRange(
  document: SceneDocument,
  liveRange: readonly [number, number],
  stretched = false,
): [number, number] {
  const stored = storedElevationRange(document, stretched);
  return stored ? [stored[0], stored[1]] : [liveRange[0], liveRange[1]];
}

/**
 * The Cloud Texture dialog's *Landscape -> Cloud* pattern (`0x7d5` →
 * , docs/architecture.md rule 7.5), without storing it: the
 * height grid resampled to 256 × 256 against the stored range pair, one byte
 * per pattern texel (`u8(((z − min) << 8) / span)`, rows flipped).
 *
 * The handler has no RNG, blur or threshold pass: it overwrites the whole
 * pattern buffer, so a following render uses it like a *Generate*.
 */
export function landscapeCloudPattern(
  grid: TerrainGrid,
  minElevation: number,
  maxElevation: number,
): Promise<Uint8Array> {
  return getKernelClient().cloudFromLandscape(
    grid,
    Math.trunc(minElevation),
    Math.trunc(maxElevation),
  );
}

/** *Landscape -> Cloud* into the document's pattern blob (one undo step). */
export async function applyLandscapeCloud(
  grid: TerrainGrid,
  minElevation: number,
  maxElevation: number,
): Promise<void> {
  await applyCloudPattern(await landscapeCloudPattern(grid, minElevation, maxElevation));
}

/**
 * The generated pattern a `.V4S` export needs (`V4sExportOptions.cloudPattern`):
 * null when the document already points at a pattern blob.
 */
export async function exportCloudPattern(document: SceneDocument): Promise<Uint8Array | null> {
  if (document.cloudPatternBlobId ?? document.importV4s?.cloudBlobId) return null;
  return defaultCloudPattern();
}

/**
 * Save the current pattern as `.CLD` bytes (the Sky screen's Save button).
 *
 *  writes the 65536-byte buffer raw — the app's own file format, and
 * the pair of its raw loader, so the bytes round-trip. (The bundled samples are
 * PCX, an older writing; `write_cld`/`parse_cld` in the kernel still decode and
 * encode that, for reading those files as images.)
 */
export async function cloudPatternCld(): Promise<Uint8Array> {
  return (await currentCloudPattern()).slice();
}

/** The seed the Sky screen's Seed field holds (the startup seed until changed). */
function uiCloudSeed(): number {
  return useUiStore.getState().cloudSeed ?? CLOUD_GENERATE_SEED;
}

/** The script hooks for the cloud commands (`CloudLoad`, `CloudRandom`, …). */
export function cloudScriptHooks(
  readFile: ScriptFileReader = createScriptFileReader(),
): Record<string, ScriptHook> {
  return {
    CloudLoad: async (args, context) => {
      const file = await readFile({
        path: context.path || args[0] || '',
        command: 'CloudLoad',
        accept: '.cld',
        description: 'Cloud pattern',
        report: context.report,
      });
      await loadCloudBytes(file.bytes);
      context.report('info', `CloudLoad: ${file.name}`);
    },
    CloudRandom: async () => {
      await generateCloudPattern(
        useSceneStore.getState().document.settings.cloud_size,
        uiCloudSeed(),
      );
    },
    CloudNumber: async (args) => {
      const size = Number.parseInt(args[0] ?? '', 10);
      await generateCloudPattern(Number.isFinite(size) ? size : 0, uiCloudSeed());
    },
  };
}
