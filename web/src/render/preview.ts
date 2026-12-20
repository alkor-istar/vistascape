/**
 * The live preview loop.
 *
 * Render-on-demand: a frame is drawn only when the scene document, the derived
 * grid, the canvas size or the camera changed — a static scene costs nothing.
 * While something is pending the loop runs at `requestAnimationFrame`, so a
 * change is picked up on the next vsync. Once the frame is clean and no detail
 * build is pending the loop *stops* (no idle wake-ups at 60-120 Hz, which
 * costs battery on phones) and the FPS meter reports "idle"; every input the
 * preview draws from wakes it again (`wake`, behind each subscription,
 * `invalidate`, a canvas resize and a context restore).
 *
 * Dynamic resolution (User input 2): the target is ≥ 30 fps at 1920×1080 on
 * the reference machine. The renderer draws at full resolution until the
 * measured frame time says it cannot hold the target, then drops to 50 % (and
 * back up when there is headroom), which is the plan's stated fallback. The
 * frame time is the rAF interval between consecutive drawn frames, so it
 * includes GPU backpressure (timing `render()` only measures command
 * submission). The interval is capped by the display's refresh, so "headroom"
 * means the reduced resolution holds the refresh rate (≥ ~55 fps).
 */
import { getFeatureSettings, subscribeFeatureSettings } from '@/app/featureSettings';
import { getTierOverride } from '@/app/tierSetting';
import { pushToast } from '@/app/ui/toasts';
import {
  getAtmosphereAssets,
  subscribeAtmosphereAssets,
  type AtmosphereAssets,
} from '@/scene/atmosphereAssets';
import { getColorMaps, subscribeColorMaps, type DerivedMaps } from '@/scene/colorMaps';
import { getImageAssets, subscribeImageAssets, type ImageAssets } from '@/scene/imageAssets';
import {
  getTextureAssets,
  subscribeTextureAssets,
  type TextureAssets,
} from '@/scene/textureAssets';
import { subscribeOceanField } from '@/scene/oceanField';
import { subscribeTerrainRuntime } from '@/scene/terrainRuntime';
import { getWaveField, subscribeWaveField, type WaveField } from '@/scene/waterField';
import {
  getAnalysisView,
  getTerrainAnalysis,
  subscribeAnalysisView,
  subscribeTerrainAnalysis,
} from '@/scene/terrainAnalysis';
import { getTerrainRuntime } from '@/scene/terrainRuntime';
import {
  getTextureRelief,
  subscribeTextureRelief,
  syncTextureRelief,
  type TextureRelief,
} from '@/scene/textureRelief';
import { useSceneStore } from '@/scene/store';
import type { SceneDocument } from '@/scene/document';
import type { TerrainGrid } from '@/scene/terrain';

import { currentFeatures } from './features';
import { getLookOverride, subscribeLookOverride, withLookOverride } from './lookOverride';
import { getTrackOverride, subscribeTrackOverride, withTrackOverride } from './trackOverride';
import type { TrackOverlay } from '@/scene/tracks';
import type { LookPreset } from '@/scene/lookPresets';
import {
  getPreviewCameraOverride,
  setPreviewCameraOverride,
  subscribePreviewCameraOverride,
  withPreviewCameraOverride,
  type PreviewCameraOverride,
} from './previewCamera';
import {
  getPreviewLightOverride,
  subscribePreviewLightOverride,
  withPreviewLightOverride,
  type PreviewLightOverride,
} from './previewLight';
import { dprCap, dynamicResLadder, tierRank } from './gpu/tier';
import { reportWarmup } from './gpu/tierRuntime';
import type { QualityTier } from './gpu/device';
import { Renderer, type RenderStats } from './renderer';
import type { AnalysisView, TerrainAuxMaps } from './terrainAux';
import { modelsVersion } from '@/scene/models';

/** The frame rate the preview aims for (User input 2). */
export const TARGET_FPS = 30;
/** Resolution scale used when the target cannot be held. */
export const REDUCED_SCALE = 0.5;
/** How many frames the FPS estimate averages over. */
const FPS_WINDOW = 20;
/**
 * Go back to full resolution when the average interval is below this fraction
 * of the budget — 18.3 ms, i.e. the reduced preview is vsync-locked at 60 Hz.
 */
