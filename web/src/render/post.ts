/**
 * The HDR post chain (`HDR_PIPELINE`): the frame's float target, the bloom
 * pyramid and the resolve pass that turns it into display pixels.
 *
 * With the flag on, a frame is drawn into an `RGBA16F` target (the preview's
 * own here; a final render's tile target is `Renderer.target`), and
 * {@link PostChain.resolve} draws one full-screen triangle from it into the
 * bound framebuffer: the canvas for the preview, an `RGBA8` target for a
 * final render's readback. The resolve applies EV exposure, the bloom, the
 * tone curve, the sRGB OETF and a dither (`shaders/post.ts`).
 *
 * When the device cannot render to half float the renderer compiles the frame
 * with `hdrPipeline` off instead ({@link hdrSupported}): the Enhanced output
 * then tone-maps in the fragment shaders exactly as before the flag existed.
 *
 * ## Bloom (`BLOOM`)
 *
 * {@link PostChain.bloom} builds the bloom pyramid before the resolve
 * (`bloom.ts` describes the filter): the prefiltered base `D_0`, the 13-tap
 * downsamples and the tent upsamples, in `RGBA16F` targets owned here and
 * reused between frames. The preview prefilters its float frame on the GPU; a
 * final render builds the base on the CPU from the whole frame
 * (`BloomBaseBuilder`, so the halo crosses tile borders) and uploads it. The
 * resolve reads the top level on texture unit 1 ({@link ResolveInputs.bloom})
 * under `#if BLOOM`.
 *
 * A final render resolves its float frame one output tile at a time
 * ({@link PostChain.uploadFrameTile}); see `floatFrame.ts`.
 */
import { bloomBaseSize, bloomLevelSizes, bloomUpsampleMix, type BloomImage } from './bloom';
import type { FeatureFlags } from './features';
import type { Program } from './gpu/program';
import { createRenderTarget, type RenderTarget } from './gpu/resources';
import { exposureScale, toneCurveOf, type ToneCurveId } from './shaders/toneMap';

/** The dither amplitude the resolve adds before the 8-bit store, in levels. */
export const RESOLVE_DITHER_LEVELS = 1;

/** The scene settings the resolve reads (port settings; Classic ignores them). */
export interface ResolveSettings {
  /** EV offset on top of the Classic exposure gain (−6..+6). */
  exposure_ev: number;
  /** 0 knee, 1 AgX, 2 ACES (`TONE_CURVE`). */
  tone_curve: number;
}

/** One resolve draw's parameters. */
export interface ResolveInputs {
  /** The `RGBA16F` colour texture holding the frame's linear radiance. */
  source: WebGLTexture;
  /** Linear exposure scale (2^EV). */
  exposure: number;
  /** The tone curve. */
  curve: ToneCurveId;
  /** Dither amplitude in 8-bit levels (0 = none). */
  dither: number;
  /**
   * The drawn region's offset in the whole frame (a tile's x, y, GL
   * orientation), for the dither and the bloom lookup.
   */
  origin: { x: number; y: number };
  /** The bloom to mix in (the program must be compiled with `BLOOM`), or none. */
  bloom?: ResolveBloom | null;
}

/** The bloom input of a resolve draw. */
export interface ResolveBloom {
  /** The pyramid's top level, exposed linear light (texture unit 1). */
  texture: WebGLTexture;
  /** Mix fraction (`bloom[0]`). */
  intensity: number;
  /** A frame pixel `p` samples the bloom at `p · scale` (`bloomSampleScale`). */
  scale: readonly [number, number];
}

/** Where a bloom pyramid's base comes from. */
export type BloomSource =
  | {
      /** The preview: prefilter the float frame on the GPU. */
      kind: 'frame';
      target: RenderTarget;
      /** Box factor (`bloomFactor`, at most `BLOOM_MAX_GPU_FACTOR`). */
      factor: number;
      /** The slot attribute table for the emissive flare, or null for none. */
      attributes: WebGLTexture | null;
    }
  | {
      /** A final render: the CPU-built, already prefiltered base. */
      kind: 'base';
      base: BloomImage;
    };

/** The pyramid's programs (`shaders/post.ts`); the prefilter only for a frame source. */
export interface BloomPrograms {
  prefilter: Program | null;
  downsample: Program;
  upsample: Program;
}

/** One pyramid draw's parameters. */
export interface BloomOptions {
  /** Exposure scale (2^EV): the pyramid holds exposed light. */
  exposure: number;
  /** Soft threshold, exposed linear level. */
  threshold: number;
  /** Halo spread (`bloomUpsampleMix`). */
  radius: number;
  /** Pyramid depth (`bloomMips(qualityTier)`). */
  mips: number;
}

/** A finished pyramid: its top level and the base size it was built at. */
export interface BloomResult {
  texture: WebGLTexture;
  base: { width: number; height: number };
}

