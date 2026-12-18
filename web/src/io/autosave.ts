/**
 * Autosave: the current scene is written to IndexedDB two
 * seconds after the last change, and the app offers "restore last session" on
 * start.
 *
 * Only the document JSON is stored here; its binary sections are already in the
 * content-addressed blob store, which is the same IndexedDB database, so a
 * restored document finds its blobs without copying them.
 */
import type { SceneDocument } from '@/scene/document';
import { migrateDocument } from '@/scene/document';
import type { SceneStoreState } from '@/scene/store';

import { openAppDatabase, requestToPromise } from './blobStore';

const SCENE_STORE = 'scenes';
const AUTOSAVE_KEY = 'last-session';
/**
 * "Don't offer to restore again". It lives in the same object store as the
 * autosave record, under its own key: one storage surface, no schema change.
 * A flag means the prompt is skipped on every later visit until it is cleared.
 */
const RESTORE_PROMPT_KEY = 'restore-prompt-disabled';

export interface AutosaveRecord {
  document: SceneDocument;
  fileName: string | null;
  savedAt: number;
  /**
   * Whether the document had unsaved edits when it was written. Restore keeps a
   * clean scene clean instead of treating every autosave as unsaved work.
   * Absent in records written before the flag existed: those restore dirty,
   * which is the old behaviour and the safe reading of unknown work.
   */
  dirty?: boolean;
}

/**
 * Run one request on the scene store. The request is issued in the same tick
 * as its transaction, which would otherwise auto-commit.
 */
async function sceneRequest<T>(
  mode: IDBTransactionMode,
  issue: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await openAppDatabase();
  return requestToPromise(issue(db.transaction(SCENE_STORE, mode).objectStore(SCENE_STORE)));
}

async function writeRecord(record: AutosaveRecord): Promise<void> {
  await sceneRequest('readwrite', (store) => store.put(record, AUTOSAVE_KEY));
}

/**
 * Where an autosave record that no longer migrates is kept aside, so the next
 * autosave does not overwrite the only copy of that session. One slot: a
 * later unreadable record replaces an earlier one.
 */
export const UNREADABLE_AUTOSAVE_KEY = 'last-session-unreadable';

export interface LoadAutosaveOptions {
  /**
   * The stored record exists but `migrateDocument` rejected it. `keptAside`
   * says whether it was copied to `UNREADABLE_AUTOSAVE_KEY`; when it was not,
   * the caller must not autosave over it.
   */
  onUnreadable?: (error: unknown, keptAside: boolean) => void;
}

/**
 * The last autosaved session, or null when there is none (or storage cannot be
 * read). A record that exists but cannot be migrated is not silently treated
 * as absent: it is copied aside and reported through `onUnreadable`.
 */
export async function loadAutosave(
  options: LoadAutosaveOptions = {},
): Promise<AutosaveRecord | null> {
  if (typeof indexedDB === 'undefined') return null;
  let record: AutosaveRecord | undefined;
  try {
    record = await sceneRequest(
      'readonly',
      (store) => store.get(AUTOSAVE_KEY) as IDBRequest<AutosaveRecord | undefined>,
    );
  } catch {
    return null;
  }
  if (!record) return null;
  try {
    return { ...record, document: migrateDocument(record.document) };
  } catch (error) {
    let keptAside = false;
    try {
      await sceneRequest('readwrite', (store) => store.put(record, UNREADABLE_AUTOSAVE_KEY));
      keptAside = true;
    } catch {
      // Not kept: the caller must hold autosave off (see `onUnreadable`).
    }
    options.onUnreadable?.(error, keptAside);
    return null;
  }
}

/**
 * The record kept aside by `loadAutosave` (raw), or null: a persisted root of
 * the blob sweep, so the unreadable session's blobs are not collected while it
 * is kept. Throws when storage cannot be read, like `loadAutosaveRecordForSweep`.
 */
export async function loadUnreadableAutosaveForSweep(): Promise<unknown> {
  if (typeof indexedDB === 'undefined') throw new Error('IndexedDB is unavailable');
  const record = await sceneRequest('readonly', (store) => store.get(UNREADABLE_AUTOSAVE_KEY));
  return record ?? null;
}

/**
 * The stored autosave record exactly as persisted (no migration), or null when
 * there is none — the blob sweep's persisted root (`blobSweep.ts`). Unlike
 * `loadAutosave` it throws when storage is missing or unreadable: the sweep
 * must not mistake "could not read" for "nothing to keep".
 */
export async function loadAutosaveRecordForSweep(): Promise<unknown> {
  if (typeof indexedDB === 'undefined') throw new Error('IndexedDB is unavailable');
  const record = await sceneRequest('readonly', (store) => store.get(AUTOSAVE_KEY));
  return record ?? null;
}

/** Drop the autosaved session (after the user discards it). */
export async function clearAutosave(): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  await sceneRequest('readwrite', (store) => store.delete(AUTOSAVE_KEY));
}

/**
 * Whether the user chose "Discard forever": the restore prompt stays off on
 * later visits. Missing or unreadable storage reads as `false` (offer the
 * prompt), which is the safe default.
 */
