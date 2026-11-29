/**
 * `LoadScheme` / `LoadCMap`: the old "Vista DEM File" colour-map reader
 * — the reader the GUI's File ▸ Load Color Scheme tries first,
 * and the script commands call directly (docs/formats/scm.md "Loading and
 * saving", docs/formats/dem.md "Colour map files").
 *
 * It reads the file's 0x800-byte header, checks the magic and copies the
 * colour table at 0x400–0x7ff into the live colour table — nothing else:
 * no attributes, no header settings, no terrain. Handed a VP4 `.SCM` it fails
 * on the magic and the renderer silently changes nothing (a `.SCM` is loaded
 * with `LoadLandscape`).
 *
 * VistaScape's colour-table mapping is `v4s.ts`'s (the same `coloursFromParsed`
 * the GUI scheme loader uses); this module only dispatches the command, so the
 * store, the kernel parse and the file read are injected.
 */
import type { ParsedV4s } from '../v4s';

import type { ScriptFileReader } from './files';
import type { ScriptHook } from './interpreter';

/** What the two hooks need from their host. */
export interface ColourMapScriptDeps {
  /** Read the script's path (the install route or the picker fallback). */
  read: ScriptFileReader;
  /** Parse the container bytes (the kernel's `parse_v4s`). */
  parse: (bytes: Uint8Array) => Promise<ParsedV4s>;
  /** Apply the colour table (and attributes, if the file has them) to the open scene. */
  apply: (parsed: ParsedV4s) => void;
}

/** `LoadScheme` and its alias `LoadCMap`. */
export function createColourMapHooks(deps: ColourMapScriptDeps): Record<string, ScriptHook> {
  const load: ScriptHook = async (args, context) => {
    const file = await deps.read({
      path: context.path || args[0] || '',
      command: context.command,
      accept: '.dem,.scm',
      description: 'Color map',
      report: context.report,
    });
    const parsed = await deps.parse(file.bytes);
    //  checks for the old "Vista DEM File" magic; anything else
    // (a VP4 `.SCM`) is left alone by the renderer.
    if (parsed.meta.format !== 'vista') {
      context.report(
        'warning',
        `${context.command}: ${file.name} is not an old "Vista DEM File" colour map — ` +
          'load a VP4 .SCM with LoadLandscape',
      );
      return;
    }
    deps.apply(parsed);
    context.report('info', `${context.command}: ${file.name}: colour table applied`);
  };
  return { LoadScheme: load, LoadCMap: load };
}
