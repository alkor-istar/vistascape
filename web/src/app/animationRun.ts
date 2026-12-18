/**
 * The animation export run, held at module level so it outlives the Animation
 * screen.
 *
 * The right column mounts only the active screen (and in the narrow layout it
 * lives in a drawer), so a run owned by the screen's component state would be
 * cancelled by a tab switch, closing the drawer or resizing across the layout
 * breakpoint. The run handle, its progress and its outcome live here instead;
 * the screen reads them through `useAnimationRun` and reattaches on remount.
 * Only the screen's Cancel button (or a new run) cancels.
 */
import { useSyncExternalStore } from 'react';

import {
  ANIMATION_EXTENSION,
  sanitiseAnimationBase,
  type AnimationFormat,
} from '@/io/animationWriters';
import { offerHandoff } from '@/app/exportHandoff';
import { openFileSink, saveFile, supportsFileSink, type FileSaveSink } from '@/io/fileAccess';
import { openOpfsSink, supportsOpfsSink, type OpfsSaveSink } from '@/io/opfsSink';
import {
  createAnimationExport,
  isAnimationExportError,
  type AnimationExport,
  type AnimationExportOptions,
  type AnimationExportOutcome,
} from '@/render/animationExport';
import type { AnimationProgress } from '@/render/animationLoop';
import type { RenderedFrame } from '@/render/final';

/** The zeroed progress snapshot before/without a run. */
const NO_ANIMATION_PROGRESS: AnimationProgress = {
  frame: 0,
  total: 0,
  elapsedMs: 0,
  etaMs: 0,
  fps: 0,
};

export interface AnimationRunState {
  running: boolean;
  paused: boolean;
  progress: AnimationProgress;
  previewUrl: string | null;
  result: string | null;
  error: string | null;
  warning: string | null;
}

const IDLE: AnimationRunState = {
  running: false,
  paused: false,
  progress: NO_ANIMATION_PROGRESS,
  previewUrl: null,
  result: null,
  error: null,
  warning: null,
};

let state: AnimationRunState = IDLE;
let run: AnimationExport | null = null;
/** Guards every callback/await against a newer run. */
let token = 0;
const listeners = new Set<() => void>();

function setState(patch: Partial<AnimationRunState>): void {
  state = { ...state, ...patch };
  for (const listener of listeners) listener();
}

export function getAnimationRun(): AnimationRunState {
  return state;
}

function subscribeAnimationRun(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Listen to the run's state without rendering. The shell uses it to announce
 * a finished/failed export (which may complete while another screen is shown)
 * without re-rendering on every progress tick.
 */
export { subscribeAnimationRun };

/** The run's state for a component; re-renders on every change. */
export function useAnimationRun(): AnimationRunState {
  return useSyncExternalStore(subscribeAnimationRun, getAnimationRun, getAnimationRun);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Bytes as a short `12.3 MB` label for the result line. */
export function formatAnimationBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.trunc(bytes)} B`;
  const units = ['KB', 'MB', 'GB'] as const;
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[unit]}`;
}

function formatDescription(format: AnimationFormat): string {
  const label = format === 'png-zip' ? 'PNG sequence' : format === 'webm' ? 'WebM' : 'MP4';
  return `${label} animation`;
}

/** The export options the caller provides (the callbacks are the store's). */
export type AnimationRunOptions = Omit<AnimationExportOptions, 'onProgress' | 'onFrame'>;

/**
 * Start an export (cancelling any running one: the new output replaces it).
 *
 * When the browser has File System Access the destination is picked *before*
 * the run and the writer streams into it, so the file never lives in memory;
 * otherwise the run accumulates bytes and they are saved through `saveFile`
 * when it ends. Either way the save completes whether or not the screen is
 * still mounted.
 */
