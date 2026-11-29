/**
 * Image ▸ Load: open an image file and hand it to the Image window
 * as a PNG data URL.
 *
 * PNG/JPEG/WebP/GIF/BMP are decoded by the browser; PCX and TGA go through the
 * kernel's decoders (the same ones the texture library uses). Everything comes
 * back as PNG so saving, copying and re-encoding downstream need one format.
 */
import { getKernelClient } from '@/kernel/singleton';
import { rgbaToPngDataUrl } from '@/render/final';

import { extensionOf, openFile } from './fileAccess';

export interface LoadedImage {
  name: string;
  width: number;
  height: number;
  /** `data:image/png;base64,…` */
  dataUrl: string;
  /**
   * Top-down RGBA rows when the decoder had them. The kernel's TGA/BMP/PCX
   * decoders hand over pixels, so a scripted `LoadTarga24` + `SaveBMP24` needs
   * no second decode; the browser decoders keep the PNG only.
   */
  rgba?: Uint8Array;
}

/** Extensions the browser decodes itself (the rest go to the kernel). */
const BROWSER_MIME_TYPES: Partial<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
};

/** Decode `url` into an `HTMLImageElement` (rejects on a broken file). */
function loadImageElement(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.addEventListener('load', () => resolve(image));
    image.addEventListener('error', () => reject(new Error('the image could not be decoded')));
    image.src = url;
  });
}

/** Draw a decoded image onto a canvas and read it back as a PNG data URL. */
function imageToPngDataUrl(image: HTMLImageElement): string {
  const canvas = document.createElement('canvas');
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('cannot create a 2D context for the loaded image');
  context.drawImage(image, 0, 0);
  return canvas.toDataURL('image/png');
}

/**
 * Decode one image file into the Image window's shape. The script's
 * `LoadTarga`/`LoadBMP`/`LoadJPG` commands load through the same decoder (F10).
 */
export async function decodeImageFile(name: string, bytes: Uint8Array): Promise<LoadedImage> {
  const extension = extensionOf(name);
  const mime = BROWSER_MIME_TYPES[extension];
  if (mime) {
    const url = URL.createObjectURL(new Blob([bytes as unknown as BlobPart], { type: mime }));
    try {
      const image = await loadImageElement(url);
      return {
        name,
        width: image.naturalWidth,
        height: image.naturalHeight,
        dataUrl: imageToPngDataUrl(image),
      };
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  const decoded = await getKernelClient().decodeTextureImage(bytes, extension.slice(1));
  return {
    name,
    width: decoded.width,
    height: decoded.height,
    dataUrl: rgbaToPngDataUrl(decoded.pixels, decoded.width, decoded.height),
    rgba: decoded.pixels,
  };
}

/** Pick and decode an image; null when the picker was cancelled. */
export async function openImageFile(accept: string): Promise<LoadedImage | null> {
  const file = await openFile(accept, 'Image');
  if (!file) return null;
  return decodeImageFile(file.name, file.bytes);
}
