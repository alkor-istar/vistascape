/**
 * `installAutosave`: the debounced write, retry after a failed write (the
 * revision is marked saved only once the record is stored), the flush on page
 * hide, and the "Discard forever" preference (T9). IndexedDB is a minimal
 * in-memory fake.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  clearRestorePromptPreference,
  flushAutosave,
  installAutosave,
  loadAutosave,
  loadRestorePromptDisabled,
  setRestorePromptDisabled,
  shouldOfferRestore,
  UNREADABLE_AUTOSAVE_KEY,
} from '@/io/autosave';
import { createDefaultDocument } from '@/scene/document';
import type { SceneStoreState } from '@/scene/store';

interface FakeRequest {
  result?: unknown;
  error?: unknown;
  onsuccess?: () => void;
  onerror?: () => void;
  onupgradeneeded?: () => void;
}

const records = new Map<string, unknown>();
let failPuts = 0;
let puts = 0;

function settle(request: FakeRequest, run: () => unknown): FakeRequest {
  queueMicrotask(() => {
    try {
      request.result = run();
      request.onsuccess?.();
    } catch (error) {
      request.error = error;
      request.onerror?.();
    }
  });
  return request;
}

const objectStore = {
  put(value: unknown, key: string) {
    return settle({}, () => {
      puts += 1;
      if (failPuts > 0) {
        failPuts -= 1;
        throw new Error('QuotaExceededError');
      }
      records.set(key, structuredClone(value));
      return key;
    });
  },
  get(key: string) {
    return settle({}, () => records.get(key));
  },
  delete(key: string) {
    return settle({}, () => records.delete(key));
  },
};

const fakeDb = {
  objectStoreNames: { contains: () => true },
  createObjectStore: vi.fn(),
  transaction: () => ({ objectStore: () => objectStore }),
};

const fakeIndexedDb = {
  open() {
    return settle({}, () => fakeDb);
  },
};

type FakeState = Pick<SceneStoreState, 'revision' | 'savedRevision' | 'document' | 'fileName'>;

function fakeStore(initial: number) {
  let state: FakeState = {
    revision: initial,
    savedRevision: initial,
    document: createDefaultDocument(),
    fileName: null,
  };
  const listeners = new Set<() => void>();
  const set = (next: FakeState) => {
    state = next;
    for (const listener of listeners) listener();
  };
  return {
    getState: () => state as SceneStoreState,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** An edit: the revision moves, `savedRevision` stays. */
    edit(revision: number, fileName: string) {
      set({ ...state, revision, fileName });
    },
    /** A file load (`replaceDocument`): the new revision is saved already. */
    load(revision: number, fileName: string) {
      set({ ...state, revision, savedRevision: revision, fileName });
    },
    /** File ▸ Save: the saved revision catches up with the edit. */
    markSaved() {
      set({ ...state, savedRevision: state.revision });
    },
  };
}

async function drain() {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

function setVisibility(value: DocumentVisibilityState) {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value });
}

beforeEach(() => {
  records.clear();
  failPuts = 0;
  puts = 0;
  vi.stubGlobal('indexedDB', fakeIndexedDb);
  vi.useFakeTimers();
  setVisibility('visible');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  setVisibility('visible');
});

