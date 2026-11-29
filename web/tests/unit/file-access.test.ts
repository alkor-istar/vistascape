/**
 * `saveFile`: the File System Access path, the user-cancel path and the
 * download fallback when the picker refuses to open (no transient user
 * activation after a long job — Chromium throws SecurityError, not AbortError).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { openFileSink, saveFile, supportsFileSink } from '@/io/fileAccess';

type PickerGlobal = { showSaveFilePicker?: unknown };

const bytes = new Uint8Array([1, 2, 3]);
let clicked: string[] = [];

function domError(name: string): DOMException {
  return new DOMException(`${name} thrown`, name);
}

beforeEach(() => {
  clicked = [];
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    clicked.push(this.download);
  });
  URL.createObjectURL = vi.fn(() => 'blob:fake');
  URL.revokeObjectURL = vi.fn();
});

afterEach(() => {
  delete (globalThis as PickerGlobal).showSaveFilePicker;
  vi.restoreAllMocks();
});

describe('saveFile', () => {
  it('writes through the save picker and returns the chosen name', async () => {
    const write = vi.fn(() => Promise.resolve());
    const close = vi.fn(() => Promise.resolve());
    (globalThis as PickerGlobal).showSaveFilePicker = vi.fn(() =>
      Promise.resolve({
        name: 'renamed.v4s',
        getFile: vi.fn(),
        createWritable: () => Promise.resolve({ write, close }),
      }),
    );
    await expect(saveFile('scene.v4s', bytes, '.v4s', 'Scene')).resolves.toBe('renamed.v4s');
    expect(write).toHaveBeenCalledWith(bytes);
    expect(close).toHaveBeenCalled();
    expect(clicked).toEqual([]);
  });

  it('treats AbortError as a user cancel (no download)', async () => {
    (globalThis as PickerGlobal).showSaveFilePicker = vi.fn(() =>
      Promise.reject(domError('AbortError')),
    );
    await expect(saveFile('scene.v4s', bytes, '.v4s', 'Scene')).resolves.toBeNull();
    expect(clicked).toEqual([]);
  });

  it.each(['SecurityError', 'NotAllowedError'])(
    'falls back to a download on %s (expired user activation)',
    async (name) => {
      (globalThis as PickerGlobal).showSaveFilePicker = vi.fn(() => Promise.reject(domError(name)));
      await expect(saveFile('animation.zip', bytes, '.zip', 'Animation')).resolves.toBe(
        'animation.zip',
      );
      expect(clicked).toEqual(['animation.zip']);
      expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    },
  );

  it('rethrows other picker errors', async () => {
    (globalThis as PickerGlobal).showSaveFilePicker = vi.fn(() =>
      Promise.reject(domError('NotFoundError')),
    );
    await expect(saveFile('scene.v4s', bytes, '.v4s', 'Scene')).rejects.toThrow(
      'NotFoundError thrown',
    );
    expect(clicked).toEqual([]);
  });

  it('downloads directly without the File System Access API', async () => {
    await expect(saveFile('scene.v4s', bytes, '.v4s', 'Scene')).resolves.toBe('scene.v4s');
    expect(clicked).toEqual(['scene.v4s']);
  });
});

describe('openFileSink', () => {
  it('reports the picker availability', () => {
    expect(supportsFileSink()).toBe(false);
    (globalThis as PickerGlobal).showSaveFilePicker = vi.fn();
    expect(supportsFileSink()).toBe(true);
  });

  it('writes at absolute positions and commits on close', async () => {
    const write = vi.fn(() => Promise.resolve());
    const close = vi.fn(() => Promise.resolve());
    const abort = vi.fn(() => Promise.resolve());
    (globalThis as PickerGlobal).showSaveFilePicker = vi.fn(() =>
      Promise.resolve({
        name: 'renamed.zip',
        getFile: vi.fn(),
        createWritable: () => Promise.resolve({ write, close, abort }),
      }),
    );

    const sink = await openFileSink('animation.zip', '.zip', 'PNG sequence');
    expect(sink?.name).toBe('renamed.zip');
    await sink!.write(0, new Uint8Array([1, 2]));
    await sink!.write(6, new Uint8Array([7]));
    // A seek-backed patch, not an append.
    await sink!.write(1, new Uint8Array([9]));
    expect(write).toHaveBeenNthCalledWith(1, {
      type: 'write',
      position: 0,
      data: new Uint8Array([1, 2]),
    });
    expect(write).toHaveBeenNthCalledWith(3, {
      type: 'write',
      position: 1,
      data: new Uint8Array([9]),
    });
    expect(sink!.length).toBe(7);
    await sink!.close();
    expect(close).toHaveBeenCalledTimes(1);
    expect(abort).not.toHaveBeenCalled();
    // A later abort (a failing export after a successful close) is a no-op.
    await sink!.abort();
    expect(abort).not.toHaveBeenCalled();
  });

  it('aborts the writable stream and removes the partial file', async () => {
    const close = vi.fn(() => Promise.resolve());
    const abort = vi.fn(() => Promise.resolve());
    (globalThis as PickerGlobal).showSaveFilePicker = vi.fn(() =>
      Promise.resolve({
        name: 'animation.webm',
        getFile: vi.fn(),
        createWritable: () => Promise.resolve({ write: vi.fn(), close, abort }),
      }),
    );
    const sink = await openFileSink('animation.webm', '.webm', 'WebM');
    await sink!.write(0, new Uint8Array([1, 2, 3]));
    await sink!.abort();
    expect(abort).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
  });

  it('truncates when the stream has no abort()', async () => {
    const close = vi.fn(() => Promise.resolve());
    const truncate = vi.fn(() => Promise.resolve());
    (globalThis as PickerGlobal).showSaveFilePicker = vi.fn(() =>
      Promise.resolve({
        name: 'animation.webm',
        getFile: vi.fn(),
        createWritable: () => Promise.resolve({ write: vi.fn(), close, truncate }),
      }),
    );
    const sink = await openFileSink('animation.webm', '.webm', 'WebM');
    await sink!.abort();
    expect(truncate).toHaveBeenCalledWith(0);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('returns null when the user dismissed the picker', async () => {
    (globalThis as PickerGlobal).showSaveFilePicker = vi.fn(() =>
      Promise.reject(domError('AbortError')),
    );
    await expect(openFileSink('animation.zip', '.zip', 'PNG sequence')).resolves.toBeNull();
  });

  it('rethrows other picker failures for the memory fallback', async () => {
    (globalThis as PickerGlobal).showSaveFilePicker = vi.fn(() =>
      Promise.reject(domError('SecurityError')),
    );
    await expect(openFileSink('animation.zip', '.zip', 'PNG sequence')).rejects.toThrow(
      'SecurityError thrown',
    );
  });
});
