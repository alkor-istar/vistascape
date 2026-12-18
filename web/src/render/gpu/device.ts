/**
 * The WebGL2 device: context creation, capability check and context-loss
 * recovery.
 *
 * Everything the renderer allocates hangs off a `GpuDevice`; when the context
 * is lost the device reports `lost` and every draw becomes a no-op until the
 * browser restores it, at which point `onRestored` fires and the owner
 * re-uploads its resources. That is the whole recovery contract — no
 * per-resource bookkeeping, because a lost context invalidates every GL object
 * at once.
 */

import { deviceTier } from './tier';
import {
  readDeviceTierInputs,
  recordContextLoss,
  setActiveTier,
  subscribeTierInputs,
} from './tierRuntime';

/** What the renderer needs from the context, checked once at creation. */
export interface GpuCapabilities {
  /** `MAX_TEXTURE_SIZE` — the height-texture tile limit. */
  maxTextureSize: number;
  /** `MAX_ARRAY_TEXTURE_LAYERS` — how many 1024² height tiles fit. */
  maxArrayTextureLayers: number;
  /** `MAX_RENDERBUFFER_SIZE` — the largest final-render image. */
  maxRenderbufferSize: number;
  /** `MAX_SAMPLES` (0 when multisampling is unavailable). */
  maxSamples: number;
  /** `MAX_TEXTURE_IMAGE_UNITS` — the fragment sampler budget (≥ 16 in WebGL2). */
  maxTextureImageUnits: number;
  /** `OES_texture_float_linear`: 32-bit float textures can be filtered. */
  floatLinear: boolean;
  /** `EXT_color_buffer_float`: `RGBA16F` / `RGBA32F` targets are renderable. */
  colorBufferFloat: boolean;
  /**
   * `RGBA16F` targets are renderable: `EXT_color_buffer_float`, or
   * `EXT_color_buffer_half_float` on its own.
   */
  halfFloatRenderable: boolean;
  /** `WEBGL_debug_renderer_info`'s unmasked renderer, when available. */
  renderer: string;
}

/**
 * How much GPU work the Enhanced features may spend, derived once from the
 * capabilities ({@link qualityTierOf}). The tier caps quality only: it is
 * never stored in, and never changes, the scene document, so the same scene
 * renders on every device (Classic output ignores it entirely).
 */
export type QualityTier = 'low' | 'mid' | 'high';

/** Every tier, lowest first. */
export const QUALITY_TIERS: readonly QualityTier[] = ['low', 'mid', 'high'];

/** The capabilities {@link qualityTierOf} reads. */
export type QualityTierInputs = Pick<
  GpuCapabilities,
  | 'maxTextureSize'
  | 'maxTextureImageUnits'
  | 'halfFloatRenderable'
  | 'colorBufferFloat'
  | 'floatLinear'
>;

/**
 * The quality tier for a set of capabilities:
 *
 * - **high**: `MAX_TEXTURE_SIZE` ≥ 8192, at least 16 fragment texture units,
 *   renderable 32-bit float targets (`EXT_color_buffer_float`) and filterable
 *   float textures (`OES_texture_float_linear`);
 * - **mid**: `MAX_TEXTURE_SIZE` ≥ 4096, at least 16 units and renderable
 *   half-float targets;
 * - **low**: anything else (RGBA8-only targets, small textures).
 *
 * A pure function of the capability numbers, so it is tested without a GPU.
 */
export function qualityTierOf(capabilities: QualityTierInputs): QualityTier {
  const units = capabilities.maxTextureImageUnits >= 16;
  if (
    units &&
    capabilities.maxTextureSize >= 8192 &&
    capabilities.colorBufferFloat &&
    capabilities.floatLinear
  ) {
    return 'high';
  }
  if (units && capabilities.maxTextureSize >= 4096 && capabilities.halfFloatRenderable) {
    return 'mid';
  }
  return 'low';
}

/** One value per quality tier (a feature's per-tier setting). */
export type PerTier<T> = Readonly<Record<QualityTier, T>>;

/**
 * Pick a feature's value for `tier`, e.g.
 * `tierValue(device.qualityTier, { low: 2, mid: 3, high: 4 })` for a cascade
 * count. Every tier must be listed, so adding a feature means deciding all
 * three values up front.
 */
export function tierValue<T>(tier: QualityTier, values: PerTier<T>): T {
  return values[tier];
}

/** What a context loss tells its owner (session bookkeeping, see `lossTracker.ts`). */
export interface ContextLossInfo {
  /** Losses this session, this one included. */
  count: number;
  /** True when this loss stepped the quality tier down. */
  steppedDown: boolean;
}

export interface GpuDeviceOptions {
  /** Called when the context is lost (the owner should stop drawing). */
  onLost?: (info: ContextLossInfo) => void;
  /** Called after the context is restored (the owner must re-upload). */
  onRestored?: () => void;
  /**
   * Called when the quality tier changed while the context lives (the Settings
   * override, the warm-up measurement). A restore re-reads the tier itself.
   */
  onTierChanged?: (tier: QualityTier, previous: QualityTier) => void;
}

