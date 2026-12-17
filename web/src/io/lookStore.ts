/**
 * The user's look presets (U7), kept in the browser.
 *
 * They are an app preference, not scene data: one array under a fixed key of
 * the app database's preference store (the same store the autosave keeps its
 * "do not ask again" flag in). Missing or blocked storage reads as "no user
 * looks" and writes fail quietly with a thrown error the caller reports.
 * `.vslook` import/export (`scene/lookPresets.ts`) moves looks between
 * browsers.
 */
import { migrateLookPreset, type LookPreset } from '@/scene/document';

import { openAppDatabase, requestToPromise } from './blobStore';

const STORE = 'scenes';
const KEY = 'user-looks';

/** Where the looks live; tests swap it for a memory backend. */
export interface LookStorage {
  read(): Promise<unknown>;
  write(value: unknown): Promise<void>;
}

const indexedDbStorage: LookStorage = {
  async read() {
    if (typeof indexedDB === 'undefined') return undefined;
    const db = await openAppDatabase();
    try {
      return await requestToPromise(db.transaction(STORE, 'readonly').objectStore(STORE).get(KEY));
    } finally {
      db.close();
    }
  },
  async write(value) {
    if (typeof indexedDB === 'undefined') throw new Error('IndexedDB is unavailable');
    const db = await openAppDatabase();
    try {
      await requestToPromise(db.transaction(STORE, 'readwrite').objectStore(STORE).put(value, KEY));
    } finally {
      db.close();
    }
  },
};

let storage: LookStorage = indexedDbStorage;

/** Replace the backend (null restores IndexedDB). For tests. */
export function setLookStorage(next: LookStorage | null): void {
  storage = next ?? indexedDbStorage;
}

/** The saved user looks; malformed entries are dropped, failures read as none. */
export async function loadUserLooks(): Promise<LookPreset[]> {
  let raw: unknown;
  try {
    raw = await storage.read();
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const looks: LookPreset[] = [];
  for (const entry of raw) {
    const look = migrateLookPreset(entry);
    if (!look || seen.has(look.id)) continue;
    seen.add(look.id);
    looks.push(look);
  }
  return looks;
}

/** Replace the saved user looks. Throws when the browser refuses to store them. */
export async function saveUserLooks(looks: readonly LookPreset[]): Promise<void> {
  await storage.write(structuredClone([...looks]));
}
