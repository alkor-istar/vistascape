/**
 * Final render → PNG.
 *
 * The SCR `Render` command and the Render screen both need a still image
 * at `image_size`. The renderer draws it into an offscreen FBO and hands back
 * RGBA rows; this module turns that into the `data:image/png;base64,…` the
 * test bridge's `RenderedFrame` carries (and, in the app, into a download).
 */

import type { FloatFrame } from './floatFrame';

/** One rendered still, as the test bridge and the download path consume it. */
export interface RenderedFrame {
  width: number;
  height: number;
  /** `data:image/png;base64,…` */
  dataUrl: string;
  /**
   * The top-down RGBA rows the PNG was encoded from, when the producer had
   * them (`frameFromRgba`). The animation writers build WebCodecs
   * `VideoFrame`s from this instead of decoding the PNG again. It is a
   * reference, not a copy: the frame is consumed before the next render.
   */
  rgba?: Uint8Array;
  /**
   * The linear HDR frame behind `rgba`, when the render took the float path
   * and the caller asked to keep it (`keepFloat`), for the 16-bit PNG and EXR
   * exports. Large (8 B per pixel): only a still that offers those saves asks.
   */
  float?: FloatFrame;
}

/**
 * Encode top-down RGBA rows as a PNG data URL. Uses a 2D canvas rather than a
 * hand-rolled encoder: the browser's is faster and always correct.
 */
export function rgbaToPngDataUrl(rgba: Uint8Array, width: number, height: number): string {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('cannot create a 2D context for the final render');
  const image = context.createImageData(width, height);
  // `ImageData` wants a Uint8ClampedArray; copy so the caller's buffer is untouched.
  image.data.set(rgba.subarray(0, width * height * 4));
  context.putImageData(image, 0, 0);
  return canvas.toDataURL('image/png');
}

/** Turn a renderer result into the bridge's frame shape. */
export function frameFromRgba(rgba: Uint8Array, width: number, height: number): RenderedFrame {
  return { width, height, dataUrl: rgbaToPngDataUrl(rgba, width, height), rgba };
}

/** The bytes of a `data:…;base64,` URL (PNG/JPEG output and scripted saves). */
export function dataUrlBytes(url: string): Uint8Array {
  const binary = atob(url.slice(url.indexOf(',') + 1));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * Decode a PNG data URL into top-down RGBA rows. The BMP/TGA writers need
 * pixels, and an Image ▸ Load picture is kept only as a PNG data URL, so Save
 * BMP/Targa goes through the browser's decoder.
 */
export async function dataUrlToRgba(
  dataUrl: string,
): Promise<{ width: number; height: number; rgba: Uint8Array }> {
  const image = await new Promise<HTMLImageElement>((resolve, reject) => {
    const element = new Image();
    element.addEventListener('load', () => resolve(element));
    element.addEventListener('error', () => reject(new Error('the image could not be decoded')));
    element.src = dataUrl;
  });
  const width = image.naturalWidth;
  const height = image.naturalHeight;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('cannot create a 2D context for the image decode');
  context.drawImage(image, 0, 0);
  const pixels = context.getImageData(0, 0, width, height);
  return { width, height, rgba: new Uint8Array(pixels.data) };
}

/**
 * Re-encode a PNG data URL as JPEG at `quality` (0–100, the scene's
 * `jpeg_quality`). The Image window keeps only the PNG data URL, so Save JPEG
 * goes through the browser's decoder instead of keeping a second copy of the
 * pixels.
 */
export async function pngDataUrlToJpeg(dataUrl: string, quality: number): Promise<string> {
  const image = await new Promise<HTMLImageElement>((resolve, reject) => {
    const element = new Image();
    element.addEventListener('load', () => resolve(element));
    element.addEventListener('error', () => reject(new Error('the image could not be decoded')));
    element.src = dataUrl;
  });
  const canvas = document.createElement('canvas');
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('cannot create a 2D context for the JPEG encode');
  context.drawImage(image, 0, 0);
  const clamped = Math.min(100, Math.max(0, Math.round(quality)));
  return canvas.toDataURL('image/jpeg', clamped / 100);
}
