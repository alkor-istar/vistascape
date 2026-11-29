/**
 * Mark-and-sweep for the content-addressed blob store, so unreferenced
 * IndexedDB blobs do not accumulate.
 *
 * Mark: every blob id reachable from
 *  - the live scene document,
 *  - the undo/redo history (Immer patches carry the replaced values, so an
 *    undo can bring back a blob the document no longer names),
 *  - the persisted autosave record (read back from IndexedDB at sweep time, so
 *    a "Restore last session?" record that is still offered — or was only
 *    dismissed — keeps its blobs).
 * The scan is a conservative deep walk: any string that looks like a SHA-256
 * id, or any string under a `…blobId` key, is kept.
 *
 * Sweep: the store deletes every id that is neither marked nor pinned. A blob
 * put by this page within the grace period is pinned (`notePut`), which covers
 * an in-flight operation that has written its blobs but not yet reached
 * `replaceDocument`; `pinBlobs` holds ids explicitly.
 *
 * Safety gates: the caller's `canSweep` (no restore prompt pending, no load or
 * placement in flight), a readable autosave record (an unreadable one aborts),
 * and no other open tab of the app (Web Locks; another tab's live document is
 * invisible here). Sweeps are throttled and coalesced.
 */
import { isBlobPinned, pruneRecentPuts, type BlobStore } from './blobStore';

/** Keep blobs this page put within the last five minutes. */
export const SWEEP_GRACE_MS = 5 * 60 * 1000;
/** At most one sweep a minute; requests in between coalesce into one. */
export const SWEEP_MIN_INTERVAL_MS = 60 * 1000;

const SHA256_HEX = /^[0-9a-f]{64}$/;
const BLOB_KEY = /blobid$/i;

/** Add every blob id reachable from `value` to `into` (deep, cycle-safe). */
export function collectBlobIds(value: unknown, into: Set<string> = new Set()): Set<string> {
  const seen = new WeakSet<object>();
  const visit = (node: unknown, key: string | null) => {
    if (typeof node === 'string') {
      if (SHA256_HEX.test(node) || (key !== null && BLOB_KEY.test(key) && node !== '')) {
        into.add(node);
      }
      return;
    }
    if (node === null || typeof node !== 'object') return;
    if (ArrayBuffer.isView(node) || node instanceof ArrayBuffer) return;
    if (seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) visit(item, key);
      return;
    }
    if (node instanceof Map) {
      for (const [k, v] of node) {
        visit(k, null);
        visit(v, typeof k === 'string' ? k : null);
      }
      return;
    }
    if (node instanceof Set) {
      for (const item of node) visit(item, key);
      return;
    }
    for (const [k, v] of Object.entries(node)) visit(v, k);
  };
  visit(value, null);
  return into;
}

export interface SweepOnceOptions {
  store: BlobStore;
  /** In-memory roots (document, undo/redo history), read right before the sweep. */
  roots: () => readonly unknown[];
  /** Persisted roots (the autosave record); a rejection aborts the sweep. */
  persistedRoots: () => Promise<readonly unknown[]>;
  graceMs?: number;
  now?: () => number;
}

/**
 * One mark-and-sweep pass. Resolves to the number of blobs deleted, or null
 * when the store cannot sweep or the persisted roots could not be read.
 */
export async function sweepUnreferencedBlobs(options: SweepOnceOptions): Promise<number | null> {
  const { store } = options;
  if (!store.sweep) return null;
  const graceMs = options.graceMs ?? SWEEP_GRACE_MS;
  const now = options.now ?? Date.now;
  let persisted: readonly unknown[];
  try {
    persisted = await options.persistedRoots();
  } catch {
    return null;
  }
  const live = new Set<string>();
  for (const root of persisted) collectBlobIds(root, live);
  for (const root of options.roots()) collectBlobIds(root, live);
  const deleted = await store.sweep((id) => live.has(id) || isBlobPinned(id, graceMs, now()));
  pruneRecentPuts(graceMs, now());
  return deleted;
}