export function startAnimationRun(options: AnimationRunOptions): void {
  run?.cancel();
  token += 1;
  const mine = token;
  const first = options.startFrame ?? 0;
  const last = options.endFrame ?? options.points.length - 1;
  const total = Math.max(0, last - first + 1);
  setState({ ...IDLE, running: true, progress: { ...NO_ANIMATION_PROGRESS, total } });

  const format = options.format;
  const extension = `.${ANIMATION_EXTENSION[format]}`;
  const suggested = `${sanitiseAnimationBase(options.base)}.${ANIMATION_EXTENSION[format]}`;

  // The picker needs the click's transient activation, so `begin` runs
  // synchronously up to `openFileSink`'s own `showSaveFilePicker` call; only
  // then may it await.
  const begin = async (): Promise<void> => {
    let sink: FileSaveSink | null = null;
    if (supportsFileSink()) {
      try {
        sink = await openFileSink(suggested, extension, formatDescription(format));
      } catch {
        // No usable picker (a missing activation, a permission error): render
        // into memory and let `saveFile` fall back to a download.
        sink = null;
      }
      if (!sink) {
        if (token !== mine) return;
        // The user dismissed the picker: there is nothing to render or save.
        setState({ running: false, paused: false, result: 'Animation cancelled.' });
        return;
      }
    }
    // No save picker (Android): stream into an OPFS file instead of holding
    // the whole container in memory; it is shared or downloaded afterwards.
    let disk: OpfsSaveSink | null = null;
    if (!sink && supportsOpfsSink()) {
      try {
        disk = await openOpfsSink(suggested);
      } catch {
        // OPFS refused (private mode, quota): buffer in memory as before.
        disk = null;
      }
    }
    if (token !== mine) {
      // A newer run (or Cancel) took over while the picker was open.
      await sink?.abort();
      await disk?.abort();
      return;
    }

    const current = createAnimationExport({
      ...options,
      sink: sink ?? disk ?? undefined,
      onProgress: (next) => {
        if (token === mine) setState({ progress: next });
      },
      onFrame: (frame: RenderedFrame) => {
        if (token === mine) setState({ previewUrl: frame.dataUrl });
      },
    });
    run = current;

    void current.promise
      .then(async (outcome: AnimationExportOutcome | null) => {
        if (token !== mine) return;
        run = null;
        if (outcome === null) {
          setState({ running: false, paused: false, result: 'Animation cancelled.' });
          return;
        }
        if (isAnimationExportError(outcome)) {
          setState({
            running: false,
            paused: false,
            error: outcome.error,
            warning: outcome.warning,
          });
          return;
        }
        setState({ running: false, paused: false, warning: outcome.warning });
        const details = `${outcome.frames} frame${outcome.frames === 1 ? '' : 's'} · ${formatAnimationBytes(
          outcome.size,
        )} · ${(outcome.elapsedMs / 1000).toFixed(1)}s`;
        try {
          if (outcome.streamed && disk) {
            const file = await disk.getFile();
            if (token !== mine) return;
            offerHandoff({
              file,
              remove: () => (disk as OpfsSaveSink).remove(),
              message: `${outcome.fileName} is ready`,
              detail: formatAnimationBytes(outcome.size),
            });
            setState({
              result: `Rendered ${outcome.fileName} (${details}); use Share or Save in the notification.`,
            });
            return;
          }
          if (outcome.streamed) {
            // The writer closed the file the picker created; nothing to save.
            setState({ result: `Saved ${sink?.name ?? outcome.fileName} (${details}).` });
            return;
          }
          if (!outcome.bytes) {
            setState({ error: 'The animation file was neither streamed nor returned.' });
            return;
          }
          const saved = await saveFile(
            outcome.fileName,
            outcome.bytes,
            extension,
            formatDescription(format),
          );
          if (token !== mine) return;
          setState({
            result: saved
              ? `Saved ${saved} (${details}).`
              : `Rendered ${details}; the save was cancelled.`,
          });
        } catch (caught) {
          if (token !== mine) return;
          setState({ error: `Saving the animation failed: ${errorMessage(caught)}` });
        }
      })
      .catch((caught: unknown) => {
        // `promise` never rejects by contract; this keeps a future regression
        // visible instead of leaving the screen stuck on "rendering".
        if (token !== mine) return;
        run = null;
        setState({ running: false, paused: false, error: errorMessage(caught) });
      });
  };

  void begin();
}

/** Cancel the running export (the Animation screen's Cancel button). */
export function cancelAnimationRun(announce = true): void {
  const current = run;
  run = null;
  token += 1;
  current?.cancel();
  setState({
    running: false,
    paused: false,
    ...(announce ? { result: 'Animation cancelled.' } : {}),
  });
}

/** Pause/resume the export; the run keeps its own paused bookkeeping. */
export function toggleAnimationPause(): void {
  if (!run) return;
  if (state.paused) {
    run.resume();
    setState({ paused: false });
  } else {
    run.pause();
    setState({ paused: true });
  }
}

/** Test seam: cancel any run and return to the idle state. */
export function resetAnimationRun(): void {
  run?.cancel();
  run = null;
  token += 1;
  setState(IDLE);
}
