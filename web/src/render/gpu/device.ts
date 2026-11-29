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
  /** `OES_texture_float_linear` / `EXT_color_buffer_float`. */
  floatLinear: boolean;
  /** `WEBGL_debug_renderer_info`'s unmasked renderer, when available. */
  renderer: string;
}

export interface GpuDeviceOptions {
  /** Called when the context is lost (the owner should stop drawing). */
  onLost?: () => void;
  /** Called after the context is restored (the owner must re-upload). */
  onRestored?: () => void;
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
  lost = false;

  private readonly options: GpuDeviceOptions;
  private readonly handleLost: (event: Event) => void;
  private readonly handleRestored: () => void;

  private constructor(
    canvas: HTMLCanvasElement,
    gl: WebGL2RenderingContext,
    options: GpuDeviceOptions,
  ) {
    this.canvas = canvas;
    this.gl = gl;
    this.options = options;
    this.capabilities = readCapabilities(gl);

    // `preventDefault` is what makes the browser fire `webglcontextrestored`.
    this.handleLost = (event) => {
      event.preventDefault();
      this.lost = true;
      this.options.onLost?.();
    };
    this.lost = gl.isContextLost();
    this.handleRestored = () => {
      this.lost = false;
      this.capabilities = readCapabilities(gl);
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
  return {
    maxTextureSize: gl.getParameter(gl.MAX_TEXTURE_SIZE) as number,
    maxArrayTextureLayers: gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS) as number,
    maxRenderbufferSize: gl.getParameter(gl.MAX_RENDERBUFFER_SIZE) as number,
    maxSamples: (gl.getParameter(gl.MAX_SAMPLES) as number) ?? 0,
    floatLinear: Boolean(gl.getExtension('OES_texture_float_linear')),
    renderer: debug
      ? String(gl.getParameter(debug.UNMASKED_RENDERER_WEBGL))
      : String(gl.getParameter(gl.RENDERER)),
  };
}
