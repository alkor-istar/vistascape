/**
 * The atmosphere asset loader (M4–M7 review A3): a failed load never stalls
 * the queue — the newest key still loads — and a missing or wrongly sized
 * cloud pattern blob is reported as an error instead of a silent null.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { MemoryBlobStore, setSceneBlobStore } from '@/io/blobStore';
import {
  getAtmosphereAssets,
  resetAtmosphereAssets,
  setAtmosphereAssetsKernel,
  whenAtmosphereAssetsSettled,
  type AtmosphereAssetsKernel,
} from '@/scene/atmosphereAssets';
import { createDefaultDocument } from '@/scene/document';
import { useSceneStore } from '@/scene/store';
import { CLOUD_NOISE_SEED, CLOUD_NOISE_SIZE } from '@/render/volumetricClouds';

/** A fake kernel whose next `starMap` calls can be made to reject. */
function fakeKernel() {
  const calls = {
    starMap: 0,
    cloudTable: 0,
    cloudPattern: 0,
    cloudPatternArgs: [0, 0] as [number, number],
  };
  const failures: (() => Promise<never>)[] = [];
  const kernel: AtmosphereAssetsKernel = {
    starMap: async () => {
      calls.starMap += 1;
      const fail = failures.shift();
      if (fail) return fail();
      return new Uint8Array(100);
    },
    cloudTable: async (coverage) => {
      calls.cloudTable += 1;
      return new Uint8Array(1024).fill(coverage);
    },
    cloudPattern: async (size, seed) => {
      calls.cloudPattern += 1;
      calls.cloudPatternArgs = [size, seed];
      return new Uint8Array(256 * 256).fill(7);
    },
  };
  return { kernel, calls, failures };
}

function setDocument(patch: (document: ReturnType<typeof createDefaultDocument>) => void): void {
  const document = createDefaultDocument();
  patch(document);
  useSceneStore.getState().replaceDocument(document);
}

function edit(coverage: number): void {
  useSceneStore.getState().update((draft) => {
    draft.settings.cloud_coverage = coverage;
  });
}

let blobs: MemoryBlobStore;

beforeEach(() => {
  blobs = new MemoryBlobStore();
  setSceneBlobStore(blobs);
  resetAtmosphereAssets();
});

afterEach(async () => {
  await whenAtmosphereAssetsSettled();
  setAtmosphereAssetsKernel(null);
  setSceneBlobStore(null);
  resetAtmosphereAssets();
});

