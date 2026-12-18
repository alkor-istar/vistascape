import { describe, expect, it, vi } from 'vitest';

import {
  downloadAllTextures,
  offlinePackWanted,
  readOfflinePref,
  clearOfflineTextures,
} from '@/pwa/offlinePack';
import { formatBytes, readStorageUsage, requestPersistentStorage } from '@/pwa/storage';
import { applyUpdate } from '@/pwa/updateFlow';

describe('applyUpdate', () => {
  it('flushes autosave first, then activates', async () => {
    const order: string[] = [];
    const outcome = await applyUpdate({
      isBusy: () => false,
      flushAutosave: async () => void order.push('flush'),
      activate: () => void order.push('activate'),
    });
    expect(outcome).toBe('activated');
    expect(order).toEqual(['flush', 'activate']);
  });

  it('refuses while busy, before and after the flush', async () => {
    const flush = vi.fn(async () => undefined);
    const activate = vi.fn();
    expect(await applyUpdate({ isBusy: () => true, flushAutosave: flush, activate })).toBe('busy');
    expect(flush).not.toHaveBeenCalled();
    let calls = 0;
    expect(
      await applyUpdate({ isBusy: () => (calls += 1) > 1, flushAutosave: flush, activate }),
    ).toBe('busy');
    expect(activate).not.toHaveBeenCalled();
  });

  it('still activates when the flush fails', async () => {
    const activate = vi.fn();
    await applyUpdate({
      isBusy: () => false,
      flushAutosave: () => Promise.reject(new Error('x')),
      activate,
    });
    expect(activate).toHaveBeenCalled();
  });
});

describe('offline pack', () => {
  it('defaults on only for an installed app without save-data', () => {
    expect(offlinePackWanted(null, { standalone: true, saveData: false })).toBe(true);
    expect(offlinePackWanted(null, { standalone: true, saveData: true })).toBe(false);
    expect(offlinePackWanted(null, { standalone: false, saveData: false })).toBe(false);
    expect(offlinePackWanted('on', { standalone: false, saveData: true })).toBe(true);
    expect(offlinePackWanted('off', { standalone: true, saveData: false })).toBe(false);
    expect(readOfflinePref({ getItem: () => 'garbage' })).toBeNull();
  });

  it('downloads only what is not cached and reports progress', async () => {
    const store = new Map<string, Response>([['t/a.webp', new Response('a')]]);
    const cache = {
      match: async (url: string) => store.get(url),
      put: async (url: string, response: Response) => void store.set(url, response),
    };
    const fetcher = vi.fn(async (url: string) =>
      url.endsWith('bad.webp') ? new Response('', { status: 404 }) : new Response(url),
    ) as unknown as typeof fetch;
    const progress = vi.fn();
    const failed = await downloadAllTextures({
      urls: ['t/a.webp', 't/b.webp', 't/bad.webp'],
      caches: { open: async () => cache as unknown as Cache },
      fetcher,
      onProgress: progress,
    });
    expect(failed).toBe(1);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(store.has('t/b.webp')).toBe(true);
    expect(progress).toHaveBeenLastCalledWith(3, 3);
  });

  it('clears only the texture caches', async () => {
    const deleted: string[] = [];
    await clearOfflineTextures({
      keys: async () => ['vistascape-textures-1', 'workbox-precache-v2'],
      delete: async (name: string) => {
        deleted.push(name);
        return true;
      },
    });
    expect(deleted).toEqual(['vistascape-textures-1']);
  });
});

describe('storage helpers', () => {
  it('requests persistence once and reads the estimate', async () => {
    const persist = vi.fn(async () => true);
    expect(await requestPersistentStorage({ persist, persisted: async () => false })).toBe(true);
    expect(await requestPersistentStorage({ persist, persisted: async () => true })).toBe(true);
    expect(persist).toHaveBeenCalledTimes(1);
    expect(await requestPersistentStorage(undefined)).toBe(false);
    const usage = await readStorageUsage({
      estimate: async () => ({ usage: 5, quota: 10 }),
      persisted: async () => false,
    } as unknown as StorageManager);
    expect(usage).toEqual({ usage: 5, quota: 10, persisted: false });
    expect(formatBytes(1536)).toBe('1.5 KB');
  });
});
