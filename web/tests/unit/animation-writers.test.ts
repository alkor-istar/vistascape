/**
 * Animation output writers + export orchestration (M10 step 6a).
 *
 * The writers are checked for real: the ZIP is read back with `fflate`'s
 * `unzipSync`, and the names/entry bytes are the ones the expected rule 12
 * would write. The codec paths are checked for their *absence* — jsdom has no
 * WebCodecs, so `animationFormatSupport` must answer false without throwing
 * and a video export must resolve with a message.
 *
 * The export's streaming contract is observed with a fake render hook (as in
 * `animation-loop.test.ts`) and an injected writer, so the test sees the exact
 * order of render → append → progress → finish, plus cancel and error paths,
 * without an encoder.
 */
import { unzipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setRenderHook } from '@/app/renderHook';
import type { AnimationSink } from '@/io/animationSink';
import type { AnimationFrameWriter } from '@/io/animationWriters';
import {
  animationFormatSupport,
  animationFrameName,
  animationVideoBitrate,
  avcCodecString,
  createMp4Writer,
  createPngZipWriter,
  createWebMWriter,
  sanitiseAnimationBase,
} from '@/io/animationWriters';
import {
  createAnimationExport,
  isAnimationExportError,
  type AnimationExportOptions,
} from '@/render/animationExport';
import type { RenderedFrame } from '@/render/final';
import type { PathPoint } from '@/scene/pathGeometry';
import type * as AtmosphereAssetsModule from '@/scene/atmosphereAssets';
import type * as ColorMapsModule from '@/scene/colorMaps';
import type * as ImageAssetsModule from '@/scene/imageAssets';
import type * as TerrainRuntimeModule from '@/scene/terrainRuntime';
import type * as TextureAssetsModule from '@/scene/textureAssets';
import type * as WaterFieldModule from '@/scene/waterField';

// The loop waits for every derived input before a frame; the real registries
// would need a kernel and a worker, and none of their state matters here.
vi.mock('@/scene/terrainRuntime', async (importOriginal) => {
  const actual = await importOriginal<typeof TerrainRuntimeModule>();
  return { ...actual, whenTerrainSettled: async () => {} };
});
vi.mock('@/scene/colorMaps', async (importOriginal) => {
  const actual = await importOriginal<typeof ColorMapsModule>();
  return { ...actual, whenColorMapsSettled: async () => {} };
});
vi.mock('@/scene/waterField', async (importOriginal) => {
  const actual = await importOriginal<typeof WaterFieldModule>();
  return { ...actual, whenWaveFieldSettled: async () => {} };
});
vi.mock('@/scene/atmosphereAssets', async (importOriginal) => {
  const actual = await importOriginal<typeof AtmosphereAssetsModule>();
  return { ...actual, whenAtmosphereAssetsSettled: async () => {} };
});
vi.mock('@/scene/textureAssets', async (importOriginal) => {
  const actual = await importOriginal<typeof TextureAssetsModule>();
  return { ...actual, whenTextureAssetsSettled: async () => {} };
});
vi.mock('@/scene/imageAssets', async (importOriginal) => {
  const actual = await importOriginal<typeof ImageAssetsModule>();
  return { ...actual, whenImageAssetsSettled: async () => {} };
});

/** A synthetic frame whose payload is `payload` repeated (PNG + RGBA). */
function frame(payload: number, width = 2, height = 2): RenderedFrame {
  const rgba = new Uint8Array(width * height * 4).fill(payload);
  return {
    width,
    height,
    dataUrl: `data:image/png;base64,${Buffer.from(rgba).toString('base64')}`,
    rgba,
  };
}

/** One expanded path point; only the fields the loop copies matter here. */
function point(index: number): PathPoint {
  return {
    x: index * 10,
    y: 5,
    z: 100 + index,
    bank: index,
    heading: 90,
    pitch: 0,
    targetX: 0,
    targetY: 0,
    targetZ: 0,
    hasTarget: false,
    segment: 0,
  };
}

const POINTS: readonly PathPoint[] = [0, 1, 2, 3].map(point);