describe('atmosphere asset loader', () => {
  it("generates the app's startup pattern, not one from cloud_size", async () => {
    // A1: `cloud_size` only feeds a later *Generate clouds*; a scene that sets
    // it renders the startup pattern
    // pixel-identical to `cloud-scene-base-b2`).
    const { kernel, calls } = fakeKernel();
    setAtmosphereAssetsKernel(kernel);
    setDocument((document) => {
      document.settings.random_seed = 14;
      document.settings.clouds = 1;
      document.settings.cloud_size = 2;
    });
    await whenAtmosphereAssetsSettled();
    expect(getAtmosphereAssets().status).toBe('idle');
    expect(calls.cloudPatternArgs).toEqual([8, 123456]);
  });

  it('loads the newest key after a load that failed while it was queued', async () => {
    const { kernel, failures } = fakeKernel();
    setAtmosphereAssetsKernel(kernel);
    let reject: (error: Error) => void = () => {};
    failures.push(
      () =>
        new Promise<never>((_resolve, fail) => {
          reject = fail;
        }),
    );
    setDocument((document) => {
      document.settings.random_seed = 11;
      document.settings.cloud_coverage = 10;
    });
    // A newer key arrives while the first load is still in flight, then the
    // first load fails.
    edit(42);
    reject(new Error('worker crashed'));
    await whenAtmosphereAssetsSettled();

    const state = getAtmosphereAssets();
    expect(state.status).toBe('idle');
    expect(state.error).toBeNull();
    expect(state.assets?.cloudTable[0]).toBe(42);
  });

  it('reports a failure, then loads the next change', async () => {
    const { kernel, failures, calls } = fakeKernel();
    setAtmosphereAssetsKernel(kernel);
    failures.push(() => Promise.reject(new Error('worker crashed')));
    setDocument((document) => {
      document.settings.random_seed = 12;
      document.settings.cloud_coverage = 10;
    });
    await whenAtmosphereAssetsSettled();
    expect(getAtmosphereAssets()).toMatchObject({ status: 'error', error: 'worker crashed' });

    // An unrelated edit does not retry the failed key in a loop…
    useSceneStore.getState().update((draft) => {
      draft.settings.haze = 77;
    });
    await whenAtmosphereAssetsSettled();
    expect(calls.starMap).toBe(1);

    // …but a change to the atmosphere inputs loads again.
    edit(30);
    await whenAtmosphereAssetsSettled();
    const state = getAtmosphereAssets();
    expect(state.status).toBe('idle');
    expect(state.assets?.cloudTable[0]).toBe(30);
  });

  it('retries a load the kernel rejected with a foreign cancel', async () => {
    // Review 2026-11-24: a `cancelled` rejection means a worker was torn down
    // under the load (another feature's cancel). It must not park the key in
    // `failedKey`, or the stars/clouds stay missing until the inputs change.
    const { kernel, failures, calls } = fakeKernel();
    setAtmosphereAssetsKernel(kernel);
    failures.push(() => Promise.reject(new Error('cancelled')));
    setDocument((document) => {
      document.settings.random_seed = 16;
      document.settings.cloud_coverage = 20;
    });
    await whenAtmosphereAssetsSettled();
    const state = getAtmosphereAssets();
    expect(state.status).toBe('idle');
    expect(state.error).toBeNull();
    expect(state.assets?.cloudTable[0]).toBe(20);
    expect(calls.starMap).toBe(2);
  });

  it('gives up on endless cancels without marking the key failed', async () => {
    const { kernel, failures, calls } = fakeKernel();
    setAtmosphereAssetsKernel(kernel);
    for (let i = 0; i < 4; i += 1) failures.push(() => Promise.reject(new Error('cancelled')));
    setDocument((document) => {
      document.settings.random_seed = 17;
      document.settings.cloud_coverage = 21;
    });
    await whenAtmosphereAssetsSettled();
    expect(getAtmosphereAssets()).toMatchObject({ status: 'idle', error: null });
    expect(calls.starMap).toBe(4);

    // Not a failed key: the next store change (even an unrelated one) loads.
    useSceneStore.getState().update((draft) => {
      draft.settings.haze = 55;
    });
    await whenAtmosphereAssetsSettled();
    expect(calls.starMap).toBe(5);
    expect(getAtmosphereAssets().assets?.cloudTable[0]).toBe(21);
  });

  it('reports a missing cloud pattern blob', async () => {
    const { kernel } = fakeKernel();
    setAtmosphereAssetsKernel(kernel);
    setDocument((document) => {
      document.settings.random_seed = 13;
      document.settings.clouds = 1;
      document.cloudPatternBlobId = 'no-such-blob';
    });
    await whenAtmosphereAssetsSettled();
    const state = getAtmosphereAssets();
    expect(state.status).toBe('error');
    expect(state.error).toMatch(/not found/);
  });

  it('reports a wrongly sized cloud pattern blob', async () => {
    const { kernel } = fakeKernel();
    setAtmosphereAssetsKernel(kernel);
    const id = await blobs.put(new Uint8Array(1000));
    setDocument((document) => {
      document.settings.random_seed = 14;
      document.settings.clouds = 1;
      document.cloudPatternBlobId = id;
    });
    await whenAtmosphereAssetsSettled();
    const state = getAtmosphereAssets();
    expect(state.status).toBe('error');
    expect(state.error).toMatch(/1000 bytes, expected 65536/);
  });

  it('loads a valid pattern blob and the generated one', async () => {
    const { kernel, calls } = fakeKernel();
    setAtmosphereAssetsKernel(kernel);
    const pattern = new Uint8Array(256 * 256).fill(99);
    const id = await blobs.put(pattern);
    setDocument((document) => {
      document.settings.random_seed = 15;
      document.settings.clouds = 1;
      document.cloudPatternBlobId = id;
    });
    await whenAtmosphereAssetsSettled();
    expect(getAtmosphereAssets().assets?.cloudPattern).toEqual(pattern);

    useSceneStore.getState().update((draft) => {
      draft.cloudPatternBlobId = null;
    });
    await whenAtmosphereAssetsSettled();
    expect(getAtmosphereAssets().assets?.cloudPattern?.[0]).toBe(7);
    expect(calls.cloudPattern).toBe(1);
  });
});

