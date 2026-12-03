/**
 * The Image screen's overlay quad: the geometry for the
 * background/foreground pass plus the pixel→UV mapping its shader uses.
 *
 * The mapping lives here as a pure function so the tiled path can be tested
 * without a GPU: the shader reads `gl_FragCoord` (the framebuffer pixel, which
 * for a tile is the tile's own pixel) and adds the tile's origin in
 * full-frame pixels, so a tile samples exactly the part of the image the
 * single-pass frame would (docs/architecture.md rule 10).
 */
import type { Program } from './gpu/program';
import type { RenderTile } from './tiles';

/** Attribute location of the quad's corner (0..1 in both axes). */
const ATTRIB_CORNER = 0;

/**
 * The largest channel value (0..1) a foreground pixel may have and still be
 * the transparency key when the image has **no** alpha channel.
 *
 * The renderer keys such foregrounds on **pure black**: `Castle1.tga` has
 * 302 878 of 307 200 pixels at exactly 0 and 4 322 above it, and `fg-castle`
 * changes exactly those 4 322 pixels — a threshold of 5/255 would draw 3 775
 * and miss 547 anti-aliased edge pixels. So the key is 0, not a tolerance.
 * Images that do carry transparency use their alpha channel instead (see
 * `FOREGROUND_ALPHA_KEY` / `hasAlphaTransparency`).
 */
export const FOREGROUND_BLACK_KEY = 0;

/** True when an RGB pixel is the foreground's transparency key. */
export function isForegroundKey(r: number, g: number, b: number): boolean {
  return Math.max(r, g, b) / 255 <= FOREGROUND_BLACK_KEY;
}

/**
 * The largest alpha value (0..255) that still marks an image as carrying a
 * real alpha channel: any texel with `alpha < FOREGROUND_ALPHA_KEY` means the
 * alpha channel is the transparency gate, not the black key.
 *
 * The bundled foregrounds split cleanly on this: the black-keyed art
 * (`Castle1.webp`, `Ufo.webp`, …) keeps every texel at alpha ≥ 247 (lossy
 * WebP noise at anti-aliased edges only), while the alpha-keyed art
 * (`vignette.webp`, `ball2.webp`, `house3.webp`) has hundreds of thousands
 * of texels at alpha 0 — `vignette.webp` is black in **every** RGB texel, so
 * the black key alone renders it completely invisible.
 */
export const FOREGROUND_ALPHA_KEY = 16;

const alphaScanCache = new WeakMap<Uint8Array, boolean>();

/**
 * True when the RGBA pixels contain real transparency, i.e. the image's
 * alpha channel — not pure black — is its transparency gate. Scanned once per
 * pixel buffer (the scan of a 1024×762 image is a few ms, once per load).
 */
export function hasAlphaTransparency(pixels: Uint8Array): boolean {
  const cached = alphaScanCache.get(pixels);
  if (cached !== undefined) return cached;
  let found = false;
  for (let index = 3; index < pixels.length; index += 4) {
    if (pixels[index]! < FOREGROUND_ALPHA_KEY) {
      found = true;
      break;
    }
  }
  alphaScanCache.set(pixels, found);
  return found;
}

/** A full-frame size in pixels. */
export interface FrameSize {
  width: number;
  height: number;
}

/**
 * An overlay's placement: `x`/`y` are the image's top-left corner in output
 * pixels (0, 0 = the render's top-left), `scaleX`/`scaleY` scale the image so
 * 1.00 spans the full output width/height. The settings store this as the
 * `[x, y, scaleX, scaleY]` tuple (`background_placement` /
 * `foreground_placement`); the default `{0, 0, 1, 1}` fits the image to the
 * entire output.
 */
export interface ImagePlacement {
  x: number;
  y: number;
  scaleX: number;
  scaleY: number;
}

/** The placement settings tuple → the renderer's placement struct. */
export function placementOf(tuple: readonly [number, number, number, number]): ImagePlacement {
  return { x: tuple[0], y: tuple[1], scaleX: tuple[2], scaleY: tuple[3] };
}

/** The placement that fits the image to the whole output frame. */
export const FIT_FRAME_PLACEMENT: ImagePlacement = { x: 0, y: 0, scaleX: 1, scaleY: 1 };