/** A writer that records calls; `finish` returns a recognisable marker. */
function fakeWriter(options: { failOnFinish?: boolean } = {}) {
  const log: string[] = [];
  const added: number[] = [];
  let cancelled = false;
  const writer: AnimationFrameWriter = {
    async add(index) {
      log.push(`add ${index}`);
      added.push(index);
    },
    async finish() {
      log.push('finish');
      if (options.failOnFinish) throw new Error('the encoder rejected the stream');
      return new Uint8Array([9, 8, 7]);
    },
    cancel() {
      log.push('cancel');
      cancelled = true;
    },
  };
  return {
    writer,
    log,
    added,
    get cancelled() {
      return cancelled;
    },
  };
}

/**
 * A sink that records every positional write. `toBytes()` replays them in
 * order (later writes overwrite earlier bytes), which is exactly what a
 * seekable file would contain.
 */
class RecordingSink implements AnimationSink {
  readonly writes: { position: number; data: Uint8Array }[] = [];
  closeCount = 0;
  abortCount = 0;
  private highest = 0;

  get length(): number {
    return this.highest;
  }

  write(position: number, data: Uint8Array): void {
    this.writes.push({ position, data: data.slice() });
    this.highest = Math.max(this.highest, position + data.length);
  }

  close(): void {
    this.closeCount += 1;
  }

  abort(): void {
    this.abortCount += 1;
  }

  toBytes(): Uint8Array {
    const bytes = new Uint8Array(this.highest);
    for (const { position, data } of this.writes) bytes.set(data, position);
    return bytes;
  }
}

/** `finish()` for an in-memory writer: the bytes must not be null. */
async function finishBytes(writer: AnimationFrameWriter): Promise<Uint8Array> {
  const bytes = await writer.finish();
  if (!bytes) throw new Error('the in-memory writer returned no bytes');
  return bytes;
}

/** Register a hook that returns `frame(n)`, logging the render order. */
function renderHook(log: string[]): void {
  setRenderHook(async () => {
    const index = log.filter((entry) => entry.startsWith('render')).length;
    log.push(`render ${index}`);
    return frame(index);
  });
}

function exportOptions(overrides: Partial<AnimationExportOptions> = {}): AnimationExportOptions {
  return {
    points: POINTS,
    width: 320,
    height: 200,
    supersample: 1,
    format: 'png-zip',
    frameRate: 15,
    base: 'clip',
    ...overrides,
  };
}

beforeEach(() => {
  setRenderHook(null);
});

afterEach(() => {
  setRenderHook(null);
});

describe('animation file naming', () => {
  it('sanitises the base to a safe file stem, defaulting to animation', () => {
    expect(sanitiseAnimationBase(undefined)).toBe('animation');
    expect(sanitiseAnimationBase('')).toBe('animation');
    expect(sanitiseAnimationBase('   ')).toBe('animation');
    expect(sanitiseAnimationBase('***')).toBe('animation');
    expect(sanitiseAnimationBase('My Scene/01')).toBe('My_Scene_01');
    expect(sanitiseAnimationBase(' __trip.2__ ')).toBe('trip_2');
    expect(sanitiseAnimationBase('already-safe_1')).toBe('already-safe_1');
  });

  it('writes the expected 0-based five-digit frame names', () => {
    expect(animationFrameName('clip', 0, 'png')).toBe('clip00000.png');
    expect(animationFrameName('clip', 7, 'png')).toBe('clip00007.png');
    expect(animationFrameName('clip', 99999, 'png')).toBe('clip99999.png');
    expect(animationFrameName('', 1, 'png')).toBe('animation00001.png');
    expect(animationFrameName('My Clip', 2, 'png')).toBe('My_Clip00002.png');
  });
});

