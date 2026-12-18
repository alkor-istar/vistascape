/**
 * Blob mark-and-sweep (review 2026-11-24): blobs reachable from the document,
 * the undo/redo history or the persisted autosave record survive; recently put
 * or pinned blobs survive; everything else is deleted. The sweeper honours its
 * gate, other tabs and the throttle, and an unreadable autosave aborts the pass.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { IndexedDbBlobStore, MemoryBlobStore, pinBlobs, resetBlobPins } from '@/io/blobStore';
import { collectBlobIds, createBlobSweeper, sweepUnreferencedBlobs } from '@/io/blobSweep';
import { sha256Hex } from '@/io/sha256';
import { createDefaultDocument } from '@/scene/document';
import { createSceneStore } from '@/scene/store';

const GRACE = 1000;
/** A clock far past every put's grace period. */
const later = () => Date.now() + 10 * GRACE;

function bytes(seed: number): Uint8Array {
  return Uint8Array.from({ length: 16 }, (_, i) => (seed * 31 + i) & 0xff);
}

beforeEach(() => resetBlobPins());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('collectBlobIds', () => {
  it('finds sha-256 ids and …blobId values anywhere, skipping binary data', async () => {
    const id = sha256Hex(bytes(1));
    const found = collectBlobIds({
      a: [{ path: ['terrain', 'source'], value: { kind: 'imported', blobId: id } }],
      cloudPatternBlobId: 'short-test-id',
      name: 'not an id',
      pixels: new Uint8Array(64),
      nested: new Map([['x', { colormapBlobId: 'other' }]]),
    });
    expect([...found].sort()).toEqual([id, 'other', 'short-test-id'].sort());
  });

  it('survives cycles', () => {
    const node: Record<string, unknown> = { blobId: 'x' };
    node.self = node;
    expect([...collectBlobIds(node)]).toEqual(['x']);
  });
});

describe('sweepUnreferencedBlobs', () => {
  it('keeps the document, undo history and autosave roots, deletes the rest', async () => {
    const blobs = new MemoryBlobStore();
    const [inDoc, inUndo, inAutosave, garbage] = (await Promise.all(
      [1, 2, 3, 4].map((seed) => blobs.put(bytes(seed))),
    )) as [string, string, string, string];
    const scene = createSceneStore(createDefaultDocument());
    scene.getState().update((draft) => {
      draft.cloudPatternBlobId = inUndo;
    });
    scene.getState().update((draft) => {
      draft.cloudPatternBlobId = inDoc;
    });
    const autosaved = createDefaultDocument();
    autosaved.cloudPatternBlobId = inAutosave;

    const roots = () => {
      const state = scene.getState();
      return [state.document, state.past, state.future];
    };
    const deleted = await sweepUnreferencedBlobs({
      store: blobs,
      roots,
      persistedRoots: async () => [{ document: autosaved }],
      graceMs: GRACE,
      now: later,
    });
    expect(deleted).toBe(1);
    expect(blobs.ids().sort()).toEqual([inDoc, inUndo, inAutosave].sort());
    expect(await blobs.get(garbage)).toBeNull();

    // Undo moves the reference to the redo stack: still kept.
    scene.getState().undo();
    await sweepUnreferencedBlobs({
      store: blobs,
      roots,
      persistedRoots: async () => [{ document: autosaved }],
      graceMs: GRACE,
      now: later,
    });
    expect(blobs.ids()).toContain(inDoc);

    // A load clears the history; the old blobs go once nothing names them.
    scene.getState().replaceDocument(createDefaultDocument());
    await sweepUnreferencedBlobs({
      store: blobs,
      roots,
      persistedRoots: async () => [null],
      graceMs: GRACE,
      now: later,
    });
    expect(blobs.ids()).toEqual([]);
  });

  it('keeps blobs put within the grace period and explicitly pinned ones', async () => {
    const blobs = new MemoryBlobStore();
    const recent = await blobs.put(bytes(1));
    const options = {
      store: blobs,
      roots: () => [],
      persistedRoots: async () => [],
      graceMs: GRACE,
    };
    expect(await sweepUnreferencedBlobs(options)).toBe(0);
    expect(blobs.ids()).toEqual([recent]);

    const release = pinBlobs([recent]);
    expect(await sweepUnreferencedBlobs({ ...options, now: later })).toBe(0);
    release();
    expect(await sweepUnreferencedBlobs({ ...options, now: later })).toBe(1);
  });

  it('deletes nothing when the autosave record cannot be read', async () => {
    const blobs = new MemoryBlobStore();
    await blobs.put(bytes(1));
    const deleted = await sweepUnreferencedBlobs({
      store: blobs,
      roots: () => [],
      persistedRoots: () => Promise.reject(new Error('IndexedDB is unavailable')),
      graceMs: GRACE,
      now: later,
    });
    expect(deleted).toBeNull();
    expect(blobs.ids()).toHaveLength(1);
  });
});

