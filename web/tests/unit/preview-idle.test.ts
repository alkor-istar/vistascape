/**
 * Render on demand with a stopped idle loop (plan 5.3), page visibility and
 * the wake lock.
 *
 * The preview stops its rAF loop once the frame is clean and no detail build is
 * pending, reports "idle", and every input wakes it again. An owner's explicit
 * stop (suspension) is not undone by a wake. Hiding the page suspends the
 * preview through the `visibility` token.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { holdWakeLock, wakeLockSupported, type WakeLockHost } from '@/app/wakeLock';
import { DETAIL_IDLE_MS, Preview, type PreviewStats } from '@/render/preview';
import {
  VISIBILITY_OWNER,
  bindPageVisibility,
  bindPreviewSuspension,
  isPageHidden,
  isPreviewSuspended,
  resetPreviewSuspension,
} from '@/render/previewSuspend';
import { setPreviewCameraOverride } from '@/render/previewCamera';
import { useSceneStore } from '@/scene/store';

function fakeGl() {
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
  let created = 0;
  return new Proxy(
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
          created += 1;
          if (prop.startsWith('create')) return { id: created, kind: prop };
          return handlers[prop]?.(...args);
        };
      },
    },
  ) as unknown as WebGL2RenderingContext;
}

function makePreview(onStats?: (stats: PreviewStats) => void) {
  const gl = fakeGl();
  const canvas = document.createElement('canvas');
  (canvas as unknown as { getContext: () => unknown }).getContext = () => gl;
  Object.defineProperty(canvas, 'getBoundingClientRect', {
    value: () => ({ width: 320, height: 240, top: 0, left: 0, right: 320, bottom: 240 }),
  });
  const preview = new Preview({ canvas, onStats });
  expect(preview.renderer).not.toBeNull();
  return preview;
}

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
    queued: () => queued !== null,
    step(now: number): boolean {
      const callback = queued;
      queued = null;
      callback?.(now);
      return queued !== null;
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  setPreviewCameraOverride(null);
  resetPreviewSuspension();
});

describe('the idle preview loop', () => {
  it('stops once the frame is clean and nothing is pending, and says idle', () => {
    const raf = manualRaf();
    const seen: PreviewStats[] = [];
    const preview = makePreview((stats) => seen.push(stats));
    preview.start();

    // The first frame draws; the loop keeps going while the idle clock runs.
    expect(raf.step(0)).toBe(true);
    expect(raf.step(DETAIL_IDLE_MS - 1)).toBe(true);
    // Past the idle window there is no detail build to start: the loop stops.
    expect(raf.step(DETAIL_IDLE_MS + 1)).toBe(false);
    expect(raf.queued()).toBe(false);
    expect(seen[seen.length - 1]?.idle).toBe(true);
    expect(seen[seen.length - 1]?.fps).toBe(0);
    preview.dispose();
  });

  it('wakes on invalidate, a scene change and a camera override', () => {
    const raf = manualRaf();
    const preview = makePreview();
    preview.start();
    raf.step(0);
    raf.step(DETAIL_IDLE_MS + 1);
    expect(raf.queued()).toBe(false);

    preview.invalidate();
    expect(raf.queued()).toBe(true);
    raf.step(1000);
    raf.step(1000 + DETAIL_IDLE_MS + 1);
    expect(raf.queued()).toBe(false);

    useSceneStore.getState().update((draft) => {
      draft.settings.bank = 7;
    });
    expect(raf.queued()).toBe(true);
    raf.step(3000);
    raf.step(3000 + DETAIL_IDLE_MS + 1);
    expect(raf.queued()).toBe(false);

    setPreviewCameraOverride({ position: [0, 0, 10], bank: 0, heading: 0, pitch: 0 });
    expect(raf.queued()).toBe(true);
    preview.dispose();
  });

  it('does not restart a preview its owner stopped', () => {
    const raf = manualRaf();
    const preview = makePreview();
    preview.start();
    raf.step(0);
    preview.stop();
    preview.invalidate();
    expect(raf.queued()).toBe(false);
    // The owner's start() resumes it with the pending dirty flag.
    preview.start();
    expect(raf.queued()).toBe(true);
    preview.dispose();
  });

  it('does not wake a disposed preview', () => {
    const raf = manualRaf();
    const preview = makePreview();
    preview.start();
    preview.dispose();
    preview.invalidate();
    expect(raf.queued()).toBe(false);
  });
});

describe('page visibility', () => {
  function fakeDocument(state: 'visible' | 'hidden') {
    const target = new EventTarget();
    const doc = Object.assign(target, { visibilityState: state }) as unknown as Document;
    return {
      doc,
      set(next: 'visible' | 'hidden') {
        (doc as unknown as { visibilityState: string }).visibilityState = next;
        target.dispatchEvent(new Event('visibilitychange'));
      },
    };
  }

  it('suspends the preview while hidden and resumes it when visible', () => {
    const fake = fakeDocument('visible');
    const unbind = bindPageVisibility(fake.doc);
    expect(isPreviewSuspended()).toBe(false);
    fake.set('hidden');
    expect(isPageHidden(fake.doc)).toBe(true);
    expect(isPreviewSuspended()).toBe(true);
    fake.set('visible');
    expect(isPreviewSuspended()).toBe(false);
    unbind();
  });

  it('starts suspended when bound to a hidden page and releases on unbind', () => {
    const fake = fakeDocument('hidden');
    const unbind = bindPageVisibility(fake.doc);
    expect(isPreviewSuspended()).toBe(true);
    unbind();
    expect(isPreviewSuspended()).toBe(false);
  });

  it('stops a bound preview loop while hidden (no rAF churn) and catches up after', () => {
    const raf = manualRaf();
    const preview = makePreview();
    const fake = fakeDocument('visible');
    vi.stubGlobal('document', fake.doc);
    const unbind = bindPreviewSuspension(preview);
    raf.step(0);
    fake.set('hidden');
    expect(raf.queued()).toBe(false);
    fake.set('visible');
    expect(raf.queued()).toBe(true);
    unbind();
    preview.dispose();
    expect(VISIBILITY_OWNER).toBeTruthy();
  });
});

describe('screen wake lock', () => {
  function fakeHost(options: { visible?: boolean; reject?: boolean } = {}) {
    const events = new EventTarget();
    const sentinels: { released: boolean }[] = [];
    const requests: string[] = [];
    const doc = Object.assign(events, {
      visibilityState: options.visible === false ? 'hidden' : 'visible',
    });
    const host = {
      navigator: {
        wakeLock: {
          request: async (type: 'screen') => {
            requests.push(type);
            if (options.reject) throw new Error('denied');
            const sentinel = { released: false };
            sentinels.push(sentinel);
            return {
              release: async () => {
                sentinel.released = true;
              },
            };
          },
        },
      },
      document: doc,
    } as unknown as WakeLockHost;
    return { host, sentinels, requests, doc };
  }

  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  it('is a feature-detected no-op without the API', () => {
    expect(wakeLockSupported({})).toBe(false);
    expect(() => holdWakeLock({})()).not.toThrow();
  });

  it('holds a lock until released, once', async () => {
    const fake = fakeHost();
    const release = holdWakeLock(fake.host);
    await settle();
    expect(fake.requests).toEqual(['screen']);
    expect(fake.sentinels[0]!.released).toBe(false);
    release();
    release();
    await settle();
    expect(fake.sentinels[0]!.released).toBe(true);
  });

  it('releases a lock that resolves after the release', async () => {
    const fake = fakeHost();
    holdWakeLock(fake.host)();
    await settle();
    expect(fake.sentinels.every((sentinel) => sentinel.released)).toBe(true);
  });

  it('re-requests after the page was hidden and shown again', async () => {
    const fake = fakeHost();
    const release = holdWakeLock(fake.host);
    await settle();
    (fake.doc as unknown as { visibilityState: string }).visibilityState = 'hidden';
    fake.doc.dispatchEvent(new Event('visibilitychange'));
    (fake.doc as unknown as { visibilityState: string }).visibilityState = 'visible';
    fake.doc.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect(fake.requests).toHaveLength(2);
    release();
    await settle();
    // The first sentinel was dropped by the browser on hide; the live one is released.
    expect(fake.sentinels[1]!.released).toBe(true);
  });

  it('swallows a denied request', async () => {
    const fake = fakeHost({ reject: true });
    const release = holdWakeLock(fake.host);
    await settle();
    expect(() => release()).not.toThrow();
  });
});