describe('installAutosave', () => {
  it('writes once after the debounce window', async () => {
    const store = fakeStore(0);
    const onSaved = vi.fn();
    const dispose = installAutosave(store, { delay: 2000, onSaved });
    store.edit(1, 'a.v4s');
    store.edit(2, 'b.v4s');
    await vi.advanceTimersByTimeAsync(1999);
    expect(puts).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    await drain();
    expect(puts).toBe(1);
    expect(onSaved).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
    await expect(loadAutosave()).resolves.toMatchObject({ fileName: 'b.v4s' });
    dispose();
    expect(puts).toBe(1);
  });

  it('retries a revision whose write failed', async () => {
    const store = fakeStore(0);
    const onError = vi.fn();
    const onSaved = vi.fn();
    const dispose = installAutosave(store, { delay: 100, onError, onSaved });
    failPuts = 1;
    store.edit(1, 'a.v4s');
    await vi.advanceTimersByTimeAsync(100);
    await drain();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(records.size).toBe(0);

    // The same revision is still unsaved: hiding the page writes it again.
    setVisibility('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    await drain();
    expect(puts).toBe(2);
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(records.size).toBe(1);

    // Saved now: a second hide does not write again.
    document.dispatchEvent(new Event('visibilitychange'));
    await drain();
    expect(puts).toBe(2);
    dispose();
  });

  it('flushes a pending write when the page is hidden', async () => {
    const store = fakeStore(0);
    const dispose = installAutosave(store, { delay: 2000 });
    store.edit(1, 'a.v4s');
    setVisibility('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    await drain();
    expect(puts).toBe(1);
    // The debounce timer was consumed by the flush.
    await vi.advanceTimersByTimeAsync(5000);
    await drain();
    expect(puts).toBe(1);
    dispose();
  });

  it('flushes a pending write on pagehide and stops listening once disposed', async () => {
    const store = fakeStore(0);
    const dispose = installAutosave(store, { delay: 2000 });
    store.edit(1, 'a.v4s');
    window.dispatchEvent(new Event('pagehide'));
    await drain();
    expect(puts).toBe(1);

    dispose();
    store.edit(2, 'b.v4s');
    window.dispatchEvent(new Event('pagehide'));
    await vi.advanceTimersByTimeAsync(5000);
    await drain();
    expect(puts).toBe(1);
  });

  it('flushes the pending write on dispose', async () => {
    const store = fakeStore(0);
    const dispose = installAutosave(store, { delay: 2000 });
    store.edit(1, 'a.v4s');
    dispose();
    await drain();
    expect(puts).toBe(1);
  });

  it('records a clean document as clean, and a save rewrites it', async () => {
    const store = fakeStore(0);
    const dispose = installAutosave(store, { delay: 100 });

    // File ▸ Open (or a startup scene): a new revision that is already saved.
    store.load(1, 'a.v4s');
    await vi.advanceTimersByTimeAsync(100);
    await drain();
    await expect(loadAutosave()).resolves.toMatchObject({ fileName: 'a.v4s', dirty: false });

    // An edit makes the same document dirty.
    store.edit(2, 'a.v4s');
    await vi.advanceTimersByTimeAsync(100);
    await drain();
    await expect(loadAutosave()).resolves.toMatchObject({ dirty: true });

    // File ▸ Save does not change the revision, only `savedRevision`: the
    // record is rewritten as clean.
    store.markSaved();
    await vi.advanceTimersByTimeAsync(100);
    await drain();
    await expect(loadAutosave()).resolves.toMatchObject({ dirty: false });
    dispose();
  });
});

describe('restore prompt preference (T9)', () => {
  it('offers the prompt when no flag is stored, and only with a record', () => {
    const record = {
      document: createDefaultDocument(),
      fileName: 'a.v4s',
      savedAt: 1,
    };
    expect(shouldOfferRestore(record, false)).toBe(true);
    expect(shouldOfferRestore(record, true)).toBe(false);
    expect(shouldOfferRestore(null, false)).toBe(false);
  });

  it('defaults to false, stores true and clears back to false', async () => {
    await expect(loadRestorePromptDisabled()).resolves.toBe(false);

    await setRestorePromptDisabled(true);
    await expect(loadRestorePromptDisabled()).resolves.toBe(true);

    await setRestorePromptDisabled(false);
    await expect(loadRestorePromptDisabled()).resolves.toBe(false);

    await setRestorePromptDisabled(true);
    await clearRestorePromptPreference();
    await expect(loadRestorePromptDisabled()).resolves.toBe(false);
  });

  it('keeps the autosave record when the preference is set or cleared', async () => {
    const store = fakeStore(0);
    const dispose = installAutosave(store, { delay: 100 });
    store.edit(1, 'a.v4s');
    await vi.advanceTimersByTimeAsync(100);
    await drain();

    await setRestorePromptDisabled(true);
    await expect(loadAutosave()).resolves.toMatchObject({ fileName: 'a.v4s' });

    await clearRestorePromptPreference();
    await expect(loadAutosave()).resolves.toMatchObject({ fileName: 'a.v4s' });
    await expect(loadRestorePromptDisabled()).resolves.toBe(false);
    dispose();
  });
});

describe('an autosave record that no longer migrates', () => {
  it('is kept aside and reported instead of read as absent', async () => {
    const stored = { document: { format: 'from-the-future' }, fileName: 'x.v4s', savedAt: 1 };
    records.set('last-session', stored);
    const onUnreadable = vi.fn();
    await expect(loadAutosave({ onUnreadable })).resolves.toBeNull();
    expect(onUnreadable).toHaveBeenCalledTimes(1);
    expect(onUnreadable.mock.calls[0]![1]).toBe(true);
    expect(String(onUnreadable.mock.calls[0]![0])).toContain('unsupported scene format');
    // The raw record survives the next autosave, which writes `last-session`.
    expect(records.get(UNREADABLE_AUTOSAVE_KEY)).toEqual(stored);
  });

  it('reports keptAside = false when the copy cannot be written', async () => {
    records.set('last-session', { document: null, fileName: null, savedAt: 1 });
    failPuts = 1;
    const onUnreadable = vi.fn();
    await expect(loadAutosave({ onUnreadable })).resolves.toBeNull();
    expect(onUnreadable.mock.calls[0]![1]).toBe(false);
    expect(records.has(UNREADABLE_AUTOSAVE_KEY)).toBe(false);
  });
});

describe('flushAutosave', () => {
  it('writes a pending edit now and resolves once it has landed', async () => {
    const store = fakeStore(0);
    const dispose = installAutosave(store, { delay: 2000 });
    store.edit(1, 'a.vscape');
    expect(records.has('last-session')).toBe(false);
    const done = flushAutosave();
    await vi.advanceTimersByTimeAsync(0);
    await done;
    expect(records.has('last-session')).toBe(true);
    dispose();
  });

  it('resolves immediately when no autosave is installed or nothing is pending', async () => {
    await expect(flushAutosave()).resolves.toBeUndefined();
    const dispose = installAutosave(fakeStore(0));
    await expect(flushAutosave()).resolves.toBeUndefined();
    expect(puts).toBe(0);
    dispose();
  });
});
