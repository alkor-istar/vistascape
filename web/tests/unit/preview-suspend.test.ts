/**
 * AN3: the viewport preview is suspended while an animation export runs.
 *
 * The export and the preview share one WebGL2 context. Between two final
 * frames the wave phase the hook advances (rule 5), the re-derived maps and
 * ordinary scene/camera pushes would otherwise schedule preview draws that
 * compete with the export for the GPU and the canvas, so the run suspends the
 * preview for its whole length (`render/previewSuspend.ts`) and the viewport
 * binds its loop to that flag (`bindPreviewSuspension`).
 *
 * What is pinned here:
 *
 *  - the store: suspend/resume, idempotence, owner tokens (a token that was
 *    never suspended cannot resume the preview; overlapping runs nest) and
 *    subscribers;
 *  - the loop seam: while suspended the loop is *stopped* (no rAF churn) and
 *    nothing invalidates it, so a scene/camera push cannot draw; clearing the
 *    suspension invalidates and restarts it exactly once — the catch-up frame;
 *  - the real `Preview`: bound to the store, a camera push while suspended
 *    queues no frame and draws nothing, and clearing the suspension queues the
 *    one catch-up frame that pushes the scene and draws;
 *  - the run's own use of it: suspended for the whole run, resumed on finish,
 *    on cancel and on error, with the camera override cleared in the same
 *    teardown so the catch-up draws the document's camera.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import type * as RenderHookModule from '@/app/renderHook';
import { setRenderHook } from '@/app/renderHook';
import { createAnimationRun, type AnimationRun } from '@/render/animationLoop';
import type { RenderedFrame } from '@/render/final';
import { getPreviewCameraOverride, setPreviewCameraOverride } from '@/render/previewCamera';
import { Preview } from '@/render/preview';
import {
  bindPreviewSuspension,
  isPreviewSuspended,
  resetPreviewSuspension,
  resumePreview,
  subscribePreviewSuspension,
  suspendPreview,
  type SuspendedPreviewLoop,
} from '@/render/previewSuspend';
import { resetColorMaps } from '@/scene/colorMaps';
import { createDefaultDocument } from '@/scene/document';
import type { PathPoint } from '@/scene/pathGeometry';
import { useSceneStore } from '@/scene/store';

// The run's pre-frame waits are the render bridge's; the kernel-bound settles
// are covered elsewhere (`animation-loop.test.ts`), so they are no-ops here and
// the run's teardown is what these tests exercise.
vi.mock('@/app/renderHook', async (importOriginal) => ({
  ...(await importOriginal<typeof RenderHookModule>()),
  whenRenderInputsSettled: async () => {},
}));

afterEach(() => {
  vi.unstubAllGlobals();
  setRenderHook(null);
  setPreviewCameraOverride(null);
  resetPreviewSuspension();
  useSceneStore.getState().replaceDocument(createDefaultDocument());
  // A hard reset drops any derivation override a failed assertion left in.
  resetColorMaps();
});

/** A recorder standing in for the viewport's preview loop. */
function fakeLoop(): SuspendedPreviewLoop & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    stop: () => void calls.push('stop'),
    start: () => void calls.push('start'),
    invalidate: () => void calls.push('invalidate'),
  };
}

describe('preview suspension store', () => {
  it('is clear to begin with', () => {
    expect(isPreviewSuspended()).toBe(false);
  });

  it('suspends and resumes on the same token', () => {
    const owner = {};
    suspendPreview(owner);
    expect(isPreviewSuspended()).toBe(true);
    resumePreview(owner);
    expect(isPreviewSuspended()).toBe(false);
  });

  it('is idempotent: a repeated suspend or resume notifies nobody', () => {
    const owner = {};
    let notifications = 0;
    const unsubscribe = subscribePreviewSuspension(() => {
      notifications += 1;
    });
    suspendPreview(owner);
    suspendPreview(owner);
    expect(notifications).toBe(1);
    expect(isPreviewSuspended()).toBe(true);

    resumePreview(owner);
    resumePreview(owner);
    expect(notifications).toBe(2);
    expect(isPreviewSuspended()).toBe(false);
    unsubscribe();
  });

  it('ignores a token that was never suspended (an older run’s teardown)', () => {
    const current = {};
    const stale = {};
    suspendPreview(current);
    // The previous run's `finally` runs after the new run suspended.
    resumePreview(stale);
    expect(isPreviewSuspended()).toBe(true);
    resumePreview(current);
    expect(isPreviewSuspended()).toBe(false);
  });

  it('nests overlapping runs and resumes only after the last release', () => {
    const first = {};
    const second = {};
    suspendPreview(first);
    suspendPreview(second);
    resumePreview(first);
    expect(isPreviewSuspended()).toBe(true);
    resumePreview(second);
    expect(isPreviewSuspended()).toBe(false);
  });

  it('resetPreviewSuspension drops every token and notifies once', () => {
    let notifications = 0;
    const unsubscribe = subscribePreviewSuspension(() => {
      notifications += 1;
    });
    suspendPreview({});
    suspendPreview({});
    expect(notifications).toBe(1);
    resetPreviewSuspension();
    expect(isPreviewSuspended()).toBe(false);
    expect(notifications).toBe(2);
    // Clearing twice changes nothing.
    resetPreviewSuspension();
    expect(notifications).toBe(2);
    unsubscribe();
  });
});