describe('physical sky tables', () => {
  it('loads the kernel tables only for the physical sky model, cached by atmosphere', async () => {
    const { kernel } = fakeKernel();
    const requests: number[][] = [];
    kernel.skyLuts = async (atmosphere, tw, th, ms) => {
      requests.push([...atmosphere, tw, th, ms]);
      return new Uint16Array((tw * th + ms * ms) * 4).fill(requests.length);
    };
    setAtmosphereAssetsKernel(kernel);
    setDocument((document) => {
      document.settings.random_seed = 18;
    });
    await whenAtmosphereAssetsSettled();
    expect(getAtmosphereAssets().assets?.skyTables ?? null).toBeNull();
    expect(requests).toHaveLength(0);

    useSceneStore.getState().update((draft) => {
      draft.settings.sky_model = 1;
    });
    await whenAtmosphereAssetsSettled();
    expect(requests).toEqual([[1, 1, 0.8, 1, 0.3, 256, 64, 32]]);
    expect(getAtmosphereAssets().assets?.skyTables?.length).toBe((256 * 64 + 32 * 32) * 4);

    useSceneStore.getState().update((draft) => {
      draft.settings.atmosphere = [1, 4, 0.8, 1, 0.3];
    });
    await whenAtmosphereAssetsSettled();
    expect(requests).toHaveLength(2);
    expect(requests[1]![1]).toBe(4);

    // Back to the first atmosphere: served from the cache.
    useSceneStore.getState().update((draft) => {
      draft.settings.atmosphere = [1, 1, 0.8, 1, 0.3];
    });
    await whenAtmosphereAssetsSettled();
    expect(requests).toHaveLength(2);
    expect(getAtmosphereAssets().assets?.skyTables?.[0]).toBe(1);
  });
});

describe('volumetric cloud noise', () => {
  it('loads once, only for clouds with a thickness, from the constant seed', async () => {
    const { kernel } = fakeKernel();
    const noiseCalls: [number, number][] = [];
    kernel.cloudNoise = async (size, seed) => {
      noiseCalls.push([size, seed]);
      return new Uint8Array(size * size * size * 4);
    };
    setAtmosphereAssetsKernel(kernel);
    setDocument((document) => {
      document.settings.clouds = 0;
    });
    await whenAtmosphereAssetsSettled();
    expect(getAtmosphereAssets().assets?.cloudNoise ?? null).toBeNull();
    setDocument((document) => {
      document.settings.clouds = 1;
      document.settings.cloud_thickness = 0;
    });
    await whenAtmosphereAssetsSettled();
    expect(getAtmosphereAssets().assets?.cloudNoise ?? null).toBeNull();
    setDocument((document) => {
      document.settings.clouds = 1;
      document.settings.cloud_thickness = 1500;
    });
    await whenAtmosphereAssetsSettled();
    expect(getAtmosphereAssets().assets?.cloudNoise?.length).toBe(CLOUD_NOISE_SIZE ** 3 * 4);
    edit(70);
    await whenAtmosphereAssetsSettled();
    expect(noiseCalls).toEqual([[CLOUD_NOISE_SIZE, CLOUD_NOISE_SEED]]);
  });
});
