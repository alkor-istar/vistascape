/**
 * Thin wrappers over the GL objects the renderer allocates: vertex
 * buffers, index buffers, vertex-array objects and textures.
 *
 * They exist so a lost context is handled in one place: every wrapper knows
 * how to `dispose()` and the owning renderer rebuilds them wholesale after
 * `webglcontextrestored`.
 */
import { floatsToHalves } from '../half';

/** A vertex buffer holding interleaved or single-attribute data. */
export class VertexBuffer {
  readonly buffer: WebGLBuffer;
  private readonly gl: WebGL2RenderingContext;

  constructor(gl: WebGL2RenderingContext, data: ArrayBufferView, usage: number = gl.STATIC_DRAW) {
    this.gl = gl;
    const buffer = gl.createBuffer();
    if (!buffer) throw new Error('cannot create a vertex buffer');
    this.buffer = buffer;
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, data, usage);
  }

  dispose(): void {
    this.gl.deleteBuffer(this.buffer);
  }
}

/** An element (index) buffer. */
export class IndexBuffer {
  readonly buffer: WebGLBuffer;
  readonly count: number;
  readonly type: number;
  private readonly gl: WebGL2RenderingContext;

  constructor(gl: WebGL2RenderingContext, indices: Uint16Array | Uint32Array) {
    this.gl = gl;
    const buffer = gl.createBuffer();
    if (!buffer) throw new Error('cannot create an index buffer');
    this.buffer = buffer;
    this.count = indices.length;
    this.type = indices instanceof Uint32Array ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT;
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
  }

  dispose(): void {
    this.gl.deleteBuffer(this.buffer);
  }
}

/** A vertex-array object with one or two float attributes. */
export class VertexArray {
  readonly vao: WebGLVertexArrayObject;
  private readonly gl: WebGL2RenderingContext;

  constructor(gl: WebGL2RenderingContext) {
    this.gl = gl;
    const vao = gl.createVertexArray();
    if (!vao) throw new Error('cannot create a vertex array object');
    this.vao = vao;
  }

  /** Attach a float attribute from `buffer` (2 or 3 components). */
  attribute(
    location: number,
    buffer: VertexBuffer,
    size: 1 | 2 | 3 | 4,
    stride = 0,
    offset = 0,
  ): void {
    const gl = this.gl;
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer.buffer);
    gl.enableVertexAttribArray(location);
    gl.vertexAttribPointer(location, size, gl.FLOAT, false, stride, offset);
    gl.bindVertexArray(null);
  }

  bind(): void {
    this.gl.bindVertexArray(this.vao);
  }

  dispose(): void {
    this.gl.deleteVertexArray(this.vao);
  }
}

/** A 2D texture with the sampler state the renderer wants. */
export class Texture2D {
  readonly texture: WebGLTexture;
  width = 0;
  height = 0;
  private readonly gl: WebGL2RenderingContext;

  constructor(gl: WebGL2RenderingContext) {
    this.gl = gl;
    const texture = gl.createTexture();
    if (!texture) throw new Error('cannot create a texture');
    this.texture = texture;
  }

  /**
   * Upload RGBA8 rows (top-down), reallocating when the size changed. The
   * overlay images want `NEAREST`: the renderer copies their pixels 1:1.
   * `wrap` defaults to clamp; the sun/moon discs pass `REPEAT` (their texel
   * fetch wraps, ).
   */
  upload(width: number, height: number, pixels: Uint8Array, filter?: number, wrap?: number): void {
    const gl = this.gl;
    if (width !== this.width || height !== this.height) {
      this.allocate(width, height, filter, wrap);
    }
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
  }

  /** Allocate (or reallocate) an RGBA8 texture and set the sampler state. */
  allocate(
    width: number,
    height: number,
    filter: number = this.gl.LINEAR,
    wrap: number = this.gl.CLAMP_TO_EDGE,
  ): void {
    const gl = this.gl;
    this.width = width;
    this.height = height;
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);
  }

  dispose(): void {
    this.gl.deleteTexture(this.texture);
  }
}

/**
 * A readback that has been queued on the GPU but not necessarily finished
 * (`RenderTarget.beginReadPixels`).
 *
 * The point is cancel latency: a plain `readPixels` into client memory blocks
 * the calling thread until the whole tile has been rasterized and copied back,
 * which is 1–2 s on SwiftShader for a large tile, so Esc/Cancel cannot land.
 * Reading into a pixel-pack buffer (PBO) and fencing the copy lets the caller
 * poll `poll()` from the event loop instead: it returns `null` until the fence
 * signals, so the main thread keeps servicing input, and only the small
 * `getBufferSubData` of a finished copy happens once the fence is done.
 */
