/**
 * Web Share Target: the service worker receives the POSTed file, parks it in a
 * transient IndexedDB store and redirects to `./?shared=<id>`. The page opens
 * it through the normal open path and deletes the record.
 *
 * Storage contract (read by the page side):
 *   database `vistascape-share` (version 1), object store `shared`
 *   (keyPath `id`), records `SharedFileRecord`. Records older than
 *   `SHARED_FILE_TTL_MS` are pruned whenever a new file is stored.
 *
 * `handleShareTarget` is a pure request -> response function over an injected
 * store, so it is unit-tested without a worker.
 */

export const SHARE_DB_NAME = 'vistascape-share';
export const SHARE_STORE_NAME = 'shared';
export const SHARE_FORM_FIELD = 'files';
export const SHARE_ACTION_PATH = 'share-target';
export const SHARED_FILE_TTL_MS = 24 * 60 * 60 * 1000;

export interface SharedFileRecord {
  id: string;
  name: string;
  /** MIME type as reported by the sharing app; may be empty. */
  type: string;
  size: number;
  createdAt: number;
  file: Blob;
}

export interface SharedFileStore {
  put(record: SharedFileRecord): Promise<void>;
  /** Drop records created before `cutoff` (epoch ms). */
  prune(cutoff: number): Promise<void>;
}

export interface ShareTargetDeps {
  store: SharedFileStore;
  /** URL the app is served from (the worker's scope). */
  scope: string;
  now?: () => number;
  newId?: () => string;
}

/**
 * Store the first shared file and answer with a redirect to the app. Anything
 * unusable (no file, not multipart) still redirects, with `?shared-error=`, so
 * the user lands in the app rather than on a worker error page.
 */
export async function handleShareTarget(
  request: Request,
  deps: ShareTargetDeps,
): Promise<Response> {
  const now = deps.now ?? Date.now;
  const target = (query: string) => Response.redirect(new URL(`./?${query}`, deps.scope).href, 303);
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return target('shared-error=invalid');
  }
  const file = form
    .getAll(SHARE_FORM_FIELD)
    .find((entry): entry is File => typeof entry !== 'string' && entry.size > 0);
  if (!file) return target('shared-error=empty');
  const id = (deps.newId ?? (() => crypto.randomUUID()))();
  try {
    await deps.store.prune(now() - SHARED_FILE_TTL_MS);
    await deps.store.put({
      id,
      name: file.name,
      type: file.type,
      size: file.size,
      createdAt: now(),
      file,
    });
  } catch {
    return target('shared-error=storage');
  }
  return target(`shared=${encodeURIComponent(id)}`);
}

function wrap<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

function openShareDb(factory: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const open = factory.open(SHARE_DB_NAME, 1);
    open.onupgradeneeded = () => {
      if (!open.result.objectStoreNames.contains(SHARE_STORE_NAME)) {
        open.result.createObjectStore(SHARE_STORE_NAME, { keyPath: 'id' });
      }
    };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error ?? new Error('cannot open the share database'));
  });
}

/** The IndexedDB-backed store used by the worker (and by the page to read/delete). */
export function createIdbSharedFileStore(factory: IDBFactory = indexedDB): SharedFileStore & {
  get(id: string): Promise<SharedFileRecord | undefined>;
  delete(id: string): Promise<void>;
} {
  const run = async <T>(
    mode: IDBTransactionMode,
    issue: (store: IDBObjectStore) => IDBRequest<T>,
  ): Promise<T> => {
    const db = await openShareDb(factory);
    try {
      return await wrap(
        issue(db.transaction(SHARE_STORE_NAME, mode).objectStore(SHARE_STORE_NAME)),
      );
    } finally {
      db.close();
    }
  };
  return {
    put: async (record) => {
      await run('readwrite', (store) => store.put(record));
    },
    prune: async (cutoff) => {
      const db = await openShareDb(factory);
      try {
        const store = db.transaction(SHARE_STORE_NAME, 'readwrite').objectStore(SHARE_STORE_NAME);
        const all = await wrap(store.getAll() as IDBRequest<SharedFileRecord[]>);
        for (const record of all) if (record.createdAt < cutoff) store.delete(record.id);
      } finally {
        db.close();
      }
    },
    get: (id) =>
      run('readonly', (store) => store.get(id) as IDBRequest<SharedFileRecord | undefined>),
    delete: async (id) => {
      await run('readwrite', (store) => store.delete(id));
    },
  };
}
