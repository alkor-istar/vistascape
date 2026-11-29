/**
 * The `.SCR` parser and interpreter (M1 step 9): the file format rules from
 * the script command table, the setters, the hooks and the error
 * behaviour (report and continue).
 */
import { describe, expect, it, vi } from 'vitest';

import { headingPitchFrom } from '@/scene/derived';
import { createSceneStore } from '@/scene/store';
import { decodeScriptBytes, parseScript } from '@/scene/script/parser';
import { runScript, scriptFrameName, type ScriptHook } from '@/scene/script/interpreter';
import { lookupCommand } from '@/scene/script/commands';
import type { RenderedFrame } from '@/render/final';

const header = 'Vista Script File\n\n';

describe('parser', () => {
  it('rejects a file without the header line', () => {
    expect(() => parseScript('Render\n')).toThrow(/line 1/);
  });

  it('skips line 2, like the renderer runner', () => {
    const lines = parseScript('Vista Script File\nHaze 5000\nHaze 100\n');
    const commands = lines.filter((line) => line.kind === 'command');
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({ name: 'Haze', args: ['100'], line: 3 });
  });

  it('splits arguments on whitespace and does not support quoting', () => {
    const [line] = parseScript(`${header}LoadLandscape C:\\Program Files\\x.v4s\n`).filter(
      (entry) => entry.kind === 'command',
    );
    expect(line).toMatchObject({ name: 'LoadLandscape', args: ['C:\\Program', 'Files\\x.v4s'] });
  });

  it('decodes Latin-1 bytes so a non-ASCII path survives', () => {
    // The renderer's `.SCR` is byte-per-character: 0xe9 is `é`, not UTF-8's
    // replacement character.
    const script = `${header}LoadLandscape C:\\Caf\u00e9.v4s\n`;
    const bytes = Uint8Array.from(script, (char) => char.charCodeAt(0));
    const [line] = parseScript(decodeScriptBytes(bytes)).filter(
      (entry) => entry.kind === 'command',
    );
    expect(line).toMatchObject({ name: 'LoadLandscape', args: ['C:\\Café.v4s'] });
  });

  it('treats tabs as spaces and skips comments and blank lines', () => {
    const lines = parseScript(`${header};\tcomment\nRem another\n\nHaze\t42\n`);
    expect(lines.filter((line) => line.kind === 'comment')).toHaveLength(2);
    expect(lines.find((line) => line.kind === 'command')).toMatchObject({
      name: 'Haze',
      args: ['42'],
    });
  });

  it('reads frame lines as six comma-separated numbers', () => {
    const lines = parseScript(`${header}100.5, -2, 3, 0, -62.5, 0.44\n`);
    expect(lines.find((line) => line.kind === 'frame')).toMatchObject({
      values: [100.5, -2, 3, 0, -62.5, 0.44],
    });
  });

  it('marks a frame line with the wrong number of values invalid', () => {
    const lines = parseScript(`${header}1, 2, 3\n`);
    expect(lines.find((line) => line.kind === 'invalid')).toBeDefined();
  });
});

describe('command table', () => {
  it('classifies the script commands', () => {
    expect(lookupCommand('Render')?.kind).toBe('hook');
    expect(lookupCommand('render')?.kind).toBe('hook');
    expect(lookupCommand('Haze')?.kind).toBe('setter');
    expect(lookupCommand('SetColorSky')?.kind).toBe('setter');
    expect(lookupCommand('Tree4PineOn')?.kind).toBe('setter');
    expect(lookupCommand('LensLeft')?.kind).toBe('ignored');
    // Frame autosave is per-run session state, not a document setting.
    expect(lookupCommand('AutoSaveOn')?.kind).toBe('session');
    expect(lookupCommand('AutoSaveOff')?.kind).toBe('session');
    expect(lookupCommand('NotACommand')).toBeUndefined();
  });

  it('shares one classification across aliases', () => {
    expect(lookupCommand('ExagerationOn')?.canonical).toBe(
      lookupCommand('ExaggerationOn')?.canonical,
    );
    expect(lookupCommand('LoadDEM')?.kind).toBe('hook');
  });
});