export interface PixelRead<T = Uint8Array> {
  /**
   * The rows (bottom-up; RGBA8, or RGBA half bits for `beginReadHalfRows`)
   * once the GPU copy has completed, or `null` while it is still pending.
   * Copies the pixels out of the PBO the first time it returns them.
   */
  poll(): T | null;
  /** True once `poll` has returned pixels. */
  readonly done: boolean;
  /**
   * Release the pixel-pack buffer and its fence without reading. Idempotent;
   * used when a render is cancelled or a read is abandoned.
   */
  dispose(): void;
}

/** The colour format of a render target. */
export type RenderTargetFormat = 'rgba8' | 'rgba16f';

export interface RenderTargetOptions {
  /**
   * Allocate an `RGBA16F` colour attachment instead of `RGBA8` (the final
   * render's higher-precision path). The caller must have checked
   * `halfFloatRenderable`; an incomplete framebuffer throws.
   */
  halfFloat?: boolean;
}

/**
 * A colour render target plus its depth buffer, used for the final render.
 *
 * The framebuffer has a **second colour attachment** (`slot`,
 * `COLOR_ATTACHMENT1`, RGBA8) that every final-path fragment shader writes the
 * fragment's dominant material slot to (`1/255·slot` in R). It is VistaScape's
 * equivalent of the renderer 24-bit framebuffer's index byte, and what the
 * per-slot flare pass (`render/flare.ts`, ) reads after the draw. The
 * preview draws to the canvas, whose single draw buffer simply discards the
 * second output.
 */
export class RenderTarget {
  readonly framebuffer: WebGLFramebuffer;
  readonly color: WebGLTexture;
  /** The material-slot attachment (R = slot, 0..255). */
  readonly slot: WebGLTexture;
  readonly depth: WebGLRenderbuffer;
  readonly format: RenderTargetFormat;
  width: number;
  height: number;
  private readonly gl: WebGL2RenderingContext;
  /** `readsHalfFloat`'s cached answer (null until the first read). */
  private halfRead: boolean | null = null;

