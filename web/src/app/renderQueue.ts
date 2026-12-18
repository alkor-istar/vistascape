/**
 * The render queue runner (usability plan U10).
 *
 * Jobs of `document.renderQueue` run one after another. Each takes the
 * exclusive final-render slot (`acquireFinalRenderSlot`), installs its view as
 * the transient camera override and its look as the transient look override
 * (`withLookInstalled`), waits for the render inputs to settle, renders, then
 * encodes the frame and hands it to the output (a chosen folder, or a ZIP the
 * browser downloads). Both overrides are cleared in `finally`, also on error
 * and on cancel, and the document is never written by a run, so its revisions
 * and the undo history are untouched.
 *
 * Esc (`cancelFinalRender`) or Cancel stops the run after the current tile;
 * Pause holds the run between jobs. State lives here, not in the panel, so a
 * run survives closing it.
 */
import { create } from 'zustand';

import {
  acquireFinalRenderSlot,
  finalRenderCancelled,
  getRenderHook,
  resetFinalRenderCancel,
  whenRenderInputsSettled,
  type RenderHook,
} from '@/app/renderHook';
import { pushToast } from '@/app/ui';
import { frameThumbnail, frameToBytes } from '@/io/frameBytes';
import { createFallbackZipOutput } from '@/app/frameOutput';
import { openDirectorySink, supportsDirectoryPicker } from '@/io/fileAccess';
import { createDirectoryFrameOutput, type ScriptFrameOutput } from '@/io/scriptOutput';
import { currentFeatures, resolveFeatures, type FeatureFlags } from '@/render/features';
import { withLookInstalled } from '@/render/lookOverride';
import { setPreviewCameraOverride, type PreviewCameraOverride } from '@/render/previewCamera';
import type { RenderedFrame } from '@/render/final';
import { headingPitchFrom } from '@/scene/derived';
import type { RenderQueueItem, SceneDocument } from '@/scene/document';
import type { LookPreset } from '@/scene/document';
import { queueFileNames, resolveQueueLook, resolveQueueView } from '@/scene/renderQueue';
import { useSceneStore } from '@/scene/store';
import { useLooksUi } from '@/app/looks';

/** Whether the queue panel is open (the menu and the palette toggle it). */
export const useRenderQueueUi = create<{ open: boolean; toggle: () => void; close: () => void }>()(
  (set, get) => ({
    open: false,
    toggle: () => set({ open: !get().open }),
    close: () => set({ open: false }),
  }),
);

export type JobStatus = 'pending' | 'running' | 'done' | 'error' | 'cancelled';

export interface QueueRunState {
  running: boolean;
  paused: boolean;
  /** Status of each job of the run (or the last run), by job id. */
  status: Record<string, JobStatus>;
  errors: Record<string, string>;
  /** Object URLs of the small previews, by job id. */
  thumbs: Record<string, string>;
  current: string | null;
  /** Progress of the running job, 0..1. */
  fraction: number;
  /** The last run's result line. */
  message: string | null;
}

const IDLE: QueueRunState = {
  running: false,
  paused: false,
  status: {},
  errors: {},
  thumbs: {},
  current: null,
  fraction: 0,
  message: null,
};

export const useQueueRun = create<QueueRunState>()(() => IDLE);

/** What the runner talks to; the tests replace it with fakes. */
export interface QueueDeps {
  acquireSlot: () => Promise<() => void>;
  resetCancel: () => void;
  globalCancelled: () => boolean;
  settle: () => Promise<void>;
  getHook: () => RenderHook | null;
  setCamera: (camera: PreviewCameraOverride | null) => void;
  withLook: <T>(look: LookPreset | null, owner: object, task: () => Promise<T>) => Promise<T>;
  encode: (frame: RenderedFrame, format: RenderQueueItem['format']) => Promise<Uint8Array>;
  thumbnail: (frame: RenderedFrame) => Promise<string | null>;
  document: () => SceneDocument;
  userLooks: () => readonly LookPreset[];
  features: (mode: RenderQueueItem['mode']) => FeatureFlags;
}

