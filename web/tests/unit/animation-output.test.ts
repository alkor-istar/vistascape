/**
 * Animation output metadata (AN5): the WebM clip duration and the MP4 even-size
 * rule.
 *
 * The duration helpers are pure. The WebM path is exercised end to end without
 * a browser by installing the smallest WebCodecs fakes the writer uses
 * (`VideoEncoder`, `VideoFrame`, `EncodedVideoChunk`); the finished bytes are
 * then parsed independently for the Matroska Segment ▸ Info ▸ Duration field
 * (ID `0x4489`, Float64), so a muxer/version change that moves the field fails
 * this test instead of silently shipping the last frame's timestamp again.
 */
import { afterEach, describe, expect, it } from 'vitest';

import type { AnimationSink } from '@/io/animationSink';
import {
  animationClipDurationMs,
  animationMp4SizeError,
  createMp4Writer,
  createWebMWriter,
} from '@/io/animationWriters';
import type { RenderedFrame } from '@/render/final';

/** The Matroska `Duration` element: 2-byte ID, 1-byte size (8), Float64. */
function readWebmDurationMs(bytes: Uint8Array): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let index = 0; index + 11 <= bytes.length; index += 1) {
    // Only the Segment Info region precedes the clusters, so the first match
    // is the file's Duration element.
    if (bytes[index] === 0x44 && bytes[index + 1] === 0x89 && bytes[index + 2] === 0x88) {
      return view.getFloat64(index + 3, false);
    }
  }
  throw new Error('the WebM file has no Duration element');
}

/** A sink that records positional writes and replays them to bytes. */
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

/** The byte offset of an ASCII marker (a FourCC/box name), or -1. */
function asciiIndex(bytes: Uint8Array, text: string): number {
  const needle = [...text].map((character) => character.charCodeAt(0));
  outer: for (let index = 0; index + needle.length <= bytes.length; index += 1) {
    for (let offset = 0; offset < needle.length; offset += 1) {
      if (bytes[index + offset] !== needle[offset]) continue outer;
    }
    return index;
  }
  return -1;
}

/** `finish()` for an in-memory writer: the bytes must not be null. */
async function finishBytes(writer: { finish(): Promise<Uint8Array | null> }): Promise<Uint8Array> {
  const bytes = await writer.finish();
  if (!bytes) throw new Error('the in-memory writer returned no bytes');
  return bytes;
}

/** One frame with the exact RGBA payload the writer requires. */
function frame(width: number, height: number, value: number): RenderedFrame {
  return {
    width,
    height,
    dataUrl: 'data:image/png;base64,AA==',
    rgba: new Uint8Array(width * height * 4).fill(value),
  };
}

// --- Minimal WebCodecs fakes ------------------------------------------------

interface FakeFrameInit {
  timestamp: number;
  duration: number;
  format: string;
  codedWidth: number;
  codedHeight: number;
}

class FakeVideoFrame {
  readonly timestamp: number;
  readonly duration: number;

  constructor(
    readonly data: Uint8Array,
    init: FakeFrameInit,
  ) {
    this.timestamp = init.timestamp;
    this.duration = init.duration;
  }

  close(): void {}
}

class FakeEncodedVideoChunk {
  readonly type: 'key' | 'delta';
  readonly timestamp: number;
  readonly duration: number;
  private readonly data: Uint8Array;

  constructor(init: {
    type: 'key' | 'delta';
    timestamp: number;
    duration: number;
    data: Uint8Array;
  }) {
    this.type = init.type;
    this.timestamp = init.timestamp;
    this.duration = init.duration;
    this.data = init.data;
  }

  get byteLength(): number {
    return this.data.length;
  }

  copyTo(destination: Uint8Array): void {
    destination.set(this.data);
  }
}

/** Emits one tiny chunk per `encode()` with the frame's own timestamp. */
class FakeVideoEncoder {
  encodeQueueSize = 0;
  private readonly output: (chunk: FakeEncodedVideoChunk, meta?: unknown) => void;

  constructor(init: {
    output: (chunk: FakeEncodedVideoChunk, meta?: unknown) => void;
    error: (error: Error) => void;
  }) {
    this.output = init.output;
  }

  configure(): void {}

