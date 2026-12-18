/**
 * The animation frame loop (docs/architecture.md rule 11).
 *
 * The renderer's runner renders one still per expanded path point.
 * Per frame it writes the six camera globals, forces `polygon_size = 1`,
 * re-derives the light colour and the colour/shade maps, renders, saves the
 * frame and advances the wave phase (inside the render, rule 5). This module is
 * the headless version: no React, no document writes, one hook call per frame.
 *
 * How VistaScape splits the rule:
 *
 *  - **Camera** — a *transient preview-camera override*
 *    (`render/previewCamera.ts`), never a store edit: the animation must not
 *    push one undo step per frame or mark the scene dirty. Every frame gets a
 *    fresh override object (identity is what makes `Preview.syncScene` push the
 *    scene again) carrying the point's position/bank/heading/pitch and the
 *    forced `polygonSize: 1` the frame line applies.
 *  - **Derived maps** — the forced `polygon_size` is also an input of the tree
 *    shade stamp, so the run installs a *transient derivation override*
 *    (`setColorMapsOverride`) for its whole length: colours, trees and the
 *    shade map are then built for 1, exactly like the frame is drawn. Clearing
 *    it when the run ends re-derives the document's own maps. The document,
 *    the undo history and the saved scene never change.
 *  - **Re-derived colours** — the waits before each frame. The viewport hook
 *    renders the scene the preview last pushed, so a colour/shade or terrain
 *    change made between frames must land first: `whenTerrainSettled`,
 *    `whenColorMapsSettled` and the wave/asset waits mirror the test bridge's
 *    `Render` command. A camera-only run leaves those waits cheap, but the
 *    derivation override above makes the first frame rebuild the maps once.
 *  - **Wave phase** — delegated. The registered viewport hook advances it after
 *    every completed render (`Viewport.tsx` calls `advanceWavePhase()`), so
 *    this loop must not advance it again: that would run at double speed. The
 *    loop only waits for the newly queued wave field before the next frame.
 *  - **Preview suspension** — the run also suspends the live preview for its
 *    whole length (`render/previewSuspend.ts`): the export's frames and the
 *    preview share one WebGL context, and between two frames the wave phase,
 *    the re-derived maps or a scene push would otherwise schedule a preview
 *    draw that competes with the export. The final-render hook is not gated —
 *    the run's own frames still go through it — and clearing the suspension in
 *    the same `finally` restarts the preview, which draws one catch-up frame
 *    from the document (the camera override is cleared with it).
 *  - **Cancel** — the run owns its flag and passes it into the hook as
 *    `isCancelled`, so the current frame stops between tiles. The global
 *    `cancelFinalRender()` (Esc/right-click on the viewport) is deliberately
 *    not used: the Animation screen needs a cancel that cannot be confused
 *    with a Render-button render.
 *  - **Streaming** — every frame goes to `onFrame` as it is produced; nothing
 *    is retained, so a 9999-frame run costs one frame of pixels.
 *
 * The loop is UI-agnostic; the Animation screen builds the run, wires
 * pause/resume/cancel to its controls and writes the frames out.
 */
import { acquireFinalRenderSlot, getRenderHook, whenRenderInputsSettled } from '@/app/renderHook';

import { setColorMapsOverride } from '@/scene/colorMaps';
import type { SceneDocument } from '@/scene/document';
import { expandDocumentPath } from '@/scene/pathRuntime';
import { useSceneStore } from '@/scene/store';
import { hasActiveTracks } from '@/scene/tracks';
import { pathFrameCamera, type PathPoint } from '@/scene/pathGeometry';
import type { TerrainGrid } from '@/scene/terrain';

import type { RenderedFrame } from './final';
import { currentFeatures, currentRenderMode } from './features';
import { setPreviewCameraOverride, type PreviewCameraOverride } from './previewCamera';
import { contextLossCount } from './gpu/tierRuntime';
import { resumePreview, suspendPreview } from './previewSuspend';
import { clearTrackOverride, setTrackFrame } from './trackOverride';

/** The renderer's hard frame cap ( capacity, rule 1). */
export const MAX_ANIMATION_FRAMES = 9999;

