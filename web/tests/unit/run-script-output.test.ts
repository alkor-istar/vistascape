/**
 * F9 integration: File ▸ Run Script now registers the six Save* hooks and can
 * feed AutoSave frames into its `-o` sink. The renderer is a stub registered
 * through `setRenderHook`, so the test exercises `useSceneFile`'s wiring
 * (hook table, last-frame state, output sink) without WebGL.
 */
import { act, renderHook } from '@testing-library/react';
import { unzipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setRenderHook } from '@/app/renderHook';
import { useSceneFile } from '@/app/useSceneFile';
import type { RenderedFrame } from '@/render/final';

const io = vi.hoisted(() => ({
  download: vi.fn((_name: string, _bytes: Uint8Array) => undefined),
  saveFile: vi.fn(async (name: string, _bytes: Uint8Array) => name),
  openFile: vi.fn(),
  openDirectorySink: vi.fn(),
}));

vi.mock('@/io/fileAccess', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    download: io.download,
    saveFile: io.saveFile,
    openFile: io.openFile,
    openDirectorySink: io.openDirectorySink,
    supportsDirectoryPicker: () => false,
  };
});

const HEADER = 'Vista Script File\n\n';

const FRAME: RenderedFrame = {
  width: 2,
  height: 1,
  dataUrl: 'data:image/png;base64,AA==',
  rgba: Uint8Array.of(1, 2, 3, 255, 4, 5, 6, 255),
};

function script(name: string, body: string): { name: string; bytes: Uint8Array } {
  return { name, bytes: new TextEncoder().encode(`${HEADER}${body}`) };
}

beforeEach(() => {
  io.download.mockClear();
  io.saveFile.mockClear();
  io.openDirectorySink.mockReset();
  setRenderHook(async () => FRAME);
});

afterEach(() => {
  setRenderHook(null);
});

describe('useSceneFile Run Script output', () => {
  it('registers SaveBMP24 and saves the frame the Render hook produced', async () => {
    const { result } = renderHook(() => useSceneFile());
    await act(async () => {
      await result.current.runScriptFile({
        file: script('save.scr', 'Render\nSaveBMP24 C:\\job\\out.bmp\n'),
        output: null,
      });
    });
    expect(io.download).toHaveBeenCalledTimes(1);
    const [name, bytes] = io.download.mock.calls[0] as [string, Uint8Array];
    expect(name).toBe('out.bmp');
    expect(String.fromCharCode(bytes[0]!, bytes[1]!)).toBe('BM');
    expect(result.current.error).toBeNull();
  });

  it('writes AutoSave frames into the ZIP sink as <base>NNNNN.<ext>', async () => {
    const { result } = renderHook(() => useSceneFile());
    await act(async () => {
      await result.current.runScriptFile({
        file: script('frames.scr', 'AutoSaveOn\nRender\n'),
        output: { mode: 'zip', base: 'f', format: 'bmp' },
      });
    });
    expect(io.saveFile).toHaveBeenCalledTimes(1);
    const [name, bytes] = io.saveFile.mock.calls[0] as [string, Uint8Array];
    expect(name).toBe('f.zip');
    const entries = unzipSync(bytes);
    expect(Object.keys(entries)).toEqual(['f00000.bmp']);
    expect(String.fromCharCode(entries['f00000.bmp']![0]!)).toBe('B');
    expect(result.current.message).toContain('Saved 1 frame');
  });

  it('runs a script with no -o with AutoSave forced off', async () => {
    const { result } = renderHook(() => useSceneFile());
    await act(async () => {
      await result.current.runScriptFile({
        file: script('nosave.scr', 'AutoSaveOn\nRender\n'),
        output: null,
      });
    });
    expect(io.saveFile).not.toHaveBeenCalled();
    expect(result.current.message).toContain('frames');
  });
});
