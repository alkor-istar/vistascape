// @vitest-environment node
/** The CloudRandom / CloudNumber script hooks use the Sky screen's seed. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => ({ list: [] as Array<[number, number]> }));

vi.mock('@/kernel/singleton', () => ({
  getKernelClient: () => ({
    cloudPattern: async (size: number, seed: number) => {
      calls.list.push([size, seed]);
      return new Uint8Array(65536);
    },
  }),
  installDebugHandle: () => {},
}));

import { MemoryBlobStore, setSceneBlobStore } from '@/io/blobStore';
import { CLOUD_GENERATE_SEED, cloudScriptHooks } from '@/scene/cloudPattern';
import { useUiStore } from '@/scene/uiState';

const context = { path: '', report: () => {} } as never;

beforeEach(() => {
  setSceneBlobStore(new MemoryBlobStore());
});

afterEach(() => {
  setSceneBlobStore(null);
  calls.list.length = 0;
  useUiStore.setState({ cloudSeed: null });
});

describe('cloud script hooks and the UI seed', () => {
  it('fall back to the startup seed until the user changes it', async () => {
    const hooks = cloudScriptHooks();
    await hooks.CloudRandom!([], context);
    await hooks.CloudNumber!(['4'], context);
    expect(calls.list).toEqual([
      [expect.any(Number), CLOUD_GENERATE_SEED],
      [4, CLOUD_GENERATE_SEED],
    ]);
  });

  it('use the seed the Sky screen holds', async () => {
    useUiStore.getState().setCloudSeed(987654);
    const hooks = cloudScriptHooks();
    await hooks.CloudRandom!([], context);
    await hooks.CloudNumber!(['6'], context);
    expect(calls.list.map((call) => call[1])).toEqual([987654, 987654]);
  });
});
