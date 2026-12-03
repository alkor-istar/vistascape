/**
 * The preview's letterbox: the largest rectangle inside the viewport wrap
 * that has the final render's aspect ratio (`settings.image_size`).
 *
 * The renderer's projection has no aspect term — every frame, preview or
 * final, is drawn into an M×M square viewport and the W×H output is that
 * square's central band (`integerFrame` in `render/camera.ts`) — so a preview
 * canvas with the image size's aspect shows exactly the frame the final
 * render produces, up to scale. The background/foreground placement (X/Y in
 * output pixels, 1.00 = full frame) then lines up proportionally with the
 * render instead of being stretched to the window's aspect. The wrap's
 * surround colour shows in the letterbox bars.
 */

/** A CSS-pixel rectangle. */
export interface FrameRect {
  width: number;
  height: number;
}

/**
 * The largest `imageWidth`×`imageHeight`-aspect rectangle fitting inside
 * `wrapWidth`×`wrapHeight`: fit-width when the image is wider than the wrap,
 * fit-height otherwise, in whole CSS pixels. A zero-sized wrap yields a zero
 * rect; the fitted side is clamped to at least 1 px so the canvas never
 * collapses at an extreme aspect (e.g. a 8192×1 image size in a short wrap).
 */
export function letterboxedFrame(
  wrapWidth: number,
  wrapHeight: number,
  imageWidth: number,
  imageHeight: number,
): FrameRect {
  const w = Math.max(0, Math.floor(wrapWidth));
  const h = Math.max(0, Math.floor(wrapHeight));
  if (w === 0 || h === 0) return { width: 0, height: 0 };
  const iw = Math.max(1, Math.round(imageWidth));
  const ih = Math.max(1, Math.round(imageHeight));
  if (iw / ih >= w / h) {
    return { width: w, height: Math.max(1, Math.round((w * ih) / iw)) };
  }
  return { width: Math.max(1, Math.round((h * iw) / ih)), height: h };
}
