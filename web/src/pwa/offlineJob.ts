/**
 * The running "download all textures" job, held at module level so it
 * outlives the Settings dialog. State is observable for the dialog.
 */
import { useSyncExternalStore } from 'react';

import {
  allTextureUrls,
  clearOfflineTextures,
  countCachedTextures,
  downloadAllTextures,
} from './offlinePack';

export interface OfflineJobState {
  running: boolean;
  done: number;
  total: number;
  /** Cached files after the last run/refresh; null until first measured. */
  cached: number | null;
  failed: number;
}

let state: OfflineJobState = { running: false, done: 0, total: 0, cached: null, failed: 0 };
let abort: AbortController | null = null;
const listeners = new Set<() => void>();

function set(patch: Partial<OfflineJobState>): void {
  state = { ...state, ...patch };
  for (const listener of listeners) listener();
}

export function getOfflineJob(): OfflineJobState {
  return state;
}

export function subscribeOfflineJob(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useOfflineJob(): OfflineJobState {
  return useSyncExternalStore(subscribeOfflineJob, getOfflineJob, getOfflineJob);
}

export function offlineCacheSupported(): boolean {
  return typeof globalThis.caches !== 'undefined';
}

export async function refreshOfflineCount(): Promise<void> {
  if (!offlineCacheSupported()) return;
  try {
    set({ cached: await countCachedTextures() });
  } catch {
    set({ cached: null });
  }
}

/** Download what is missing; a no-op while a run is in progress. */
export async function startOfflineDownload(): Promise<void> {
  if (state.running || !offlineCacheSupported()) return;
  abort = new AbortController();
  const total = allTextureUrls().length;
  set({ running: true, done: 0, total, failed: 0 });
  try {
    const failed = await downloadAllTextures({
      signal: abort.signal,
      onProgress: (done) => set({ done }),
    });
    set({ failed });
  } finally {
    abort = null;
    set({ running: false });
    await refreshOfflineCount();
  }
}

/** Stop a running download and delete the pack. */
export async function removeOfflineTextures(): Promise<void> {
  abort?.abort();
  if (!offlineCacheSupported()) return;
  await clearOfflineTextures();
  await refreshOfflineCount();
}