describe('interpreter', () => {
  it('applies setters to the store', async () => {
    const store = createSceneStore();
    const result = await runScript(
      `${header}Haze 250\nSkyOff\nCloudDensity 60\nFocalLength 64\n`,
      store,
    );
    expect(result.errors).toBe(0);
    const settings = store.getState().document.settings;
    expect(settings.haze).toBe(250);
    expect(settings.sky).toBe(0);
    expect(settings.cloud_coverage).toBe(60);
    expect(settings.focal_length).toBe(4);
    // One undo step per command.
    expect(store.getState().past).toHaveLength(4);
  });

  it('reads the polygon size from the one-of-four zero-argument commands', async () => {
    const store = createSceneStore();
    await runScript(`${header}PolygonSize8\n`, store);
    expect(store.getState().document.settings.polygon_size).toBe(8);
    await runScript(`${header}PolygonSize1\n`, store);
    // 1, not 0: the missing argument used to leave the generic setter at 0,
    // which skipped the tree shade stamp (R6).
    expect(store.getState().document.settings.polygon_size).toBe(1);
  });

  it('writes the pixel dither amount and pattern (coloring.md rule 6b)', async () => {
    const store = createSceneStore();
    // The default is [100, 2] (random); `PixelDither` keeps the mode.
    await runScript(`${header}PixelDither 0\n`, store);
    expect(store.getState().document.settings.pixel_dither).toEqual([0, 2]);
    await runScript(`${header}PixelDitherOrdered 100\n`, store);
    expect(store.getState().document.settings.pixel_dither).toEqual([100, 1]);
    await runScript(`${header}PixelDitherRandom 255\n`, store);
    expect(store.getState().document.settings.pixel_dither).toEqual([255, 2]);
    await runScript(`${header}PixelDither 40\n`, store);
    expect(store.getState().document.settings.pixel_dither).toEqual([40, 2]);
  });

  it('derives the Detail knobs from a texture level (textures.md rule 6)', async () => {
    const store = createSceneStore();
    await runScript(`${header}AltitudeTextureMedium\n`, store);
    let settings = store.getState().document.settings;
    expect(settings.texture_mode_level).toEqual([1, 2]);
    expect([settings.fractal_texture_size, settings.fractal_texture_depth]).toEqual([15, 6]);
    // A later size/depth line wins (R5: the level line only sets them).
    await runScript(`${header}TextureOff\nFrTextureSize 30\nFrTextureDepth 12\n`, store);
    settings = store.getState().document.settings;
    expect(settings.texture_mode_level).toEqual([0, 0]);
    expect([settings.fractal_texture_size, settings.fractal_texture_depth]).toEqual([30, 12]);
    await runScript(`${header}AltitudeTextureUltra\n`, store);
    settings = store.getState().document.settings;
    expect([settings.fractal_texture_size, settings.fractal_texture_depth]).toEqual([7, 8]);
  });

  it('truncates integer arguments like the renderer', async () => {
    const store = createSceneStore();
    await runScript(`${header}TreeLine 1234.9\nWaveLength 12.5\n`, store);
    expect(store.getState().document.settings.tree_line).toBe(1234);
    expect(store.getState().document.settings.wave_length).toBe(12.5);
  });

  it('rounds a script seed through f32 (the UI field does not)', async () => {
    const store = createSceneStore();
    await runScript(`${header}RandomSeed 16777217\n`, store);
    expect(store.getState().document.settings.random_seed).toBe(16777216);
    await runScript(`${header}RandomSeed 2147483647\n`, store);
    expect(store.getState().document.settings.random_seed).toBe(-2147483648);
    await runScript(`${header}RandomSeed 123456789\n`, store);
    // f32(123456789) = 123456792, unlike the Creation field's exact 123456789.
    expect(store.getState().document.settings.random_seed).toBe(123456792);
  });

  it('re-aims the target when the camera moves', async () => {
    const store = createSceneStore();
    await runScript(`${header}CameraXYZ 100 200 300\nTargetXYZ 100 1200 300\n`, store);
    const settings = store.getState().document.settings;
    expect(settings.camera_position).toEqual([100, 200, 300]);
    expect(settings.heading).toBeCloseTo(0, 6);
    expect(settings.pitch).toBeCloseTo(0, 6);
  });

  it('writes colour slots and the tree zone state', async () => {
    const store = createSceneStore();
    await runScript(`${header}SetColorSky 10 20 30\nTree4PineOn\nTreeNone\n`, store);
    const document = store.getState().document;
    expect(document.colours.slots[0x21]?.rgb).toEqual([10, 20, 30]);
    // TreeNone clears the masks and the flag but keeps the rebuilt lists.
    expect(document.settings.tree_zone_types).toEqual([0, 0, 0, 0]);
    expect(document.settings.trees).toBe(0);
    // Zone 4's mask became 2 | 8 = 10, whose list is 2, 2, 8, 8 (trees.md rule 4).
    expect(document.trees.zoneLists.slice(12)).toEqual([2, 2, 8, 8]);
  });

  it('reports an unknown command and continues', async () => {
    const store = createSceneStore();
    const result = await runScript(`${header}Bogus 1\nHaze 111\n`, store);
    expect(result.errors).toBe(1);
    expect(result.messages[0]).toMatchObject({ level: 'error', line: 3, command: 'Bogus' });
    expect(store.getState().document.settings.haze).toBe(111);
  });

  it('calls hooks for actions and warns when one is missing', async () => {
    const store = createSceneStore();
    const calls: string[] = [];
    const hooks: Record<string, ScriptHook> = {
      LoadLandscape: (args) => {
        calls.push(args[0] ?? '');
      },
      Render: () => {
        calls.push('render');
      },
    };
    const result = await runScript(
      `${header}LoadLandscape {scenes}\\x.V4S\nRender\nSaveTarga24 {job}\\a.tga\n`,
      store,
      { hooks, placeholders: { scenes: 'C:\\VP\\Scenes', job: 'C:\\job' } },
    );
    expect(calls).toEqual(['C:\\VP\\Scenes\\x.V4S', 'render']);
    expect(result.warnings).toBe(1);
    expect(result.messages.find((message) => message.command === 'SaveTarga24')?.level).toBe(
      'warning',
    );
  });

  it('renders a frame line through the Render hook', async () => {
    const store = createSceneStore();
    let rendered = 0;
    const result = await runScript(`${header}10, 20, 30, 0, 45, -5\n`, store, {
      hooks: { Render: () => void (rendered += 1) },
    });
    expect(rendered).toBe(1);
    expect(result.frames).toBe(1);
    expect(store.getState().document.settings.camera_position).toEqual([10, 20, 30]);
    expect(store.getState().document.settings.heading).toBe(45);
  });

  it('re-aims the target from a frame line heading and pitch', async () => {
    const store = createSceneStore();
    await runScript(`${header}100, 100, 50, 0, 90, 0\n`, store, { hooks: { Render: () => {} } });
    const { settings } = store.getState().document;
    expect(
      headingPitchFrom(settings.camera_position, settings.target_position).heading,
    ).toBeCloseTo(90, 6);
    expect(settings.target_position[2]).toBeCloseTo(50, 6);
  });

  it('reports a throwing hook on its line and keeps running', async () => {
    const store = createSceneStore();
    const result = await runScript(`${header}LoadLandscape missing.v4s\nHaze 42\n`, store, {
      hooks: {
        LoadLandscape: () => {
          throw new Error('missing.v4s: not found');
        },
      },
    });
    expect(result.errors).toBe(1);
    expect(result.messages.some((message) => /not found/.test(message.text))).toBe(true);
    expect(store.getState().document.settings.haze).toBe(42);
  });

  it('stops on Stop and Exit', async () => {
    const store = createSceneStore();
    const stop = await runScript(`${header}Stop\nHaze 42\n`, store);
    expect(stop.stopped).toBe(true);
    expect(store.getState().document.settings.haze).toBe(100);
    const exit = await runScript(`${header}Exit\n`, store);
    expect(exit.stopped).toBe(true);
    expect(exit.warnings).toBe(1); // no Exit hook in this run
  });

  it('stops when a hook asks (the Pause prompt’s Stop answer, F10)', async () => {
    const store = createSceneStore();
    const result = await runScript(`${header}Pause\nHaze 42\n`, store, {
      hooks: {
        Pause: (_args, context) => {
          context.stop();
        },
      },
    });
    expect(result.stopped).toBe(true);
    expect(store.getState().document.settings.haze).toBe(100);
  });

  it('continues after a Pause hook that answers Continue', async () => {
    const store = createSceneStore();
    const result = await runScript(`${header}Pause\nHaze 42\n`, store, {
      hooks: { Pause: () => undefined },
    });
    expect(result.stopped).toBe(false);
    expect(store.getState().document.settings.haze).toBe(42);
  });

  it('stops on a malformed frame line', async () => {
    const store = createSceneStore();
    const result = await runScript(`${header}1, 2, 3\nHaze 42\n`, store);
    expect(result.stopped).toBe(true);
    expect(result.errors).toBe(1);
    expect(store.getState().document.settings.haze).toBe(100);
  });

  it('ignores a dropped-feature command with a warning', async () => {
    const store = createSceneStore();
    const result = await runScript(`${header}LensLeft\n`, store);
    expect(result.warnings).toBe(1);
    expect(result.messages[0]?.text).toMatch(/VR\/stereo/);
  });
});

