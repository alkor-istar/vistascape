/**
 * An `AnimationSink` over a file in the Origin Private File System.
 *
 * Android Chrome has no `showSaveFilePicker`, so without this the whole MP4,
 * WebM or ZIP of an export is buffered in memory. The OPFS file is written
 * positionally through `createWritable` (the muxers seek back to patch
 * headers); when the run ends, `getFile()` returns a disk-backed `File` that
 * can be shared or downloaded without ever being read into memory.
 *
 * Files live in one directory (`vistascape-exports`) and carry their creation
 * time in the name, so `sweepStaleOpfsExports` can drop leftovers of a page
 * that was killed mid-run.
 */
import type { AnimationSink } from './animationSink';

/** The directory every export file lives in. */
export const OPFS_EXPORT_DIR = 'vistascape-exports';
/** Exports older than this are removed by the startup sweep. */
export const OPFS_EXPORT_MAX_AGE_MS = 6 * 60 * 60 * 1000;

interface WritableLike {
  write(data: { type: 'write'; position: number; data: Uint8Array }): Promise<void>;
  close(): Promise<void>;
  abort?(): Promise<void>;
}

export interface OpfsFileHandleLike {
  name: string;
  getFile(): Promise<File>;
  createWritable(): Promise<WritableLike>;
}

export interface OpfsDirectoryLike {
  getFileHandle(name: string, options?: { create?: boolean }): Promise<OpfsFileHandleLike>;
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<OpfsDirectoryLike>;
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
  keys?(): AsyncIterable<string>;
}

type StorageLike = { getDirectory?: () => Promise<OpfsDirectoryLike> };

function storage(): StorageLike | undefined {
  return (globalThis.navigator as { storage?: StorageLike } | undefined)?.storage;
}

/** True when the page can create files in OPFS with a writable stream. */
export function supportsOpfsSink(): boolean {
  if (typeof storage()?.getDirectory !== 'function') return false;
  const handle = (globalThis as { FileSystemFileHandle?: { prototype: object } })
    .FileSystemFileHandle;
  return handle !== undefined && 'createWritable' in handle.prototype;
}

async function exportDirectory(root?: OpfsDirectoryLike): Promise<OpfsDirectoryLike> {
  const base = root ?? (await storage()!.getDirectory!());
  return base.getDirectoryHandle(OPFS_EXPORT_DIR, { create: true });
}

/** A sink whose finished file can be fetched, handed over and then deleted. */
export interface OpfsSaveSink extends AnimationSink {
  /** The user-facing file name (without the timestamp prefix). */
  readonly name: string;
  /** The disk-backed file; valid once `close()` has resolved. */
  getFile(): Promise<File>;
  /** Delete the file from OPFS (after a successful hand-off). Never throws. */
  remove(): Promise<void>;
}

class OpfsFileSink implements OpfsSaveSink {
  private written = 0;
  private done = false;

  constructor(
    readonly name: string,
    private readonly storedName: string,
    private readonly directory: OpfsDirectoryLike,
    private readonly handle: OpfsFileHandleLike,
    private readonly stream: WritableLike,
  ) {}

  get length(): number {
    return this.written;
  }

  async write(position: number, data: Uint8Array): Promise<void> {
    if (this.done) throw new Error('the export file is already closed');
    await this.stream.write({ type: 'write', position, data });
    this.written = Math.max(this.written, position + data.length);
  }

  async close(): Promise<void> {
    if (this.done) return;
    // `done` stays false when close fails so the export's cancel path can abort.
    await this.stream.close();
    this.done = true;
  }

  async abort(): Promise<void> {
    if (!this.done) {
      this.done = true;
      try {
        await this.stream.abort?.();
      } catch {
        // Best effort: removing the file below is what matters.
      }
    }
    await this.remove();
  }

  getFile(): Promise<File> {
    return this.handle.getFile();
  }

  async remove(): Promise<void> {
    try {
      await this.directory.removeEntry(this.storedName);
    } catch {
      // Already gone, or the browser refused: the startup sweep retries.
    }
  }
}

/**
 * Create `name` in the export directory and open it for writing. `root` is a
 * test seam (the real one is `navigator.storage.getDirectory()`).
 */
export async function openOpfsSink(
  name: string,
  options: { root?: OpfsDirectoryLike; now?: () => number } = {},
): Promise<OpfsSaveSink> {
  const directory = await exportDirectory(options.root);
  const safe = name.replace(/[\\/]/g, '_') || 'export';
  const storedName = `${(options.now ?? Date.now)()}-${safe}`;
  const handle = await directory.getFileHandle(storedName, { create: true });
  const stream = await handle.createWritable();
  return new OpfsFileSink(safe, storedName, directory, handle, stream);
}

/**
 * Remove export files older than `maxAgeMs` (a killed page leaves them behind).
 * Files with an unreadable name are removed too: nothing else writes here.
 * Never throws; resolves to the number removed.
 */
export async function sweepStaleOpfsExports(
  options: { root?: OpfsDirectoryLike; now?: () => number; maxAgeMs?: number } = {},
): Promise<number> {
  try {
    if (!options.root && typeof storage()?.getDirectory !== 'function') return 0;
    const directory = await exportDirectory(options.root);
    if (!directory.keys) return 0;
    const cutoff = (options.now ?? Date.now)() - (options.maxAgeMs ?? OPFS_EXPORT_MAX_AGE_MS);
    const names: string[] = [];
    for await (const name of directory.keys()) names.push(name);
    let removed = 0;
    for (const name of names) {
      const created = Number(name.split('-', 1)[0]);
      if (Number.isFinite(created) && created >= cutoff) continue;
      try {
        await directory.removeEntry(name);
        removed += 1;
      } catch {
        // Locked by another tab: leave it for the next sweep.
      }
    }
    return removed;
  } catch {
    return 0;
  }
}
