/**
 * File open/save for the scene formats.
 *
 * Chromium gets the File System Access API (`showOpenFilePicker` /
 * `showSaveFilePicker`); every other browser falls back to a hidden
 * `<input type="file">` for opening and a download link for saving
 * (port-plan §9: Firefox and Safari get download-based save).
 *
 * A streaming save (the animation export) can use the picker *before* the job
 * starts: `openFileSink` returns a positional `AnimationSink` over the handle's
 * writable stream, so the output never has to be accumulated in memory.
 */
import { pushToast } from '@/app/ui/toasts';
import { isCoarsePointer } from '@/render/gpu/tierRuntime';

import type { AnimationSink } from './animationSink';

export interface OpenedFile {
  name: string;
  bytes: Uint8Array;
}

interface FilePickerType {
  description: string;
  accept: Record<string, string[]>;
}

/** The `FileSystemWritableFileStream` calls a positional sink needs. */
interface FileSystemWritableLike {
  write(data: Uint8Array | { type: 'write'; position: number; data: Uint8Array }): Promise<void>;
  close(): Promise<void>;
  abort?(): Promise<void>;
  truncate?(size: number): Promise<void>;
}

interface FileSystemFileHandleLike {
  name: string;
  getFile(): Promise<File>;
  createWritable(): Promise<FileSystemWritableLike>;
}

interface FileSystemDirectoryHandleLike {
  name: string;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<FileSystemFileHandleLike>;
}

interface PickerWindow {
  showOpenFilePicker?: (options: {
    types?: FilePickerType[];
    multiple?: boolean;
    excludeAcceptAllOption?: boolean;
  }) => Promise<FileSystemFileHandleLike[]>;
  showSaveFilePicker?: (options: {
    suggestedName?: string;
    types?: FilePickerType[];
  }) => Promise<FileSystemFileHandleLike>;
  showDirectoryPicker?: (options?: {
    id?: string;
    mode?: 'read' | 'readwrite';
  }) => Promise<FileSystemDirectoryHandleLike>;
}

function pickerWindow(): PickerWindow {
  return globalThis as unknown as PickerWindow;
}

/** Build the picker type list from an `accept` string (`.v4s,.scm`). */
function pickerTypes(accept: string, description: string): FilePickerType[] {
  const extensions = accept
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.startsWith('.'))
    .map((entry) => entry.toLowerCase());
  if (extensions.length === 0) return [];
  return [{ description, accept: { 'application/octet-stream': extensions } }];
}

/** The extension entries (`.v4s`) of an `accept` string, lower-cased. */
export function acceptedExtensions(accept: string): string[] {
  return accept
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.startsWith('.'));
}

/**
 * The `accept` attribute for the fallback `<input type=file>`. Android's picker
 * maps `accept` to MIME types and greys out files whose extension it does not
 * know (`.v4s`), so with a coarse pointer the extension entries are dropped
 * (MIME entries such as `image/*` stay) and `validatePickedFile` checks the
 * choice after the fact. Desktop keeps the extension list.
 */
export function inputAccept(accept: string, coarse: boolean): string {
  if (!coarse) return accept;
  return accept
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && !entry.startsWith('.'))
    .join(',');
}

/**
 * A sentence when `name` is not one of the `accept` extensions, else null.
 * Accepts anything when the list holds no extensions.
 */
export function validatePickedFile(name: string, accept: string): string | null {
  const extensions = acceptedExtensions(accept);
  if (extensions.length === 0 || extensions.includes(extensionOf(name))) return null;
  return `${name} is not a supported file. Choose a ${extensions.join(', ')} file.`;
}

/** The lower-cased extension of `name` with its dot (`.v4s`), or `''`. */
export function extensionOf(name: string): string {
  const index = name.lastIndexOf('.');
  return index < 0 ? '' : name.slice(index).toLowerCase();
}

/** Open a file chosen by the user; null when the picker was cancelled. */
export async function openFile(accept: string, description: string): Promise<OpenedFile | null> {
  const files = await pickFiles(accept, description, false);
  return files[0] ?? null;
}