const HEADROOM = 0.55;
/** Frames to wait before changing the resolution (avoids flapping). */
const SCALE_COOLDOWN = 30;
/**
 * How long the preview must draw nothing before the adaptive detail mesh
 * starts building. Long enough that a burst of pointer or wheel events never
 * starts one; short enough that a user who stops moving sees the fine terrain
 * almost immediately.
 */
export const DETAIL_IDLE_MS = 250;
/**
 * Wall-clock budget of one build slice per idle frame (ms). A slice is shorter
 * than a frame, so the loop keeps ticking while the build runs; while the
 * camera moves there is no slice at all, because a redraw cancels the build.
 */
export const DETAIL_SLICE_MS = 8;
/**
 * Minimum gap between two reports of a preview-frame exception (ms). A fault
 * that repeats every frame (a lost resource, a shader that will not compile)
 * would otherwise call `onError` sixty times a second.
 */
export const FRAME_ERROR_REPORT_MS = 5000;

export interface PreviewStats {
  /** Achieved frames per second while drawing (1000 / smoothed rAF interval). */
  fps: number;
  /** Resolution scale in use (1 or `REDUCED_SCALE`). */
  scale: number;
  /** Device-pixel size actually rendered. */
  width: number;
  height: number;
  triangles: number;
  chunks: number;
  /** True while the loop is stopped because nothing is pending (the meter shows "idle"). */
  idle: boolean;
  /** The quality tier the preview is drawing at. */
  tier: QualityTier;
}

/**
 * One drawn frame's timing (the perf harness).
 *
 * `interval` is the rAF period to the previous drawn frame — the preview's own
 * fps measure, GPU backpressure included; `renderMs` is only the time
 * `renderer.render` took to submit its commands. `treeCpuMs`/`uploadBytes`/
 * `instances` are the tree pass's own numbers (`TreeDrawStats`, published as
 * `window.__TREE_DEBUG__` by the renderer).
 */
export interface PreviewFrameSample {
  interval: number;
  renderMs: number;
  scale: number;
  width: number;
  height: number;
  triangles: number;
  /** Tree instances drawn. */
  trees: number;
  /** Wall time inside the tree pass's JS (placement, packing, uploads). */
  treeCpuMs: number;
  /** Instance bytes uploaded to the GPU by the tree pass. */
  uploadBytes: number;
  /** Trees that survived the frustum cull (before the preview cap trims). */
  culled: number;
  /** True when the tree pass reused the previous frame's instance buffers. */
  reused: boolean;
  /** How the tree pass's CPU time split up (milliseconds). */
  phases: { cull: number; bucket: number; pack: number; upload: number };
}

/** The dev-only measurement tap, installed on `?test=1`. */
export interface PreviewPerfTap {
  /** Drop the collected samples. */
  reset(): void;
  /** The samples since `reset()` (oldest first). */
  samples(): PreviewFrameSample[];
  /**
   * Pin the resolution scale (dynamic resolution off), or null to give it
   * back to the adaptive loop. `1` is full, `0.5` the reduced preview.
   */
  setScale(scale: number | null): void;
  /** The transient camera override: a fresh object forces one redraw. */
  setCamera(camera: PreviewCameraOverride | null): void;
  /** Request one redraw on the next frame. */
  invalidate(): void;
  /** The preview's own current stats (fps, scale, size, triangles). */
  stats(): PreviewStats;
}

/** Test-mode check without importing the bridge (preview.ts stays leaf-ish). */
function perfTapEnabled(): boolean {
  if (!import.meta.env.DEV || typeof window === 'undefined') return false;
  return new URLSearchParams(window.location.search).has('test');
}

export interface PreviewOptions {
  canvas: HTMLCanvasElement;
  /** Device pixel ratio to render at (capped by the caller). */
  dpr?: number;
  /** Called at most a few times a second with the current numbers. */
  onStats?: (stats: PreviewStats) => void;
  /**
   * Called when WebGL2 is unavailable or the context is lost for good, and
   * (rate-limited) when drawing a preview frame throws.
   */
  onError?: (message: string) => void;
}