export interface BlobSweeperOptions extends Omit<SweepOnceOptions, 'store'> {
  store: () => BlobStore;
  /** False while a sweep would be unsafe (restore pending, load in flight…). */
  canSweep: () => boolean;
  /** True when another tab of the app may be using the store. */
  otherSessionsOpen?: () => Promise<boolean>;
  minIntervalMs?: number;
  onSwept?: (deleted: number) => void;
  onError?: (error: unknown) => void;
}

export interface BlobSweeper {
  /** Ask for a sweep; throttled, and skipped while `canSweep` is false. */
  request(): void;
  /** Run a sweep now (ignores the throttle; still honours every gate). */
  runNow(): Promise<number | null>;
  dispose(): void;
}

export function createBlobSweeper(options: BlobSweeperOptions): BlobSweeper {
  const minInterval = options.minIntervalMs ?? SWEEP_MIN_INTERVAL_MS;
  const now = options.now ?? Date.now;
  const otherSessionsOpen = options.otherSessionsOpen ?? otherAppSessionsOpen;
  let lastRun = -Infinity;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running: Promise<number | null> | null = null;
  let disposed = false;

  const run = async (): Promise<number | null> => {
    if (disposed || !options.canSweep()) return null;
    if (await otherSessionsOpen()) return null;
    if (disposed || !options.canSweep()) return null;
    lastRun = now();
    const deleted = await sweepUnreferencedBlobs({
      store: options.store(),
      roots: () => (options.canSweep() ? options.roots() : abortSweep()),
      persistedRoots: options.persistedRoots,
      graceMs: options.graceMs,
      now,
    });
    if (deleted !== null) options.onSwept?.(deleted);
    return deleted;
  };

  const runNow = (): Promise<number | null> => {
    if (running) return running;
    const current = run()
      .catch((error: unknown) => {
        if (!(error instanceof SweepAborted)) options.onError?.(error);
        return null;
      })
      .finally(() => {
        if (running === current) running = null;
      });
    running = current;
    return current;
  };

  return {
    request() {
      if (disposed || timer !== null) return;
      const delay = Math.max(0, lastRun + minInterval - now());
      timer = setTimeout(() => {
        timer = null;
        void runNow();
      }, delay);
    },
    runNow,
    dispose() {
      disposed = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
  };
}

class SweepAborted extends Error {}

/** The gate closed between the persisted read and the mark: drop this pass. */
function abortSweep(): never {
  throw new SweepAborted('blob sweep aborted: the session became busy');
}

// ---------------------------------------------------------------------------
// Other tabs. Every tab holds an exclusive Web Lock under its own name for its
// lifetime; a sweep runs only when no other tab's lock is held. Without the
// Web Locks API we cannot tell, so the sweep stays off.

const SESSION_LOCK_PREFIX = 'vistascape-session:';
let sessionLockName: string | null = null;

function lockManager(): LockManager | null {
  return typeof navigator !== 'undefined' && 'locks' in navigator ? navigator.locks : null;
}

/** Hold this tab's session lock until the returned release is called. */
export function holdSessionLock(): () => void {
  const locks = lockManager();
  if (!locks || sessionLockName !== null) return () => undefined;
  const suffix =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random()}`;
  const name = `${SESSION_LOCK_PREFIX}${suffix}`;
  sessionLockName = name;
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  void locks.request(name, { mode: 'exclusive' }, () => held).catch(() => undefined);
  return () => {
    if (sessionLockName === name) sessionLockName = null;
    release();
  };
}

/** True when another tab of the app holds a session lock (or we cannot tell). */
export async function otherAppSessionsOpen(): Promise<boolean> {
  const locks = lockManager();
  if (!locks || sessionLockName === null) return true;
  try {
    const snapshot = await locks.query();
    const names = [...(snapshot.held ?? []), ...(snapshot.pending ?? [])]
      .map((lock) => lock.name ?? '')
      .filter((name) => name.startsWith(SESSION_LOCK_PREFIX));
    return names.some((name) => name !== sessionLockName);
  } catch {
    return true;
  }
}