/**
 * The `polygon_size` every animation frame is drawn with (rule 11: the frame
 * line forces 1, overriding a `PolygonSize` line). The derived maps are built
 * for the same value while a run is active — see `setColorMapsOverride`.
 */
export const ANIMATION_POLYGON_SIZE = 1;

/** Playback rate used when the caller does not pass one (features/animation.md). */
export const DEFAULT_ANIMATION_FRAME_RATE = 15;

/** What one produced frame is, alongside the pixels. */
export interface AnimationFrameMeta {
  /** 0-based position in this run's output (the number a file name uses). */
  index: number;
  /** The expanded path point this frame renders (absolute, `startFrame + index`). */
  point: number;
  /** Frames this run renders in total. */
  total: number;
  /** Playback frame rate: the output's fps. The loop does not throttle to it. */
  frameRate: number;
}

/** A progress snapshot (rule 11's "Frame n of m" and the ETA). */
export interface AnimationProgress {
  /** Frames finished (0 before the first). */
  frame: number;
  /** Frames this run will render. */
  total: number;
  /** Active time since the run started; paused time is excluded. */
  elapsedMs: number;
  /** Estimate from the completed frames' average cost; 0 until one finished. */
  etaMs: number;
  /** Render throughput (finished frames per second), not the playback rate. */
  fps: number;
}

/** How a run ended. Resolves for every outcome except a throwing render hook. */
export interface AnimationRunResult {
  /** Frames actually rendered (and handed to `onFrame`). */
  frames: number;
  /** Frames the run planned to render (after clamping and the 9999 cap). */
  total: number;
  /** True when the run stopped because of `cancel()` or `isCancelled`. */
  cancelled: boolean;
  /** Why the run produced no frame or stopped early; null on a clean finish. */
  error: string | null;
  /** Non-fatal notes (the 9999-frame cap clamped the range). */
  warning: string | null;
  /** Active time of the run, paused time excluded. */
  elapsedMs: number;
  /** Playback frame rate the run was created with. */
  frameRate: number;
}

/** The control object the Animation screen drives. */
export interface AnimationRun {
  /** Resolves when the run ends; rejects only when the render hook throws. */
  readonly promise: Promise<AnimationRunResult>;
  /** True once the run has ended (its promise has settled or is about to). */
  readonly done: boolean;
  /** The latest progress snapshot; the getter returns a copy. */
  readonly progress: AnimationProgress;
  /** Stop before the next frame. A frame already rendering finishes. */
  pause(): void;
  /** Continue after `pause()`. */
  resume(): void;
  /** Stop now: the current frame aborts between tiles and the loop ends. */
  cancel(): void;
}

export interface AnimationRunOptions {
  /** The expanded path: one point per frame (`expandAnimationFrames`). */
  points: readonly PathPoint[];
  /** Frame size in device pixels (the final render's `image_size`). */
  width: number;
  height: number;
  /** Supersampling factor (1 off, 2 or 4); defaults to 1. */
  supersample?: number;
  /** Playback frame rate stamped into the frame meta; defaults to 15. */
  frameRate?: number;
  /** First expanded point to render (0-based, inclusive); defaults to 0. */
  startFrame?: number;
  /** Last expanded point to render (inclusive); defaults to the last point. */
  endFrame?: number;
  /** Alternative to `endFrame`: how many points from `startFrame` to render. */
  count?: number;
  /** Called for every frame as it is produced. Awaited before the next frame. */
  onFrame: (frame: RenderedFrame, index: number, meta: AnimationFrameMeta) => void | Promise<void>;
  /**
   * Optional post-frame hook, awaited after `onFrame` and before the next
   * frame — for a writer that needs the frame once the caller has seen it.
   */
  onFrameReady?: (
    frame: RenderedFrame,
    index: number,
    meta: AnimationFrameMeta,
  ) => void | Promise<void>;
  /** Called after every completed frame with the current progress. */
  onProgress?: (progress: AnimationProgress) => void;
  /**
   * External cancel check (a screen-level flag); OR-ed with `cancel()`. It is
   * polled between frames — a paused run waits for `cancel()`/`resume()`.
   */
  isCancelled?: () => boolean;
  /**
   * The document whose keyframe tracks (`document.animation`) drive each
   * frame; defaults to the open scene. Track values are shown through the
   * transient `render/trackOverride.ts`, never written to the store. Frame N
   * of the run evaluates the tracks at its expanded path point number.
   */
  document?: SceneDocument;
  /** Test seam: the clock for elapsed/ETA (defaults to `performance.now`). */
  now?: () => number;
}