describe('PNG zip writer', () => {
  it('streams numbered PNG entries in frame order, undecoded', async () => {
    const writer = createPngZipWriter({ base: 'clip' });
    // PNGs are already deflated; the writer must store the exact data-URL
    // bytes, so a non-PNG payload round-trips unchanged.
    const payloads = [
      Uint8Array.from([1, 2, 3, 4]),
      Uint8Array.from([5, 6, 7, 8, 9]),
      Uint8Array.from([10]),
    ];
    payloads.forEach((bytes, index) => {
      writer.add(index, {
        width: 1,
        height: 1,
        dataUrl: `data:image/png;base64,${Buffer.from(bytes).toString('base64')}`,
      });
    });
    const archive = await finishBytes(writer);

    // A ZIP local-file header: "PK\x03\x04".
    expect([...archive.subarray(0, 4)]).toEqual([0x50, 0x4b, 0x03, 0x04]);
    const entries = unzipSync(archive);
    expect(Object.keys(entries)).toEqual(['clip00000.png', 'clip00001.png', 'clip00002.png']);
    expect(Object.values(entries).map((bytes) => [...bytes])).toEqual(
      payloads.map((bytes) => [...bytes]),
    );
  });

  it('sanitises the base into the entry names', async () => {
    const writer = createPngZipWriter({ base: 'My Clip' });
    writer.add(0, frame(1));
    const entries = unzipSync(await finishBytes(writer));
    expect(Object.keys(entries)).toEqual(['My_Clip00000.png']);
  });

  it('rejects a non-data-URL frame', () => {
    const writer = createPngZipWriter({ base: 'clip' });
    expect(() => writer.add(0, { width: 1, height: 1, dataUrl: 'not-a-png' })).toThrow(
      /base64 data URL/,
    );
    writer.cancel();
  });
});

describe('video writer configuration', () => {
  it('floors H.264 at level 3.1 and grows for larger frames', () => {
    expect(avcCodecString(160, 120, 15)).toBe('avc1.42001f');
    expect(avcCodecString(64, 64, 15)).toBe('avc1.42001f');
    expect(avcCodecString(1280, 720, 30)).toBe('avc1.42001f');
    // 128×96 macroblocks: level 5.0 (0x32) covers 12288 MB/frame at 30 fps.
    expect(avcCodecString(2048, 1536, 30)).toBe('avc1.420032');
  });

  it('scales the bitrate with the frame size', () => {
    expect(animationVideoBitrate(160, 120, 15)).toBe(1_500_000);
    expect(animationVideoBitrate(1920, 1080, 30)).toBeGreaterThan(5_000_000);
  });

  it('reports no WebCodecs support in jsdom without throwing', async () => {
    expect((globalThis as { VideoEncoder?: unknown }).VideoEncoder).toBeUndefined();
    await expect(animationFormatSupport()).resolves.toEqual({ webm: false, mp4: false });
  });

  it('rejects an odd H.264 frame size before touching WebCodecs', () => {
    expect(() => createMp4Writer({ base: 'clip', width: 161, height: 120, frameRate: 15 })).toThrow(
      /even frame size/,
    );
    // A WebM writer still needs an encoder in jsdom.
    expect(() =>
      createWebMWriter({ base: 'clip', width: 160, height: 120, frameRate: 15 }),
    ).toThrow(/WebCodecs/);
  });
});