describe('frame autosave (-o / -t, AutoSaveOn)', () => {
  const rendered = (tag: string): RenderedFrame => ({
    width: 2,
    height: 2,
    dataUrl: `data:image/png;base64,${tag}`,
  });

  const frameLines = '10, 20, 30, 0, 45, -5\n40, 20, 30, 0, 45, -5\n';

  /** A Render hook returning a fresh frame per call, plus its call count. */
  function renderer() {
    let calls = 0;
    return vi.fn((): RenderedFrame => {
      calls += 1;
      return rendered(String(calls));
    });
  }

  it('is off by default even when an output base is configured', async () => {
    const store = createSceneStore();
    const hook = renderer();
    const onFrameSaved = vi.fn();
    const result = await runScript(`${header}${frameLines}`, store, {
      hooks: { Render: hook },
      output: { base: 'base' },
      onFrameSaved,
    });

    expect(result.frames).toBe(2);
    expect(result.savedFrames).toEqual([]);
    expect(onFrameSaved).not.toHaveBeenCalled();
  });

  it('warns and saves nothing when AutoSaveOn has no output base', async () => {
    const store = createSceneStore();
    const hook = renderer();
    const onFrameSaved = vi.fn();
    const result = await runScript(`${header}AutoSaveOn\n${frameLines}`, store, {
      hooks: { Render: hook },
      onFrameSaved,
    });

    expect(result.warnings).toBe(1);
    expect(result.messages[0]).toMatchObject({ command: 'AutoSaveOn', level: 'warning' });
    expect(result.messages[0]?.text).toMatch(/output base/);
    expect(result.savedFrames).toEqual([]);
    expect(onFrameSaved).not.toHaveBeenCalled();
    // The frames still rendered.
    expect(hook).toHaveBeenCalledTimes(2);
  });

  it('saves every successfully rendered frame line as <base>NNNNN.png, 0-based', async () => {
    const store = createSceneStore();
    const first = rendered('first');
    const second = rendered('second');
    let calls = 0;
    const hook = vi.fn(() => (calls++ === 0 ? first : second));
    const saved: { frame: RenderedFrame; name: string; index: number }[] = [];

    const result = await runScript(`${header}AutoSaveOn\n${frameLines}`, store, {
      hooks: { Render: hook },
      output: { base: 'base' },
      onFrameSaved: (frame, name, index) => saved.push({ frame, name, index }),
    });

    expect(result.savedFrames).toEqual(['base00000.png', 'base00001.png']);
    expect(saved.map((entry) => entry.name)).toEqual(['base00000.png', 'base00001.png']);
    expect(saved.map((entry) => entry.index)).toEqual([0, 1]);
    expect(saved[0]?.frame).toBe(first);
    expect(saved[1]?.frame).toBe(second);
    expect(result.errors).toBe(0);
  });

  it.each(['png', 'jpg', 'bmp', 'tga'] as const)(
    'maps the output format to the .%s extension',
    async (format) => {
      const store = createSceneStore();
      const result = await runScript(`${header}AutoSaveOn\n10, 20, 30, 0, 45, -5\n`, store, {
        hooks: { Render: renderer() },
        output: { base: 'shot', format },
      });

      expect(result.savedFrames).toEqual([`shot00000.${format}`]);
    },
  );

  it('stops saving on AutoSaveOff and does not save a failed render', async () => {
    const store = createSceneStore();
    let calls = 0;
    // The second frame's render fails: it must neither save nor advance the
    // counter. The frame after AutoSaveOff is not saved either.
    const hook = vi.fn(() => {
      calls += 1;
      if (calls === 2) throw new Error('renderer failed');
      return rendered(String(calls));
    });

    const result = await runScript(
      `${header}AutoSaveOn\n10, 20, 30, 0, 45, -5\n40, 20, 30, 0, 45, -5\n` +
        `AutoSaveOff\n70, 20, 30, 0, 45, -5\n`,
      store,
      { hooks: { Render: hook }, output: { base: 'frame' } },
    );

    expect(result.frames).toBe(3);
    expect(result.errors).toBe(1);
    expect(result.savedFrames).toEqual(['frame00000.png']);
  });

  it('autosaves a Render command too (rule 12)', async () => {
    const store = createSceneStore();
    const result = await runScript(`${header}AutoSaveOn\nRender\n`, store, {
      hooks: { Render: renderer() },
      output: { base: 'still' },
    });

    expect(result.savedFrames).toEqual(['still00000.png']);
  });

  it('names frames with a 5-digit 0-based counter', () => {
    expect(scriptFrameName('base', 0)).toBe('base00000.png');
    expect(scriptFrameName('base', 7, 'jpg')).toBe('base00007.jpg');
    expect(scriptFrameName('', 12, 'tga')).toBe('animation00012.tga');
  });
});