  constructor(
    gl: WebGL2RenderingContext,
    width: number,
    height: number,
    options: RenderTargetOptions = {},
  ) {
    this.gl = gl;
    this.width = Math.max(1, Math.round(width));
    this.height = Math.max(1, Math.round(height));
    this.format = options.halfFloat ? 'rgba16f' : 'rgba8';
    const framebuffer = gl.createFramebuffer();
    const color = gl.createTexture();
    const slot = gl.createTexture();
    const depth = gl.createRenderbuffer();
    if (!framebuffer || !color || !slot || !depth) throw new Error('cannot create a render target');
    this.framebuffer = framebuffer;
    this.color = color;
    this.slot = slot;
    this.depth = depth;

    const half = this.format === 'rgba16f';
    gl.bindTexture(gl.TEXTURE_2D, color);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      half ? gl.RGBA16F : gl.RGBA8,
      this.width,
      this.height,
      0,
      gl.RGBA,
      half ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE,
      null,
    );
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    // The slot attachment is plain RGBA8 even when the colour one is 16F: the
    // index is an 8-bit integer and must round-trip exactly.
    gl.bindTexture(gl.TEXTURE_2D, slot);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA8,
      this.width,
      this.height,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      null,
    );
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    gl.bindRenderbuffer(gl.RENDERBUFFER, depth);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, this.width, this.height);

    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, color, 0);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, slot, 0);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depth);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (status !== gl.FRAMEBUFFER_COMPLETE) {
      // Leave nothing behind: the caller retries with RGBA8.
      gl.deleteFramebuffer(framebuffer);
      gl.deleteTexture(color);
      gl.deleteTexture(slot);
      gl.deleteRenderbuffer(depth);
      throw new Error(`incomplete framebuffer (0x${status.toString(16)})`);
    }
  }

  bind(): void {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.framebuffer);
    gl.viewport(0, 0, this.width, this.height);
  }

  /** Read the colour attachment as RGBA8, bottom-up (GL order). */
  readPixels(): Uint8Array {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.framebuffer);
    let out: Uint8Array;
    if (this.format === 'rgba16f') {
      // WebGL2 only guarantees RGBA/FLOAT for a float colour buffer; the
      // RGBA/HALF_FLOAT pair is the implementation's optional second
      // combination, read only when the bound framebuffer reports it. Every
      // half value is exact in a float32, so both decode to the same bytes.
      if (this.readsHalfFloat()) {
        const half = new Uint16Array(this.width * this.height * 4);
        gl.readPixels(0, 0, this.width, this.height, gl.RGBA, gl.HALF_FLOAT, half);
        out = halfFloatToRgba8(half);
      } else {
        const floats = new Float32Array(this.width * this.height * 4);
        gl.readPixels(0, 0, this.width, this.height, gl.RGBA, gl.FLOAT, floats);
        out = floatToRgba8(floats);
      }
    } else {
      out = new Uint8Array(this.width * this.height * 4);
      gl.readPixels(0, 0, this.width, this.height, gl.RGBA, gl.UNSIGNED_BYTE, out);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return out;
  }

  /**
   * Read an `RGBA16F` colour attachment as half bits (`Uint16Array`, RGBA,
   * bottom-up), without the 8-bit conversion: the float final path
   * (`floatFrame.ts`). A device that only reads `FLOAT` gets its values
   * converted to halves, which is exact for a half target. Throws on an
   * `RGBA8` target.
   */
  readHalfRows(): Uint16Array {
    if (this.format !== 'rgba16f') throw new Error('readHalfRows needs an RGBA16F target');
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.framebuffer);
    let out: Uint16Array;
    if (this.readsHalfFloat()) {
      out = new Uint16Array(this.width * this.height * 4);
      gl.readPixels(0, 0, this.width, this.height, gl.RGBA, gl.HALF_FLOAT, out);
    } else {
      const floats = new Float32Array(this.width * this.height * 4);
      gl.readPixels(0, 0, this.width, this.height, gl.RGBA, gl.FLOAT, floats);
      out = floatsToHalves(floats);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return out;
  }

  /** `readHalfRows` queued into a pixel-pack buffer (see `beginReadPixels`). */
  beginReadHalfRows(): PixelRead<Uint16Array> {
    if (this.format !== 'rgba16f') throw new Error('beginReadHalfRows needs an RGBA16F target');
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.framebuffer);
    const components = this.width * this.height * 4;
    const halfRead = this.readsHalfFloat();
    const queued = this.queueRead(
      halfRead ? gl.HALF_FLOAT : gl.FLOAT,
      components * (halfRead ? 2 : 4),
    );
    if (!queued) return new ImmediatePixelRead(() => this.readHalfRows());
    return new PboPixelRead(gl, queued.buffer, queued.sync, () => {
      if (halfRead) {
        const half = new Uint16Array(components);
        gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, half);
        return half;
      }
      const floats = new Float32Array(components);
      gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, floats);
      return floatsToHalves(floats);
    });
  }

  /**
   * Queue a read of the bound framebuffer's colour attachment into a new
   * pixel-pack buffer and fence it; null (and nothing left behind) when the
   * device rejects the PBO path. Unbinds the framebuffer.
   */
  private queueRead(
    type: number,
    byteLength: number,
  ): { buffer: WebGLBuffer; sync: WebGLSync } | null {
    const gl = this.gl;
    // `getError` reads a queue: a stale error from an earlier upload must not
    // be blamed on this read (the same reason `DetailMeshBuffer.upload`
    // drains it first).
    drainGlErrors(gl);
    const buffer = gl.createBuffer();
    let sync: WebGLSync | null = null;
    if (buffer) {
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer);
      gl.bufferData(gl.PIXEL_PACK_BUFFER, byteLength, gl.STREAM_READ);
      gl.readPixels(0, 0, this.width, this.height, gl.RGBA, type, 0);
      const failed = gl.getError() !== gl.NO_ERROR;
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      if (!failed) sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      // Start the copy now: without a flush the fence may not signal until
      // the next draw, which could be long after a cancel.
      if (sync) gl.flush();
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (!buffer || !sync) {
      if (buffer) gl.deleteBuffer(buffer);
      if (sync) gl.deleteSync(sync);
      return null;
    }
    return { buffer, sync };
  }

  /**
   * Queue the colour attachment's read into a pixel-pack buffer and return a
   * pollable handle (see `PixelRead`). Falls back to an immediate synchronous
   * `readPixels` when the device rejects the PBO path (an
   * `INVALID_OPERATION` from `readPixels` with `PIXEL_PACK_BUFFER` bound, or no
   * fence), so a renderer that cannot support it still produces the same
   * pixels.
   *
   * The read type matches `readPixels`: `RGBA/UNSIGNED_BYTE` for an RGBA8
   * target, and the implementation's half-float or float combination for
   * RGBA16F. `readPixels` issues the copy before this returns, so the caller
   * may bind another framebuffer immediately.
   */
  beginReadPixels(): PixelRead {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.framebuffer);
    const components = this.width * this.height * 4;
    const half = this.format === 'rgba16f';
    const halfRead = half && this.readsHalfFloat();
    const type = half ? (halfRead ? gl.HALF_FLOAT : gl.FLOAT) : gl.UNSIGNED_BYTE;
    const byteLength = components * (half ? (halfRead ? 2 : 4) : 1);
    const queued = this.queueRead(type, byteLength);
    if (!queued) return new ImmediatePixelRead(() => this.readPixels());
    return new PboPixelRead(gl, queued.buffer, queued.sync, () => {
      if (half) {
        if (halfRead) {
          const halves = new Uint16Array(components);
          gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, halves);
          return halfFloatToRgba8(halves);
        }
        const floats = new Float32Array(components);
        gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, floats);
        return floatToRgba8(floats);
      }
      const pixels = new Uint8Array(components);
      gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, pixels);
      return pixels;
    });
  }

  /**
   * Whether the implementation's extra read combination for this (bound)
   * framebuffer is RGBA/HALF_FLOAT (`IMPLEMENTATION_COLOR_READ_FORMAT/TYPE`).
   * Queried once per target; the answer depends only on the attachment format.
   */
  private readsHalfFloat(): boolean {
    if (this.halfRead === null) {
      const gl = this.gl;
      const format = gl.getParameter(gl.IMPLEMENTATION_COLOR_READ_FORMAT) as number | null;
      const type = gl.getParameter(gl.IMPLEMENTATION_COLOR_READ_TYPE) as number | null;
      this.halfRead = format === gl.RGBA && type === gl.HALF_FLOAT;
    }
    return this.halfRead;
  }

  /**
   * Read the material-slot attachment as one byte per pixel (`width·height`,
   * bottom-up like `readPixels`). The R channel carries the slot; the other
   * channels are unused. `readBuffer` is restored to the colour attachment.
   *
   * Only valid on a target with the slot attachment (every `RenderTarget` has
   * one); the tiled path calls it once per tile after the colour read.
   */
  readSlotPixels(): Uint8Array {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.framebuffer);
    gl.readBuffer(gl.COLOR_ATTACHMENT1);
    const rgba = new Uint8Array(this.width * this.height * 4);
    gl.readPixels(0, 0, this.width, this.height, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
    gl.readBuffer(gl.COLOR_ATTACHMENT0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    const out = new Uint8Array(this.width * this.height);
    for (let index = 0; index < out.length; index += 1) out[index] = rgba[index * 4]!;
    return out;
  }

  dispose(): void {
    const gl = this.gl;
    gl.deleteFramebuffer(this.framebuffer);
    gl.deleteTexture(this.color);
    gl.deleteTexture(this.slot);
    gl.deleteRenderbuffer(this.depth);
  }
}

