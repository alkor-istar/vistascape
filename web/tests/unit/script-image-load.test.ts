/**
 * F10 — the script's picture loaders: `LoadTarga24`/`LoadTarga`,
 * `LoadBMP24`/`LoadBMP`, `LoadJPG24`/`LoadJPG`.
 *
 * They load the referenced file into the run's image buffer — the same
 * `lastFrame` `Render` fills and the F9 `Save*` commands write — so
 * `LoadTarga24 pic.tga` + `SaveBMP24 out.bmp` converts a picture. The file read
 * falls back to the picker (see script-files.test.ts); here the reader and the
 * decoder are faked.
 */
import { describe, expect, it, vi } from 'vitest';

import type { RenderedFrame } from '@/render/final';
import { createSceneStore } from '@/scene/store';
import { createScriptFileReader } from '@/scene/script/files';
import { createLoadImageHooks } from '@/scene/script/imageLoad';
import { createSaveImageHooks } from '@/scene/script/imageSave';
import { runScript } from '@/scene/script/interpreter';

const HEADER = 'Vista Script File\n\n';

/** 3 × 2 RGBA rows, so the BMP/TGA writers get real pixels. */
const PIXELS = Uint8Array.of(
  10,
  20,
  30,
  255,
  40,
  50,
  60,
  255,
  70,
  80,
  90,
  255,
  100,
  110,
  120,
  255,
  130,
  140,
  150,
  255,
  160,
  170,
  180,
  255,
);

/** A reader whose picker serves every path with the requested name. */
function reader() {
  return createScriptFileReader({
    pick: async ({ path }) => ({ name: path, bytes: Uint8Array.of(1, 2, 3) }),
  });
}

describe('the Load* hooks', () => {
  it('dispatches all six spellings to the decoder and the image buffer', async () => {
    const decode = vi.fn(async (name: string) => ({
      name,
      width: 3,
      height: 2,
      dataUrl: 'data:image/png;base64,AA==',
      rgba: PIXELS,
    }));
    let buffer: RenderedFrame | null = null;
    const hooks = createLoadImageHooks({
      read: reader(),
      decode,
      setImage: (frame) => {
        buffer = frame;
      },
    });

    const result = await runScript(
      `${HEADER}LoadTarga24 a.tga\nLoadTarga b.tga\nLoadBMP24 c.bmp\nLoadBMP d.bmp\n` +
        `LoadJPG24 e.jpg\nLoadJPG f.jpeg\n`,
      createSceneStore(),
      { hooks },
    );

    expect(result.errors).toBe(0);
    expect(decode.mock.calls.map(([name]) => name)).toEqual([
      'a.tga',
      'b.tga',
      'c.bmp',
      'd.bmp',
      'e.jpg',
      'f.jpeg',
    ]);
    expect(buffer).toEqual({
      width: 3,
      height: 2,
      dataUrl: 'data:image/png;base64,AA==',
      rgba: PIXELS,
    });
  });

  it('picks the file with each command’s filter', async () => {
    const picked = vi.fn(async ({ path }: { accept: string; path: string }) => ({
      name: path,
      bytes: Uint8Array.of(4),
    }));
    const decode = vi.fn(async (name: string) => ({
      name,
      width: 1,
      height: 1,
      dataUrl: 'data:image/png;base64,AA==',
    }));
    const hooks = createLoadImageHooks({
      read: createScriptFileReader({ pick: picked }),
      decode,
      setImage: () => undefined,
    });

    await runScript(
      `${HEADER}LoadTarga a.tga\nLoadBMP b.bmp\nLoadJPG c.jpg\n`,
      createSceneStore(),
      { hooks },
    );

    expect(picked.mock.calls.map(([request]) => request.accept)).toEqual([
      '.tga',
      '.bmp',
      '.jpg,.jpeg',
    ]);
  });

  it('feeds the loaded picture to a following Save* command', async () => {
    let buffer: RenderedFrame | null = null;
    const writes: { name: string; bytes: Uint8Array }[] = [];
    const hooks = {
      ...createLoadImageHooks({
        read: reader(),
        decode: async (name: string) => ({
          name,
          width: 3,
          height: 2,
          dataUrl: 'data:image/png;base64,AA==',
          rgba: PIXELS,
        }),
        setImage: (frame) => {
          buffer = frame;
        },
      }),
      ...createSaveImageHooks({
        lastFrame: () => buffer,
        targaRle: () => false,
        jpegQuality: () => 90,
        write: async (name, bytes) => {
          writes.push({ name, bytes });
        },
      }),
    };

    const result = await runScript(
      `${HEADER}LoadBMP24 pic.bmp\nSaveBMP24 out.bmp\n`,
      createSceneStore(),
      {
        hooks,
      },
    );

    expect(result.errors).toBe(0);
    expect(writes.map((entry) => entry.name)).toEqual(['out.bmp']);
    const bytes = writes[0]!.bytes;
    expect(String.fromCharCode(bytes[0]!, bytes[1]!)).toBe('BM');
    // 14-byte file header + 40-byte DIB + two 12-byte-padded BGR rows.
    expect(bytes.byteLength).toBe(14 + 40 + 2 * 12);
  });

  it('leaves the buffer without rows when the decoder had none', async () => {
    let buffer: RenderedFrame | null = null;
    const hooks = createLoadImageHooks({
      read: reader(),
      decode: async (name: string) => ({
        name,
        width: 4,
        height: 4,
        dataUrl: 'data:image/png;base64,AA==',
      }),
      setImage: (frame) => {
        buffer = frame;
      },
    });
    await runScript(`${HEADER}LoadJPG sky.jpg\n`, createSceneStore(), { hooks });
    expect(buffer).toEqual({ width: 4, height: 4, dataUrl: 'data:image/png;base64,AA==' });
    expect('rgba' in buffer!).toBe(false);
  });

  it('reports a decode failure on its line and runs on', async () => {
    const hooks = createLoadImageHooks({
      read: reader(),
      decode: async () => {
        throw new Error('the image could not be decoded');
      },
      setImage: () => undefined,
    });
    const result = await runScript(`${HEADER}LoadTarga broken.tga\nHaze 42\n`, createSceneStore(), {
      hooks,
    });
    expect(result.errors).toBe(1);
    expect(result.messages.some((message) => message.text.includes('could not be decoded'))).toBe(
      true,
    );
  });
});
