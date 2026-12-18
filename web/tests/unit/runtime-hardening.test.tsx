/**
 * Memory and recovery (plan section 6) and context-loss audit (5.2):
 * lane recycling, the clean-exit marker, the autosave flush on long jobs, the
 * beforeunload prompt on touch devices, a final render/export interrupted by a
 * context loss, the texture cap and the undo history's blob ids.
 */
import { render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as RenderHookModule from '@/app/renderHook';
import { finalRenderBusy, renderFinal, setRenderHook } from '@/app/renderHook';
import { recoveredFromAbnormalExit, resetSessionExitForTests } from '@/app/sessionExit';
import { useBeforeUnloadPrompt } from '@/app/useBeforeUnloadPrompt';
import { useToastStore } from '@/app/ui/toasts';
import { flushAutosave, installAutosave } from '@/io/autosave';
import { announceLongJob, subscribeLongJobs } from '@/kernel/jobEvents';
import { renderAnimationFrames } from '@/render/animationLoop';
import { groupTextures } from '@/render/gpu/textures';
import { recordContextLoss, resetTierRuntime } from '@/render/gpu/tierRuntime';
import { isPreviewSuspended } from '@/render/previewSuspend';
import type { PathPoint } from '@/scene/pathGeometry';
import { createDefaultDocument } from '@/scene/document';
import { useSceneStore } from '@/scene/store';
import type { TextureAsset } from '@/scene/textureAssets';

// --- kernel lane recycling ---------------------------------------------------

interface FakeWorkerRecord {
  terminated: boolean;
}
const workers: FakeWorkerRecord[] = [];

class FakeWorker {
  terminated = false;
  constructor() {
    workers.push(this);
  }
  terminate(): void {
    this.terminated = true;
  }
  addEventListener(): void {}
}

vi.mock('comlink', () => ({
  transfer: <T,>(value: T) => value,
  proxy: <T,>(value: T) => value,
  wrap: () =>
    new Proxy(
      {},
      {
        get: () => async () => ({ result: { width: 1, height: 1, data: new Int16Array(1) } }),
      },
    ),
}));

vi.mock('@/app/renderHook', async (importOriginal) => ({
  ...(await importOriginal<typeof RenderHookModule>()),
  whenRenderInputsSettled: async () => {},
}));

const { createKernelClient } = await import('@/kernel/client');

describe('kernel lane recycling', () => {
  beforeEach(() => {
    workers.length = 0;
    vi.stubGlobal('Worker', FakeWorker);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const small = { width: 10, height: 10, data: new Int16Array(100) };
  const big = { width: 2050, height: 2050, data: new Int16Array(1) };

  it('keeps a worker across small jobs', async () => {
    const kernel = createKernelClient();
    await kernel.starMap(1);
    await kernel.colorMap(small, '');
    await kernel.starMap(2);
    expect(workers).toHaveLength(1);
    expect(workers[0]!.terminated).toBe(false);
  });

  it('recycles the lane once a big job is done, and boots a fresh worker lazily', async () => {
    const kernel = createKernelClient();
    await kernel.colorMap(big, '');
    expect(workers).toHaveLength(1);
    expect(workers[0]!.terminated).toBe(true);
    await kernel.starMap(1);
    expect(workers).toHaveLength(2);
    expect(workers[1]!.terminated).toBe(false);
  });

  it('does not recycle while another call is still in flight', async () => {
    const kernel = createKernelClient();
    const first = kernel.colorMap(big, '');
    const second = kernel.starMap(1);
    await Promise.all([first, second]);
    // Both finished: recycled only after the last one settled.
    expect(workers.filter((worker) => worker.terminated)).toHaveLength(1);
  });

  it('recycles an idle lane after the policy delay (low tier)', async () => {
    vi.useFakeTimers();
    const kernel = createKernelClient({
      recycle: { bigJobSamples: Number.POSITIVE_INFINITY, idleMs: () => 30_000 },
    });
    await kernel.starMap(1);
    expect(workers[0]!.terminated).toBe(false);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(workers[0]!.terminated).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    expect(workers[0]!.terminated).toBe(true);
  });

  it('cancels the idle timer when a new call arrives', async () => {
    vi.useFakeTimers();
    const kernel = createKernelClient({
      recycle: { bigJobSamples: Number.POSITIVE_INFINITY, idleMs: () => 1000 },
    });
    await kernel.starMap(1);
    await vi.advanceTimersByTimeAsync(900);
    await kernel.starMap(2);
    await vi.advanceTimersByTimeAsync(900);
    expect(workers[0]!.terminated).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(workers[0]!.terminated).toBe(true);
  });

  it('never recycles with no idle policy and no big job', async () => {
    vi.useFakeTimers();
    const kernel = createKernelClient();
    await kernel.starMap(1);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(workers[0]!.terminated).toBe(false);
  });
});

// --- clean-exit marker -------------------------------------------------------

describe('recovery after a discard or kill', () => {
  function host(initial: string | null, wasDiscarded = false) {
    const store = new Map<string, string>();
    if (initial !== null) store.set('vistascape.session-state', initial);
    const listeners = new Map<string, (event: Event) => void>();
    return {
      store,
      listeners,
      host: {
        document: { wasDiscarded },
        sessionStorage: {
          getItem: (key: string) => store.get(key) ?? null,
          setItem: (key: string, value: string) => void store.set(key, value),
        },
        addEventListener: (type: string, listener: (event: Event) => void) =>
          void listeners.set(type, listener),
      },
    };
  }
  beforeEach(() => resetSessionExitForTests());

  it('is not a recovery in a fresh tab', () => {
    const fake = host(null);
    expect(recoveredFromAbnormalExit(fake.host)).toBe(false);
    expect(fake.store.get('vistascape.session-state')).toBe('running');
  });

  it('is a recovery when the previous page never reached pagehide', () => {
    expect(recoveredFromAbnormalExit(host('running').host)).toBe(true);
  });

  it('is not a recovery after a clean pagehide', () => {
    const first = host(null);
    recoveredFromAbnormalExit(first.host);
    first.listeners.get('pagehide')!(new Event('pagehide'));
    expect(first.store.get('vistascape.session-state')).toBe('clean');
    resetSessionExitForTests();
    expect(recoveredFromAbnormalExit(host('clean').host)).toBe(false);
  });

  it('is a recovery after a discard even with a clean marker', () => {
    expect(recoveredFromAbnormalExit(host('clean', true).host)).toBe(true);
  });

  it('computes once per page load', () => {
    const fake = host('running');
    expect(recoveredFromAbnormalExit(fake.host)).toBe(true);
    // The first call re-armed the marker as `running`; a second call must not
    // read it as a new recovery.
    expect(recoveredFromAbnormalExit(fake.host)).toBe(true);
    resetSessionExitForTests();
    fake.store.set('vistascape.session-state', 'clean');
    expect(recoveredFromAbnormalExit(fake.host)).toBe(false);
    expect(recoveredFromAbnormalExit(fake.host)).toBe(false);
  });
});

// --- autosave flush when a long job starts -------------------------------------

describe('autosave and long jobs', () => {
  it('announces long jobs to subscribers and survives a failing one', () => {
    const calls: string[] = [];
    const off1 = subscribeLongJobs(() => {
      throw new Error('boom');
    });
    const off2 = subscribeLongJobs(() => calls.push('flush'));
    announceLongJob();
    expect(calls).toEqual(['flush']);
    off1();
    off2();
    announceLongJob();
    expect(calls).toEqual(['flush']);
  });

  it('flushAutosave without an installed autosave is a no-op', () => {
    expect(() => flushAutosave()).not.toThrow();
  });

  it('flushAutosave writes the pending document before the debounce fires', async () => {
    const puts: unknown[] = [];
    // A minimal IndexedDB: only the autosave's put is observed.
    const request = () => {
      const req: { onsuccess?: () => void; result?: unknown } = {};
      queueMicrotask(() => req.onsuccess?.());
      return req;
    };
    const db = {
      transaction: () => ({
        objectStore: () => ({
          put: (record: unknown) => {
            puts.push(record);
            return request();
          },
        }),
      }),
    };
    const blobStore = await import('@/io/blobStore');
    const spy = vi.spyOn(blobStore, 'openAppDatabase').mockResolvedValue(db as never);
    vi.spyOn(blobStore, 'requestToPromise').mockResolvedValue(undefined as never);
    vi.stubGlobal('indexedDB', {});
    vi.useFakeTimers();
    const uninstall = installAutosave(useSceneStore, { delay: 60_000 });
    useSceneStore.getState().update((draft) => {
      draft.settings.bank = 3;
    });
    expect(puts).toHaveLength(0);
    flushAutosave();
    await vi.advanceTimersByTimeAsync(0);
    expect(puts).toHaveLength(1);
    uninstall();
    spy.mockRestore();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
});

// --- beforeunload on touch -------------------------------------------------------

describe('beforeunload prompt on touch devices', () => {
  function Guard() {
    useBeforeUnloadPrompt();
    return null;
  }
  afterEach(() => {
    vi.unstubAllGlobals();
    useSceneStore.setState({ revision: 0, savedRevision: 0 });
  });

  it('prompts on a fine pointer and stays silent on a coarse one', () => {
    useSceneStore.setState({ revision: 1, savedRevision: 0 });
    const { unmount } = render(<Guard />);
    const fire = () => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: false, media: query }));
    expect(fire()).toBe(true);
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(pointer: coarse)',
      media: query,
    }));
    expect(fire()).toBe(false);
    unmount();
  });
});