describe('animation export', () => {
  it('streams each frame into the writer in render order and forwards progress', async () => {
    const log: string[] = [];
    renderHook(log);
    const fake = fakeWriter();
    const saved: { index: number; total: number }[] = [];
    const progress: number[] = [];

    const run = createAnimationExport(
      exportOptions({
        writerFactory: () => fake.writer,
        onFrameSaved: (index, meta) => saved.push({ index, total: meta.total }),
        onProgress: (snapshot) => progress.push(snapshot.frame),
      }),
    );
    const outcome = await run.promise;

    expect(isAnimationExportError(outcome!)).toBe(false);
    if (!outcome || isAnimationExportError(outcome)) throw new Error('expected a result');
    expect(outcome.streamed).toBe(false);
    if (!outcome.bytes) throw new Error('expected in-memory bytes');
    expect([...outcome.bytes]).toEqual([9, 8, 7]);
    expect(outcome.size).toBe(3);
    expect(outcome.fileName).toBe('clip.zip');
    expect(outcome.mime).toBe('application/zip');
    expect(outcome.frames).toBe(4);
    // Render, append, render, append… — never a batch at the end.
    expect(fake.log).toEqual(['add 0', 'add 1', 'add 2', 'add 3', 'finish']);
    expect(log).toEqual(['render 0', 'render 1', 'render 2', 'render 3']);
    expect(fake.added).toEqual([0, 1, 2, 3]);
    expect(saved).toEqual([
      { index: 0, total: 4 },
      { index: 1, total: 4 },
      { index: 2, total: 4 },
      { index: 3, total: 4 },
    ]);
    expect(progress).toEqual([1, 2, 3, 4]);
  });

  it('streams append before the next render (writer awaited)', async () => {
    const log: string[] = [];
    let renders = 0;
    setRenderHook(async () => {
      log.push(`render ${renders}`);
      renders += 1;
      return frame(0);
    });
    const fake = fakeWriter();
    fake.writer.add = async (index) => {
      log.push(`add ${index}`);
      fake.added.push(index);
    };

    const run = createAnimationExport(
      exportOptions({ count: 2, writerFactory: () => fake.writer }),
    );
    await run.promise;
    expect(log).toEqual(['render 0', 'add 0', 'render 1', 'add 1']);
  });

  it('applies the requested range and names the video file', async () => {
    renderHook([]);
    const fake = fakeWriter();
    const run = createAnimationExport(
      exportOptions({ format: 'webm', startFrame: 1, count: 2, writerFactory: () => fake.writer }),
    );
    const outcome = await run.promise;
    if (!outcome || isAnimationExportError(outcome)) throw new Error('expected a result');
    expect(outcome.fileName).toBe('clip.webm');
    expect(outcome.mime).toBe('video/webm');
    expect(fake.added).toEqual([0, 1]);
    expect(outcome.frames).toBe(2);
  });

  it('skips the codec probe when a writer is injected', async () => {
    renderHook([]);
    const support = vi.fn(async () => ({ webm: false, mp4: false }));
    const run = createAnimationExport(
      exportOptions({ format: 'mp4', support, writerFactory: () => fakeWriter().writer }),
    );
    const outcome = await run.promise;
    expect(support).not.toHaveBeenCalled();
    expect(outcome && !isAnimationExportError(outcome)).toBe(true);
  });

  it('resolves an unsupported codec as an error, not a throw', async () => {
    const run = createAnimationExport(
      exportOptions({
        format: 'webm',
        support: async () => ({ webm: false, mp4: true }),
      }),
    );
    const outcome = await run.promise;
    expect(outcome).not.toBeNull();
    expect(isAnimationExportError(outcome!)).toBe(true);
    if (!outcome || !isAnimationExportError(outcome)) throw new Error('expected an error');
    expect(outcome.error).toMatch(/WebM \(VP9\) encoding is not supported/);
    expect(outcome.frames).toBe(0);
  });

  it('reports the missing WebCodecs encoder for an MP4 export in jsdom', async () => {
    const run = createAnimationExport(exportOptions({ format: 'mp4' }));
    const outcome = await run.promise;
    expect(outcome && isAnimationExportError(outcome)).toBe(true);
    if (!outcome || !isAnimationExportError(outcome)) throw new Error('expected an error');
    expect(outcome.error).toMatch(/MP4 \(H\.264\) encoding is not supported/);
  });

  it('cancelling between frames resolves null and cancels the writer', async () => {
    renderHook([]);
    const fake = fakeWriter();
    let run: ReturnType<typeof createAnimationExport> | null = null;
    const started = createAnimationExport(
      exportOptions({
        writerFactory: () => fake.writer,
        onFrameSaved: (index) => {
          if (index === 0) run?.cancel();
        },
      }),
    );
    run = started;
    const outcome = await started.promise;

    expect(outcome).toBeNull();
    expect(fake.added).toEqual([0]);
    expect(fake.cancelled).toBe(true);
    expect(fake.log).not.toContain('finish');
  });

  it('cancelling before the first frame resolves null', async () => {
    renderHook([]);
    const started = createAnimationExport(exportOptions());
    started.cancel();
    await expect(started.promise).resolves.toBeNull();
  });

  it('resolves a writer failure as an error and releases the writer', async () => {
    renderHook([]);
    const fake = fakeWriter({ failOnFinish: true });
    const run = createAnimationExport(exportOptions({ writerFactory: () => fake.writer }));
    const outcome = await run.promise;
    expect(outcome && isAnimationExportError(outcome)).toBe(true);
    if (!outcome || !isAnimationExportError(outcome)) throw new Error('expected an error');
    expect(outcome.error).toMatch(/rejected the stream/);
    expect(outcome.frames).toBe(4);
    expect(fake.cancelled).toBe(true);
  });

  it('resolves an empty path as an error', async () => {
    renderHook([]);
    const fake = fakeWriter();
    const run = createAnimationExport(
      exportOptions({ points: [], writerFactory: () => fake.writer }),
    );
    const outcome = await run.promise;
    expect(outcome && isAnimationExportError(outcome)).toBe(true);
    if (!outcome || !isAnimationExportError(outcome)) throw new Error('expected an error');
    expect(outcome.error).toMatch(/no animation frames/);
    // The writer is opened before the loop learns the range is empty, so it
    // is released rather than left with an open encoder.
    expect(fake.cancelled).toBe(true);
  });

  it('reports a missing renderer and still resolves', async () => {
    const run = createAnimationExport(exportOptions({ writerFactory: () => fakeWriter().writer }));
    const outcome = await run.promise;
    expect(outcome && isAnimationExportError(outcome)).toBe(true);
    if (!outcome || !isAnimationExportError(outcome)) throw new Error('expected an error');
    expect(outcome.error).toMatch(/no renderer/);
  });
});