/**
 * A WebGL2 context plus its lifecycle. `create` returns null when WebGL2 is
 * unavailable (the caller shows a message instead of throwing).
 */
export class GpuDevice {
  readonly gl: WebGL2RenderingContext;
  readonly canvas: HTMLCanvasElement;
  /** Re-read after a restore (a lost context reports nulls for every limit). */
  capabilities: GpuCapabilities;
  /**
   * The quality tier in force: the capability tier ({@link qualityTierOf})
   * refined by the device ({@link deviceTier}). Re-derived on restore and when
   * the Settings override, the warm-up or the session step-down change.
   */
  qualityTier: QualityTier;
  lost = false;

  private readonly options: GpuDeviceOptions;
  private readonly handleLost: (event: Event) => void;
  private readonly handleRestored: () => void;
  private readonly unsubscribeTier: () => void;

  private constructor(
    canvas: HTMLCanvasElement,
    gl: WebGL2RenderingContext,
    options: GpuDeviceOptions,
  ) {
    this.canvas = canvas;
    this.gl = gl;
    this.options = options;
    this.capabilities = readCapabilities(gl);
    this.qualityTier = this.deriveTier();
    this.unsubscribeTier = subscribeTierInputs(() => this.refreshTier());

    // `preventDefault` is what makes the browser fire `webglcontextrestored`.
    this.handleLost = (event) => {
      event.preventDefault();
      this.lost = true;
      const { count, steppedDown } = recordContextLoss(Date.now());
      this.options.onLost?.({ count, steppedDown });
    };
    this.lost = gl.isContextLost();
    this.handleRestored = () => {
      this.lost = false;
      this.capabilities = readCapabilities(gl);
      this.qualityTier = this.deriveTier();
      this.options.onRestored?.();
    };
    canvas.addEventListener('webglcontextlost', this.handleLost);
    canvas.addEventListener('webglcontextrestored', this.handleRestored);
  }

  static create(canvas: HTMLCanvasElement, options: GpuDeviceOptions = {}): GpuDevice | null {
    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: true,
      stencil: false,
      // The preview is re-rendered on demand; keeping the buffer around would
      // only cost memory (and `preserveDrawingBuffer` is slow on some drivers).
      preserveDrawingBuffer: false,
      powerPreference: 'high-performance',
      desynchronized: false,
    });
    if (!gl) return null;
    return new GpuDevice(canvas, gl, options);
  }

  private deriveTier(): QualityTier {
    const tier = deviceTier(
      qualityTierOf(this.capabilities),
      readDeviceTierInputs(this.capabilities.renderer),
    );
    setActiveTier(tier);
    return tier;
  }

  /**
   * Re-derive the tier from the current inputs; tells the owner when it
   * changed. A lost context has no capabilities to read, so the restore does it.
   */
  refreshTier(): void {
    if (this.lost) return;
    const previous = this.qualityTier;
    const next = this.deriveTier();
    if (next === previous) return;
    this.qualityTier = next;
    this.options.onTierChanged?.(next, previous);
  }

  /** Resize the drawing buffer (no-op when unchanged). */
  resize(width: number, height: number): boolean {
    const w = Math.max(1, Math.round(width));
    const h = Math.max(1, Math.round(height));
    if (this.canvas.width === w && this.canvas.height === h) return false;
    this.canvas.width = w;
    this.canvas.height = h;
    return true;
  }

  dispose(): void {
    this.unsubscribeTier();
    this.canvas.removeEventListener('webglcontextlost', this.handleLost);
    this.canvas.removeEventListener('webglcontextrestored', this.handleRestored);
    // Deliberately *not* calling `WEBGL_lose_context.loseContext()`: React's
    // StrictMode mounts effects twice, and a forced loss would leave the
    // second renderer on the same canvas with a dead context (every shader
    // then fails with an empty info log). The browser reclaims the context
    // when the canvas is collected.
  }
}

function readCapabilities(gl: WebGL2RenderingContext): GpuCapabilities {
  const debug = gl.getExtension('WEBGL_debug_renderer_info');
  // Querying enables the extension; nothing renders to a float target unless a
  // feature asks for one, so enabling it changes no existing output.
  const colorBufferFloat = Boolean(gl.getExtension('EXT_color_buffer_float'));
  return {
    maxTextureSize: gl.getParameter(gl.MAX_TEXTURE_SIZE) as number,
    maxArrayTextureLayers: gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS) as number,
    maxRenderbufferSize: gl.getParameter(gl.MAX_RENDERBUFFER_SIZE) as number,
    maxSamples: (gl.getParameter(gl.MAX_SAMPLES) as number) ?? 0,
    maxTextureImageUnits: gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS) as number,
    floatLinear: Boolean(gl.getExtension('OES_texture_float_linear')),
    colorBufferFloat,
    halfFloatRenderable:
      colorBufferFloat || Boolean(gl.getExtension('EXT_color_buffer_half_float')),
    renderer: debug
      ? String(gl.getParameter(debug.UNMASKED_RENDERER_WEBGL))
      : String(gl.getParameter(gl.RENDERER)),
  };
}
