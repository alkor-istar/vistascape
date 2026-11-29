/**
 * The cloud pattern sources of the Sky screen (docs/user-guide.md, the
 * expected cloud attributes dialog): the four bundled `.CLD` files, a
 * generated pattern, the user's own `.CLD` file and — as a port extra — an
 * imported picture.
 *
 * Every source ends up in the same place — a 256 × 256 density blob the
 * document points at (`cloudPatternBlobId`) — through
 * `scene/cloudPattern.ts`. With no blob the renderer uses the app's startup
 * pattern itself, so "Generated" needs no document edit beyond clearing the
 * id.
 *
 * The bundled files live in the install directory, which only the dev server
 * exposes (Global user input 3), and decoding a `.CLD` needs the kernel
 * worker; both can fail, so every loader rejects and the screen reports it.
 */
import { openFile, saveFile } from '@/io/fileAccess';
import { IMAGE_FILE_ACCEPT } from '@/scene/imageAssets';
import {
  applyCloudPattern,
  cloudFilePattern,
  cloudPatternCld,
  currentCloudPattern,
} from '@/scene/cloudPattern';
import { decodeTextureFile } from '@/scene/textureAssets';

import { imageToCloudDensity, type CloudSourceImage } from './cloudImage';

export interface CloudFileOption {
  /** Install-relative path (the `.CLD` file) or one of the source ids below. */
  id: string;
  label: string;
}

/** The select's "no blob" entry: the renderer generates from `cloud_size`. */
export const GENERATED_PATTERN = 'generated';
/** The select's entry for whatever blob the document currently holds. */
export const CUSTOM_PATTERN = 'custom';

/** A bundled option's label, or the path when it is not one of them. */
export function cloudFileLabel(id: string): string {
  return id;
}

/**
 * Load a `.CLD` the user picked. Same raw 65536-byte buffer write as the
 * bundled files (`cloudFilePattern`), so a saved pattern round-trips; resolves
 * to the file name, or null when the picker was cancelled.
 */
export async function loadUserCloudFile(): Promise<string | null> {
  const file = await openFile('.cld', 'Cloud pattern');
  if (!file) return null;
  const current = await currentCloudPattern();
  await applyCloudPattern(cloudFilePattern(file.bytes, current));
  return file.name;
}

/**
 * Save the current pattern as `.CLD` — a loaded one or the generated one in
 * use, as the 65536-byte raw buffer the app writes; null when
 * cancelled.
 */
export async function saveCloudFile(): Promise<string | null> {
  const bytes = await cloudPatternCld();
  return saveFile('cloud.cld', bytes, '.cld', 'Cloud pattern');
}

/** The decoder an imported picture goes through (a test seam). */
export type CloudImageDecoder = (bytes: Uint8Array, name: string) => Promise<CloudSourceImage>;

let imageDecoder: CloudImageDecoder | null = null;

/**
 * Test seam: swap the picture decoder (`null` restores the app's). The app's
 * is `textureAssets.ts::decodeTextureFile` — the same decoder the texture and
 * image pickers use (the browser for PNG/JPEG/WebP, the kernel for
 * BMP/TGA/PCX, so the kernel's PCX codec is reused, not duplicated).
 */
export function setCloudImageDecoder(next: CloudImageDecoder | null): void {
  imageDecoder = next;
}

/**
 * Import a normal picture as the cloud density pattern (port extra; the
 * faithful `.CLD` path stays `loadUserCloudFile`). The picture is decoded
 * through the shared image decoder and reduced to the 256 × 256 density buffer
 * by `cloudImage.ts::imageToCloudDensity` (luminance, alpha over black, centre
 * crop to square, area-average), then stored like a loaded `.CLD` — one
 * undoable document edit. Resolves to the file name, or null when the picker
 * was cancelled; decode and conversion errors reject, and the screen reports
 * them.
 */
export async function importCloudImage(): Promise<string | null> {
  const file = await openFile(IMAGE_FILE_ACCEPT, 'Cloud pattern picture');
  if (!file) return null;
  const image = await (imageDecoder ?? decodeTextureFile)(file.bytes, file.name);
  await applyCloudPattern(imageToCloudDensity(image));
  return file.name;
}