/**
 * Owns the renderer that draws into `canvas` and the loop that drives it.
 * `renderer` is exposed so the test bridge can final-render the same scene.
 */
export class Preview {
  readonly renderer: Renderer | null;
  private readonly canvas: HTMLCanvasElement;
  private readonly options: PreviewOptions;
  private readonly unsubscribers: (() => void)[];

  private raf = 0;
  private running = false;
  /**
   * An explicit stop (suspension, dispose, or not started yet). While halted,
   * `wake` only marks the preview dirty; the owner's `start()` resumes it.
   */
  private halted = true;
  private dirty = true;
  /** True while a detail build is waiting for its idle clock or running. */
  private detailPending = true;
  private canvasObserver: ResizeObserver | null = null;
  private readonly onWindowResize = (): void => this.wake();
  private captures: { resolve: (image: ImageBitmap) => void; reject: (error: unknown) => void }[] =
    [];
  private disposed = false;
  /** When a frame exception was last reported (`FRAME_ERROR_REPORT_MS`). */
  private lastErrorReportAt = -Infinity;

  private lastDocument: SceneDocument | null = null;
  private lastGrid: TerrainGrid | null = null;
  private lastMaps: DerivedMaps | null = null;
  private lastAssets: AtmosphereAssets | null = null;
  private lastWave: WaveField | null = null;
  private lastModels = 0;
  private lastAux: TerrainAuxMaps | null = null;
  private lastRelief: TextureRelief | null = null;
  private lastAnalysisView: AnalysisView = 'off';
  private lastTextures: TextureAssets | null = null;
  private lastImages: ImageAssets | null = null;
  /** The camera override the last pushed scene used. */
  private lastCameraOverride: PreviewCameraOverride | null = null;
  private lastLightOverride: PreviewLightOverride | null = null;
  private lastLookOverride: LookPreset | null = null;
  private lastTrackOverride: TrackOverlay | null = null;
  /** The renderer generation the scene was pushed to (bumped on context restore). */
  private lastGeneration = -1;
  private lastKey = '';
  /** rAF timestamp of the previous drawn frame, for the frame-interval estimate. */
  private lastFrameAt = -1;

  /** Index into the tier's dynamic-resolution ladder (0 = full quality). */
  private scaleIndex = 0;
  /** Test-only pinned scale (the perf harness); null = adaptive. */
  private forcedScale: number | null = null;
  /** Test-only frame samples, collected only while a tap is installed. */
  private perfSamples: PreviewFrameSample[] | null = null;
  private frameTimes: number[] = [];
  private framesSinceScale = 0;
  private lastStatsAt = 0;
  private reportedTriangles = -1;
  /** Timestamp after which the idle detail build may start. */
  private detailIdleAt = 0;
  /** True while a preview detail build is in flight. */
  private detailBuilding = false;
  private stats: PreviewStats = {
    fps: 0,
    scale: 1,
    width: 0,
    height: 0,
    triangles: 0,
    chunks: 0,
    idle: false,
    tier: 'high',
  };
  /** The warm-up interval has been reported (once per preview). */
  private warmedUp = false;
  /** The tier in force when the context was lost (for the restore toast). */
  private tierAtLoss: QualityTier | null = null;

