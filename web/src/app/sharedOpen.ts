/**
 * Opening files that arrive from outside the app: the Web Share Target
 * (`./?shared=<id>`, a record the service worker parked in IndexedDB) and the
 * `launchQueue` of installed `file_handlers`. Both end in
 * `SceneFileApi.openSharedFile`, which uses the normal open path.
 *
 * Decisions:
 *  - Scene containers (`.v4s .scm .dem .vscape`) open as landscapes.
 *  - `.scr` runs as a script (no frame output).
 *  - `.png` is a 16-bit PNG heightmap and `.tif/.tiff` a GeoTIFF: they go
 *    through the height import, which shows its summary before replacing the
 *    scene. Other `image/*` types are refused with a sentence: the Image window
 *    only shows renders and pictures that the user loads from inside it.
 *  - `.cld` has no loader in the app; it is refused with a sentence.
 */
import { extensionOf, type OpenedFile } from '@/io/fileAccess';
import type { HeightImportFormat } from '@/io/heightImport';
import { createIdbSharedFileStore, type SharedFileRecord } from '@/pwa/shareTarget';

export type SharedRequest = { kind: 'file'; id: string } | { kind: 'error'; reason: string };

/** Read `?shared=<id>` / `?shared-error=<reason>` from a query string. */
export function parseSharedQuery(search: string): SharedRequest | null {
  const params = new URLSearchParams(search);
  const id = params.get('shared');
  if (id) return { kind: 'file', id };
  const reason = params.get('shared-error');
  if (reason !== null) return { kind: 'error', reason };
  return null;
}

/** The URL without the share parameters (other parameters and the hash stay). */
export function withoutSharedParams(href: string): string {
  const url = new URL(href);
  url.searchParams.delete('shared');
  url.searchParams.delete('shared-error');
  return `${url.pathname}${url.search}${url.hash}`;
}

/** The toast sentence for a `?shared-error=` reason. */
export function sharedErrorText(reason: string): string {
  switch (reason) {
    case 'empty':
      return 'The shared item contained no file.';
    case 'invalid':
      return 'The shared data could not be read.';
    case 'storage':
      return 'The shared file could not be stored. Free some space and try again.';
    default:
      return 'The shared file could not be opened.';
  }
}

/** What to do with an incoming file. */
export type SharedFileKind =
  | { kind: 'scene' }
  | { kind: 'script' }
  | { kind: 'height'; format: HeightImportFormat }
  | { kind: 'unsupported'; reason: string };

const SCENE_EXTENSIONS = new Set(['.v4s', '.scm', '.dem', '.vscape']);
const HEIGHT_EXTENSIONS: Record<string, HeightImportFormat> = {
  '.png': 'png16',
  '.tif': 'geotiff',
  '.tiff': 'geotiff',
  '.asc': 'esri-ascii',
  '.hgt': 'srtm',
};

/** A file name for a record, adding the extension a bare image type implies. */
export function sharedFileName(name: string, type: string): string {
  if (extensionOf(name)) return name;
  if (type === 'image/png') return `${name || 'image'}.png`;
  if (type === 'image/tiff') return `${name || 'image'}.tif`;
  return name || 'shared file';
}

export function classifySharedFile(name: string): SharedFileKind {
  const extension = extensionOf(name);
  if (SCENE_EXTENSIONS.has(extension)) return { kind: 'scene' };
  if (extension === '.scr') return { kind: 'script' };
  const format = HEIGHT_EXTENSIONS[extension];
  if (format) return { kind: 'height', format };
  if (extension === '.cld') {
    return {
      kind: 'unsupported',
      reason: `${name}: cloud pattern files cannot be opened directly`,
    };
  }
  return {
    kind: 'unsupported',
    reason: `${name}: this file type cannot be opened (use a scene, script, PNG or GeoTIFF heightmap)`,
  };
}

/** The part of the share store the page uses (a fake in tests). */
export interface SharedRecordStore {
  get(id: string): Promise<SharedFileRecord | undefined>;
  delete(id: string): Promise<void>;
}

/**
 * Read the shared file and delete its record. The record goes even when the
 * read fails (a half-readable blob would otherwise stay until the 24 h prune).
 * Null when the record is gone (an expired or already-opened link).
 */
export async function readSharedFile(
  id: string,
  store: SharedRecordStore = createIdbSharedFileStore(),
): Promise<OpenedFile | null> {
  const record = await store.get(id);
  if (!record) return null;
  try {
    const bytes = new Uint8Array(await record.file.arrayBuffer());
    return { name: sharedFileName(record.name, record.type), bytes };
  } finally {
    await store.delete(id).catch(() => undefined);
  }
}

let initial: SharedRequest | null | undefined;
let handled = false;

/** The request in the page's first URL (memoised: React may mount twice). */
export function peekSharedRequest(): SharedRequest | null {
  if (initial === undefined) {
    initial = typeof location === 'undefined' ? null : parseSharedQuery(location.search);
  }
  return handled ? null : initial;
}

/** Take the request once and clean the share parameters from the address bar. */
export function takeSharedRequest(): SharedRequest | null {
  const request = peekSharedRequest();
  if (!request) return null;
  handled = true;
  try {
    history.replaceState(history.state, '', withoutSharedParams(location.href));
  } catch {
    // A sandboxed frame may refuse; the request is already taken.
  }
  return request;
}

/** Test seam: forget the memoised first URL. */
export function resetSharedRequest(): void {
  initial = undefined;
  handled = false;
}

interface LaunchParams {
  files: { getFile(): Promise<File> }[];
}

/**
 * Consume `launchQueue` (installed `file_handlers`): each launched file goes to
 * `open`. A no-op where `launchQueue` is missing (Android Chrome today).
 */
export function installLaunchQueue(open: (file: OpenedFile) => void): void {
  const queue = (
    globalThis as { launchQueue?: { setConsumer(consumer: (p: LaunchParams) => void): void } }
  ).launchQueue;
  queue?.setConsumer((params) => {
    // One document at a time: loads are sequenced by the open path.
    const handle = params.files[0];
    if (!handle) return;
    void handle.getFile().then(async (file) => {
      open({ name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) });
    });
  });
}