/**
 * Where one framebuffer pixel of an overlay pass samples the image.
 *
 * `fragmentX`/`fragmentY` are `gl_FragCoord.xy` — bottom-up, relative to the
 * framebuffer (the tile, for a tiled render), i.e. pixel **centres**
 * (`x + 0.5`); `origin` is the tile's origin in full-frame drawing pixels,
 * also bottom-up (0, 0 for a single pass), and `scale` is the supersampling
 * factor the background shader divides the drawing pixel by (its
 * `uImageScale`). A drawing pixel belongs to the output pixel
 * `floor(drawingPixel / scale)`.
 *
 * The placement maps that output pixel — top-down — into image texels: the
 * image is drawn at `(x, y)` with size `frame × (scaleX, scaleY)`, so output
 * pixel `p` samples image position `(p − offset) × image / (frame × zoom)`,
 * rounded **down** to a whole texel (NEAREST, the renderer copies pixels, it
 * never interpolates). The image is indexed by **texel centres**, so texel
 * `t` is sampled at `(t + 0.5) / image` — a texel *edge* UV let the driver's
 * NEAREST rounding pick the texel up-left of the renderer's copy (R14: that
 * read the whole top sky band one texel off, mean 3.5 levels). `inside` is
 * false where the placed image does not cover the frame, which the shader
 * discards: the image is never tiled.
 */
export function imageUv(
  fragmentX: number,
  fragmentY: number,
  frame: FrameSize,
  image: FrameSize,
  origin: { x: number; y: number } = { x: 0, y: 0 },
  scale = 1,
  placement: ImagePlacement = FIT_FRAME_PLACEMENT,
): { u: number; v: number; inside: boolean } {
  // `frame` is the *output* frame; the tile origin is in drawing pixels.
  const outputX = Math.floor((fragmentX + origin.x) / scale);
  const outputY = Math.floor((fragmentY + origin.y) / scale);
  const topDownX = outputX;
  const topDownY = frame.height - 1 - outputY;
  if (!(placement.scaleX > 0) || !(placement.scaleY > 0)) {
    return { u: 0, v: 0, inside: false };
  }
  const imageX = ((topDownX - placement.x) * image.width) / (frame.width * placement.scaleX);
  const imageY = ((topDownY - placement.y) * image.height) / (frame.height * placement.scaleY);
  const inside = imageX >= 0 && imageY >= 0 && imageX < image.width && imageY < image.height;
  const u = (Math.floor(imageX) + 0.5) / image.width;
  const v = (Math.floor(imageY) + 0.5) / image.height;
  return { u, v, inside };
}

/** The request fields the overlay pass's drawing→output factor depends on. */
export interface ImagePassRequest {
  target: 'preview' | 'final';
  /** Final render only: the supersampling factor. */
  supersample?: number;
  /** Preview only: the dynamic-resolution scale. */
  scale?: number;
}

/**
 * The drawing→output pixel factor of one render: the supersampling factor for
 * a final render, `drawingWidth / imageFrameWidth` for the live preview.
 *
 * Placement X/Y and Scale are in **output** pixels, and for the preview the
 * output frame is the image size, not the canvas: the letterboxed canvas has
 * the same aspect, so the ratio is the exact drawing→output factor (dpr and
 * the dynamic-resolution scale included). Anchoring the preview to the image
 * size puts the overlay exactly where the final render puts it, at any window
 * size or resolution scale; a half-resolution buffer just replicates each
 * output pixel, like the background's 2×2 replication in a supersampled final
 * render.
 */
export function imagePassScale(
  request: ImagePassRequest,
  drawingWidth: number,
  imageFrameWidth: number,
): number {
  if (request.target === 'final') return request.supersample ?? 1;
  return drawingWidth / Math.max(1, imageFrameWidth);
}

/**
 * The frame size and tile origin an overlay pass uses for one render.
 *
 * `width`/`height` are the drawing size (the supersampled frame; the reduced
 * buffer for a preview). `scale` is the drawing→output factor from
 * `imagePassScale`: the background is painted at output resolution before the
 * sweep and replicated into the supersampled buffer, so at 2× each image texel
 * fills a 2×2 block of drawing pixels. `frame` is therefore the **output**
 * frame in output pixels — the image size for both a final render and the
 * letterboxed preview — and `origin` stays in drawing pixels, which
 * `imageUv` divides by when it takes `scale`.
 */
