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
 * Where one framebuffer pixel of an overlay pass samples the image.
 *
 * `fragmentX`/`fragmentY` are `gl_FragCoord.xy` — bottom-up, relative to the
 * framebuffer (the tile, for a tiled render), i.e. pixel **centres**
 * (`x + 0.5`); `origin` is the tile's origin in full-frame drawing pixels,
 * also bottom-up (0, 0 for a single pass), and `scale` is the supersampling
 * factor the background shader divides the drawing pixel by (its
 * `uImageScale`). A drawing pixel belongs to the output pixel
 * `floor(drawingPixel / scale)`, whose centre is `outputPixel + 0.5` — the
 * image is indexed by **texel centres**, so output pixel x samples image texel
 * x (the renderer copies pixels 1:1). Sampling a texel *edge* instead let the
 * driver's NEAREST rounding pick the texel up-left of the renderer's copy
 * (R14: that read the whole top sky band one texel off, mean 3.5 levels).
 * `inside` is false where the image does not cover the frame, which the shader
 * discards: texel `width − 1` is inside, texel `width` is not.
 */
export function imageUv(
  fragmentX: number,
  fragmentY: number,
  frame: FrameSize,
  image: FrameSize,
  origin: { x: number; y: number } = { x: 0, y: 0 },
  scale = 1,
): { u: number; v: number; inside: boolean } {
  // `frame` is the *output* frame; the tile origin is in drawing pixels.
  const outputX = Math.floor((fragmentX + origin.x) / scale);
  const outputY = Math.floor((fragmentY + origin.y) / scale);
  const topDown = frame.height - 1 - outputY;
  const u = (outputX + 0.5) / image.width;
  const v = (topDown + 0.5) / image.height;
  return { u, v, inside: u >= 0 && v >= 0 && u < 1 && v < 1 };
}

/**
 * The frame size and tile origin an overlay pass uses for one render.
 *
 * `width`/`height` are the drawing size (the supersampled frame; the output
 * size for a preview). `scale` is the supersampling factor: the background is
 * painted at output resolution before the sweep and replicated into the
 * supersampled buffer, so at 2× each image texel fills a 2×2
 * block of drawing pixels. `frame` is therefore the **output** frame (in
 * output pixels) and `origin` stays in drawing pixels, which `imageUv` divides
 * by when it takes `scale`.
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
 * 2× buffer: the image covers its own native pixels from the top-left and
 * nothing is dithered. This mirrors the overlay shader (`imageUv`) at
 * scale 1.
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
): Uint8Array {
  const out = new Uint8Array(rgba);
  const columns = Math.min(width, image.width);
  const rows = Math.min(height, image.height);
  const useAlpha = hasAlphaTransparency(image.pixels);
  for (let y = 0; y < rows; y += 1) {
    for (let x = 0; x < columns; x += 1) {
      const source = (y * image.width + x) * 4;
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