describe('createBlobSweeper', () => {
  async function setup(
    overrides: Partial<Parameters<typeof createBlobSweeper>[0]> = {},
  ): Promise<{ blobs: MemoryBlobStore; sweeper: ReturnType<typeof createBlobSweeper> }> {
    const blobs = new MemoryBlobStore();
    await blobs.put(bytes(1));
    const sweeper = createBlobSweeper({
      store: () => blobs,
      roots: () => [],
      persistedRoots: async () => [],
      canSweep: () => true,
      otherSessionsOpen: async () => false,
      graceMs: GRACE,
      now: later,
      ...overrides,
    });
    return { blobs, sweeper };
  }

  it('does nothing while the gate is closed or another tab is open', async () => {
    const closed = await setup({ canSweep: () => false });
    expect(await closed.sweeper.runNow()).toBeNull();
    expect(closed.blobs.ids()).toHaveLength(1);

    const shared = await setup({ otherSessionsOpen: async () => true });
    expect(await shared.sweeper.runNow()).toBeNull();
    expect(shared.blobs.ids()).toHaveLength(1);
  });

  it('aborts when the gate closes while the autosave is being read', async () => {
    let gate = true;
    const { blobs, sweeper } = await setup({
      canSweep: () => gate,
      persistedRoots: async () => {
        gate = false;
        return [];
      },
    });
    expect(await sweeper.runNow()).toBeNull();
    expect(blobs.ids()).toHaveLength(1);
  });

  it('throttles and coalesces requests', async () => {
    const persistedRoots = vi.fn(async () => []);
    let clock = 0;
    const { sweeper } = await setup({ persistedRoots, now: () => clock, minIntervalMs: 60_000 });
    vi.useFakeTimers();
    sweeper.request();
    sweeper.request();
    await vi.advanceTimersByTimeAsync(0);
    expect(persistedRoots).toHaveBeenCalledTimes(1);

    clock = 1000;
    sweeper.request();
    sweeper.request();
    await vi.advanceTimersByTimeAsync(58_000);
    expect(persistedRoots).toHaveBeenCalledTimes(1);
    clock = 60_000;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(persistedRoots).toHaveBeenCalledTimes(2);

    sweeper.dispose();
    sweeper.request();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(persistedRoots).toHaveBeenCalledTimes(2);
  });
});

/** A minimal IndexedDB fake: one database, async requests, key cursors. */
function installFakeIndexedDb(): Map<string, unknown> {
  const data = new Map<string, unknown>();
  interface Req {
    result?: unknown;
    error?: unknown;
    onsuccess?: () => void;
    onerror?: () => void;
    onupgradeneeded?: () => void;
  }
  const transaction = () => {
    let pending = 0;
    const tx: {
      oncomplete?: () => void;
      onabort?: () => void;
      onerror?: () => void;
      objectStore: () => unknown;
    } = { objectStore: () => store };
    const settle = (run: () => unknown, request: Req = {}): Req => {
      pending += 1;
      queueMicrotask(() => {
        request.result = run();
        request.onsuccess?.();
        pending -= 1;
        if (pending === 0) queueMicrotask(() => pending === 0 && tx.oncomplete?.());
      });
      return request;
    };
    const store = {
      put: (value: unknown, key: string) => settle(() => (data.set(key, value), key)),
      get: (key: string) => settle(() => data.get(key)),
      delete: (key: string) => settle(() => void data.delete(key)),
      openKeyCursor: () => {
        const keys = [...data.keys()];
        let index = 0;
        const request: Req = {};
        const step = () =>
          settle(() => {
            if (index >= keys.length) return null;
            const primaryKey = keys[index];
            return {
              primaryKey,
              continue: () => {
                index += 1;
                step();
              },
            };
          }, request);
        step();
        return request;
      },
    };
    return tx;
  };
  const db = { objectStoreNames: { contains: () => true }, transaction };
  vi.stubGlobal('indexedDB', {
    open: () => {
      const request: Req = { result: db };
      queueMicrotask(() => request.onsuccess?.());
      return request;
    },
  });
  return data;
}

describe('IndexedDbBlobStore.sweep', () => {
  it('deletes the keys the predicate rejects in one transaction', async () => {
    const data = installFakeIndexedDb();
    const blobs = new IndexedDbBlobStore();
    const keep = await blobs.put(bytes(1));
    const drop = await blobs.put(bytes(2));
    expect(data.size).toBe(2);
    const deleted = await blobs.sweep((id) => id === keep);
    expect(deleted).toBe(1);
    expect([...data.keys()]).toEqual([keep]);
    expect(await blobs.get(drop)).toBeNull();
  });
});
