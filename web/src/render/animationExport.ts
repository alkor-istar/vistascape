/**
 * Animation export orchestration: the frame loop plus an output
 * writer, streamed together.
 *
 * `createAnimationExport` is what the Animation screen drives:
 *
 *   const export = createAnimationExport({ points, width, height, format, ... });
 *   const outcome = await export.promise;   // never rejects
 *   if (outcome === null) …cancelled…
 *   if (isAnimationExportError(outcome)) show(outcome.error);
 *   else saveFile(outcome.fileName, outcome.bytes, …);
 *
 * Frame N goes to the writer as soon as the renderer returns it (`onFrame` is
 * awaited before frame N+1 starts), so a 9999-frame run holds one frame of
 * pixels. The finished container either comes back in `bytes` (the in-memory
 * path, used without File System Access) or was streamed to `options.sink`
 * (opened by the screen before the run); this module only owns the sink's
 * abort on failure and its close through the writer.
 *
 * Failures (no renderer, an empty path, a WebCodecs/encoder error, an
 * unsupported codec) resolve with `{ error }` rather than rejecting, so the
 * screen always has a message to show. `null` means the run was cancelled.
 */
import type { AnimationSink } from '@/io/animationSink';
import type {
  AnimationFormat,
  AnimationFormatSupport,
  AnimationFrameWriter,
} from '@/io/animationWriters';
import {
  ANIMATION_EXTENSION,
  ANIMATION_FORMAT_LABEL,
  ANIMATION_MIME,
  animationFormatSupport,
  type AnimationProbeSize,
  createAnimationWriter,
  sanitiseAnimationBase,
} from '@/io/animationWriters';
import type { PathPoint } from '@/scene/pathGeometry';

import type { AnimationFrameMeta, AnimationProgress, AnimationRun } from './animationLoop';
import { createAnimationRun } from './animationLoop';
import type { RenderedFrame } from './final';

export { animationFormatSupport, type AnimationFormatSupport } from '@/io/animationWriters';

/** A finished export: the file to save and what it contains. */
export interface AnimationExportResult {
  /**
   * The finished file for the in-memory path, or null when it was streamed to
   * the caller's `sink` (which `finish()` already closed).
   */
  bytes: Uint8Array | null;
  /** True when the bytes went to the sink instead of coming back here. */
  streamed: boolean;
  /** File size in bytes (the sink's high-water mark when streamed). */
  size: number;
  /** `<base>.<ext>` — the name the screen should suggest to `saveFile`. */
  fileName: string;
  /** MIME type of the container (`application/zip`, `video/webm`, `video/mp4`). */
  mime: string;
  /** Frames that made it into the file. */
  frames: number;
  /** Non-fatal note from the loop (a range clamped to the 9999-frame cap). */
  warning: string | null;
  /** Active run time, paused time excluded. */
  elapsedMs: number;
}

/** The run produced no file; `error` is ready to show to the user. */
export interface AnimationExportError {
  error: string;
  /** Frames rendered before the failure (0 when nothing ran). */
  frames: number;
  /** Non-fatal note from the loop, if it got that far. */
  warning: string | null;
}

/** The export's outcome: a file, a cancellable failure, or nothing (cancel). */
export type AnimationExportOutcome = AnimationExportResult | AnimationExportError;

/** Narrowing helper for `AnimationExportOutcome` (see the module comment). */
export function isAnimationExportError(
  outcome: AnimationExportOutcome,
): outcome is AnimationExportError {
  return 'error' in outcome;
}

/** What the export needs from the document/UI. */
export interface AnimationExportOptions {
  /** The expanded path: one point per frame (`expandAnimationFrames`). */
  points: readonly PathPoint[];
  /** Frame size in device pixels (the final render's `image_size`). */
  width: number;
  height: number;
  /** Supersampling factor (1 off, 2 or 4); defaults to 1. */
  supersample?: number;
  /** Output container (User input 2). */
  format: AnimationFormat;
  /** Playback frame rate: the video's fps and the frame timestamps. */
  frameRate: number;
  /** File stem; sanitised, default `animation`. */
  base?: string;
  /** First expanded point to render (0-based, inclusive). */
  startFrame?: number;
  /** Last expanded point to render (inclusive). */
  endFrame?: number;
  /** Alternative to `endFrame`: how many points from `startFrame`. */
  count?: number;
  /** Forwarded from the loop after every completed frame. */
  onProgress?: (progress: AnimationProgress) => void;
  /** External cancel check, OR-ed with `cancel()`. */
  isCancelled?: () => boolean;
  /** Called after a frame has been appended to the writer. */
  onFrameSaved?: (index: number, meta: AnimationFrameMeta) => void;
  /**
   * Called with the frame itself as soon as it is rendered, before it reaches
   * the writer. The Animation screen uses it for the live thumbnail; the frame
   * is still valid here (the renderer reuses the pixels afterwards).
   */
  onFrame?: (frame: RenderedFrame, index: number, meta: AnimationFrameMeta) => void;
  /**
   * Test seam: replaces `animationFormatSupport`. The real probe asks
   * `VideoEncoder.isConfigSupported`, which jsdom cannot answer.
   */
  support?: (size?: AnimationProbeSize) => Promise<AnimationFormatSupport>;
  /**
   * Test seam: build the writer directly. Providing it skips the codec
   * support probe (the injected writer is taken to be usable), which is how
   * the unit tests observe the streaming order without WebCodecs.
   */
  writerFactory?: (config: {
    format: AnimationFormat;
    base: string;
    width: number;
    height: number;
    frameRate: number;
    sink?: AnimationSink;
  }) => AnimationFrameWriter;
  /**
   * Open the destination before the run (File System Access): the writer then
   * streams into it and `finish()` returns null. Without a sink the finished
   * bytes come back in the result. The export aborts the sink on cancel and on
   * any failure before `finish()`; `finish()` closes it on success.
   */
  sink?: AnimationSink;
}