describe('the preview loop seam', () => {
  it('starts the loop at bind time when nothing is suspended', () => {
    const loop = fakeLoop();
    const unbind = bindPreviewSuspension(loop);
    expect(loop.calls).toEqual(['invalidate', 'start']);
    unbind();
  });

  it('does not schedule a draw while suspended, and draws once on clear', () => {
    const loop = fakeLoop();
    const unbind = bindPreviewSuspension(loop);
    loop.calls.length = 0;

    const owner = {};
    suspendPreview(owner);
    // Stopped, not merely skipped: no pending rAF is left to tick.
    expect(loop.calls).toEqual(['stop']);

    // A camera push while suspended must not reach the loop; a second token
    // (an overlapping run) is not a transition either.
    setPreviewCameraOverride({ position: [0, 0, 10], bank: 0, heading: 0, pitch: 0 });
    suspendPreview({});
    expect(loop.calls).toEqual(['stop']);

    // The first release still leaves the second token holding it…
    setPreviewCameraOverride(null);
    resumePreview(owner);
    expect(loop.calls).toEqual(['stop']);
    // …and the last one draws the single catch-up frame.
    resetPreviewSuspension();
    expect(loop.calls).toEqual(['stop', 'invalidate', 'start']);
    unbind();
  });

  it('keeps a preview that mounts during a run stopped', () => {
    const owner = {};
    suspendPreview(owner);
    const loop = fakeLoop();
    const unbind = bindPreviewSuspension(loop);
    expect(loop.calls).toEqual(['stop']);
    resumePreview(owner);
    expect(loop.calls).toEqual(['stop', 'invalidate', 'start']);
    unbind();
  });

  it('stops driving the loop once unbound', () => {
    const loop = fakeLoop();
    const unbind = bindPreviewSuspension(loop);
    unbind();
    loop.calls.length = 0;
    const owner = {};
    suspendPreview(owner);
    resumePreview(owner);
    expect(loop.calls).toEqual([]);
  });
});

// --- the real preview loop ------------------------------------------------

type Call = [string, unknown[]];

/** Enough of a WebGL2 context for `Renderer.create` to succeed. */
function fakeGl() {
  const calls: Call[] = [];
  const constants = new Map<string, number>();
  const handlers: Record<string, (...args: unknown[]) => unknown> = {
    isContextLost: () => false,
    getParameter: () => 4096,
    getExtension: () => null,
    getShaderParameter: () => true,
    getProgramParameter: () => true,
    getUniformLocation: (_program, name) => ({ name }),
    getAttribLocation: () => 0,
    getUniformBlockIndex: () => 0,
    checkFramebufferStatus: () => constants.get('FRAMEBUFFER_COMPLETE'),
    getError: () => 0,
  };
  const gl = new Proxy(
    {},
    {
      get(_target, prop: string) {
        if (prop === 'INVALID_INDEX') return 0xffffffff;
        if (prop === 'NO_ERROR') return 0;
        if (/^[A-Z0-9_]+$/.test(prop)) {
          if (!constants.has(prop)) constants.set(prop, constants.size + 1);
          return constants.get(prop);
        }
        return (...args: unknown[]) => {
          calls.push([prop, args]);
          if (prop.startsWith('create')) return { id: calls.length, kind: prop };
          return handlers[prop]?.(...args);
        };
      },
    },
  ) as unknown as WebGL2RenderingContext;
  return gl;
}

function makePreview() {
  const gl = fakeGl();
  const canvas = document.createElement('canvas');
  (canvas as unknown as { getContext: () => unknown }).getContext = () => gl;
  Object.defineProperty(canvas, 'getBoundingClientRect', {
    value: () => ({ width: 320, height: 240, top: 0, left: 0, right: 320, bottom: 240 }),
  });
  const preview = new Preview({ canvas });
  expect(preview.renderer).not.toBeNull();
  return preview;
}

/** A manual rAF: `step(now)` runs the one queued callback. */
function manualRaf() {
  let queued: FrameRequestCallback | null = null;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    queued = callback;
    return 1;
  });
  vi.stubGlobal('cancelAnimationFrame', () => {
    queued = null;
  });
  return {
    /** True when a callback is still queued (the loop is alive). */
    step(now: number): boolean {
      const callback = queued;
      queued = null;
      callback?.(now);
      return queued !== null;
    },
  };
}