export async function loadRestorePromptDisabled(): Promise<boolean> {
  if (typeof indexedDB === 'undefined') return false;
  try {
    const value = await sceneRequest('readonly', (store) => store.get(RESTORE_PROMPT_KEY));
    return value === true;
  } catch {
    return false;
  }
}

/** Turn the restore prompt off/on; `false` clears the stored flag. */
export async function setRestorePromptDisabled(disabled: boolean): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  if (disabled) await sceneRequest('readwrite', (store) => store.put(true, RESTORE_PROMPT_KEY));
  else await sceneRequest('readwrite', (store) => store.delete(RESTORE_PROMPT_KEY));
}

/** Forget the "Discard forever" choice, so the prompt is offered again. */
export async function clearRestorePromptPreference(): Promise<void> {
  await setRestorePromptDisabled(false);
}

/**
 * Should the "Restore last session?" prompt be shown? Only while a record
 * exists and the user has not opted out with "Discard forever".
 */
export function shouldOfferRestore(
  record: AutosaveRecord | null,
  promptDisabled: boolean,
): boolean {
  return record !== null && !promptDisabled;
}

/** Flushers of every installed autosave, so the app can flush before a reload. */
const activeFlushers = new Set<() => Promise<void>>();

/**
 * Write any pending autosave now and resolve when it has landed (the same
 * flush `pagehide` triggers). Used before applying an app update and when a
 * long job starts (callers there may ignore the promise).
 */
export async function flushAutosave(): Promise<void> {
  await Promise.all([...activeFlushers].map((flush) => flush()));
}

export interface AutosaveOptions {
  /** Debounce window in ms (default 2000). */
  delay?: number;
  onSaved?: (record: AutosaveRecord) => void;
  onError?: (error: unknown) => void;
}

/** The store state an autosave record is keyed by: the dirty pair, not just `revision`. */
function autosaveKey(state: Pick<SceneStoreState, 'revision' | 'savedRevision'>): string {
  return `${state.revision}:${state.savedRevision}`;
}

/**
 * Autosave the store's document after every change. Returns an unsubscribe
 * function that also flushes a pending write.
 *
 * A write that fails leaves the revision unsaved, so the next change, a page
 * hide or the unsubscribe flush writes it again. A pending debounced write is
 * flushed when the page is hidden (`visibilitychange` → hidden, `pagehide`):
 * closing the tab inside the debounce window must not lose the last edits.
 */
export function installAutosave(
  store: { getState(): SceneStoreState; subscribe(listener: () => void): () => void },
  options: AutosaveOptions = {},
): () => void {
  if (typeof indexedDB === 'undefined') return () => undefined;
  const delay = options.delay ?? 2000;
  let timer: ReturnType<typeof setTimeout> | null = null;
  /**
   * `revision:savedRevision` of the stored record (only moved by a successful
   * write). Both parts matter: `markSaved` leaves `revision` alone, so a save
   * of a record written while dirty must still be rewritten as clean.
   */
  let lastKey = autosaveKey(store.getState());
  /** The key of the latest write still in flight, or null. */
  let pendingKey: string | null = null;
  /** Bumped per write: only the latest write's success moves `lastKey`. */
  let writeSeq = 0;

  /** The latest write started by `flush`, for `flushAutosave` to await. */
  let lastWrite: Promise<void> = Promise.resolve();

  const flush = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    const state = store.getState();
    const key = autosaveKey(state);
    if (key === lastKey || key === pendingKey) return;
    const record: AutosaveRecord = {
      document: state.document,
      fileName: state.fileName,
      savedAt: Date.now(),
      dirty: state.revision !== state.savedRevision,
    };
    writeSeq += 1;
    const seq = writeSeq;
    pendingKey = key;
    let write: Promise<void>;
    try {
      write = writeRecord(record);
    } catch (error) {
      write = Promise.reject(error);
    }
    lastWrite = write.catch(() => undefined);
    write.then(
      () => {
        if (seq !== writeSeq) return;
        pendingKey = null;
        lastKey = key;
        options.onSaved?.(record);
      },
      (error: unknown) => {
        if (seq === writeSeq) pendingKey = null;
        options.onError?.(error);
      },
    );
  };

  const flushAndWait = async () => {
    flush();
    await lastWrite;
  };
  activeFlushers.add(flushAndWait);

  const unsubscribe = store.subscribe(() => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(flush, delay);
  });

  const onVisibilityChange = () => {
    if (document.visibilityState === 'hidden') flush();
  };
  const hasDocument = typeof document !== 'undefined';
  const hasWindow = typeof window !== 'undefined';
  if (hasDocument) document.addEventListener('visibilitychange', onVisibilityChange);
  if (hasWindow) window.addEventListener('pagehide', flush);

  return () => {
    activeFlushers.delete(flushAndWait);
    unsubscribe();
    if (hasDocument) document.removeEventListener('visibilitychange', onVisibilityChange);
    if (hasWindow) window.removeEventListener('pagehide', flush);
    flush();
  };
}
