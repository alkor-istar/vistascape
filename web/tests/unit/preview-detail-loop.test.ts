/**
 * The preview loop's scheduling of the adaptive detail build (R4).
 *
 * The renderer-side behaviour is covered in `preview-detail-renderer.test.ts`;
 * here the *policy* is pinned with a recording stand-in for the renderer's
 * detail API, driven through the real frame loop on a fake WebGL2 context:
 *
 *  - nothing starts while the preview is still drawing (camera moving);
 *  - the build starts only after `DETAIL_IDLE_MS` of idle frames;
 *  - a slice is time-bounded, and finishing marks the preview dirty so the
 *    detail mesh is drawn on the next frame;
 *  - a redraw (any scene/camera change) cancels a running build and re-arms the
 *    idle clock, so pointer motion never pays for the build.
 */
import { describe, expect, it } from 'vitest';

import { DETAIL_IDLE_MS, Preview } from '@/render/preview';
import type { PreviewDetailReport, PreviewDetailState } from '@/render/renderer';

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
  return { gl, calls };
}

/** A renderer whose detail API is a recorder; `ready` after `stepsUntilReady`. */
function stand_in(stepsUntilReady: number) {
  const calls: string[] = [];
  let state: PreviewDetailState = 'idle';
  let steps = 0;
  const api = {
    steps,
    get state(): PreviewDetailState {
      return state;
    },
    startPreviewDetail(): boolean {
      if (state === 'building' || state === 'ready') {
        // A caller asking again must not restart anything.
        calls.push('ask');
        return state === 'building';
      }
      calls.push('start');
      state = 'building';
      steps = 0;
      return true;
    },
    stepPreviewDetail(): PreviewDetailReport {
      calls.push('step');
      if (state !== 'building') return { state, triangles: 0, finished: false };
      steps += 1;
      if (steps >= stepsUntilReady) {
        state = 'ready';
        return { state: 'ready', triangles: 1_000, finished: true };
      }
      return { state: 'building', triangles: 0, finished: false };
    },
    cancelPreviewDetail(): void {
      calls.push('cancel');
      if (state === 'building') state = 'idle';
    },
  };
  return { calls, api };
}

/** Build a Preview on a fake context and swap in the stand-in detail API. */
function makePreview(stepsUntilReady: number) {
  const fake = fakeGl();
  const canvas = document.createElement('canvas');
  (canvas as unknown as { getContext: () => unknown }).getContext = () => fake.gl;
  Object.defineProperty(canvas, 'getBoundingClientRect', {
    value: () => ({ width: 320, height: 240, top: 0, left: 0, right: 320, bottom: 240 }),
  });
  const preview = new Preview({ canvas });
  expect(preview.renderer).not.toBeNull();
  const stand = stand_in(stepsUntilReady);
  // The loop's clock: `performance.now` (the slice deadline) keeps the real one.
  const renderer = preview.renderer as unknown as typeof stand.api & {
    render: unknown;
  };
  renderer.startPreviewDetail = stand.api.startPreviewDetail;
  renderer.stepPreviewDetail = stand.api.stepPreviewDetail;
  renderer.cancelPreviewDetail = stand.api.cancelPreviewDetail;
  const frame = (now: number) => (preview as unknown as { frame(now: number): void }).frame(now);
  return { preview, frame, calls: stand.calls };
}

describe('preview detail scheduling', () => {
  it('waits for the idle window before building', () => {
    const { preview, frame, calls } = makePreview(1);
    // First frame: the scene is pushed, so it draws and re-arms the idle clock.
    frame(0);
    expect(calls).toEqual([]);

    frame(DETAIL_IDLE_MS - 1);
    expect(calls).toEqual([]);
    frame(DETAIL_IDLE_MS);
    // Started, and one batch finished the (1-step) stand-in build.
    expect(calls).toEqual(['start', 'step']);
    preview.dispose();
  });

  it('marks the preview dirty when the mesh is ready, and never starts twice', () => {
    const { preview, frame, calls } = makePreview(2);
    frame(0);
    frame(DETAIL_IDLE_MS);
    // The 2-step build fits in the first slice: start, then two batches.
    expect(calls).toEqual(['start', 'step', 'step']);
    // The finished mesh is drawn on the next frame (the swap), and a ready mesh
    // is never built again — the loop still asks, but starts nothing.
    frame(DETAIL_IDLE_MS + 16);
    frame(DETAIL_IDLE_MS * 3);
    expect(calls.filter((call) => call === 'start')).toHaveLength(1);
    expect(calls.filter((call) => call === 'ask').length).toBeGreaterThan(0);
    preview.dispose();
  });

  it('cancels a running build as soon as the scene changes again', () => {
    const { preview, frame, calls } = makePreview(1_000_000);
    frame(0);
    frame(DETAIL_IDLE_MS);
    expect(calls[0]).toBe('start');
    expect(calls.slice(1).every((call) => call === 'step')).toBe(true);

    // A camera move: the preview is invalidated, so the next frame cancels.
    preview.invalidate();
    frame(DETAIL_IDLE_MS + 16);
    expect(calls).toContain('cancel');
    // The idle clock restarts from that redraw.
    const before = calls.length;
    frame(DETAIL_IDLE_MS + 16 + DETAIL_IDLE_MS - 1);
    expect(calls.length).toBe(before);
    frame(DETAIL_IDLE_MS * 3);
    expect(calls.slice(before)[0]).toBe('start');
    expect(calls.slice(before).every((call) => call === 'start' || call === 'step')).toBe(true);
    preview.dispose();
  });
});