  constructor(options: PreviewOptions) {
    this.options = options;
    this.canvas = options.canvas;
    this.renderer = Renderer.create(options.canvas, {
      onLost: (info) => {
        this.tierAtLoss = this.renderer?.device.qualityTier ?? null;
        pushToast({
          tone: 'info',
          message: info.steppedDown
            ? 'Graphics context lost again. Restoring and lowering the preview quality.'
            : 'Graphics context lost. Restoring the preview…',
        });
      },
      onRestored: () => {
        const tier = this.renderer?.device.qualityTier ?? null;
        const lowered =
          tier !== null && this.tierAtLoss !== null && tierRank(tier) < tierRank(this.tierAtLoss);
        pushToast({
          tone: 'success',
          message: lowered ? `Graphics restored at ${tier} quality.` : 'Graphics restored.',
        });
        this.tierAtLoss = null;
        this.resetScaleLadder();
        this.wake();
      },
      onTierChanged: (tier, previous) => {
        this.resetScaleLadder();
        if (tierRank(tier) < tierRank(previous) && getTierOverride() === 'auto') {
          pushToast({
            tone: 'info',
            message: `Preview quality lowered to ${tier} for this device.`,
          });
        }
        this.wake();
      },
    });
    if (!this.renderer) {
      options.onError?.('WebGL2 is not available in this browser.');
    }
    const markDirty = (): void => this.wake();
    this.unsubscribers = [
      // Any document change (including undo).
      useSceneStore.subscribe(markDirty),
      // A new grid (generation, import, edit).
      subscribeTerrainRuntime(markDirty),
      // The kernel worker's asynchronous products: the colour/shade maps, the
      // atmosphere tables, the wave height field, the texture maps and the
      // background/foreground overlays.
      subscribeColorMaps(markDirty),
      subscribeTerrainAnalysis(markDirty),
      subscribeAnalysisView(markDirty),
      subscribeAtmosphereAssets(markDirty),
      subscribeWaveField(markDirty),
      subscribeOceanField(markDirty),
      subscribeTextureAssets(markDirty),
      subscribeTextureRelief(markDirty),
      subscribeImageAssets(markDirty),
      // A scrubbed path frame is a transient camera, not a document edit: the
      // preview must redraw when it changes or is cleared.
      subscribePreviewCameraOverride(markDirty),
      subscribePreviewLightOverride(markDirty),
      subscribeLookOverride(markDirty),
      subscribeTrackOverride(markDirty),
      // File ▸ Settings ▸ Enhanced changes which shader variants (and so which
      // programs) the next frame needs.
      subscribeFeatureSettings(markDirty),
    ];

    // The loop is idle between changes, so a size change has to wake it:
    // the canvas's CSS size follows the window and the letterboxed frame.
    if (typeof ResizeObserver === 'function') {
      this.canvasObserver = new ResizeObserver(() => this.wake());
      this.canvasObserver.observe(options.canvas);
    }
    globalThis.addEventListener?.('resize', this.onWindowResize);

    if (perfTapEnabled()) {
      // The perf harness measures the real preview loop, so it needs the
      // loop's own frame timing, a pinned resolution scale and a camera it can
      // move per frame without writing the document.
      const tap: PreviewPerfTap = {
        reset: () => {
          this.perfSamples = [];
        },
        samples: () => (this.perfSamples ?? []).slice(),
        setScale: (scale) => {
          if (scale === this.forcedScale) return;
          this.forcedScale = scale;
          this.frameTimes = [];
          this.framesSinceScale = 0;
          this.wake();
        },
        setCamera: (camera) => setPreviewCameraOverride(camera),
        invalidate: () => this.wake(),
        stats: () => this.stats,
      };
      this.perfSamples = [];
      (globalThis as unknown as Record<string, unknown>).__PREVIEW_PERF__ = tap;
    }
  }

  /** Request a redraw on the next frame (restarts the loop if it went idle). */
  invalidate(): void {
    this.wake();
  }

  /**
   * Mark the preview dirty and make sure the loop runs to draw it. A preview
   * the owner stopped (suspension, dispose) only records the dirty flag; its
   * `start()` resumes it with the catch-up frame.
   */
  private wake(): void {
    if (this.disposed) return;
    this.dirty = true;
    this.detailPending = true;
    if (!this.running && !this.halted) this.start();
  }

  /** The quality tier the renderer draws at ('high' without a renderer). */
  private get tier(): QualityTier {
    return this.renderer?.device.qualityTier ?? 'high';
  }

  /** The device-pixel ratio to draw at: the browser's, capped by the tier. */
  private effectiveDpr(): number {
    return Math.min(this.options.dpr ?? globalThis.devicePixelRatio ?? 1, dprCap(this.tier));
  }

  /** The resolution scale in use: the ladder step, or the perf harness's pin. */
  private currentScale(): number {
    const ladder = dynamicResLadder(this.tier);
    return ladder[Math.min(this.scaleIndex, ladder.length - 1)] ?? 1;
  }

