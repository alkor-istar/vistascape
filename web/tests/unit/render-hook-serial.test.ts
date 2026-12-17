/**
 * RV6: one final render at a time.
 *
 * The Render button, a script's `Render` and an animation export share one
 * renderer, one `RenderTarget`, one preview-camera override and one global
 * cancel flag, so `renderFinal` and the export loop take an exclusive slot.
 * This file pins the lock itself: a second call waits, busy reports true for
 * the waiting UI, and the slot frees on release.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/scene/terrainRuntime', () => ({ whenTerrainSettled: async () => undefined }));
vi.mock('@/scene/colorMaps', () => ({ whenColorMapsSettled: async () => undefined }));
vi.mock('@/scene/waterField', () => ({ whenWaveFieldSettled: async () => undefined }));
vi.mock('@/scene/oceanField', () => ({ whenOceanFieldSettled: async () => undefined }));
vi.mock('@/scene/atmosphereAssets', () => ({ whenAtmosphereAssetsSettled: async () => undefined }));
vi.mock('@/scene/textureAssets', () => ({ whenTextureAssetsSettled: async () => undefined }));
vi.mock('@/scene/imageAssets', () => ({ whenImageAssetsSettled: async () => undefined }));
vi.mock('@/scene/terrainAnalysis', () => ({
  syncTerrainAnalysis: () => undefined,
  whenTerrainAnalysisSettled: async () => undefined,
}));
vi.mock('@/scene/textureRelief', () => ({
  syncTextureRelief: () => undefined,
  whenTextureReliefSettled: async () => undefined,
}));

import {
  acquireFinalRenderSlot,
  finalRenderBusy,
  renderFinal,
  setRenderHook,
  subscribeFinalRenderBusy,
} from '@/app/renderHook';

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  setRenderHook(null);
});

describe('final-render slot (RV6)', () => {
  it('makes a second render wait for the first', async () => {
    let resolveFirst!: (frame: null) => void;
    const firstGate = new Promise<null>((resolve) => {
      resolveFirst = resolve;
    });
    const hook = vi.fn(() => firstGate);
    setRenderHook(hook);

    const busy: boolean[] = [];
    const unsubscribe = subscribeFinalRenderBusy(() => busy.push(finalRenderBusy()));

    const first = renderFinal();
    await flush();
    expect(hook).toHaveBeenCalledTimes(1);
    expect(finalRenderBusy()).toBe(true);

    const second = renderFinal();
    await flush();
    // The second render is queued: still one hook call.
    expect(hook).toHaveBeenCalledTimes(1);

    resolveFirst(null);
    await first;
    await second;
    expect(hook).toHaveBeenCalledTimes(2);
    expect(finalRenderBusy()).toBe(false);
    // A busy transition was published for the UI, then the idle one.
    expect(busy[0]).toBe(true);
    expect(busy.at(-1)).toBe(false);
    unsubscribe();
  });

  it('releases the slot exactly once and wakes the waiter', async () => {
    const release = await acquireFinalRenderSlot();
    expect(finalRenderBusy()).toBe(true);

    let second: (() => void) | null = null;
    const waiting = acquireFinalRenderSlot().then((next) => {
      second = next;
      return next;
    });
    await flush();
    expect(second).toBeNull();

    // A double release must not free a slot a later render already took.
    release();
    release();
    const releaseSecond = await waiting;
    expect(second).not.toBeNull();
    expect(finalRenderBusy()).toBe(true);
    releaseSecond();
    expect(finalRenderBusy()).toBe(false);
  });

  it('does not render when no viewport is registered', async () => {
    setRenderHook(null);
    await expect(renderFinal()).resolves.toBeNull();
    expect(finalRenderBusy()).toBe(false);
  });
});
