/**
 * Files on Android: picker accept/validation, Share detection, the OPFS sink,
 * the shared-file open flow and the WebCodecs probe parameters.
 */
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  classifySharedFile,
  parseSharedQuery,
  peekSharedRequest,
  readSharedFile,
  resetSharedRequest,
  sharedErrorText,
  sharedFileName,
  takeSharedRequest,
  withoutSharedParams,
  type SharedRecordStore,
} from '@/app/sharedOpen';
import { acceptedExtensions, inputAccept, validatePickedFile } from '@/io/fileAccess';
import {
  OPFS_EXPORT_DIR,
  openOpfsSink,
  sweepStaleOpfsExports,
  type OpfsDirectoryLike,
  type OpfsFileHandleLike,
} from '@/io/opfsSink';
import { canShareFile, canShareImages, shareFile } from '@/io/share';
import { animationFormatSupport, defaultAnimationFormat } from '@/io/animationWriters';
import { createZipFrameOutput } from '@/io/scriptOutput';
import type { SharedFileRecord } from '@/pwa/shareTarget';

describe('picker accept on touch devices', () => {
  it('keeps extensions on desktop and drops them on a coarse pointer', () => {
    expect(inputAccept('.v4s,.scm,.dem,.vscape', false)).toBe('.v4s,.scm,.dem,.vscape');
    expect(inputAccept('.v4s,.scm', true)).toBe('');
    expect(inputAccept('.png,image/*', true)).toBe('image/*');
  });

  it('validates the picked extension', () => {
    expect(acceptedExtensions('.V4S, .scm,image/*')).toEqual(['.v4s', '.scm']);
    expect(validatePickedFile('A.V4S', '.v4s,.scm')).toBeNull();
    expect(validatePickedFile('a.txt', '.v4s,.scm')).toMatch(/not a supported file/);
    expect(validatePickedFile('noext', '.v4s')).toMatch(/\.v4s/);
    expect(validatePickedFile('anything.bin', 'image/*')).toBeNull();
  });
});

describe('shareFile', () => {
  const file = new File([new Uint8Array(4)], 'render.png', { type: 'image/png' });
  const nav = navigator as unknown as Record<string, unknown>;
  afterEach(() => {
    delete nav.share;
    delete nav.canShare;
  });

  it('is unsupported without navigator.share/canShare', async () => {
    expect(canShareFile(file)).toBe(false);
    expect(canShareImages()).toBe(false);
    expect(await shareFile(file)).toBe('unsupported');
  });

  it('is unsupported when canShare refuses files', async () => {
    nav.share = vi.fn();
    nav.canShare = () => false;
    expect(canShareFile(file)).toBe(false);
    expect(await shareFile(file)).toBe('unsupported');
  });

  it('shares files, reports a dismissed sheet and rethrows other errors', async () => {
    const share = vi.fn().mockResolvedValue(undefined);
    nav.share = share;
    nav.canShare = (data: { files?: File[] }) => (data.files?.length ?? 0) > 0;
    expect(canShareImages()).toBe(true);
    expect(await shareFile(file)).toBe('shared');
    expect(share).toHaveBeenCalledWith({ files: [file], title: 'render.png' });

    nav.share = vi.fn().mockRejectedValue(new DOMException('x', 'AbortError'));
    expect(await shareFile(file)).toBe('cancelled');
    nav.share = vi.fn().mockRejectedValue(new DOMException('x', 'NotAllowedError'));
    await expect(shareFile(file)).rejects.toThrow();
  });
});

/** An in-memory OPFS directory: files are byte arrays with positional writes. */
function memoryDirectory(): OpfsDirectoryLike & {
  files: Map<string, Uint8Array>;
  aborted: string[];
} {
  const files = new Map<string, Uint8Array>();
  const aborted: string[] = [];
  const dirs = new Map<string, OpfsDirectoryLike>();
  const directory: OpfsDirectoryLike & { files: typeof files; aborted: string[] } = {
    files,
    aborted,
    async getDirectoryHandle(name) {
      if (!dirs.has(name)) dirs.set(name, directory);
      return dirs.get(name)!;
    },
    async getFileHandle(name) {
      if (!files.has(name)) files.set(name, new Uint8Array(0));
      const handle: OpfsFileHandleLike = {
        name,
        async getFile() {
          return new File([files.get(name)! as unknown as BlobPart], name);
        },
        async createWritable() {
          let pending = files.get(name)!;
          return {
            async write({ position, data }) {
              const next = new Uint8Array(Math.max(pending.length, position + data.length));
              next.set(pending);
              next.set(data, position);
              pending = next;
            },
            async close() {
              files.set(name, pending);
            },
            async abort() {
              aborted.push(name);
            },
          };
        },
      };
      return handle;
    },
    async removeEntry(name) {
      if (!files.delete(name)) throw new Error('NotFoundError');
    },
    async *keys() {
      yield* [...files.keys()];
    },
  };
  return directory;
}