/** The control object the Animation screen drives. */
export interface AnimationExport {
  /** Resolves when the export ends; never rejects. Null means cancelled. */
  readonly promise: Promise<AnimationExportOutcome | null>;
  /** The latest progress snapshot (zeroed before the first frame). */
  readonly progress: AnimationProgress;
  /** Stop before the next frame; a frame already rendering finishes. */
  pause(): void;
  /** Continue after `pause()`. */
  resume(): void;
  /** Stop now: the frame aborts between tiles and the output is discarded. */
  cancel(): void;
}

function normaliseFrameRate(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 15;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Stream a frame range into one container. The returned object is valid
 * immediately; the first frame starts on a microtask, so a synchronous
 * `pause()`/`cancel()` still takes effect.
 */
export function createAnimationExport(options: AnimationExportOptions): AnimationExport {
  const format = options.format;
  const base = sanitiseAnimationBase(options.base);
  const frameRate = normaliseFrameRate(options.frameRate);
  const fileName = `${base}.${ANIMATION_EXTENSION[format]}`;
  const mime = ANIMATION_MIME[format];

  let cancelled = false;
  let pauseRequested = false;
  let run: AnimationRun | null = null;
  let writer: AnimationFrameWriter | null = null;
  let progress: AnimationProgress = { frame: 0, total: 0, elapsedMs: 0, etaMs: 0, fps: 0 };

  const isCancelled = (): boolean => cancelled || options.isCancelled?.() === true;

  /** Discard the picked destination (a failed run must leave no partial file). */
  const abortSink = async (): Promise<void> => {
    if (!options.sink) return;
    try {
      await options.sink.abort();
    } catch {
      // A sink's teardown must not mask the error the user needs to see.
    }
  };

  const promise = (async (): Promise<AnimationExportOutcome | null> => {
    if (cancelled) {
      await abortSink();
      return null;
    }
    try {
      // Codec support first: a browser without WebCodecs (or without H.264)
      // must fail with a sentence, not an encoder exception.
      if (format !== 'png-zip' && !options.writerFactory) {
        const support = await (options.support ?? animationFormatSupport)({
          width: options.width,
          height: options.height,
          frameRate,
        });
        if (cancelled) {
          await abortSink();
          return null;
        }
        if (!support[format]) {
          await abortSink();
          return {
            error: `${ANIMATION_FORMAT_LABEL[format]} encoding is not supported in this browser${
              format === 'mp4' ? ' (no usable H.264 encoder)' : ''
            }`,
            frames: 0,
            warning: null,
          };
        }
      }
      if (cancelled) {
        await abortSink();
        return null;
      }

      writer =
        options.writerFactory?.({
          format,
          base,
          width: options.width,
          height: options.height,
          frameRate,
          sink: options.sink,
        }) ??
        createAnimationWriter({
          format,
          base,
          width: options.width,
          height: options.height,
          frameRate,
          sink: options.sink,
        });

      let saved = 0;
      run = createAnimationRun({
        points: options.points,
        width: options.width,
        height: options.height,
        supersample: options.supersample,
        frameRate,
        startFrame: options.startFrame,
        endFrame: options.endFrame,
        count: options.count,
        isCancelled,
        onFrame: async (frame, index, meta) => {
          options.onFrame?.(frame, index, meta);
          await writer!.add(index, frame);
          saved += 1;
          options.onFrameSaved?.(index, meta);
        },
        onProgress: (snapshot) => {
          progress = snapshot;
          options.onProgress?.(snapshot);
        },
      });
      if (pauseRequested) run.pause();

      const result = await run.promise;
      if (result.cancelled || cancelled) {
        await writer.cancel();
        return null;
      }
      if (result.error) {
        await writer.cancel();
        return { error: result.error, frames: saved, warning: result.warning };
      }

      let bytes: Uint8Array | null;
      try {
        bytes = await writer.finish();
      } catch (error) {
        await writer.cancel();
        return { error: errorMessage(error), frames: saved, warning: result.warning };
      }
      return {
        bytes,
        streamed: bytes === null,
        size: bytes ? bytes.length : (options.sink?.length ?? 0),
        fileName,
        mime,
        frames: saved,
        warning: result.warning,
        elapsedMs: result.elapsedMs,
      };
    } catch (error) {
      if (writer) await writer.cancel();
      else await abortSink();
      return { error: errorMessage(error), frames: progress.frame, warning: null };
    }
  })();

  return {
    promise,
    get progress() {
      return { ...progress };
    },
    pause: () => {
      pauseRequested = true;
      run?.pause();
    },
    resume: () => {
      pauseRequested = false;
      run?.resume();
    },
    cancel: () => {
      cancelled = true;
      // The loop's own cancel stops the current frame and ends the run; the
      // body then cancels the writer. Cancelling the writer here would close
      // the encoder under a `finish()` that is already flushing a complete run.
      run?.cancel();
    },
  };
}
