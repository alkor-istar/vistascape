/**
 * Before/after compare (U7): the split math, keyboard control and the image
 * sources the compare view shows.
 *
 * Snapshots are in-memory only: a frame is taken from the preview
 * (`Preview.captureFrame`) or from a render through the render hook and
 * turned into an object URL for an `<img>`; nothing is saved with the scene.
 */
import { getRenderHook, acquireFinalRenderSlot, whenRenderInputsSettled } from '@/app/renderHook';
import { getActivePreview } from '@/render/activePreview';
import { currentFeatures, resolveFeatures } from '@/render/features';
import { setLookOverride } from '@/render/lookOverride';
import type { LookPreset } from '@/scene/lookPresets';
import { getTerrainRuntime } from '@/scene/terrainRuntime';

export const SPLIT_STEP = 0.02;
export const SPLIT_STEP_LARGE = 0.1;

export const clampSplit = (split: number): number =>
  Number.isFinite(split) ? Math.min(1, Math.max(0, split)) : 0.5;

/** The split (0 = all "after", 1 = all "before") for a pointer at `clientX` over `rect`. */
export function splitFromPointer(clientX: number, rect: { left: number; width: number }): number {
  if (rect.width <= 0) return 0.5;
  return clampSplit((clientX - rect.left) / rect.width);
}

/** The split after a key press on the handle, or null when the key is not handled. */
export function splitFromKey(split: number, key: string, shiftKey = false): number | null {
  const step = shiftKey ? SPLIT_STEP_LARGE : SPLIT_STEP;
  switch (key) {
    case 'ArrowLeft':
      return clampSplit(split - step);
    case 'ArrowRight':
      return clampSplit(split + step);
    case 'Home':
      return 0;
    case 'End':
      return 1;
    default:
      return null;
  }
}

/** One side of a compare: a displayable image and its caption. */
export interface CompareImage {
  url: string;
  label: string;
}

/** The pairs the compare view can show. */
export type ComparePairKind = 'last-look' | 'look' | 'classic-enhanced' | 'ab';

export interface ComparePair {
  kind: ComparePairKind;
  before: CompareImage;
  after: CompareImage;
}

/** Turn a bitmap into an object URL (and release the bitmap). */
export async function bitmapToUrl(bitmap: ImageBitmap): Promise<string> {
  try {
    const canvas = globalThis.document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('A 2D canvas is not available.');
    context.drawImage(bitmap, 0, 0);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error('The frame could not be encoded.');
    return URL.createObjectURL(blob);
  } finally {
    bitmap.close();
  }
}

/** Release the object URLs of a pair. */
export function releasePair(pair: ComparePair | null): void {
  if (!pair) return;
  for (const image of [pair.before, pair.after]) {
    if (image.url.startsWith('blob:')) URL.revokeObjectURL(image.url);
  }
}

/** A snapshot of the preview as it draws now. Null when there is no preview. */
export async function snapshotPreview(): Promise<string | null> {
  const preview = getActivePreview();
  if (!preview) return null;
  return bitmapToUrl(await preview.captureFrame());
}

/** The preview with `look` shown and without it, as two snapshots. */
export async function snapshotLookPair(
  look: LookPreset,
  owner: object,
): Promise<{ before: string; after: string } | null> {
  const preview = getActivePreview();
  if (!preview) return null;
  const before = await bitmapToUrl(await preview.captureFrame());
  setLookOverride({ ...look }, owner);
  try {
    // Wait for the maps the look changes before drawing the frame.
    await whenRenderInputsSettled();
    const after = await bitmapToUrl(await preview.captureFrame());
    return { before, after };
  } finally {
    setLookOverride(null, owner);
  }
}

/** Width of the Classic vs Enhanced renders (the height keeps the image's aspect ratio). */
export const COMPARE_RENDER_WIDTH = 640;

/** Two renders of the current scene, Classic and Enhanced, through the render hook. */
export async function renderClassicEnhanced(
  size: readonly [number, number],
  onProgress?: (fraction: number) => void,
): Promise<{ classic: string; enhanced: string } | null> {
  const hook = getRenderHook();
  if (!hook || !getTerrainRuntime().grid) return null;
  const width = COMPARE_RENDER_WIDTH;
  const height = Math.max(1, Math.round((width * size[1]) / Math.max(1, size[0])));
  const release = await acquireFinalRenderSlot();
  try {
    await whenRenderInputsSettled();
    const classic = await hook({
      width,
      height,
      final: false,
      mode: 'classic',
      features: resolveFeatures(false),
      onProgress: (fraction) => onProgress?.(fraction / 2),
    });
    // Enhanced uses the user's own switches; with none on it uses the defaults.
    const chosen = currentFeatures();
    const features = Object.values(chosen).some(Boolean) ? chosen : resolveFeatures(true);
    const enhanced = await hook({
      width,
      height,
      final: false,
      mode: 'enhanced',
      features,
      onProgress: (fraction) => onProgress?.(0.5 + fraction / 2),
    });
    if (!classic || !enhanced) return null;
    return { classic: classic.dataUrl, enhanced: enhanced.dataUrl };
  } finally {
    release();
  }
}