/** The exposure scale and curve a scene asks for (defaults for a missing field). */
export function resolveSettingsOf(settings: Partial<ResolveSettings>): {
  exposure: number;
  curve: ToneCurveId;
} {
  const ev = Number.isFinite(settings.exposure_ev) ? Number(settings.exposure_ev) : 0;
  return {
    exposure: exposureScale(Math.min(6, Math.max(-6, ev))),
    curve: toneCurveOf(settings.tone_curve ?? 1),
  };
}

/**
 * Whether a frame with these flags can take the HDR path: the flag is on and
 * the device renders to half float. Otherwise the caller drops the flag.
 */
export function hdrSupported(features: FeatureFlags, halfFloatRenderable: boolean): boolean {
  return features.hdrPipeline && halfFloatRenderable;
}

/** `features` with `hdrPipeline` forced off (the RGBA8 fallback). */
export function withoutHdr(features: FeatureFlags): FeatureFlags {
  return features.hdrPipeline ? { ...features, hdrPipeline: false } : features;
}

/** An `RGBA16F` colour texture with its framebuffer (no depth), linear filtered. */
class FloatTarget {
  readonly texture: WebGLTexture;
  readonly framebuffer: WebGLFramebuffer;

  constructor(
    private readonly gl: WebGL2RenderingContext,
    readonly width: number,
    readonly height: number,
  ) {
    const texture = gl.createTexture();
    const framebuffer = gl.createFramebuffer();
    if (!texture || !framebuffer) throw new Error('cannot create a bloom target');
    this.texture = texture;
    this.framebuffer = framebuffer;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, width, height, 0, gl.RGBA, gl.HALF_FLOAT, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  bind(): void {
    this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, this.framebuffer);
    this.gl.viewport(0, 0, this.width, this.height);
  }

  dispose(): void {
    this.gl.deleteTexture(this.texture);
    this.gl.deleteFramebuffer(this.framebuffer);
  }
}

/** Reuse `targets` when their sizes match `sizes`, else reallocate them all. */
function ensureTargets(
  gl: WebGL2RenderingContext,
  targets: FloatTarget[],
  sizes: readonly { width: number; height: number }[],
): FloatTarget[] {
  const same =
    targets.length === sizes.length &&
    targets.every((t, i) => t.width === sizes[i]!.width && t.height === sizes[i]!.height);
  if (same) return targets;
  for (const target of targets) target.dispose();
  return sizes.map((size) => new FloatTarget(gl, size.width, size.height));
}

/** The preview's float target, the bloom pyramid, the final readback target and the resolve. */
export class PostChain {
  private readonly gl: WebGL2RenderingContext;
  /** An empty VAO: every post triangle comes from `gl_VertexID`. */
  private readonly vao: WebGLVertexArrayObject;
  private preview: RenderTarget | null = null;
  private display: RenderTarget | null = null;
  /** The pyramid's downsample levels `D_k` and upsample levels `U_k` (k < n − 1). */
  private down: FloatTarget[] = [];
  private up: FloatTarget[] = [];
  /** A final render's output tile, uploaded for the resolve (`uploadFrameTile`). */
  private tile: { texture: WebGLTexture; width: number; height: number } | null = null;

  constructor(gl: WebGL2RenderingContext) {
    this.gl = gl;
    const vao = gl.createVertexArray();
    if (!vao) throw new Error('cannot create the resolve vertex array');
    this.vao = vao;
  }

  /**
   * The preview's `RGBA16F` frame target at this size, or null when the
   * device refuses one (the caller then draws the flag-off frame).
   */
  previewTarget(width: number, height: number): RenderTarget | null {
    const current = this.preview;
    if (current && current.width === width && current.height === height) return current;
    current?.dispose();
    this.preview = null;
    const target = createRenderTarget(this.gl, width, height, { halfFloat: true });
    if (target.format !== 'rgba16f') {
      target.dispose();
      return null;
    }
    this.preview = target;
    return target;
  }

  /** The `RGBA8` target a final render's tile is resolved into for readback. */
  displayTarget(width: number, height: number): RenderTarget {
    const current = this.display;
    if (current && current.width === width && current.height === height) return current;
    current?.dispose();
    this.display = createRenderTarget(this.gl, width, height);
    return this.display;
  }