describe('the real preview under suspension', () => {
  it('queues no frame while suspended and draws the catch-up frame on clear', () => {
    const raf = manualRaf();
    const preview = makePreview();
    const renderer = preview.renderer!;
    const setScene = vi.spyOn(renderer, 'setScene');
    const render = vi.spyOn(renderer, 'render');

    const unbind = bindPreviewSuspension(preview);
    // Bound and running: the first step draws the initial frame.
    expect(raf.step(0)).toBe(true);
    expect(render).toHaveBeenCalledTimes(1);

    const owner = {};
    suspendPreview(owner);
    // Stopped: nothing is queued, so the loop costs no rAF at all.
    expect(raf.step(16)).toBe(false);

    // A camera push (and a scene push) while suspended draw nothing.
    setPreviewCameraOverride({ position: [0, 0, 10], bank: 0, heading: 0, pitch: 0 });
    useSceneStore.getState().update((draft) => {
      draft.settings.bank = 12;
    });
    expect(raf.step(32)).toBe(false);
    expect(render).toHaveBeenCalledTimes(1);
    expect(setScene).toHaveBeenCalledTimes(1);

    // Clearing the suspension restarts the loop and draws exactly once, with
    // the document's own camera (the override was cleared by the run).
    setPreviewCameraOverride(null);
    resumePreview(owner);
    expect(raf.step(48)).toBe(true);
    expect(render).toHaveBeenCalledTimes(2);
    expect(setScene).toHaveBeenCalledTimes(2);
    expect(raf.step(64)).toBe(true);
    // Settled again: an unchanged scene draws nothing more.
    expect(render).toHaveBeenCalledTimes(2);

    unbind();
    preview.dispose();
  });
});

// --- the animation run ----------------------------------------------------

/** The two-point path a run renders (the expansion itself is not under test). */
const POINTS: PathPoint[] = [
  {
    x: 10,
    y: 20,
    z: 30,
    bank: 1,
    heading: 40,
    pitch: -5,
    targetX: 0,
    targetY: 0,
    targetZ: 0,
    hasTarget: false,
    segment: 0,
  },
  {
    x: 40,
    y: 50,
    z: 60,
    bank: 2,
    heading: 80,
    pitch: 10,
    targetX: 0,
    targetY: 0,
    targetZ: 0,
    hasTarget: false,
    segment: 0,
  },
];

/** What the fake hook saw: the suspension state and the override per frame. */
interface Seen {
  suspended: boolean;
  override: ReturnType<typeof getPreviewCameraOverride>;
}

function rendered(): RenderedFrame {
  return { width: 2, height: 2, dataUrl: 'data:image/png;base64,frame' };
}

function runWithRecorder(outcome: 'finish' | 'cancel' | 'error') {
  const seen: Seen[] = [];
  let cancelRun: (() => void) | null = null;
  setRenderHook(async () => {
    seen.push({ suspended: isPreviewSuspended(), override: getPreviewCameraOverride() });
    if (outcome === 'cancel') cancelRun?.();
    if (outcome === 'error') throw new Error('renderer died');
    return rendered();
  });
  const run: AnimationRun = createAnimationRun({
    points: POINTS,
    width: 8,
    height: 8,
    onFrame: () => {},
  });
  cancelRun = run.cancel;
  return { run, seen };
}

describe('an animation run owns the suspension', () => {
  it('suspends before the first frame and resumes after the last', async () => {
    const { run, seen } = runWithRecorder('finish');
    const result = await run.promise;
    expect(result.frames).toBe(2);
    // Every final frame saw the suspension in force — the hook itself is not
    // gated, only the preview loop.
    expect(seen).toHaveLength(2);
    expect(seen.every((frame) => frame.suspended)).toBe(true);
    // Teardown: the preview is free again and the camera override — the last
    // frame's — is gone, so the catch-up frame draws the document's camera.
    expect(isPreviewSuspended()).toBe(false);
    expect(getPreviewCameraOverride()).toBeNull();
  });

  it('resumes on cancel', async () => {
    const { run } = runWithRecorder('cancel');
    const result = await run.promise;
    expect(result.cancelled).toBe(true);
    expect(isPreviewSuspended()).toBe(false);
    expect(getPreviewCameraOverride()).toBeNull();
  });

  it('resumes when a frame throws', async () => {
    const { run } = runWithRecorder('error');
    await expect(run.promise).rejects.toThrow('renderer died');
    expect(isPreviewSuspended()).toBe(false);
    expect(getPreviewCameraOverride()).toBeNull();
  });

  it('leaves the suspension clear when the range is empty (nothing ran)', async () => {
    setRenderHook(async () => null);
    const run = createAnimationRun({ points: [], width: 8, height: 8, onFrame: () => {} });
    const result = await run.promise;
    expect(result.error).not.toBeNull();
    expect(isPreviewSuspended()).toBe(false);
  });
});