/** The Enhanced switches the user chose, or the defaults when none are on. */
function featuresFor(mode: RenderQueueItem['mode']): FeatureFlags {
  if (mode === 'classic') return resolveFeatures(false);
  const chosen = currentFeatures();
  return Object.values(chosen).some(Boolean) ? chosen : resolveFeatures(true);
}

export const defaultQueueDeps: QueueDeps = {
  acquireSlot: () => acquireFinalRenderSlot({ wakeLock: true }),
  resetCancel: resetFinalRenderCancel,
  globalCancelled: finalRenderCancelled,
  settle: whenRenderInputsSettled,
  getHook: getRenderHook,
  setCamera: setPreviewCameraOverride,
  withLook: withLookInstalled,
  encode: frameToBytes,
  thumbnail: async (frame) => {
    try {
      return await frameThumbnail(frame);
    } catch {
      return null;
    }
  },
  document: () => useSceneStore.getState().document,
  userLooks: () => useLooksUi.getState().userLooks,
  features: featuresFor,
};

/** The camera override a saved view stands for. */
export function viewCamera(view: {
  camera_position: readonly [number, number, number];
  target_position: readonly [number, number, number];
  bank: number;
  focal_length: number;
}): PreviewCameraOverride {
  const { heading, pitch } = headingPitchFrom(view.camera_position, view.target_position);
  return {
    position: [...view.camera_position],
    bank: view.bank,
    heading,
    pitch,
    focalLength: view.focal_length,
  };
}

let cancelRun = false;
let resumeWaiters: Array<() => void> = [];
let activeRun = false;

const setRun = (patch: Partial<QueueRunState>): void => useQueueRun.setState(patch);

function patchJob(id: string, status: JobStatus, error?: string): void {
  const state = useQueueRun.getState();
  const errors = { ...state.errors };
  if (error === undefined) delete errors[id];
  else errors[id] = error;
  setRun({ status: { ...state.status, [id]: status }, errors });
}

function revokeThumbs(): void {
  for (const url of Object.values(useQueueRun.getState().thumbs)) {
    if (url.startsWith('blob:')) URL.revokeObjectURL(url);
  }
}

/** Stop the run after the current tile; remaining jobs stay unrendered. */
export function cancelQueue(): void {
  cancelRun = true;
  resumeQueue();
}

export function pauseQueue(): void {
  if (useQueueRun.getState().running) setRun({ paused: true });
}

export function resumeQueue(): void {
  setRun({ paused: false });
  const waiters = resumeWaiters;
  resumeWaiters = [];
  for (const waiter of waiters) waiter();
}

async function waitWhilePaused(): Promise<void> {
  while (useQueueRun.getState().paused && !cancelRun) {
    await new Promise<void>((resolve) => resumeWaiters.push(resolve));
  }
}

export interface QueueOutcome {
  done: number;
  failed: number;
  cancelled: boolean;
  /** The output's result line, when it finished. */
  summary: string | null;
}

/**
 * Run `queue` into `output`. Resolves with the outcome; never throws for a
 * failed job (it is marked and the run goes on).
 */