/**
 * Expand a document's path into one point per frame. A thin wrapper over
 * `expandDocumentPath` so the caller can either render a baked point list (a saved
 * run) or expand the current document first; both go through the same kernel.
 */
export async function expandAnimationFrames(
  document: SceneDocument,
  grid: TerrainGrid | null,
  spacing: number,
): Promise<PathPoint[]> {
  return expandDocumentPath(document, grid, spacing);
}

/**
 * Render a point list to frames, streaming each one to `onFrame`.
 *
 * This is the fire-and-forget form: it returns only the result. The Animation
 * screen uses `createAnimationRun` instead so it can pause and cancel.
 */
export function renderAnimationFrames(options: AnimationRunOptions): Promise<AnimationRunResult> {
  return createAnimationRun(options).promise;
}

interface FrameRange {
  start: number;
  end: number;
  total: number;
  warning: string | null;
  error: string | null;
}

function clampIndex(value: number, last: number): number {
  if (Number.isNaN(value)) return 0;
  if (value === Number.POSITIVE_INFINITY) return last;
  if (value === Number.NEGATIVE_INFINITY) return 0;
  return Math.min(last, Math.max(0, Math.trunc(value)));
}

/**
 * Resolve the requested range against the point list: `startFrame`/`endFrame`
 * are clamped into the list, `count` overrides `endFrame`, and the renderer's
 * 9999-frame cap truncates the tail with a warning. An empty result is an
 * error rather than a throw (`renderAnimationFrames` resolves with it).
 */
function resolveFrameRange(options: AnimationRunOptions, pointCount: number): FrameRange {
  const empty = (error: string): FrameRange => ({
    start: 0,
    end: -1,
    total: 0,
    warning: null,
    error,
  });
  if (pointCount === 0) {
    return empty('the path has no animation frames (it needs at least four control nodes)');
  }
  if (options.count !== undefined) {
    if (!Number.isFinite(options.count) || Math.trunc(options.count) <= 0) {
      return empty('the animation frame range is empty');
    }
  }
  const last = pointCount - 1;
  const start = clampIndex(options.startFrame ?? 0, last);
  const requestedEnd =
    options.count !== undefined
      ? start + Math.trunc(options.count) - 1
      : clampIndex(options.endFrame ?? last, last);
  const end = clampIndex(requestedEnd, last);
  if (end < start) return empty('the animation frame range is empty');

  const requested = end - start + 1;
  if (requested > MAX_ANIMATION_FRAMES) {
    return {
      start,
      end: start + MAX_ANIMATION_FRAMES - 1,
      total: MAX_ANIMATION_FRAMES,
      warning: `the animation caps at ${MAX_ANIMATION_FRAMES} frames; ${requested} were requested`,
      error: null,
    };
  }
  return { start, end, total: requested, warning: null, error: null };
}

function normaliseFrameRate(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_ANIMATION_FRAME_RATE;
  }
  return value;
}

function defaultNow(): number {
  return typeof performance === 'undefined' ? Date.now() : performance.now();
}

/**
 * Create a controllable run. The returned object is valid immediately; the
 * first frame starts on a microtask, so a synchronous `pause()` or `cancel()`
 * takes effect before any pixel is drawn.
 */
