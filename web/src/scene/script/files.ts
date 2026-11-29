/**
 * Reading the files a script names.
 *
 * A browser build has no access to a local install directory, so every path in
 * a script is resolved through a file picker. The user picks the file the
 * script references and the hook continues with its bytes.
 *
 * A cancelled picker is an error on that command (the interpreter reports it
 * and continues), never a silent no-op — a script whose `LoadLandscape` did
 * nothing would render the wrong scene.
 */
import { openFile, type OpenedFile } from '@/io/fileAccess';

/** What a hook knows about the file it wants. */
export interface ScriptFileRequest {
  /** The script's path argument. */
  path: string;
  /** The command's canonical spelling, for messages. */
  command: string;
  /** The picker's `accept` filter when the fallback picks the file. */
  accept: string;
  /** The picker's description, e.g. "Landscape". */
  description: string;
  /** Report why the picker opened (the run log). */
  report?: (level: 'info' | 'warning', text: string) => void;
}

/** One resolved file: its bytes and the name to give the loaded thing. */
export interface ScriptFile {
  name: string;
  bytes: Uint8Array;
}

/** The seam `createScriptFileReader` reads through (a test seam). */
export interface ScriptFileDeps {
  /** Ask the user for the referenced file; null when they cancelled. */
  pick: (
    request: Pick<ScriptFileRequest, 'path' | 'accept' | 'description'>,
  ) => Promise<OpenedFile | null>;
}

export type ScriptFileReader = (request: ScriptFileRequest) => Promise<ScriptFile>;

function defaultDeps(): ScriptFileDeps {
  return {
    pick: ({ accept, description }) => openFile(accept, description),
  };
}

/** Build a reader that asks the user for the referenced file. */
export function createScriptFileReader(deps: Partial<ScriptFileDeps> = {}): ScriptFileReader {
  const settings: ScriptFileDeps = { ...defaultDeps(), ...deps };
  return async ({ path, command, accept, description, report }) => {
    const raw = path.trim();
    if (!raw) throw new Error(`${command} needs a file path`);
    report?.('info', `${command}: choose the file ${raw} refers to`);
    const picked = await settings.pick({ path: raw, accept, description });
    if (!picked) throw new Error(`${command}: no file chosen for ${raw}`);
    return { name: picked.name, bytes: picked.bytes };
  };
}