/**
 * Open several files at once (File ▸ Open Region…). An empty array means the
 * picker was cancelled; the order is the picker's selection order.
 */
export function openFiles(accept: string, description: string): Promise<OpenedFile[]> {
  return pickFiles(accept, description, true);
}

async function pickFiles(
  accept: string,
  description: string,
  multiple: boolean,
): Promise<OpenedFile[]> {
  const picker = pickerWindow();
  if (!picker.showOpenFilePicker) return pickWithInput(accept, multiple);
  try {
    const handles = await picker.showOpenFilePicker({
      types: pickerTypes(accept, description),
      multiple,
      excludeAcceptAllOption: false,
    });
    const files: OpenedFile[] = [];
    for (const handle of handles) files.push(await readFile(await handle.getFile()));
    return files;
  } catch (error) {
    if ((error as DOMException).name === 'AbortError') return [];
    throw error;
  }
}

async function readFile(file: File): Promise<OpenedFile> {
  return { name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) };
}

function pickWithInput(accept: string, multiple: boolean): Promise<OpenedFile[]> {
  return new Promise((resolve, reject) => {
    const input = document.createElement('input');
    input.type = 'file';
    const coarse = isCoarsePointer();
    const inputFilter = inputAccept(accept, coarse);
    if (inputFilter) input.accept = inputFilter;
    input.multiple = multiple;
    input.style.display = 'none';
    const cleanup = () => input.remove();
    input.addEventListener('change', () => {
      const files = Array.from(input.files ?? []);
      cleanup();
      if (files.length === 0) {
        resolve([]);
        return;
      }
      // With the extension filter dropped (coarse pointer) the picker lets
      // anything through: reject a wrong type here, with a sentence.
      const problem = coarse
        ? files.map((file) => validatePickedFile(file.name, accept)).find((text) => text)
        : null;
      if (problem) {
        pushToast({ tone: 'error', message: 'Cannot open that file', detail: problem });
        resolve([]);
        return;
      }
      Promise.all(files.map(readFile)).then(resolve).catch(reject);
    });
    input.addEventListener('cancel', () => {
      cleanup();
      resolve([]);
    });
    document.body.append(input);
    input.click();
  });
}

/**
 * Save bytes under `name`. Resolves to the name actually written (the save
 * picker lets the user rename it), or null when the user cancelled.
 */
export async function saveFile(
  name: string,
  bytes: Uint8Array,
  accept: string,
  description: string,
): Promise<string | null> {
  const picker = pickerWindow();
  if (picker.showSaveFilePicker) {
    try {
      const handle = await picker.showSaveFilePicker({
        suggestedName: name,
        types: pickerTypes(accept, description),
      });
      const writable = await handle.createWritable();
      await writable.write(bytes);
      await writable.close();
      return handle.name ?? name;
    } catch (error) {
      const errorName = (error as DOMException | null)?.name;
      // The user dismissed the picker.
      if (errorName === 'AbortError') return null;
      // The picker needs transient user activation (~5 s in Chromium): after a
      // long job (an animation render, a slow export) it throws SecurityError
      // (or NotAllowedError) without showing anything. Download instead of
      // losing the bytes.
      if (errorName === 'SecurityError' || errorName === 'NotAllowedError') {
        download(name, bytes);
        return name;
      }
      throw error;
    }
  }
  download(name, bytes);
  return name;
}

/** A picked destination that a streaming export writes into as it runs. */
export interface FileSaveSink extends AnimationSink {
  /** The handle's name: the picker lets the user rename the suggested one. */
  readonly name: string;
}

class WritableFileSink implements FileSaveSink {
  private lengthWritten = 0;
  private done = false;

  constructor(
    readonly name: string,
    private readonly stream: FileSystemWritableLike,
  ) {}

  get length(): number {
    return this.lengthWritten;
  }

  async write(position: number, data: Uint8Array): Promise<void> {
    if (this.done) throw new Error('the save destination is already closed');
    // Explicit positions: the muxers seek back to patch headers, and the
    // default append would corrupt the file.
    await this.stream.write({ type: 'write', position, data });
    this.lengthWritten = Math.max(this.lengthWritten, position + data.length);
  }