  /** Back to full quality for the (new) tier's ladder. */
  private resetScaleLadder(): void {
    this.scaleIndex = 0;
    this.frameTimes = [];
    this.framesSinceScale = 0;
  }

  /**
   * A copy of the next drawn frame as an `ImageBitmap` (the eyedropper, the
   * compare view). The canvas keeps `preserveDrawingBuffer` off, so the copy
   * is taken inside the frame callback, right after the draw and before the
   * browser composites it. Forces a redraw; rejects when the preview is
   * disposed or has no renderer first. Resolves with the bitmap at canvas
   * (drawing buffer) size; the caller owns it and should `close()` it.
   */
  captureFrame(): Promise<ImageBitmap> {
    if (this.disposed || !this.renderer?.available) {
      return Promise.reject(new Error('The preview is not available.'));
    }
    return new Promise<ImageBitmap>((resolve, reject) => {
      this.captures.push({ resolve, reject });
      this.wake();
    });
  }

  /**
   * The material slot under a pointer position (client coordinates), seen as
   * the preview shows the scene: the Materials panel's "pick slot". Null when
   * nothing can be drawn or the point is outside the canvas. Redraws the
   * preview afterwards because the pick draws through the shared target.
   */
  pickSlotAt(clientX: number, clientY: number): number | null {
    const renderer = this.renderer;
    if (this.disposed || !renderer?.available) return null;
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const dpr = Math.min(globalThis.devicePixelRatio || 1, dprCap(this.tier));
    const width = Math.max(1, Math.round(rect.width * dpr));
    const height = Math.max(1, Math.round(rect.height * dpr));
    this.syncScene();
    const slot = renderer.pickSlot(
      (clientX - rect.left) * dpr,
      (clientY - rect.top) * dpr,
      width,
      height,
      getFeatureSettings().enhanced ? 'enhanced' : 'classic',
      currentFeatures(),
    );
    this.wake();
    return slot;
  }

  /** Settle the pending `captureFrame` calls from the frame just drawn. */
  private flushCaptures(): void {
    if (this.captures.length === 0) return;
    const pending = this.captures;
    this.captures = [];
    // One snapshot, taken synchronously while the drawing buffer is valid.
    const bitmap = createImageBitmap(this.canvas);
    for (const capture of pending) {
      bitmap.then(
        (image) => {
          // Each caller owns a bitmap it may close; hand out copies.
          if (capture === pending[0]) capture.resolve(image);
          else createImageBitmap(image).then(capture.resolve, capture.reject);
        },
        (error: unknown) => capture.reject(error),
      );
    }
  }