  encode(frame: FakeVideoFrame): void {
    this.output(
      new FakeEncodedVideoChunk({
        type: 'key',
        timestamp: frame.timestamp,
        duration: frame.duration,
        data: Uint8Array.of(1, 2, 3),
      }),
      // mp4-muxer needs a decoder config to construct the avc1 sample entry
      // (its avcC); the bytes need not be a real H.264 record here.
      {
        decoderConfig: {
          codec: 'avc1.42001f',
          description: Uint8Array.of(1, 0x42, 0x00, 0x1f, 0xff),
        },
      },
    );
  }

  flush(): Promise<void> {
    return Promise.resolve();
  }

  close(): void {}
}

type FakeGlobals = {
  VideoEncoder?: unknown;
  VideoFrame?: unknown;
  EncodedVideoChunk?: unknown;
};

const globals = globalThis as FakeGlobals;
const savedGlobals: FakeGlobals = {};

function installFakeWebCodecs(): void {
  savedGlobals.VideoEncoder = globals.VideoEncoder;
  savedGlobals.VideoFrame = globals.VideoFrame;
  savedGlobals.EncodedVideoChunk = globals.EncodedVideoChunk;
  globals.VideoEncoder = FakeVideoEncoder;
  globals.VideoFrame = FakeVideoFrame;
  // webm-muxer checks `chunk instanceof EncodedVideoChunk` against the global.
  globals.EncodedVideoChunk = FakeEncodedVideoChunk;
}

function restoreFakeWebCodecs(): void {
  globals.VideoEncoder = savedGlobals.VideoEncoder;
  globals.VideoFrame = savedGlobals.VideoFrame;
  globals.EncodedVideoChunk = savedGlobals.EncodedVideoChunk;
}

afterEach(restoreFakeWebCodecs);

describe('clip duration', () => {
  it('is frames × 1000/fps, one frame past the last timestamp', () => {
    expect(animationClipDurationMs(4, 15)).toBeCloseTo(266.6667, 4);
    expect(animationClipDurationMs(1, 15)).toBeCloseTo(66.6667, 4);
    expect(animationClipDurationMs(30, 30)).toBe(1000);
    expect(animationClipDurationMs(72, 24)).toBe(3000);
    // The last frame's timestamp would be 4×66.67 − 66.67 = 200.
    expect(animationClipDurationMs(4, 15)).toBeGreaterThan(((4 - 1) * 1000) / 15);
  });

  it('clamps nonsense input and falls back to 15 fps', () => {
    expect(animationClipDurationMs(0, 15)).toBe(0);
    expect(animationClipDurationMs(-3, 15)).toBe(0);
    expect(animationClipDurationMs(Number.NaN, 15)).toBe(0);
    expect(animationClipDurationMs(15, 0)).toBe(1000);
    expect(animationClipDurationMs(15, Number.POSITIVE_INFINITY)).toBe(1000);
  });
});

describe('MP4 even-size rule', () => {
  it('accepts even dimensions only', () => {
    expect(animationMp4SizeError(160, 120)).toBeNull();
    expect(animationMp4SizeError(1920, 1080)).toBeNull();
    expect(animationMp4SizeError(161, 120)).toBe(
      'MP4 (H.264) output needs an even frame size, not 161×120',
    );
    expect(animationMp4SizeError(160, 121)).toBe(
      'MP4 (H.264) output needs an even frame size, not 160×121',
    );
  });

  it('throws the same sentence before WebCodecs is touched', () => {
    expect(() => createMp4Writer({ base: 'clip', width: 161, height: 120, frameRate: 15 })).toThrow(
      /MP4 \(H\.264\) output needs an even frame size, not 161×120/,
    );
  });

  it('does not constrain the WebM or PNG writers', async () => {
    installFakeWebCodecs();
    const writer = createWebMWriter({ base: 'clip', width: 161, height: 120, frameRate: 15 });
    await writer.add(0, frame(161, 120, 7));
    const bytes = await finishBytes(writer);
    expect(bytes.length).toBeGreaterThan(0);
  });
});