export function createAnimationRun(options: AnimationRunOptions): AnimationRun {
  const clock = options.now ?? defaultNow;
  const frameRate = normaliseFrameRate(options.frameRate);
  const supersample = Math.max(1, Math.trunc(options.supersample ?? 1));
  const points = options.points;
  const range = resolveFrameRange(options, points.length);
  const sizeError =
    options.width > 0 && options.height > 0 ? null : 'the animation frame size must be positive';
  const guard = range.error ?? sizeError;

  const progress: AnimationProgress = {
    frame: 0,
    total: guard ? 0 : range.total,
    elapsedMs: 0,
    etaMs: 0,
    fps: 0,
  };

  let done = guard !== null;
  let cancelled = false;
  let paused = false;
  let pauseStartedAt: number | null = null;
  let pausedMs = 0;
  let resumeWaiters: (() => void)[] = [];
  let overrideSet = false;

  const startedAt = clock();

  const activeElapsed = (): number => {
    const now = clock();
    const pausedNow = paused && pauseStartedAt !== null ? Math.max(0, now - pauseStartedAt) : 0;
    return Math.max(0, now - startedAt - pausedMs - pausedNow);
  };

  const isCancelledNow = (): boolean => cancelled || options.isCancelled?.() === true;

  const resume = (): void => {
    if (!paused) return;
    paused = false;
    if (pauseStartedAt !== null) {
      pausedMs += Math.max(0, clock() - pauseStartedAt);
      pauseStartedAt = null;
    }
    const waiters = resumeWaiters;
    resumeWaiters = [];
    for (const waiter of waiters) waiter();
  };

  const pause = (): void => {
    if (paused || done) return;
    paused = true;
    pauseStartedAt = clock();
  };

  const cancel = (): void => {
    if (done) return;
    cancelled = true;
    // Release a paused loop so it can observe the cancel and stop.
    resume();
  };

  const waitWhilePaused = (): Promise<void> => {
    if (!paused) return Promise.resolve();
    return new Promise<void>((resolve) => {
      resumeWaiters.push(resolve);
    });
  };

  const updateProgress = (completed: number): void => {
    const elapsedMs = activeElapsed();
    progress.frame = completed;
    progress.elapsedMs = elapsedMs;
    progress.fps = elapsedMs > 0 ? (completed * 1000) / elapsedMs : 0;
    const remaining = Math.max(0, range.total - completed);
    // ETA from the average cost of the frames that finished; 0 once complete.
    progress.etaMs = completed > 0 && remaining > 0 ? (elapsedMs / completed) * remaining : 0;
  };

  const finish = (
    frames: number,
    outcome: { cancelled?: boolean; error?: string | null } = {},
  ): AnimationRunResult => ({
    frames,
    total: range.total,
    cancelled: outcome.cancelled ?? false,
    error: outcome.error ?? null,
    warning: range.warning,
    elapsedMs: activeElapsed(),
    frameRate,
  });

  const run = async (): Promise<AnimationRunResult> => {
    let rendered = 0;
    // Hold the exclusive final-render slot for the whole export (RV6): a still
    // Render or a script `Render` started during the run waits instead of
    // interleaving tiles on the shared target with the export's frames. The
    // loop calls the viewport hook directly, so it must take the slot itself.
    const releaseSlot = await acquireFinalRenderSlot({ wakeLock: true });
    const lossesAtStart = contextLossCount();
    // Rule 11's forced polygon size also governs the derived maps: the tree
    // shade stamp is gated on `polygon_size`, so building the maps from the
    // document's value (say 2) while every frame draws with 1 would stamp the
    // wrong shade map. The override is transient — the store, the undo history
    // and the document are untouched — and clearing it in the `finally`
    // re-derives the document's own maps, whether the run finished, cancelled
    // or threw. The per-run token keeps an older run's teardown (a new run
    // cancels the previous one and starts at once) from clearing the newer
    // run's override.
    const owner: object = {};
    const exportMode = currentRenderMode();
    const exportFeatures = currentFeatures();
    const trackDocument = options.document ?? useSceneStore.getState().document;
    const useTracks = hasActiveTracks(trackDocument);
    // Its own owner: the map override of a track must not replace the run's
    // forced `polygon_size` entry (entries are per owner and merge).
    const trackOwner: object = {};
    setColorMapsOverride({ polygonSize: ANIMATION_POLYGON_SIZE }, owner);
    // The live preview must not draw between this run's final frames —
    // the wave phase the hook advances after each frame, the maps the override
    // rebuilds and any scene push would otherwise schedule preview frames on
    // the same context. The hook itself is untouched, so the export's frames
    // still render; see `previewSuspend.ts`.
    suspendPreview(owner);
    try {
      for (let index = 0; index < range.total; index += 1) {
        await waitWhilePaused();
        if (isCancelledNow()) return finish(rendered, { cancelled: true });

        // Keyframe tracks (U8): the frame's values are installed first, so a
        // kernel-class track re-derives its map once and the wait below sees it.
        // The document is a snapshot; the store is never written.
        if (useTracks) setTrackFrame(trackDocument, range.start + index, trackOwner);

        // Every derived input must match before the frame is drawn (the same
        // waits the test bridge's `Render` command does). A camera-only frame
        // finds them already settled and pays nothing.
        await whenRenderInputsSettled();

        // A pause during a slow settle holds *before* this frame, and a cancel
        // during it stops without drawing.
        await waitWhilePaused();
        if (isCancelledNow()) return finish(rendered, { cancelled: true });

        const hook = getRenderHook();
        if (!hook) {
          return finish(rendered, {
            error: 'no renderer is registered — the viewport must be mounted',
          });
        }
        const pointIndex = range.start + index;
        const point = points[pointIndex];
        if (!point) {
          return finish(rendered, { error: `the path has no point ${pointIndex}` });
        }

        // Rule 11: the frame's camera, with the forced polygon size. A fresh
        // object per frame is what tells the preview to push the scene again.
        const override: PreviewCameraOverride = {
          ...pathFrameCamera(point),
          polygonSize: ANIMATION_POLYGON_SIZE,
        };
        setPreviewCameraOverride(override);
        overrideSet = true;

        const frame = await hook({
          width: options.width,
          height: options.height,
          final: true,
          // Snapshotted at export start: flipping File ▸ Settings mid-export
          // must not mix Classic and Enhanced frames in one movie.
          mode: exportMode,
          features: exportFeatures,
          supersample,
          // The dither's RNG is restarted from this seed per frame (decision
          // 9): frame N always produces the same noise, and consecutive frames
          // get different patterns like the renderer's advancing RNG.
          ditherSeed: pointIndex,
          // The tree wind advances one frame interval per path point, so frame
          // N always shows the same sway (render/treeWind.ts).
          windTime: pointIndex / frameRate,
          isCancelled: isCancelledNow,
        });
        // A frame that arrives after a cancel is discarded. The hook advances
        // the wave phase only for a render it completed (rule 5), so a discard
        // here never leaves the phase double-stepped.
        if (cancelled || options.isCancelled?.() === true) {
          return finish(rendered, { cancelled: true });
        }
        if (!frame) {
          // A lost GPU context ends the frame with no image: say that, rather
          // than a generic failure. The run's `finally` still releases the
          // slot, the wake lock and the suspension, so the screen is usable.
          return finish(rendered, {
            error:
              contextLossCount() > lossesAtStart
                ? `the graphics context was lost during the export (after ${rendered} frame${rendered === 1 ? '' : 's'}); run it again`
                : 'the renderer returned no frame',
          });
        }

        const meta: AnimationFrameMeta = {
          index,
          point: pointIndex,
          total: range.total,
          frameRate,
        };
        await options.onFrame(frame, index, meta);
        await options.onFrameReady?.(frame, index, meta);

        rendered += 1;
        updateProgress(rendered);
        options.onProgress?.({ ...progress });
      }
      return finish(rendered);
    } finally {
      if (overrideSet) setPreviewCameraOverride(null);
      clearTrackOverride(trackOwner);
      setColorMapsOverride(null, owner);
      // Last: the catch-up frame the resume schedules must see the cleared
      // camera override and the document's own maps, not the last frame's.
      resumePreview(owner);
      // Free the final-render slot only after the export's last frame is done.
      releaseSlot();
      done = true;
    }
  };

  const guardResult: AnimationRunResult | null = guard
    ? {
        frames: 0,
        total: 0,
        cancelled: false,
        error: guard,
        warning: range.warning,
        elapsedMs: 0,
        frameRate,
      }
    : null;

  return {
    promise: guardResult ? Promise.resolve(guardResult) : run(),
    get done() {
      return done;
    },
    get progress() {
      return { ...progress };
    },
    pause,
    resume,
    cancel,
  };
}
