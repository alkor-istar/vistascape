/**
 * F10 — reading the files a script names, and the colour-map commands.
 *
 * A browser build has no access to a local install directory, so every path is
 * resolved through a picker. A cancelled picker is an error for that command,
 * not a silent no-op. `LoadScheme`/`LoadCMap` apply an old "Vista DEM File"
 * colour map's colour table; a VP4 `.SCM` handed to them is ignored with a
 * warning, exactly as the renderer ignored it.
 */
import { describe, expect, it, vi } from 'vitest';

import { createSceneStore } from '@/scene/store';
import { createColourMapHooks } from '@/scene/script/colourMap';
import { createScriptFileReader } from '@/scene/script/files';
import { runScript } from '@/scene/script/interpreter';
import type { ParsedV4s } from '@/scene/v4s';

const HEADER = 'Vista Script File\n\n';

/** A `LoadLandscape` request whose path is a Windows path. */
const REQUEST = {
  path: 'C:\\Program Files\\Legacy Landscape 4.2\\Scenes\\Half Moon Bay.V4S',
  command: 'LoadLandscape',
  accept: '.v4s',
  description: 'Landscape',
};

describe('the script file reader', () => {
  it('asks the picker and returns its name and bytes', async () => {
    const report = vi.fn();
    const pick = vi.fn(async () => ({ name: 'local.v4s', bytes: Uint8Array.of(9) }));
    const read = createScriptFileReader({ pick });

    const file = await read({ ...REQUEST, report });
    expect(file).toEqual({ name: 'local.v4s', bytes: Uint8Array.of(9) });
    expect(pick).toHaveBeenCalledWith({
      path: REQUEST.path,
      accept: '.v4s',
      description: 'Landscape',
    });
    // The run log says which file the user has to choose.
    expect(report).toHaveBeenCalledWith('info', expect.stringContaining('Half Moon Bay.V4S'));
  });

  it('reports a cancelled picker as an error for that command', async () => {
    const read = createScriptFileReader({ pick: async () => null });
    await expect(read(REQUEST)).rejects.toThrow(/no file chosen for C:\\Program Files/);
  });

  it('rejects a command with no path', async () => {
    const read = createScriptFileReader({ pick: async () => null });
    await expect(read({ ...REQUEST, path: '  ' })).rejects.toThrow(/needs a file path/);
  });
});

/** A parsed container with only what the colour-map hook reads. */
function parsed(format: 'vista' | 'vp4'): ParsedV4s {
  return {
    meta: {
      format,
      header: {},
      header_extra: {},
      file_size: 0,
      colors: { entries: Array.from({ length: 256 }, (_, index) => [0, index, 0, 0]) },
    },
    grids: [],
  };
}

describe('LoadScheme / LoadCMap', () => {
  function setup(format: 'vista' | 'vp4') {
    const apply = vi.fn();
    const read = createScriptFileReader({
      pick: async () => ({ name: 'old.dem', bytes: Uint8Array.of(1) }),
    });
    return {
      apply,
      hooks: createColourMapHooks({ read, parse: async () => parsed(format), apply }),
    };
  }

  it('applies a Vista colour map as one undoable colour step', async () => {
    const { apply, hooks } = setup('vista');
    const store = createSceneStore();
    const result = await runScript(`${HEADER}LoadScheme Maps/old.dem\n`, store, { hooks });

    expect(result.errors).toBe(0);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply.mock.calls[0]![0].meta.format).toBe('vista');
    expect(result.messages.some((message) => /colour table applied/.test(message.text))).toBe(true);
  });

  it('dispatches the LoadCMap alias to the same hook', async () => {
    const { apply, hooks } = setup('vista');
    const result = await runScript(`${HEADER}LoadCMap Maps/old.dem\n`, createSceneStore(), {
      hooks,
    });
    expect(result.errors).toBe(0);
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it('ignores a VP4 .SCM with a warning, like the renderer', async () => {
    const { apply, hooks } = setup('vp4');
    const result = await runScript(`${HEADER}LoadScheme scheme.scm\n`, createSceneStore(), {
      hooks,
    });
    expect(result.errors).toBe(0);
    expect(result.warnings).toBe(1);
    expect(apply).not.toHaveBeenCalled();
    expect(result.messages.some((message) => message.text.includes('LoadLandscape'))).toBe(true);
  });
});