describe('WebM duration metadata', () => {
  it('stores the full clip length, not the last frame timestamp', async () => {
    installFakeWebCodecs();
    const width = 160;
    const height = 120;
    const frameRate = 15;
    const frames = 4;
    const writer = createWebMWriter({ base: 'clip', width, height, frameRate });
    for (let index = 0; index < frames; index += 1) {
      await writer.add(index, frame(width, height, index));
    }
    const bytes = await finishBytes(writer);

    const duration = readWebmDurationMs(bytes);
    expect(duration).toBeCloseTo((frames * 1000) / frameRate, 6);
    // The muxer's own value for these timestamps is 200 ms (frame 3's start).
    expect(duration).toBeGreaterThan(((frames - 1) * 1000) / frameRate + 1);
  });

  it('uses one frame of duration for a single-frame clip', async () => {
    installFakeWebCodecs();
    const writer = createWebMWriter({ base: 'clip', width: 160, height: 120, frameRate: 30 });
    await writer.add(0, frame(160, 120, 1));
    const duration = readWebmDurationMs(await finishBytes(writer));
    expect(duration).toBeCloseTo(1000 / 30, 6);
  });
});

describe('streamed video', () => {
  it('writes the same WebM bytes as the buffered muxer, duration patch included', async () => {
    installFakeWebCodecs();
    const width = 160;
    const height = 120;
    const frameRate = 15;
    const frames = 4;
    const sink = new RecordingSink();
    const streamed = createWebMWriter({ base: 'clip', width, height, frameRate, sink });
    const buffered = createWebMWriter({ base: 'clip', width, height, frameRate });
    for (let index = 0; index < frames; index += 1) {
      await streamed.add(index, frame(width, height, index));
      await buffered.add(index, frame(width, height, index));
    }
    // Clusters are flushed per frame, long before finish().
    expect(sink.writes.length).toBeGreaterThan(0);
    expect(sink.closeCount).toBe(0);

    const expected = await finishBytes(buffered);
    await expect(streamed.finish()).resolves.toBeNull();
    expect(sink.closeCount).toBe(1);
    expect(sink.abortCount).toBe(0);
    expect(sink.length).toBe(expected.length);

    const actual = sink.toBytes();
    expect([...actual]).toEqual([...expected]);
    // The same full-clip Duration: the patch is applied at the streamed offset.
    expect(readWebmDurationMs(actual)).toBeCloseTo((frames * 1000) / frameRate, 6);
  });

  it('streams MP4 samples before finish and appends the moov at the end', async () => {
    installFakeWebCodecs();
    const sink = new RecordingSink();
    const writer = createMp4Writer({ base: 'clip', width: 160, height: 120, frameRate: 15, sink });
    for (let index = 0; index < 3; index += 1) {
      await writer.add(index, frame(160, 120, index));
    }
    expect(sink.writes.length).toBeGreaterThan(0);

    await expect(writer.finish()).resolves.toBeNull();
    expect(sink.closeCount).toBe(1);
    expect(sink.abortCount).toBe(0);

    const bytes = sink.toBytes();
    // A valid ISO-BMFF file: `ftyp` sits after its 4-byte size.
    expect(asciiIndex(bytes.subarray(0, 12), 'ftyp')).toBe(4);
    const mdat = asciiIndex(bytes, 'mdat');
    const moov = asciiIndex(bytes, 'moov');
    expect(mdat).toBeGreaterThan(0);
    expect(moov).toBeGreaterThan(mdat);
    expect(bytes.length).toBe(sink.length);
  });

  it('keeps the buffered MP4 in Fast Start layout (moov before mdat)', async () => {
    installFakeWebCodecs();
    const writer = createMp4Writer({ base: 'clip', width: 160, height: 120, frameRate: 15 });
    for (let index = 0; index < 3; index += 1) await writer.add(index, frame(160, 120, index));
    const bytes = await finishBytes(writer);
    const mdat = asciiIndex(bytes, 'mdat');
    const moov = asciiIndex(bytes, 'moov');
    expect(moov).toBeGreaterThan(0);
    expect(mdat).toBeGreaterThan(moov);
  });

  it('aborts the sink when a streamed video is cancelled', async () => {
    installFakeWebCodecs();
    const sink = new RecordingSink();
    const writer = createWebMWriter({ base: 'clip', width: 160, height: 120, frameRate: 15, sink });
    await writer.add(0, frame(160, 120, 1));
    await writer.cancel();
    expect(sink.abortCount).toBe(1);
    expect(sink.closeCount).toBe(0);
  });
});