describe('OPFS animation sink', () => {
  it('writes positionally, hands over a File and removes it', async () => {
    const root = memoryDirectory();
    const sink = await openOpfsSink('clip.mp4', { root, now: () => 1000 });
    expect(OPFS_EXPORT_DIR).toBe('vistascape-exports');
    expect([...root.files.keys()]).toEqual(['1000-clip.mp4']);
    await sink.write(0, new Uint8Array([1, 2, 3, 4]));
    await sink.write(6, new Uint8Array([9]));
    await sink.write(1, new Uint8Array([7])); // seek back, like a muxer patch
    expect(sink.length).toBe(7);
    await sink.close();
    const file = await sink.getFile();
    expect([...new Uint8Array(await file.arrayBuffer())]).toEqual([1, 7, 3, 4, 0, 0, 9]);
    await expect(sink.write(0, new Uint8Array(1))).rejects.toThrow(/closed/);
    await sink.remove();
    expect(root.files.size).toBe(0);
    await sink.remove(); // already gone: no throw
  });

  it('abort discards the file', async () => {
    const root = memoryDirectory();
    const sink = await openOpfsSink('a/b.webm', { root, now: () => 5 });
    await sink.write(0, new Uint8Array(3));
    await sink.abort();
    expect(root.aborted).toEqual(['5-a_b.webm']);
    expect(root.files.size).toBe(0);
  });

  it('sweeps only stale exports', async () => {
    const root = memoryDirectory();
    const now = 100_000_000;
    root.files.set(`${now - 7 * 3600_000}-old.mp4`, new Uint8Array(1));
    root.files.set(`${now - 1000}-fresh.mp4`, new Uint8Array(1));
    root.files.set('junk', new Uint8Array(1));
    expect(await sweepStaleOpfsExports({ root, now: () => now })).toBe(2);
    expect([...root.files.keys()]).toEqual([`${now - 1000}-fresh.mp4`]);
  });

  it('backs the frame ZIP and delivers the disk-backed file', async () => {
    const root = memoryDirectory();
    const sink = await openOpfsSink('frames.zip', { root, now: () => 1 });
    let delivered: { file: File; frames: number } | null = null;
    const output = createZipFrameOutput('frames.zip', {
      sink,
      deliver: (file, frames) => {
        delivered = { file, frames };
        return 'done';
      },
    });
    await output.add('f00001.png', new Uint8Array([1, 2, 3]));
    await output.add('f00002.png', new Uint8Array([4, 5]));
    expect(await output.finish()).toBe('done');
    expect(delivered!.frames).toBe(2);
    const bytes = new Uint8Array(await delivered!.file.arrayBuffer());
    // A ZIP: local file header signature first, end-of-central-directory last.
    expect([...bytes.slice(0, 4)]).toEqual([0x50, 0x4b, 0x03, 0x04]);
    expect(bytes.length).toBeGreaterThan(30);
  });
});