/**
 * Empty the GL error queue so a `getError` can attribute a failure to the call
 * just made. Bounded because a lost context may keep reporting
 * `CONTEXT_LOST_WEBGL` instead of `NO_ERROR`.
 */
function drainGlErrors(gl: WebGL2RenderingContext): void {
  for (let drained = 0; drained < 16; drained += 1) {
    if (gl.getError() === gl.NO_ERROR) return;
  }
}

/** A `PixelRead` that has already completed (the synchronous fallback). */
class ImmediatePixelRead<T> implements PixelRead<T> {
  private pixels: T | null = null;

  constructor(private readonly read: () => T) {}

  get done(): boolean {
    return this.pixels !== null;
  }

  poll(): T | null {
    if (!this.pixels) this.pixels = this.read();
    return this.pixels;
  }

  dispose(): void {}
}

/**
 * A `PixelRead` backed by a pixel-pack buffer and a fence: `poll` asks the
 * driver (non-blocking) whether the queued copy has finished and only then
 * copies the buffer to client memory, so the caller can stay on the event loop
 * while the tile rasterizes.
 */
class PboPixelRead<T> implements PixelRead<T> {
  private pixels: T | null = null;
  private released = false;

  /** `copy` moves the finished bytes out of the bound pixel-pack buffer. */
  constructor(
    private readonly gl: WebGL2RenderingContext,
    private readonly buffer: WebGLBuffer,
    private readonly sync: WebGLSync,
    private readonly copy: () => T,
  ) {}

