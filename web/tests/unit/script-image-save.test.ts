/**
 * F9 — File ▸ Run Script's image output.
 *
 *  - The six Save* commands dispatch to the 24-bit writers and save the last
 *    rendered frame under the script's path (a warning before any Render).
 *  - `AutoSaveOn` with an `-o` base feeds `<base>NNNNN.<ext>` frames into the
 *    ZIP sink; `unzipSync` checks the entry names and bytes.
 *  - The folder sink writes one file per frame and reports the folder.
 */
import { unzipSync } from 'fflate';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { saveFile } from '@/io/fileAccess';
import { createDirectoryFrameOutput, createZipFrameOutput, frameFileStem } from '@/io/scriptOutput';
import type { RenderedFrame } from '@/render/final';
import { createSaveImageHooks, encodeScriptImage } from '@/scene/script/imageSave';
import { runScript } from '@/scene/script/interpreter';
import { createDefaultDocument, type SceneDocument } from '@/scene/document';

const saved = vi.hoisted(() => ({
  bytes: null as Uint8Array | null,
  name: '',
  calls: 0,
}));

vi.mock('@/io/fileAccess', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    saveFile: vi.fn(async (name: string, bytes: Uint8Array) => {
      saved.bytes = bytes;
      saved.name = name;
      saved.calls += 1;
      return name;
    }),
  };
});

const HEADER = 'Vista Script File\n\n';

/** The smallest store the interpreter accepts. */
function store(): {
  getState(): { document: SceneDocument; update: (fn: (draft: SceneDocument) => void) => void };
} {
  const document = createDefaultDocument();
  return { getState: () => ({ document, update: (fn) => fn(document) }) };
}

const FRAME: RenderedFrame = {
  width: 2,
  height: 1,
  dataUrl: 'data:image/png;base64,AA==',
  // Two pixels: (10, 20, 30) and (40, 50, 60).
  rgba: Uint8Array.of(10, 20, 30, 255, 40, 50, 60, 255),
};

beforeEach(() => {
  saved.bytes = null;
  saved.name = '';
  saved.calls = 0;
  vi.mocked(saveFile).mockClear();
});

describe('Save* script commands', () => {
  it('saves the last rendered frame as TGA and BMP', async () => {
    const writes: { name: string; bytes: Uint8Array }[] = [];
    const hooks = createSaveImageHooks({
      lastFrame: () => FRAME,
      targaRle: () => true,
      jpegQuality: () => 80,
      write: async (name, bytes) => {
        writes.push({ name, bytes });
      },
    });
    const result = await runScript(
      `${HEADER}SaveTarga24 out.tga\nSaveBMP24 {job}\\pics\\look.bmp\nSaveTarga plain.TGA\n`,
      store(),
      { hooks, placeholders: { job: '/tmp/job' } },
    );
    expect(result.errors).toBe(0);
    expect(writes.map((entry) => entry.name)).toEqual(['out.tga', 'look.bmp', 'plain.TGA']);
    // TGA type 10 because targa_rle is on; BMP starts with 'BM'.
    expect(writes[0]!.bytes[2]).toBe(10);
    expect(writes[1]!.bytes[0]).toBe(0x42);
    expect(writes[1]!.bytes[1]).toBe(0x4d);
    expect(writes[2]!.bytes[2]).toBe(10);
  });

  it('uses type 2 when targa_rle is off', async () => {
    let bytes: Uint8Array | null = null;
    const hooks = createSaveImageHooks({
      lastFrame: () => FRAME,
      targaRle: () => false,
      jpegQuality: () => 80,
      write: async (_name, value) => {
        bytes = value;
      },
    });
    await runScript(`${HEADER}SaveTarga out.tga\n`, store(), { hooks });
    expect(bytes).not.toBeNull();
    expect(bytes![2]).toBe(2);
  });

  it('warns instead of writing before a Render', async () => {
    const write = vi.fn(async () => undefined);
    const hooks = createSaveImageHooks({
      lastFrame: () => null,
      targaRle: () => false,
      jpegQuality: () => 80,
      write,
    });
    const result = await runScript(`${HEADER}SaveBMP out.bmp\n`, store(), { hooks });
    expect(write).not.toHaveBeenCalled();
    expect(result.warnings).toBe(1);
    expect(result.messages[0]?.text).toContain('no rendered image yet');
  });
});

describe('encoder used by AutoSave', () => {
  it('encodes BMP/TGA bytes from the frame RGBA and PNG from its data URL', async () => {
    const bmp = await encodeScriptImage(FRAME, 'bmp', { targaRle: false, jpegQuality: 80 });
    expect(String.fromCharCode(bmp[0]!, bmp[1]!)).toBe('BM');
    const tga = await encodeScriptImage(FRAME, 'tga', { targaRle: true, jpegQuality: 80 });
    expect(tga[2]).toBe(10);
    // `AA==` is one zero byte, so the PNG path is checked by identity only.
    const png = await encodeScriptImage(FRAME, 'png', { targaRle: false, jpegQuality: 80 });
    expect([...png]).toEqual([0]);
  });
});

describe('frame output sinks', () => {
  it('zips the interpreter names and <base>NNNNN.<ext> files', async () => {
    const sink = createZipFrameOutput('run.zip');
    const pending: Promise<void>[] = [];
    const result = await runScript(
      `${HEADER}AutoSaveOn\n10, 20, 30, 0, 45, 0\n11, 21, 31, 0, 45, 0\n`,
      store(),
      {
        hooks: { Render: () => FRAME },
        output: { base: 'f', format: 'bmp' },
        onFrameSaved: (frame, name) => {
          pending.push(
            encodeScriptImage(frame, 'bmp', { targaRle: false, jpegQuality: 80 }).then((value) =>
              sink.add(name, value),
            ),
          );
        },
      },
    );
    expect(result.warnings).toBe(0);
    expect(result.savedFrames).toEqual(['f00000.bmp', 'f00001.bmp']);
    await Promise.all(pending);

    const message = await sink.finish();
    expect(message).toContain('Saved 2 frames');
    expect(saved.name).toBe('run.zip');
    const entries = unzipSync(saved.bytes!);
    expect(Object.keys(entries).sort()).toEqual(['f00000.bmp', 'f00001.bmp']);
    expect(String.fromCharCode(entries['f00000.bmp']![0]!, entries['f00000.bmp']![1]!)).toBe('BM');
  });

  it('writes one file per frame into a folder', async () => {
    const written: string[] = [];
    const sink = createDirectoryFrameOutput({
      name: 'renders',
      writeFile: async (name) => {
        written.push(name);
      },
    });
    await sink.add('f00000.tga', Uint8Array.of(1));
    await sink.add('f00001.tga', Uint8Array.of(2));
    expect(written).toEqual(['f00000.tga', 'f00001.tga']);
    await expect(sink.finish()).resolves.toBe('Saved 2 frames to renders');
  });

  it('never turns a frame name into a nested path', () => {
    expect(frameFileStem('C:\\job\\f00000.tga')).toBe('f00000.tga');
    expect(frameFileStem('')).toBe('frame');
  });
});