export async function runRenderQueue(
  queue: readonly RenderQueueItem[],
  output: ScriptFrameOutput,
  deps: QueueDeps = defaultQueueDeps,
): Promise<QueueOutcome> {
  if (activeRun) throw new Error('a render queue is already running');
  activeRun = true;
  cancelRun = false;
  revokeThumbs();
  const owner = {};
  const names = queueFileNames(queue);
  const status: Record<string, JobStatus> = {};
  for (const job of queue) status[job.id] = 'pending';
  useQueueRun.setState({ ...IDLE, running: true, status });
  let done = 0;
  let failed = 0;
  let cancelled = false;
  let summary: string | null = null;
  try {
    for (const [index, job] of queue.entries()) {
      await waitWhilePaused();
      if (cancelRun) break;
      setRun({ current: job.id, fraction: 0 });
      patchJob(job.id, 'running');
      const release = await deps.acquireSlot();
      try {
        deps.resetCancel();
        const document = deps.document();
        const view = resolveQueueView(document, job.view);
        if (job.view !== 'current' && !view) throw new Error('the saved view no longer exists');
        const look = job.look ? resolveQueueLook(document, job.look, deps.userLooks()) : null;
        if (job.look && !look) throw new Error('the look is not available');
        const hook = deps.getHook();
        if (!hook) throw new Error('no renderer is available');
        if (view) deps.setCamera(viewCamera(view));
        const frame = await deps.withLook(look, owner, async () => {
          await deps.settle();
          return hook({
            width: job.size[0],
            height: job.size[1],
            final: true,
            mode: job.mode,
            features: deps.features(job.mode),
            supersample: job.supersample,
            onProgress: (fraction) => setRun({ fraction }),
            isCancelled: () => cancelRun || deps.globalCancelled(),
          });
        });
        if (cancelRun || deps.globalCancelled() || !frame) {
          cancelled = true;
          cancelRun = true;
          patchJob(job.id, 'cancelled');
          break;
        }
        await output.add(names[index]!, await deps.encode(frame, job.format));
        const thumb = await deps.thumbnail(frame);
        if (thumb) setRun({ thumbs: { ...useQueueRun.getState().thumbs, [job.id]: thumb } });
        done += 1;
        patchJob(job.id, 'done');
      } catch (error) {
        failed += 1;
        patchJob(job.id, 'error', error instanceof Error ? error.message : String(error));
      } finally {
        deps.setCamera(null);
        release();
      }
    }
    cancelled = cancelled || cancelRun;
    if (cancelled) {
      await output.abort();
      const state = useQueueRun.getState();
      const next = { ...state.status };
      for (const job of queue) if (next[job.id] === 'pending') next[job.id] = 'cancelled';
      setRun({ status: next });
    } else {
      summary = await output.finish();
    }
    return { done, failed, cancelled, summary };
  } finally {
    activeRun = false;
    cancelRun = false;
    resumeWaiters = [];
    setRun({ running: false, paused: false, current: null, fraction: 0 });
  }
}

// --- the destination ------------------------------------------------------------

type OutputFactory = () => Promise<ScriptFrameOutput | null>;
let outputFactory: OutputFactory | null = null;

/** Replace the destination chooser (the test bridge supplies an in-memory one). */
export function setQueueOutputFactory(factory: OutputFactory | null): void {
  outputFactory = factory;
}

/**
 * Choose where the files go: a folder when the browser can pick one (this must
 * run inside the click that starts the queue), otherwise a ZIP that is
 * downloaded when the run ends. Null when the user dismissed the picker.
 */
export async function openQueueOutput(
  zipName = 'vistascape-renders.zip',
): Promise<ScriptFrameOutput | null> {
  if (outputFactory) return outputFactory();
  if (supportsDirectoryPicker()) {
    const sink = await openDirectorySink();
    return sink ? createDirectoryFrameOutput(sink) : null;
  }
  return createFallbackZipOutput(zipName);
}

/** Start the document's queue from a click: pick the destination, run, report. */
export async function startQueue(): Promise<QueueOutcome | null> {
  const queue = useSceneStore.getState().document.renderQueue ?? [];
  if (queue.length === 0 || activeRun) return null;
  const output = await openQueueOutput();
  if (!output) return null;
  try {
    const outcome = await runRenderQueue(queue, output);
    const message = outcome.cancelled
      ? 'Render queue cancelled'
      : (outcome.summary ?? 'Render queue finished') +
        (outcome.failed > 0 ? ` (${outcome.failed} failed)` : '');
    setRun({ message });
    pushToast({ tone: outcome.failed > 0 || outcome.cancelled ? 'info' : 'success', message });
    return outcome;
  } catch (error) {
    const message = `Render queue failed: ${error instanceof Error ? error.message : String(error)}`;
    setRun({ message });
    pushToast({ tone: 'error', message });
    return null;
  }
}
