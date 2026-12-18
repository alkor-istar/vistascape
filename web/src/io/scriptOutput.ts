/**
 * Where a script run's frames go (F9).
 *
 * The interpreter owns the `<base>NNNNN.<ext>` naming (`scriptFrameName`,
 * `-o`/`-t`) and calls `onFrameSaved` for every AutoSave frame. The app turns
 * each frame into bytes and hands it to a `ScriptFrameOutput`:
 *
 *  - **ZIP** — the same streaming `fflate` archive the animation screen's PNG
 *    sequence uses (`createPngZipWriter`): entries are pushed as frames
 *    arrive and the archive is written through the AN4 `MemoryAnimationSink`
 *    (so the callback's positional writes land in one growable buffer).
 *  - **folder** — a File System Access directory sink (`openDirectorySink`):
 *    one file per frame, written as it renders, so a long script never holds
 *    the sequence in memory. Browsers without the directory picker fall back
 *    to the ZIP.
 *
 * A `Save*` command does not go through here: it saves the last rendered
 * frame under the script's own path (a download), like the renderer
 * (`scene/script/imageSave.ts`).
 */
import { Zip, ZipPassThrough } from 'fflate';

import { MemoryAnimationSink, type AnimationSink } from '@/io/animationSink';
import { saveFile, type DirectorySaveSink } from '@/io/fileAccess';
import type { OpfsSaveSink } from '@/io/opfsSink';

/** One finished framing destination. */
export interface ScriptFrameOutput {
  /** Add one frame under the interpreter's `<base>NNNNN.<ext>` name. */
  add(name: string, bytes: Uint8Array): void | Promise<void>;
  /** Close the archive / report the folder. Returns the result line. */
  finish(): Promise<string>;
  /** Discard a partial archive (a cancel never leaves a truncated ZIP). */
  abort(): Promise<void>;
}

/** The file name part of an interpreter frame name (never a path). */
export function frameFileStem(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? name;
  return base.length > 0 ? base : 'frame';
}

/**
 * Disk-backed ZIP: the archive streams into an OPFS file (browsers without a
 * directory picker, Android) and `deliver` hands the finished `File` to the
 * user (a Share/Save toast) instead of `saveFile` receiving the bytes.
 */
export interface ZipDiskTarget {
  sink: OpfsSaveSink;
  /** Called with the closed file; resolves to the run's result sentence. */
  deliver: (file: File, frames: number) => string | Promise<string>;
}

/** A streaming ZIP of the run's frame files. */
export function createZipFrameOutput(zipName: string, disk?: ZipDiskTarget): ScriptFrameOutput {
  const memory: AnimationSink & { toBytes?: () => Uint8Array } = disk
    ? disk.sink
    : new MemoryAnimationSink();
  let position = 0;
  let writes: Promise<void> = Promise.resolve();
  let zipError: Error | null = null;
  let sinkError: Error | null = null;
  let ended = false;
  let count = 0;

  const zip = new Zip((error, chunk) => {
    if (error) {
      zipError ??= error instanceof Error ? error : new Error(String(error));
      return;
    }
    if (chunk.length === 0) return;
    const at = position;
    position += chunk.length;
    writes = writes
      .then(() => memory.write(at, chunk))
      .catch((failure: unknown) => {
        sinkError ??= failure instanceof Error ? failure : new Error(String(failure));
      });
  });

  const throwIfFailed = (): void => {
    if (zipError) throw zipError;
    if (sinkError) throw sinkError;
  };

  return {
    add(name, bytes) {
      if (ended) throw new Error('the frame ZIP is already closed');
      throwIfFailed();
      const entry = new ZipPassThrough(frameFileStem(name));
      zip.add(entry);
      entry.push(bytes, true);
      count += 1;
      throwIfFailed();
    },
    async finish() {
      if (!ended) {
        ended = true;
        zip.end();
      }
      await writes;
      throwIfFailed();
      await memory.close();
      if (disk) return disk.deliver(await disk.sink.getFile(), count);
      const saved = await saveFile(zipName, memory.toBytes!(), '.zip', 'Frame sequence (ZIP)');
      return saved
        ? `Saved ${count} frame${count === 1 ? '' : 's'} to ${saved}`
        : `Rendered ${count} frame${count === 1 ? '' : 's'}; the save was cancelled`;
    },
    async abort() {
      ended = true;
      await writes;
      await memory.abort();
    },
  };
}

/** A folder sink: one file per frame, written as it renders. */
export function createDirectoryFrameOutput(sink: DirectorySaveSink): ScriptFrameOutput {
  let count = 0;
  return {
    add(name, bytes) {
      return sink.writeFile(frameFileStem(name), bytes).then(() => {
        count += 1;
      });
    },
    async finish() {
      return `Saved ${count} frame${count === 1 ? '' : 's'} to ${sink.name}`;
    },
    async abort() {
      // Files already written stay; a cancelled run must not remove a folder
      // the user chose (the animation export's single-file abort is different).
    },
  };
}