// --- a final render or export interrupted by a context loss ------------------------

function pathPoint(index: number): PathPoint {
  return {
    x: index,
    y: 5,
    z: 100,
    bank: 0,
    heading: 0,
    pitch: 0,
    targetX: 0,
    targetY: 0,
    targetZ: 0,
    hasTarget: false,
    segment: 0,
  };
}

describe('a render interrupted by a context loss', () => {
  beforeEach(() => {
    resetTierRuntime();
    useToastStore.getState().clear();
  });
  afterEach(() => {
    setRenderHook(null);
  });

  it('renderFinal explains an empty result after a loss, and frees the slot', async () => {
    setRenderHook(async () => {
      recordContextLoss(Date.now());
      return null;
    });
    expect(await renderFinal()).toBeNull();
    expect(finalRenderBusy()).toBe(false);
    const toasts = useToastStore.getState().toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toMatchObject({ tone: 'error' });
    expect(toasts[0]!.message).toMatch(/graphics context was lost/);
  });

  it('renderFinal stays quiet for an empty result without a loss', async () => {
    setRenderHook(async () => null);
    expect(await renderFinal()).toBeNull();
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  it('an export that loses the context fails with a clear message and a consistent run state', async () => {
    let calls = 0;
    setRenderHook(async () => {
      calls += 1;
      if (calls === 2) {
        recordContextLoss(Date.now());
        return null;
      }
      return { width: 2, height: 2, dataUrl: 'data:image/png;base64,x' };
    });
    const frames: number[] = [];
    const result = await renderAnimationFrames({
      points: [0, 1, 2, 3].map(pathPoint),
      width: 64,
      height: 48,
      supersample: 1,
      frameRate: 24,
      onFrame: (_frame, index) => {
        frames.push(index);
      },
    });
    expect(result.error).toMatch(/graphics context was lost during the export \(after 1 frame\)/);
    expect(result.frames).toBe(1);
    expect(frames).toEqual([0]);
    expect(finalRenderBusy()).toBe(false);
    expect(isPreviewSuspended()).toBe(false);
  });
});

// --- texture cap and undo history ----------------------------------------------------

function textureAsset(slot: number, width: number, height: number): TextureAsset {
  return { slot, width, height, pixels: new Uint8Array(width * height * 4) } as TextureAsset;
}

describe('texture array cap', () => {
  it('leaves sizes alone without a cap', () => {
    const grouping = groupTextures([textureAsset(1, 512, 512), textureAsset(2, 128, 128)]);
    expect(grouping.classes.map((c) => [c.width, c.height])).toEqual([
      [512, 512],
      [128, 128],
    ]);
  });

  it("caps the class edge, keeps the texture's own size for the resample, and merges classes", () => {
    const grouping = groupTextures(
      [textureAsset(1, 1024, 1024), textureAsset(2, 512, 512), textureAsset(3, 256, 128)],
      256,
    );
    expect(grouping.classes.map((c) => [c.width, c.height])).toEqual([
      [256, 256],
      [256, 128],
    ]);
    expect(grouping.placement.get(1)).toMatchObject({ classIndex: 0, width: 1024, height: 1024 });
    expect(grouping.placement.get(2)).toMatchObject({ classIndex: 0, width: 512, height: 512 });
    expect(grouping.placement.get(3)).toMatchObject({ classIndex: 1, width: 256, height: 128 });
  });

  it('keeps aspect ratio when capping a non-square texture', () => {
    const grouping = groupTextures([textureAsset(1, 1024, 512)], 256);
    expect(grouping.classes.map((c) => [c.width, c.height])).toEqual([[256, 128]]);
  });
});

describe('undo history holds blob ids, not grids', () => {
  it('an imported-grid edit adds a small patch, however large the grid is', () => {
    const store = useSceneStore;
    store.getState().replaceDocument(createDefaultDocument(), null);
    const before = store.getState().past.length;
    store.getState().update((draft) => {
      draft.terrain.source = {
        kind: 'imported',
        blobId: 'sha256:' + 'a'.repeat(64),
        width: 4098,
        height: 4098,
      } as never;
    });
    const entry = store.getState().past[before]!;
    const bytes = JSON.stringify([entry.patches, entry.inverse]).length;
    expect(bytes).toBeLessThan(2048);
    expect(JSON.stringify(entry.patches)).toContain('sha256:');
  });
});