describe('shared file open flow', () => {
  beforeEach(() => resetSharedRequest());

  it('parses the query', () => {
    expect(parseSharedQuery('?shared=abc')).toEqual({ kind: 'file', id: 'abc' });
    expect(parseSharedQuery('?shared-error=empty')).toEqual({ kind: 'error', reason: 'empty' });
    expect(parseSharedQuery('?x=1')).toBeNull();
    expect(sharedErrorText('storage')).toMatch(/stored/);
    expect(sharedErrorText('?')).toMatch(/could not be opened/);
  });

  it('removes only the share parameters from the URL', () => {
    expect(withoutSharedParams('https://a.test/app/?shared=1&test=1#h')).toBe('/app/?test=1#h');
    expect(withoutSharedParams('https://a.test/?shared-error=empty')).toBe('/');
  });

  it('takes the request once and cleans the address bar', () => {
    history.replaceState(null, '', '/?shared=zz&keep=1');
    resetSharedRequest();
    expect(peekSharedRequest()).toEqual({ kind: 'file', id: 'zz' });
    expect(peekSharedRequest()).toEqual({ kind: 'file', id: 'zz' }); // strict-mode remount
    expect(takeSharedRequest()).toEqual({ kind: 'file', id: 'zz' });
    expect(location.search).toBe('?keep=1');
    expect(takeSharedRequest()).toBeNull();
    history.replaceState(null, '', '/');
  });

  it('reads the record, deletes it and names bare images', async () => {
    const record: SharedFileRecord = {
      id: 'r1',
      name: 'height',
      type: 'image/png',
      size: 3,
      createdAt: 0,
      file: new Blob([new Uint8Array([1, 2, 3])]),
    };
    const store: SharedRecordStore & { deleted: string[] } = {
      deleted: [],
      get: async (id) => (id === 'r1' ? record : undefined),
      delete: async (id) => {
        store.deleted.push(id);
      },
    };
    const opened = await readSharedFile('r1', store);
    expect(opened?.name).toBe('height.png');
    expect([...opened!.bytes]).toEqual([1, 2, 3]);
    expect(store.deleted).toEqual(['r1']);
    expect(await readSharedFile('missing', store)).toBeNull();
    expect(sharedFileName('scene.v4s', '')).toBe('scene.v4s');
  });

  it('deletes the record even when the read fails', async () => {
    const deleted: string[] = [];
    const broken = {
      id: 'r2',
      name: 'a.v4s',
      type: '',
      size: 1,
      createdAt: 0,
      file: { arrayBuffer: () => Promise.reject(new Error('io')) } as unknown as Blob,
    };
    await expect(
      readSharedFile('r2', {
        get: async () => broken,
        delete: async (id) => {
          deleted.push(id);
        },
      }),
    ).rejects.toThrow('io');
    expect(deleted).toEqual(['r2']);
  });

  it('classifies incoming files', () => {
    expect(classifySharedFile('a.V4S').kind).toBe('scene');
    expect(classifySharedFile('a.vscape').kind).toBe('scene');
    expect(classifySharedFile('run.scr').kind).toBe('script');
    expect(classifySharedFile('h.png')).toEqual({ kind: 'height', format: 'png16' });
    expect(classifySharedFile('h.tiff')).toEqual({ kind: 'height', format: 'geotiff' });
    expect(classifySharedFile('p.cld').kind).toBe('unsupported');
    expect(classifySharedFile('photo.jpg').kind).toBe('unsupported');
  });
});

describe('animationFormatSupport probe', () => {
  const globals = globalThis as { VideoEncoder?: unknown };
  const saved = globals.VideoEncoder;
  afterEach(() => {
    globals.VideoEncoder = saved;
  });

  it('probes the actual size and frame rate, preferring hardware for H.264', async () => {
    const configs: VideoEncoderConfig[] = [];
    class ProbeEncoder {
      static async isConfigSupported(config: VideoEncoderConfig) {
        configs.push(config);
        return { supported: config.width <= 1920 };
      }
    }
    globals.VideoEncoder = ProbeEncoder;
    const small = await animationFormatSupport({ width: 1920, height: 1080, frameRate: 60 });
    expect(small).toEqual({ webm: true, mp4: true });
    const big = await animationFormatSupport({ width: 3840, height: 2160, frameRate: 24 });
    expect(big).toEqual({ webm: false, mp4: false });
    const mp4 = configs.find((config) => config.codec.startsWith('avc1'))!;
    expect(mp4).toMatchObject({ width: 1920, height: 1080, framerate: 60 });
    expect(mp4.hardwareAcceleration).toBe('prefer-hardware');
    const webm = configs.find((config) => config.codec.startsWith('vp09'))!;
    expect(webm.hardwareAcceleration).toBeUndefined();
    // Without a size the UI default is 1280x720@30.
    configs.length = 0;
    await animationFormatSupport();
    expect(configs[0]).toMatchObject({ width: 1280, height: 720, framerate: 30 });
  });

  it('defaults to MP4 only on touch devices that support it', () => {
    expect(defaultAnimationFormat({ webm: true, mp4: true }, true)).toBe('mp4');
    expect(defaultAnimationFormat({ webm: true, mp4: true }, false)).toBe('png-zip');
    expect(defaultAnimationFormat({ webm: true, mp4: false }, true)).toBe('png-zip');
    expect(defaultAnimationFormat(null, true)).toBe('png-zip');
  });
});
