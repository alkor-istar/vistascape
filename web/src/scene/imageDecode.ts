/**
 * Image decoding shared by the texture and overlay loaders: PNG/JPEG/WebP
 * through the browser, BMP/TGA/PCX through the kernel.
 */
import type { DecodedTextureImage } from '@/kernel/client';

/** The extensions the browser decodes (the kernel handles the rest). */
const BROWSER_IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp']);

/** The file extension of an image path, lower-case and without the dot. */
export function textureExtension(path: string): string {
  const dot = path.lastIndexOf('.');
  const separator = Math.max(path.lastIndexOf('\\'), path.lastIndexOf('/'));
  return dot > separator ? path.slice(dot + 1).toLowerCase() : '';
}

/** Decode image bytes: the browser for PNG/JPEG/WebP, the kernel otherwise. */
export function decodeWith(
  bytes: Uint8Array,
  name: string,
  sources: {
    browserImage(bytes: Uint8Array, ext: string): Promise<DecodedTextureImage>;
    kernelImage(bytes: Uint8Array, ext: string): Promise<DecodedTextureImage>;
  },
): Promise<DecodedTextureImage> {
  const ext = textureExtension(name);
  return BROWSER_IMAGE_EXTENSIONS.has(ext)
    ? sources.browserImage(bytes, ext)
    : sources.kernelImage(bytes, ext);
}

/** Decode a PNG/JPEG/WebP through the browser. */
export async function decodeBrowserImage(
  bytes: Uint8Array,
  ext: string,
): Promise<DecodedTextureImage> {
  const type = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
  const bitmap = await createImageBitmap(new Blob([bytes as BlobPart], { type }));
  try {
    const { width, height } = bitmap;
    const canvas =
      typeof OffscreenCanvas === 'undefined'
        ? Object.assign(document.createElement('canvas'), { width, height })
        : new OffscreenCanvas(width, height);
    // A CPU-backed canvas: the only use is one getImageData readback, and a
    // GPU-accelerated 2D canvas (Firefox's default on many systems) can read
    // a drawn ImageBitmap back as transparent black. The tree billboards
    // alpha-test every texel, so such a decode made textured 2D trees vanish.
    const context = canvas.getContext('2d', { willReadFrequently: true }) as
      CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
    if (!context) throw new Error(`cannot decode ${ext}: no 2D canvas context`);
    context.drawImage(bitmap, 0, 0);
    const data = context.getImageData(0, 0, width, height).data;
    return {
      width,
      height,
      pixels: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    };
  } finally {
    bitmap.close();
  }
}