  /**
   * Draw the resolve into the bound framebuffer over the current viewport.
   * Leaves blending, depth and culling off, and texture unit 0 bound to the
   * source.
   */
  resolve(program: Program, inputs: ResolveInputs): void {
    const gl = this.gl;
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.SCISSOR_TEST);
    gl.depthMask(false);
    program.use();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, inputs.source);
    gl.uniform1i(program.uniform('uHdr'), 0);
    gl.uniform4f(program.uniform('uResolve'), inputs.exposure, inputs.curve, inputs.dither, 0);
    gl.uniform2f(program.uniform('uDitherOrigin'), inputs.origin.x, inputs.origin.y);
    if (inputs.bloom) {
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, inputs.bloom.texture);
      gl.uniform1i(program.uniform('uBloom'), 1);
      gl.uniform4f(
        program.uniform('uBloomParams'),
        inputs.bloom.intensity,
        0,
        inputs.bloom.scale[0],
        inputs.bloom.scale[1],
      );
      gl.activeTexture(gl.TEXTURE0);
    }
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);
    gl.depthMask(true);
    gl.enable(gl.DEPTH_TEST);
  }

  /**
   * Build the bloom pyramid and return its top level. Leaves the pyramid's
   * last framebuffer bound: the caller binds its own target next.
   */
  bloom(programs: BloomPrograms, source: BloomSource, options: BloomOptions): BloomResult {
    const gl = this.gl;
    const base =
      source.kind === 'frame'
        ? bloomBaseSize(source.target.width, source.target.height, source.factor)
        : { width: source.base.width, height: source.base.height };
    const sizes = bloomLevelSizes(base.width, base.height, Math.max(1, options.mips));
    this.down = ensureTargets(gl, this.down, sizes);
    this.up = ensureTargets(gl, this.up, sizes.slice(0, -1));
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.SCISSOR_TEST);
    gl.depthMask(false);
    gl.bindVertexArray(this.vao);
    const first = this.down[0]!;
    if (source.kind === 'base') {
      gl.bindTexture(gl.TEXTURE_2D, first.texture);
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        0,
        0,
        base.width,
        base.height,
        gl.RGBA,
        gl.FLOAT,
        source.base.data,
      );
    } else if (programs.prefilter) {
      const program = programs.prefilter;
      first.bind();
      program.use();
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, source.target.color);
      gl.uniform1i(program.uniform('uHdr'), 0);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, source.target.slot);
      gl.uniform1i(program.uniform('uSlots'), 1);
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, source.attributes ?? source.target.slot);
      gl.uniform1i(program.uniform('uAttributes'), 2);
      gl.uniform4i(
        program.uniform('uBox'),
        source.factor,
        source.target.width,
        source.target.height,
        source.attributes ? 1 : 0,
      );
      gl.uniform4f(program.uniform('uPrefilter'), options.exposure, options.threshold, 0, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.activeTexture(gl.TEXTURE0);
    }
    const down = programs.downsample;
    down.use();
    gl.uniform1i(down.uniform('uSource'), 0);
    for (let level = 1; level < this.down.length; level += 1) {
      const from = this.down[level - 1]!;
      const to = this.down[level]!;
      to.bind();
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, from.texture);
      gl.uniform4f(
        down.uniform('uTexel'),
        1 / from.width,
        1 / from.height,
        1 / to.width,
        1 / to.height,
      );
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    let top = this.down[this.down.length - 1]!;
    if (this.up.length > 0) {
      const up = programs.upsample;
      up.use();
      gl.uniform1i(up.uniform('uCoarse'), 0);
      gl.uniform1i(up.uniform('uFine'), 1);
      gl.uniform1f(up.uniform('uMix'), bloomUpsampleMix(options.radius));
      for (let level = this.up.length - 1; level >= 0; level -= 1) {
        const to = this.up[level]!;
        to.bind();
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, top.texture);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, this.down[level]!.texture);
        gl.uniform4f(
          up.uniform('uTexel'),
          1 / top.width,
          1 / top.height,
          1 / to.width,
          1 / to.height,
        );
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        top = to;
      }
      gl.activeTexture(gl.TEXTURE0);
    }
    gl.bindVertexArray(null);
    gl.depthMask(true);
    gl.enable(gl.DEPTH_TEST);
    return { texture: top.texture, base };
  }

  /**
   * Upload one output tile of a final render's float frame (`RGBA16F`, GL
   * orientation, half bits) and return its texture for the resolve's `source`.
   */
  uploadFrameTile(width: number, height: number, halves: Uint16Array): WebGLTexture {
    const gl = this.gl;
    let tile = this.tile;
    if (!tile || tile.width !== width || tile.height !== height) {
      if (tile) gl.deleteTexture(tile.texture);
      const texture = gl.createTexture();
      if (!texture) throw new Error('cannot create the resolve tile texture');
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, width, height, 0, gl.RGBA, gl.HALF_FLOAT, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      tile = { texture, width, height };
      this.tile = tile;
    }
    gl.bindTexture(gl.TEXTURE_2D, tile.texture);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl.RGBA, gl.HALF_FLOAT, halves);
    return tile.texture;
  }

  /** The GPU bytes the pyramid and the resolve tile hold (the memory estimate). */
  get byteLength(): number {
    let bytes = 0;
    for (const target of [...this.down, ...this.up]) bytes += target.width * target.height * 8;
    if (this.tile) bytes += this.tile.width * this.tile.height * 8;
    return bytes;
  }

  /** Release the resolve tile (after a final render); the pyramid stays for the preview. */
  releaseFrameTile(): void {
    if (this.tile) this.gl.deleteTexture(this.tile.texture);
    this.tile = null;
  }

  dispose(): void {
    for (const target of [...this.down, ...this.up]) target.dispose();
    this.down = [];
    this.up = [];
    this.releaseFrameTile();
    this.preview?.dispose();
    this.display?.dispose();
    this.preview = null;
    this.display = null;
    this.gl.deleteVertexArray(this.vao);
  }
}