  start(): void {
    if (this.disposed) return;
    this.halted = false;
    if (this.running) return;
    this.running = true;
    const tick = (now: number) => {
      if (!this.running) return;
      try {
        this.frame(now);
      } catch (error) {
        // One bad frame (a GL object that could not be created, a shader
        // variant that failed to compile) must not end the loop for good.
        this.reportFrameError(error, now);
      }
      // `frame` may have disposed the preview through a callback.
      if (!this.running) return;
      // Nothing left to draw or build: stop instead of ticking at the display
      // rate. `wake` (any input change) starts the loop again.
      if (!this.dirty && !this.detailPending) {
        this.goIdle();
        return;
      }
      this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
  }

  /** Stop the idle loop and tell the meter. */
  private goIdle(): void {
    this.running = false;
    this.raf = 0;
    this.lastFrameAt = -1;
    this.stats = { ...this.stats, fps: 0, idle: true, tier: this.tier };
    this.options.onStats?.(this.stats);
  }

  /** Stop drawing for good (until the owner calls `start()` again). */
  stop(): void {
    this.halted = true;
    this.running = false;
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
  }

  /** The last reported stats (for the status bar on mount). */
  get currentStats(): PreviewStats {
    return this.stats;
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
    this.canvasObserver?.disconnect();
    this.canvasObserver = null;
    globalThis.removeEventListener?.('resize', this.onWindowResize);
    for (const capture of this.captures) capture.reject(new Error('The preview was disposed.'));
    this.captures = [];
    for (const unsubscribe of this.unsubscribers) unsubscribe();
    this.renderer?.dispose();
  }

  // --- internals -----------------------------------------------------------

  /** Log a frame exception and pass it to `onError`, at most every few seconds. */
  private reportFrameError(error: unknown, now: number): void {
    // Drop the interval: the failed frame must not count as a slow one.
    this.lastFrameAt = -1;
    if (now - this.lastErrorReportAt < FRAME_ERROR_REPORT_MS) return;
    this.lastErrorReportAt = now;
    const message = error instanceof Error ? error.message : String(error);
    console.error('VistaScape preview: drawing a frame failed', error);
    this.options.onError?.(`The preview could not draw a frame: ${message}`);
  }

  /**
   * Push the store's document and the derived grid into the renderer. Called
   * by the loop and by the test bridge before a final render, which may happen
   * before the next animation frame.
   */
  syncScene(): void {
    const renderer = this.renderer;
    if (!renderer || !renderer.available) return;
    const state = useSceneStore.getState();
    const grid = getTerrainRuntime().grid;
    const maps = getColorMaps().maps;
    const assets = getAtmosphereAssets().assets;
    const wave = getWaveField().field;
    const textures = getTextureAssets();
    const images = getImageAssets();
    const cameraOverride = getPreviewCameraOverride();
    const lightOverride = getPreviewLightOverride();
    const lookOverride = getLookOverride();
    const trackOverride = getTrackOverride();
    // A context restore leaves the renderer empty: push the scene again even
    // though the document and grid are the same objects.
    if (
      state.document !== this.lastDocument ||
      grid !== this.lastGrid ||
      maps !== this.lastMaps ||
      assets !== this.lastAssets ||
      wave !== this.lastWave ||
      textures !== this.lastTextures ||
      images !== this.lastImages ||
      cameraOverride !== this.lastCameraOverride ||
      lightOverride !== this.lastLightOverride ||
      lookOverride !== this.lastLookOverride ||
      trackOverride !== this.lastTrackOverride ||
      renderer.generation !== this.lastGeneration
    ) {
      // Scrubbing a path frame overrides the camera for this draw only; the
      // document (and with it the undo history) is untouched.
      // A look override (hover preview, queued job) goes under both.
      const lookDocument = lookOverride
        ? withLookOverride(state.document, lookOverride)
        : state.document;
      // Keyframe tracks at the current frame (U8) come next, under the camera.
      const trackDocument = trackOverride
        ? withTrackOverride(lookDocument, trackOverride)
        : lookDocument;
      const cameraDocument = cameraOverride
        ? withPreviewCameraOverride(trackDocument, cameraOverride)
        : trackDocument;
      // Dragging the sun gizmo moves the preview's light the same way.
      const document = lightOverride
        ? withPreviewLightOverride(cameraDocument, lightOverride)
        : cameraDocument;
      renderer.setScene(document, grid, maps, assets, wave, textures, images);
      this.lastDocument = state.document;
      this.lastGrid = grid;
      this.lastMaps = maps;
      this.lastAssets = assets;
      this.lastWave = wave;
      this.lastTextures = textures;
      this.lastImages = images;
      this.lastCameraOverride = cameraOverride;
      this.lastLightOverride = lightOverride;
      this.lastLookOverride = lookOverride;
      this.lastTrackOverride = trackOverride;
      this.lastGeneration = renderer.generation;
      this.dirty = true;
    }
    // The Enhanced analysis layers and the Analysis view: pushed on change,
    // uploaded by the renderer at the next draw (and only for their grid).
    const aux = getTerrainAnalysis().maps;
    const view = getAnalysisView();
    if (aux !== this.lastAux || view !== this.lastAnalysisView) {
      renderer.setTerrainAux(aux);
      renderer.setAnalysisView(view);
      this.lastAux = aux;
      this.lastAnalysisView = view;
      this.dirty = true;
    }
    // A bundled model finished downloading: it was skipped by the last draw.
    const models = modelsVersion();
    if (models !== this.lastModels) {
      this.lastModels = models;
      this.dirty = true;
    }
    // Enhanced material splatting: the ground maps' relief layers (loaded on
    // demand by scene/textureRelief.ts), uploaded with the texture arrays.
    syncTextureRelief();
    const relief = getTextureRelief();
    if (relief !== this.lastRelief) {
      renderer.setTextureRelief(relief);
      this.lastRelief = relief;
      this.dirty = true;
    }
  }

  private frame(now: number): void {
    const renderer = this.renderer;
    if (!renderer || !renderer.available) {
      // Lost context: forget the interval so the restore does not count the
      // whole outage as one slow frame. Nothing can be drawn or built until
      // the restore wakes the loop.
      this.lastFrameAt = -1;
      this.detailPending = false;
      return;
    }
    // A tier change (override, warm-up, step-down) lands between draws.
    renderer.syncTier();
    if (renderer.finalRenderActive) {
      // A tiled final render is in flight on the same context: neither push
      // the scene (the renderer would only defer it) nor draw or build detail
      // meshes between its tiles. Redraw once it is done.
      this.dirty = true;
      this.lastFrameAt = -1;
      return;
    }

    const rect = this.canvas.getBoundingClientRect();
    const dpr = this.effectiveDpr();
    const cssWidth = Math.max(1, Math.round(rect.width));
    const cssHeight = Math.max(1, Math.round(rect.height));
    const key = `${cssWidth}x${cssHeight}@${dpr}`;
    const resized = key !== this.lastKey;
    if (resized) this.lastKey = key;

    // A new grid must be uploaded before the first draw; a camera move only
    // needs the matrices, but `setScene` handles both cheaply.
    this.syncScene();
    if (resized) this.dirty = true;

    if (!this.dirty) {
      // Idle frames are not timed: only back-to-back draws measure the cost.
      this.lastFrameAt = -1;
      // The camera has settled, so the adaptive detail mesh may be built.
      this.detailPending = this.buildDetail(now);
      return;
    }
    this.dirty = false;
    // A redraw means something moved under the build (the camera, a scene
    // parameter, the maps): drop it and restart the idle clock. The coarse
    // mesh draws in the meantime, so nothing waits on the build.
    if (this.detailBuilding) {
      renderer.cancelPreviewDetail();
      this.detailBuilding = false;
    }
    this.detailIdleAt = now + DETAIL_IDLE_MS;
    // The idle clock is armed: keep ticking until the detail build is done.
    this.detailPending = true;

    const scale = this.forcedScale ?? this.currentScale();
    const width = Math.max(1, Math.round(cssWidth * dpr * scale));
    const height = Math.max(1, Math.round(cssHeight * dpr * scale));
    const renderStart = performance.now();
    // The renderer never reads the store or the settings; the loop resolves the
    // File ▸ Settings switch here and hands it the mode and its feature flags.
    const enhanced = getFeatureSettings().enhanced;
    const stats: RenderStats = renderer.render({
      width,
      height,
      target: 'preview',
      scale,
      lod: true,
      background: [0.1, 0.12, 0.11],
      mode: enhanced ? 'enhanced' : 'classic',
      features: currentFeatures(),
    });
    const renderMs = performance.now() - renderStart;
    this.flushCaptures();
    // Frame time is the rAF interval between two consecutive drawn frames, not
    // the time spent in `render()`: WebGL calls only queue work, and a GPU that
    // cannot keep up shows as backpressure that delays the next rAF. The first
    // frame after an idle period has no interval and is not sampled.
    const interval = this.lastFrameAt >= 0 ? now - this.lastFrameAt : -1;
    this.lastFrameAt = now;
    this.recordFrameTime(interval, now, stats);
    if (this.perfSamples) this.collectPerfSample(interval, renderMs, stats);
  }

  /** The perf harness: record one drawn frame's timing and tree counters. */
  private collectPerfSample(interval: number, renderMs: number, stats: RenderStats): void {
    const debug = (globalThis as unknown as Record<string, unknown>).__TREE_DEBUG__ as
      | {
          cpuMs?: number;
          uploadBytes?: number;
          culled?: number;
          reused?: boolean;
          phases?: { cull: number; bucket: number; pack: number; upload: number };
        }
      | undefined;
    this.perfSamples!.push({
      interval,
      renderMs,
      scale: this.forcedScale ?? this.currentScale(),
      width: stats.width,
      height: stats.height,
      triangles: stats.triangles,
      trees: stats.trees,
      treeCpuMs: debug?.cpuMs ?? 0,
      uploadBytes: debug?.uploadBytes ?? 0,
      culled: debug?.culled ?? 0,
      reused: debug?.reused ?? false,
      phases: debug?.phases ?? { cull: 0, bucket: 0, pack: 0, upload: 0 },
    });
  }

  /**
   * The preview's adaptive detail mesh, one time-bounded slice at a time.
   *
   * The coarse mesh is what the viewport shows; this builds the renderer's
   * quadtree at a bounded cost (a coarser FrTextureSize, a clipped depth cap and
   * a hard triangle budget, see `previewDetail.ts`) and swaps it in when it is
   * done. It only runs once the preview has drawn nothing for `DETAIL_IDLE_MS`,
   * never blocks the frame loop for more than `DETAIL_SLICE_MS`, and any redraw
   * cancels it — a camera move costs no extra work.
   */
  private buildDetail(now: number): boolean {
    const renderer = this.renderer;
    if (!renderer || !renderer.available) return false;
    // Still inside the idle window: a build may start once it passes.
    if (now < this.detailIdleAt) return true;
    if (!this.detailBuilding) {
      // Nothing to build for this camera (already built, or none wanted).
      if (!renderer.startPreviewDetail()) return false;
      this.detailBuilding = true;
    }
    const deadline = performance.now() + DETAIL_SLICE_MS;
    do {
      const report = renderer.stepPreviewDetail();
      if (report.state !== 'building') {
        this.detailBuilding = false;
        // A finished mesh must be drawn; a failed or superseded one just leaves
        // the coarse mesh in place.
        if (report.state === 'ready') this.dirty = true;
        return false;
      }
    } while (performance.now() < deadline);
    return true;
  }

  private recordFrameTime(interval: number, now: number, stats: RenderStats): void {
    if (interval >= 0) {
      this.frameTimes.push(interval);
      if (this.frameTimes.length > FPS_WINDOW) this.frameTimes.shift();
      this.framesSinceScale += 1;
    }

    const average =
      this.frameTimes.reduce((sum, value) => sum + value, 0) / Math.max(1, this.frameTimes.length);
    const budget = 1000 / TARGET_FPS;
    // A pinned scale (the perf harness) disables dynamic resolution, so the two
    // configurations stay comparable.
    if (!this.warmedUp && this.frameTimes.length >= FPS_WINDOW) {
      // The first full window of back-to-back frames is the warm-up the device
      // tier reads (coarse-pointer devices only; see `deviceTier`).
      this.warmedUp = true;
      reportWarmup(average);
    }
    if (
      this.forcedScale === null &&
      this.framesSinceScale >= SCALE_COOLDOWN &&
      this.frameTimes.length >= FPS_WINDOW
    ) {
      const last = dynamicResLadder(this.tier).length - 1;
      if (average > budget * 1.1 && this.scaleIndex < last) {
        this.scaleIndex += 1;
        this.framesSinceScale = 0;
        this.dirty = true;
      } else if (average < budget * HEADROOM && this.scaleIndex > 0) {
        this.scaleIndex -= 1;
        this.framesSinceScale = 0;
        this.dirty = true;
      }
    }

    this.stats = {
      fps: average > 0 ? 1000 / average : 0,
      scale: this.forcedScale ?? this.currentScale(),
      width: stats.width,
      height: stats.height,
      triangles: stats.triangles,
      chunks: stats.chunks,
      idle: false,
      tier: this.tier,
    };
    // Report at most four times a second while animating, but always report a
    // frame whose scene changed: the preview is render-on-demand, so the last
    // frame of a burst would otherwise never reach the status bar (the overlay
    // would keep the previous scene's triangle count).
    const changed = stats.triangles !== this.reportedTriangles;
    if (changed || now - this.lastStatsAt > 250) {
      this.lastStatsAt = now;
      this.reportedTriangles = stats.triangles;
      this.options.onStats?.(this.stats);
    }
  }
}