export function imagePassFrame(
  tile: RenderTile | null,
  width: number,
  height: number,
  scale = 1,
): { frame: FrameSize; origin: { x: number; y: number }; scale: number } {
  if (!tile) {
    return {
      frame: { width: width / scale, height: height / scale },
      origin: { x: 0, y: 0 },
      scale,
    };
  }
  return {
    frame: { width: tile.frameWidth / scale, height: tile.frameHeight / scale },
    origin: { x: tile.x, y: tile.y },
    scale,
  };
}

/**
 * Composite the foreground over a finished (reduced) output frame.
 *
 * The renderer calls the foreground pass **after** `render_frame`
 * ( → ), so it lands on the final W×H image, not on the
 * 2× buffer: nothing of it is dithered. This mirrors the overlay shader
 * (`imageUv`) at scale 1: every output pixel samples the placed image —
 * top-down pixel `p` reads texel `floor((p − offset) × image / (frame ×
 * zoom))`, nearest-neighbour, and pixels the image does not cover keep the
 * frame.
 *
 * The transparency gate is per image: the **alpha channel** when the pixels
 * carry real transparency (`hasAlphaTransparency` — semi-transparent texels
 * blend over the frame), **pure black** otherwise (the legacy key, exact
 * for the black-keyed TGA-era art).
 */
export function compositeForeground(
  rgba: Uint8Array,
  width: number,
  height: number,
  image: { width: number; height: number; pixels: Uint8Array },
  placement: ImagePlacement = FIT_FRAME_PLACEMENT,
): Uint8Array {
  const out = new Uint8Array(rgba);
  const useAlpha = hasAlphaTransparency(image.pixels);
  const { x: offsetX, y: offsetY, scaleX, scaleY } = placement;
  if (!(scaleX > 0) || !(scaleY > 0)) return out;
  for (let y = 0; y < height; y += 1) {
    const imageY = ((y - offsetY) * image.height) / (height * scaleY);
    if (imageY < 0 || imageY >= image.height) continue;
    const texelY = Math.floor(imageY);
    for (let x = 0; x < width; x += 1) {
      const imageX = ((x - offsetX) * image.width) / (width * scaleX);
      if (imageX < 0 || imageX >= image.width) continue;
      const source = (texelY * image.width + Math.floor(imageX)) * 4;
      const r = image.pixels[source]!;
      const g = image.pixels[source + 1]!;
      const b = image.pixels[source + 2]!;
      const a = image.pixels[source + 3]!;
      let alpha: number;
      if (useAlpha) {
        if (a === 0) continue;
        alpha = a;
      } else {
        if (isForegroundKey(r, g, b)) continue;
        alpha = 255;
      }
      const target = (y * width + x) * 4;
      if (alpha === 255) {
        out[target] = r;
        out[target + 1] = g;
        out[target + 2] = b;
      } else {
        const fraction = alpha / 255;
        const rest = 1 - fraction;
        out[target] = Math.round(r * fraction + out[target]! * rest);
        out[target + 1] = Math.round(g * fraction + out[target + 1]! * rest);
        out[target + 2] = Math.round(b * fraction + out[target + 2]! * rest);
      }
      out[target + 3] = 255;
    }
  }
  return out;
}

/** The quad: four corners drawn as a triangle strip, no index buffer. */
export class ImageQuad {
  private readonly gl: WebGL2RenderingContext;
  private readonly vao: WebGLVertexArrayObject;
  private readonly buffer: WebGLBuffer;

  constructor(gl: WebGL2RenderingContext) {
    this.gl = gl;
    const vao = gl.createVertexArray();
    const buffer = gl.createBuffer();
    if (!vao || !buffer) throw new Error('cannot create the image quad');
    this.vao = vao;
    this.buffer = buffer;
    // (0,0) (1,0) (0,1) (1,1) — the shader maps 0..1 to clip −1..1.
    const corners = new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]);
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, corners, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(ATTRIB_CORNER);
    gl.vertexAttribPointer(ATTRIB_CORNER, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);
  }

  draw(program: Program): void {
    const gl = this.gl;
    program.use();
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.bindVertexArray(null);
  }

  dispose(): void {
    this.gl.deleteVertexArray(this.vao);
    this.gl.deleteBuffer(this.buffer);
  }
}