  async close(): Promise<void> {
    if (this.done) return;
    // Keep `done` false when close fails, so the export's cancel path can still
    // try to discard the partial file.
    await this.stream.close();
    this.done = true;
  }

  async abort(): Promise<void> {
    if (this.done) return;
    this.done = true;
    // `abort` discards the pending writes and removes a newly created file.
    // Where it is unavailable (or itself fails), an empty file is better than
    // a truncated container that looks complete.
    try {
      if (typeof this.stream.abort === 'function') {
        await this.stream.abort();
        return;
      }
    } catch {
      // Fall through to the truncate/close attempt.
    }
    try {
      if (typeof this.stream.truncate === 'function') await this.stream.truncate(0);
      await this.stream.close();
    } catch {
      // Best effort: a cancel must not throw at the caller.
    }
  }
}

/** True when the browser can pick a destination and stream into it. */
export function supportsFileSink(): boolean {
  return typeof pickerWindow().showSaveFilePicker === 'function';
}

/**
 * Ask for the destination and open it for writing. Must be called from the
 * user gesture that starts the job (`showSaveFilePicker` needs transient
 * activation). Resolves null when the user dismissed the picker; throws for a
 * picker failure (the caller falls back to the render-then-download path).
 */
export async function openFileSink(
  name: string,
  accept: string,
  description: string,
): Promise<FileSaveSink | null> {
  const picker = pickerWindow();
  if (!picker.showSaveFilePicker) return null;
  try {
    const handle = await picker.showSaveFilePicker({
      suggestedName: name,
      types: pickerTypes(accept, description),
    });
    const stream = await handle.createWritable();
    return new WritableFileSink(handle.name ?? name, stream);
  } catch (error) {
    const errorName = (error as DOMException | null)?.name;
    if (errorName === 'AbortError') return null;
    throw error;
  }
}

/** True when the browser can pick a directory and write many files into it. */
export function supportsDirectoryPicker(): boolean {
  return typeof pickerWindow().showDirectoryPicker === 'function';
}

/** A picked folder that a sequence of frames is written into one file at a time. */
export interface DirectorySaveSink {
  /** The picked folder's name (the run's result line). */
  readonly name: string;
  /** Write one file; overwrites an existing file of the same name. */
  writeFile(name: string, bytes: Uint8Array): Promise<void>;
}

class PickedDirectorySink implements DirectorySaveSink {
  constructor(
    readonly name: string,
    private readonly handle: FileSystemDirectoryHandleLike,
  ) {}

  async writeFile(name: string, bytes: Uint8Array): Promise<void> {
    const file = await this.handle.getFileHandle(name, { create: true });
    const writable = await file.createWritable();
    try {
      await writable.write(bytes);
    } finally {
      await writable.close();
    }
  }
}

/**
 * Ask for a destination folder for a frame sequence (script `-o` output, F9).
 * Must run inside the click that starts the run (`showDirectoryPicker` needs
 * transient activation). Null when the user dismissed the picker or the
 * browser has no directory picker.
 */
export async function openDirectorySink(): Promise<DirectorySaveSink | null> {
  const picker = pickerWindow();
  if (!picker.showDirectoryPicker) return null;
  try {
    const handle = await picker.showDirectoryPicker({ mode: 'readwrite' });
    return new PickedDirectorySink(handle.name ?? 'frames', handle);
  } catch (error) {
    if ((error as DOMException | null)?.name === 'AbortError') return null;
    throw error;
  }
}

/** Download fallback: an object URL and a temporary anchor. */
export function download(name: string, bytes: Uint8Array): void {
  downloadBlob(
    name,
    new Blob([bytes as unknown as BlobPart], { type: 'application/octet-stream' }),
  );
}

/** Download a Blob or a disk-backed `File` without reading it into memory. */
export function downloadBlob(name: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  anchor.style.display = 'none';
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  // Give the download a tick before revoking the URL.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** `name` with its extension replaced (or added). */
export function withExtension(name: string, extension: string): string {
  const current = extensionOf(name);
  return current
    ? `${name.slice(0, name.length - current.length)}${extension}`
    : `${name}${extension}`;
}
