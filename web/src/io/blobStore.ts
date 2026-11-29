/**
 * Content-addressed blob storage for the document's binary sections.
 *
 * The scene document is JSON; the elevation grid, the colour/shade maps, the
 * cloud bitmap and embedded textures live here, keyed by the SHA-256 of their
 * bytes. Two implementations: in-memory (tests, and the `.vscape` reader) and
 * IndexedDB (the app).
 */

/** A content-addressed store of binary blobs. */
export interface BlobStore {
  /** Store `data` and return its SHA-256 id (idempotent). */
  put(data: Uint8Array): Promise<string>;
  /** The bytes for `id`, or null when the blob is missing. */
  get(id: string): Promise<Uint8Array | null>;
  delete(id: string): Promise<void>;
  /**
   * Delete every stored blob for which `isLive(id)` is false and return how
   * many went. `isLive` is consulted synchronously, per id, inside the store's
   * own transaction, so a put pinned after the sweep started is still seen
   * (see `blobSweep.ts`). Optional: a store without it is never swept.
   */
  sweep?(isLive: (id: string) => boolean): Promise<number>;
}

/**
 * Recently written blob ids, with the time of their last put, for every store
 * in the page. A blob written by an in-flight operation (a load that has not
 * reached `replaceDocument` yet) is referenced by nothing, so the sweep keeps
 * any id put within its grace period. Explicit pins (`pinBlobs`) hold an id
 * regardless of age.
 */
const recentPuts = new Map<string, number>();
const explicitPins = new Map<string, number>();

/** Record a put of `id` (called before the write, so a concurrent sweep keeps it). */
export function notePut(id: string, now = Date.now()): void {
  recentPuts.set(id, now);
}

/** Hold `ids` against the sweep until the returned release is called. */
export function pinBlobs(ids: Iterable<string>): () => void {
  const held = [...ids];
  for (const id of held) explicitPins.set(id, (explicitPins.get(id) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    for (const id of held) {
      const count = (explicitPins.get(id) ?? 0) - 1;
      if (count > 0) explicitPins.set(id, count);
      else explicitPins.delete(id);
    }
  };
}

/** True when `id` was put within `graceMs` of `now`, or is explicitly pinned. */
export function isBlobPinned(id: string, graceMs: number, now = Date.now()): boolean {
  if (explicitPins.has(id)) return true;
  const at = recentPuts.get(id);
  return at !== undefined && now - at < graceMs;
}

/** Forget put records older than `graceMs` (the sweep calls this). */
export function pruneRecentPuts(graceMs: number, now = Date.now()): void {
  for (const [id, at] of recentPuts) if (now - at >= graceMs) recentPuts.delete(id);
}

/** Test seam: forget every put record and pin. */
export function resetBlobPins(): void {
  recentPuts.clear();
  explicitPins.clear();
}

/** Lower-case hex SHA-256 of `data` (Web Crypto; available in browsers and Node). */
export async function sha256Hex(data: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', data as unknown as ArrayBuffer);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/** A blob store in a `Map`; the `.vscape` reader and the tests use it. */
export class MemoryBlobStore implements BlobStore {
  private readonly blobs = new Map<string, Uint8Array>();

  async put(data: Uint8Array): Promise<string> {
    const id = await sha256Hex(data);
    notePut(id);
    if (!this.blobs.has(id)) this.blobs.set(id, data.slice());
    return id;
  }

  async get(id: string): Promise<Uint8Array | null> {
    return this.blobs.get(id) ?? null;
  }

  async delete(id: string): Promise<void> {
    this.blobs.delete(id);
  }

  async sweep(isLive: (id: string) => boolean): Promise<number> {
    let deleted = 0;
    for (const id of [...this.blobs.keys()]) {
      if (isLive(id)) continue;
      this.blobs.delete(id);
      deleted += 1;
    }
    return deleted;
  }

  /** Every id in the store (the `.vscape` writer needs them). */
  ids(): string[] {
    return [...this.blobs.keys()];
  }
}

/** The app's IndexedDB database: the blob store and the autosave's `scenes` store. */
const DB_NAME = 'vistascape';
const DB_VERSION = 1;
const BLOB_STORE = 'blobs';

/** Open (creating on first use) the app's database. */
export function openAppDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(BLOB_STORE)) db.createObjectStore(BLOB_STORE);
      if (!db.objectStoreNames.contains('scenes')) db.createObjectStore('scenes');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB open failed'));
  });
}

export function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

/** IndexedDB-backed blob store, shared by autosave and the `.vscape` reader. */
export class IndexedDbBlobStore implements BlobStore {
  private database: Promise<IDBDatabase> | null = null;

  private db(): Promise<IDBDatabase> {
    this.database ??= openAppDatabase();
    return this.database;
  }

  async put(data: Uint8Array): Promise<string> {
    const id = await sha256Hex(data);
    notePut(id);
    const db = await this.db();
    const store = db.transaction(BLOB_STORE, 'readwrite').objectStore(BLOB_STORE);
    // `put` structured-clones the value, which copies a view's whole underlying
    // buffer; only a partial view needs compacting first.
    const whole = data.byteOffset === 0 && data.byteLength === data.buffer.byteLength;
    await requestToPromise(store.put(whole ? data : data.slice(), id));
    return id;
  }

  async get(id: string): Promise<Uint8Array | null> {
    const db = await this.db();
    const store = db.transaction(BLOB_STORE, 'readonly').objectStore(BLOB_STORE);
    const value = await requestToPromise(store.get(id) as IDBRequest<Uint8Array | undefined>);
    return value ?? null;
  }

  async delete(id: string): Promise<void> {
    const db = await this.db();
    const store = db.transaction(BLOB_STORE, 'readwrite').objectStore(BLOB_STORE);
    await requestToPromise(store.delete(id));
  }

  /**
   * One readwrite transaction over the keys (values are never loaded): every
   * key `isLive` rejects is deleted. IndexedDB serialises transactions on the
   * store, so a put either lands before (and `isLive` sees its pin) or after.
   */
  async sweep(isLive: (id: string) => boolean): Promise<number> {
    const db = await this.db();
    const transaction = db.transaction(BLOB_STORE, 'readwrite');
    const store = transaction.objectStore(BLOB_STORE);
    let deleted = 0;
    return new Promise((resolve, reject) => {
      const cursorRequest = store.openKeyCursor();
      cursorRequest.onsuccess = () => {
        const cursor = cursorRequest.result;
        if (!cursor) return;
        const id = String(cursor.primaryKey);
        if (!isLive(id)) {
          store.delete(cursor.primaryKey);
          deleted += 1;
        }
        cursor.continue();
      };
      cursorRequest.onerror = () =>
        reject(cursorRequest.error ?? new Error('IndexedDB cursor failed'));
      transaction.oncomplete = () => resolve(deleted);
      transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB sweep aborted'));
      transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB sweep failed'));
    });
  }
}

/**
 * The app's blob store (IndexedDB), shared by the file actions, autosave and
 * the derived terrain grid. One instance per page so a blob written by a file
 * load is visible to the renderer without copying.
 */
let sceneBlobs: BlobStore | null = null;

export function sceneBlobStore(): BlobStore {
  sceneBlobs ??= new IndexedDbBlobStore();
  return sceneBlobs;
}

/** Test seam: swap the app's blob store (the unit tests use an in-memory one). */
export function setSceneBlobStore(store: BlobStore | null): void {
  sceneBlobs = store;
}
