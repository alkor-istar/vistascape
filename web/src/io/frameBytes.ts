/**
 * A rendered frame as PNG or JPEG bytes (render queue output). The PNG is the
 * one the renderer already encoded; JPEG is drawn through a canvas.
 */
import type { RenderedFrame } from '@/render/final';

export type FrameFormat = 'png' | 'jpeg';

/** Decode a `data:...;base64,` URL. */
export function dataUrlBytes(dataUrl: string): Uint8Array {
  const comma = dataUrl.indexOf(',');
  const binary = atob(dataUrl.slice(comma + 1));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function canvasBlob(canvas: HTMLCanvasElement, type: string, quality: number) {
  return new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, quality));
}

/** Draw the frame on a canvas (optionally scaled to `maxSide`). */
async function frameCanvas(frame: RenderedFrame, maxSide?: number): Promise<HTMLCanvasElement> {
  const scale = maxSide ? Math.min(1, maxSide / Math.max(frame.width, frame.height)) : 1;
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(frame.width * scale));
  canvas.height = Math.max(1, Math.round(frame.height * scale));
  const context = canvas.getContext('2d');
  if (!context) throw new Error('no 2D canvas to encode the frame');
  const image = await createImageBitmap(await (await fetch(frame.dataUrl)).blob());
  try {
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
  } finally {
    image.close();
  }
  return canvas;
}

/** The frame as file bytes. JPEG quality is a fixed 0.92. */
export async function frameToBytes(frame: RenderedFrame, format: FrameFormat): Promise<Uint8Array> {
  if (format === 'png') return dataUrlBytes(frame.dataUrl);
  const canvas = await frameCanvas(frame);
  const blob = await canvasBlob(canvas, 'image/jpeg', 0.92);
  if (!blob) throw new Error('JPEG encoding failed');
  return new Uint8Array(await blob.arrayBuffer());
}

/** A small preview of the frame as an object URL (the caller revokes it). */
export async function frameThumbnail(frame: RenderedFrame, maxSide = 120): Promise<string> {
  const canvas = await frameCanvas(frame, maxSide);
  const blob = await canvasBlob(canvas, 'image/jpeg', 0.7);
  if (!blob) throw new Error('thumbnail encoding failed');
  return URL.createObjectURL(blob);
}