describe('streaming sink', () => {
  it('writes the same ZIP a buffered writer returns, before finish where possible', async () => {
    const payloads = [frame(1), frame(2), frame(3)];
    const buffered = createPngZipWriter({ base: 'clip' });
    const sink = new RecordingSink();
    const streamed = createPngZipWriter({ base: 'clip', sink });

    payloads.forEach((payload, index) => {
      buffered.add(index, payload);
      streamed.add(index, payload);
    });
    // The archive's local headers/data go out as the entries are added; the
    // central directory and close only happen in finish().
    await Promise.resolve();
    expect(sink.writes.length).toBeGreaterThan(0);
    expect(sink.closeCount).toBe(0);

    const expected = await finishBytes(buffered);
    await expect(streamed.finish()).resolves.toBeNull();
    expect(sink.closeCount).toBe(1);
    expect(sink.abortCount).toBe(0);
    expect(sink.length).toBe(expected.length);
    expect([...sink.toBytes()]).toEqual([...expected]);

    const entries = unzipSync(sink.toBytes());
    expect(Object.keys(entries)).toEqual(['clip00000.png', 'clip00001.png', 'clip00002.png']);
  });

  it('aborts the sink on cancel without throwing', async () => {
    const sink = new RecordingSink();
    const writer = createPngZipWriter({ base: 'clip', sink });
    writer.add(0, frame(1));

    await writer.cancel();
    expect(sink.abortCount).toBe(1);
    expect(sink.closeCount).toBe(0);
  });

  it('streams a whole export into the sink and reports streamed/size', async () => {
    renderHook([]);
    const sink = new RecordingSink();
    const run = createAnimationExport(
      exportOptions({ count: 2, sink, onFrameSaved: () => undefined }),
    );
    const outcome = await run.promise;
    if (!outcome || isAnimationExportError(outcome)) throw new Error('expected a result');

    expect(outcome.streamed).toBe(true);
    expect(outcome.bytes).toBeNull();
    expect(outcome.size).toBe(sink.length);
    expect(outcome.frames).toBe(2);
    expect(sink.closeCount).toBe(1);
    expect(sink.abortCount).toBe(0);
    const entries = unzipSync(sink.toBytes());
    expect(Object.keys(entries)).toEqual(['clip00000.png', 'clip00001.png']);
  });

  it('aborts the sink when the export is cancelled', async () => {
    renderHook([]);
    const sink = new RecordingSink();
    let run: ReturnType<typeof createAnimationExport> | null = null;
    const started = createAnimationExport(
      exportOptions({
        sink,
        onFrameSaved: (index) => {
          if (index === 0) run?.cancel();
        },
      }),
    );
    run = started;
    await expect(started.promise).resolves.toBeNull();
    expect(sink.abortCount).toBe(1);
    expect(sink.closeCount).toBe(0);
  });

  it('aborts the sink when the writer cannot be built', async () => {
    renderHook([]);
    const sink = new RecordingSink();
    const run = createAnimationExport(
      exportOptions({
        sink,
        writerFactory: () => {
          throw new Error('no encoder today');
        },
      }),
    );
    const outcome = await run.promise;
    expect(outcome && isAnimationExportError(outcome)).toBe(true);
    if (!outcome || !isAnimationExportError(outcome)) throw new Error('expected an error');
    expect(outcome.error).toMatch(/no encoder today/);
    expect(sink.abortCount).toBe(1);
  });
});