  get done(): boolean {
    return this.pixels !== null;
  }

  poll(): T | null {
    if (this.pixels) return this.pixels;
    const gl = this.gl;
    // Ask for the sync's status rather than calling `clientWaitSync`: a
    // timeout-0 client wait may be turned into a blocking wait by the
    // implementation, which is exactly the stall this path exists to avoid.
    const status = gl.getSyncParameter(this.sync, gl.SYNC_STATUS);
    if (status !== gl.SIGNALED) return null;
    // SIGNALED: the copy is done, so the buffer read below only moves bytes.
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this.buffer);
    const pixels = this.copy();
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    this.release();
    this.pixels = pixels;
    return pixels;
  }

  dispose(): void {
    this.release();
  }

  private release(): void {
    if (this.released) return;
    this.released = true;
    this.gl.deleteSync(this.sync);
    this.gl.deleteBuffer(this.buffer);
  }
}

/**
 * True when an `RGBA16F` colour attachment can be rendered to: WebGL2 needs
 * `EXT_color_buffer_half_float` (or the wider `EXT_color_buffer_float`) for
 * that, and the framebuffer must still come back complete.
 */
export function halfFloatRenderable(gl: WebGL2RenderingContext): boolean {
  return Boolean(
    gl.getExtension('EXT_color_buffer_half_float') ?? gl.getExtension('EXT_color_buffer_float'),
  );
}

/**
 * A render target in the best colour format the device can render to:
 * `RGBA16F` when asked for and available, `RGBA8` otherwise (or when the
 * half-float framebuffer turns out incomplete).
 */
export function createRenderTarget(
  gl: WebGL2RenderingContext,
  width: number,
  height: number,
  options: RenderTargetOptions = {},
): RenderTarget {
  if (options.halfFloat && halfFloatRenderable(gl)) {
    try {
      return new RenderTarget(gl, width, height, { halfFloat: true });
    } catch {
      // Fall through to RGBA8: the extension is advertised but the format is
      // not colour-renderable on this driver.
    }
  }
  return new RenderTarget(gl, width, height);
}

/** Decode one IEEE 754 half-precision float (16 bits) to a number. */
export function halfToFloat(bits: number): number {
  const sign = bits & 0x8000 ? -1 : 1;
  const exponent = (bits >> 10) & 0x1f;
  const fraction = bits & 0x3ff;
  if (exponent === 0) return sign * fraction * 2 ** -24;
  if (exponent === 0x1f) return fraction === 0 ? sign * Number.POSITIVE_INFINITY : Number.NaN;
  return sign * (1 + fraction / 1024) * 2 ** (exponent - 15);
}

/** One float channel → its 8-bit level (the shared half/float read rule). */
function floatToByte(value: number): number {
  // A NaN (or anything outside 0..1) clamps like the fixed-function blend
  // would have: the target is only a higher-precision copy of an 8-bit image.
  return Number.isNaN(value) ? 0 : Math.round(Math.min(1, Math.max(0, value)) * 255);
}

/** `readPixels(HALF_FLOAT)` output → the RGBA8 rows the PNG path wants. */
export function halfFloatToRgba8(half: ArrayLike<number>): Uint8Array {
  const out = new Uint8Array(half.length);
  for (let index = 0; index < half.length; index += 1) {
    out[index] = floatToByte(halfToFloat(half[index]!));
  }
  return out;
}

/**
 * `readPixels(FLOAT)` output → RGBA8, by the same rule as `halfFloatToRgba8`
 * (a half value read as a float32 is exact, so both give identical bytes).
 */
export function floatToRgba8(floats: ArrayLike<number>): Uint8Array {
  const out = new Uint8Array(floats.length);
  for (let index = 0; index < floats.length; index += 1) {
    out[index] = floatToByte(floats[index]!);
  }
  return out;
}
