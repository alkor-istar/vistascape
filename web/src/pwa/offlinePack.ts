/**
 * The opt-in "Download all textures for offline" pack.
 *
 * The files are written into the same cache the worker's CacheFirst route
 * reads (`TEXTURE_CACHE_NAME`), under the exact URLs the renderer requests.
 * The preference is "on", "off" or unset; unset means on only for an installed
 * app (standalone display mode) when the user has not asked to save data.
 */
import { BUNDLED_TEXTURES, bundledTextureUrl } from '@/scene/bundledAssets';

import { TEXTURE_CACHE_NAME, TEXTURE_CACHE_PREFIX } from './cacheNames';

const PREF_KEY = 'vistascape.offline-textures';

export type OfflinePref = 'on' | 'off' | null;

export function readOfflinePref(storage: Pick<Storage, 'getItem'> | undefined): OfflinePref {
  try {
    const raw = storage?.getItem(PREF_KEY);
    return raw === 'on' || raw === 'off' ? raw : null;
  } catch {
    return null;
  }
}

export function writeOfflinePref(storage: Pick<Storage, 'setItem'> | undefined, on: boolean): void {
  try {
    storage?.setItem(PREF_KEY, on ? 'on' : 'off');
  } catch {
    // Preferences are best effort.
  }
}

export interface OfflineEnvironment {
  standalone: boolean;
  saveData: boolean;
}

/** Whether the pack should be (kept) downloaded under the stored preference. */
export function offlinePackWanted(pref: OfflinePref, environment: OfflineEnvironment): boolean {
  if (pref) return pref === 'on';
  return environment.standalone && !environment.saveData;
}

export function readOfflineEnvironment(): OfflineEnvironment {
  const connection = (globalThis.navigator as { connection?: { saveData?: boolean } } | undefined)
    ?.connection;
  return {
    standalone:
      typeof globalThis.matchMedia === 'function' &&
      globalThis.matchMedia('(display-mode: standalone)').matches,
    saveData: connection?.saveData === true,
  };
}

/** Every bundled file: the maps and their relief maps. */
export function allTextureUrls(): string[] {
  const files: string[] = [];
  for (const texture of BUNDLED_TEXTURES) {
    files.push(texture.file);
    if (texture.relief) files.push(texture.relief.file);
  }
  return files.map(bundledTextureUrl);
}

export interface DownloadOptions {
  urls?: readonly string[];
  cacheName?: string;
  caches?: Pick<CacheStorage, 'open'>;
  fetcher?: typeof fetch;
  onProgress?: (done: number, total: number) => void;
  signal?: AbortSignal;
  /** Parallel requests. */
  concurrency?: number;
}

/**
 * Fetch every texture not already cached. Resolves to the number of files that
 * failed (the pack is retried by the next run, which skips cached files).
 */
export async function downloadAllTextures(options: DownloadOptions = {}): Promise<number> {
  const urls = options.urls ?? allTextureUrls();
  const cache = await (options.caches ?? globalThis.caches).open(
    options.cacheName ?? TEXTURE_CACHE_NAME,
  );
  const fetcher = options.fetcher ?? globalThis.fetch.bind(globalThis);
  let done = 0;
  let failed = 0;
  let next = 0;
  const worker = async () => {
    while (next < urls.length && !options.signal?.aborted) {
      const url = urls[next++] as string;
      try {
        if (!(await cache.match(url))) {
          const response = await fetcher(url, { signal: options.signal });
          if (response.ok) await cache.put(url, response);
          else failed += 1;
        }
      } catch {
        failed += 1;
      }
      done += 1;
      options.onProgress?.(done, urls.length);
    }
  };
  await Promise.all(Array.from({ length: options.concurrency ?? 4 }, worker));
  return failed;
}

/** How many of the pack's files the cache already holds. */
export async function countCachedTextures(
  urls: readonly string[] = allTextureUrls(),
  cacheStorage: Pick<CacheStorage, 'open'> = globalThis.caches,
): Promise<number> {
  const cache = await cacheStorage.open(TEXTURE_CACHE_NAME);
  let count = 0;
  for (const url of urls) if (await cache.match(url)) count += 1;
  return count;
}

/** Remove the downloaded pack (every texture cache, current or old). */
export async function clearOfflineTextures(
  cacheStorage: Pick<CacheStorage, 'keys' | 'delete'> = globalThis.caches,
): Promise<void> {
  for (const name of await cacheStorage.keys()) {
    if (name.startsWith(TEXTURE_CACHE_PREFIX)) await cacheStorage.delete(name);
  }
}
