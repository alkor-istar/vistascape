/**
 * Animation output writers (docs/architecture.md rule 12).
 *
 * The renderer writes `<base>NNNNN.<ext>` frames as they render (`-o`/`-t`,
 * AutoSaveOn). VistaScape keeps the same streaming shape — one frame in, one
 * append out — and offers three containers:
 *
 *  - **PNG sequence** — a ZIP whose entries are the renderer's numbered names
 *    (`<base>00000.png`, 0-based 5 digits). PNGs are already deflated, so the
 *    entries go in as stored bytes (`ZipPassThrough`): no re-encode, no second
 *    compression pass.
 *  - **WebM** — VP9 in Matroska (`webm-muxer` + a WebCodecs `VideoEncoder`).
 *    `webm-muxer` 5.1.4 derives the Segment Duration from the last chunk's
 *    timestamp only, so the finished file is patched to the full clip length
 *    (`animationClipDurationMs`, see `writeWebmDuration`).
 *  - **MP4** — H.264 (`mp4-muxer`, `fastStart: 'in-memory'`), where the
 *    browser's WebCodecs can encode it. H.264 4:2:0 needs an even frame size,
 *    so an odd size is refused before the encoder sees it
 *    (`animationMp4SizeError`).
 *
 * No audio (rule 12). Nothing here touches React, the scene
 * document or the file pickers: the export orchestration
 * (`render/animationExport.ts`) streams frames in and hands the finished bytes
 * to the screen, which chooses `saveFile`/`download`.
 *
 * Output: a writer either accumulates its container in memory (`finish()`
 * returns the bytes) or streams into an `AnimationSink` opened by the screen
 * before the run (`finish()` returns null). Every container goes through the
 * same code in both modes:
 *
 *  - the ZIP is written as `fflate` emits it (local header + entry as each
 *    frame is added, the central directory at `end()`);
 *  - WebM uses `webm-muxer`'s `StreamTarget` with `streaming: false`, so the
 *    finalize pass can still seek back to patch the duration/SeekHead; the
 *    duration element is located in the captured header and rewritten at its
 *    absolute offset once the muxer's writes have landed;
 *  - MP4 uses `mp4-muxer`'s `StreamTarget` with `fastStart: false`: samples are
 *    written as they are encoded and the `moov` is appended at the end (a valid
 *    file, but not fast-start layout — the buffered path keeps `'in-memory'`
 *    fast start). A streamed MP4 therefore differs from a buffered one in box
 *    order; its media bytes do not.
 *
 * Without a sink the memory path is unchanged (and is what jsdom/unit tests
 * and browsers without File System Access use).
 */
import { Zip, ZipPassThrough } from 'fflate';
import {
  ArrayBufferTarget as Mp4ArrayBufferTarget,
  Muxer as Mp4Muxer,
  StreamTarget as Mp4StreamTarget,
} from 'mp4-muxer';
import {
  ArrayBufferTarget as WebMArrayBufferTarget,
  Muxer as WebMMuxer,
  StreamTarget as WebMStreamTarget,
} from 'webm-muxer';

import type { AnimationSink } from '@/io/animationSink';
import { MemoryAnimationSink } from '@/io/animationSink';
import type { RenderedFrame } from '@/render/final';

/** The output containers the Animation screen offers. */
export type AnimationFormat = 'png-zip' | 'webm' | 'mp4';

/** File extension per container, without the dot. */
export const ANIMATION_EXTENSION: Readonly<Record<AnimationFormat, string>> = {
  'png-zip': 'zip',
  webm: 'webm',
  mp4: 'mp4',
};

/** MIME type per container (the save pickers and the `<video>` element). */
export const ANIMATION_MIME: Readonly<Record<AnimationFormat, string>> = {
  'png-zip': 'application/zip',
  webm: 'video/webm',
  mp4: 'video/mp4',
};

/** Human-readable name per container (progress and error messages). */
export const ANIMATION_FORMAT_LABEL: Readonly<Record<AnimationFormat, string>> = {
  'png-zip': 'PNG sequence',
  webm: 'WebM (VP9)',
  mp4: 'MP4 (H.264)',
};

/** Key-frame interval for the video writers (the renderer's I-frame cadence). */
const ANIMATION_KEY_FRAME_INTERVAL = 30;

/** Encoder queue depth above which `add` waits for the encoder to catch up. */
const MAX_ENCODE_QUEUE = 8;

/** The default base name when the caller's is empty or unusable. */
const DEFAULT_ANIMATION_BASE = 'animation';

/**
 * `base` as a safe file stem: letters, digits, `-` and `_` only, never empty.
 * Runs of other characters collapse to one `_`, and leading/trailing
 * underscores are dropped, so `My Scene/01` becomes `My_Scene_01`.
 */
export function sanitiseAnimationBase(base: string | undefined): string {
  const cleaned = (base ?? '')
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned.length > 0 ? cleaned : DEFAULT_ANIMATION_BASE;
}

/** The renderer's 0-based frame name: `<base>NNNNN.ext` (rule 12). */
export function animationFrameName(base: string, index: number, extension: string): string {
  const stem = sanitiseAnimationBase(base);
  const count = Math.max(0, Math.trunc(index));
  return `${stem}${String(count).padStart(5, '0')}.${extension}`;
}

/** One output container being filled as frames arrive. */
export interface AnimationFrameWriter {
  /** Append the frame rendered at `index` (0-based output position). */
  add(index: number, frame: RenderedFrame): void | Promise<void>;
  /**
   * Flush the encoder/muxer. Returns the finished file for an in-memory
   * writer, or null when the bytes were streamed to the sink (which `finish`
   * closes on success).
   */
  finish(): Promise<Uint8Array | null>;
  /**
   * Abandon the run and release encoder resources (not called after `finish`).
   * A streaming writer also aborts its sink, leaving no partial file.
   */
  cancel(): void | Promise<void>;
}

/** Everything a writer needs, independent of the frame source. */
export interface AnimationWriterConfig {
  format: AnimationFormat;
  /** File stem (unsanitised is fine; writers sanitise). */
  base: string;
  width: number;
  height: number;
  frameRate: number;
  /** Stream the container here instead of returning it from `finish()`. */
  sink?: AnimationSink;
}

/** The export size a probe asks about. */
export interface AnimationProbeSize {
  width: number;
  height: number;
  frameRate: number;
}

/**
 * The probe the UI lists formats with before a size is chosen: 1280x720@30 is
 * the level-3.1 boundary. A run probes its actual size instead.
 */
export const DEFAULT_PROBE_SIZE: AnimationProbeSize = { width: 1280, height: 720, frameRate: 30 };

/** What the browser can encode, probed once by the screen/export. */
export interface AnimationFormatSupport {
  webm: boolean;
  mp4: boolean;
}

/** The `VideoEncoder` constructor, or null when WebCodecs is absent (jsdom). */
function videoEncoderClass(): typeof VideoEncoder | null {
  const candidate = (globalThis as { VideoEncoder?: typeof VideoEncoder }).VideoEncoder;
  return typeof candidate === 'function' ? candidate : null;
}

// --- PNG sequence -----------------------------------------------------------

/**
 * The base64 payload of a `data:image/png;base64,…` URL. This is a decode of
 * the renderer's PNG, never a re-encode: the bytes are exactly what
 * `canvas.toDataURL('image/png')` produced in `render/final.ts`.
 */
function pngBytesFromDataUrl(dataUrl: string): Uint8Array {
  const comma = dataUrl.indexOf(',');
  if (comma < 0 || !dataUrl.slice(0, comma).includes('base64')) {
    throw new Error('the frame is not a base64 data URL');
  }
  const binary = atob(dataUrl.slice(comma + 1));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export interface PngZipWriterOptions {
  /** File stem: entries are `<base>NNNNN.png`. */
  base: string;
  /** Stream the archive here instead of returning it from `finish()`. */
  sink?: AnimationSink;
}

/**
 * A streaming ZIP of numbered PNG frames. `fflate` emits the archive in
 * chunks as entries are added (local headers first, the central directory when
 * `end()` runs), so one frame's PNG is decoded at a time. With a sink the
 * chunks go straight to it; without one they accumulate in memory and
 * `finish()` returns the archive.
 */
export function createPngZipWriter(options: PngZipWriterOptions): AnimationFrameWriter {
  const base = sanitiseAnimationBase(options.base);
  const memory = options.sink ? null : new MemoryAnimationSink();
  const sink = options.sink ?? memory!;
  let position = 0;
  let writes: Promise<void> = Promise.resolve();
  let sinkError: Error | null = null;
  let zipError: Error | null = null;
  let ended = false;

  const zip = new Zip((error, chunk) => {
    if (error) {
      zipError ??= error instanceof Error ? error : new Error(String(error));
      return;
    }
    if (chunk.length === 0) return;
    // `Zip`'s callback is synchronous, so queue the (possibly asynchronous)
    // sink write and keep the archive's bytes alive until it has landed.
    const at = position;
    position += chunk.length;
    writes = writes
      .then(() => sink.write(at, chunk))
      .catch((failure: unknown) => {
        sinkError ??= failure instanceof Error ? failure : new Error(String(failure));
      });
  });

  const throwIfFailed = (): void => {
    if (zipError) throw zipError;
    if (sinkError) throw sinkError;
  };

  return {
    add(index, frame) {
      if (ended) throw new Error('the PNG sequence is already finished');
      throwIfFailed();
      const entry = new ZipPassThrough(animationFrameName(base, index, 'png'));
      zip.add(entry);
      entry.push(pngBytesFromDataUrl(frame.dataUrl), true);
      throwIfFailed();
    },
    async finish() {
      if (!ended) {
        ended = true;
        zip.end();
      }
      await writes;
      throwIfFailed();
      if (memory) return memory.toBytes();
      await sink.close();
      return null;
    },
    cancel() {
      ended = true;
      return sink.abort();
    },
  };
}

// --- Video ------------------------------------------------------------------

/**
 * Bits per second for a frame size: ~0.12 bit per pixel per second, floored at
 * 1.5 Mbit/s (so tiny previews are not mush) and capped at 40 Mbit/s.
 */
export function animationVideoBitrate(width: number, height: number, frameRate: number): number {
  const scaled = width * height * frameRate * 0.12;
  return Math.round(Math.min(40_000_000, Math.max(1_500_000, scaled)));
}

/**
 * The clip's length in milliseconds: `frames` frames at `frameRate`, the same
 * timeline the writer's per-frame timestamps use (`index * 1_000_000 / fps`).
 * The last frame starts at `(frames - 1) × 1000/fps`; the clip ends one frame
 * later, `frames × 1000/fps`.
 */
export function animationClipDurationMs(frames: number, frameRate: number): number {
  const count = Number.isFinite(frames) ? Math.max(0, Math.trunc(frames)) : 0;
  const rate = Number.isFinite(frameRate) && frameRate > 0 ? frameRate : 15;
  return (count * 1000) / rate;
}

/**
 * Why an MP4 (H.264) cannot use `width`×`height`, or null when it can. H.264
 * 4:2:0 subsamples chroma by two in both directions, so both dimensions must
 * be even. The writer throws this message before configuring the encoder and
 * the Animation screen shows it before a run starts.
 */
export function animationMp4SizeError(width: number, height: number): string | null {
  const w = Number.isFinite(width) ? Math.trunc(width) : 0;
  const h = Number.isFinite(height) ? Math.trunc(height) : 0;
  if (w % 2 === 0 && h % 2 === 0) return null;
  return `MP4 (H.264) output needs an even frame size, not ${w}×${h}`;
}

/**
 * H.264 levels in the codec string's decimal form, with their limits
 * (macroblock count per frame, macroblocks per second). A frame needs a level
 * that covers both; the export floors at 3.1 (`avc1.42001f`), the level the
 * plan names, and only grows for frames above 1280×720@30.
 */
const H264_LEVELS: readonly { level: number; maxFrameMb: number; maxRateMb: number }[] = [
  { level: 10, maxFrameMb: 99, maxRateMb: 1485 },
  { level: 20, maxFrameMb: 396, maxRateMb: 5940 },
  { level: 21, maxFrameMb: 792, maxRateMb: 11880 },
  { level: 30, maxFrameMb: 1620, maxRateMb: 40500 },
  { level: 31, maxFrameMb: 3600, maxRateMb: 108000 },
  { level: 40, maxFrameMb: 8192, maxRateMb: 245760 },
  { level: 41, maxFrameMb: 8192, maxRateMb: 245760 },
  { level: 42, maxFrameMb: 8704, maxRateMb: 522240 },
  { level: 50, maxFrameMb: 22080, maxRateMb: 589824 },
  { level: 51, maxFrameMb: 36864, maxRateMb: 983040 },
  { level: 52, maxFrameMb: 36864, maxRateMb: 2073600 },
  { level: 60, maxFrameMb: 139264, maxRateMb: 4177920 },
  { level: 61, maxFrameMb: 139264, maxRateMb: 8355840 },
  { level: 62, maxFrameMb: 139264, maxRateMb: 16711680 },
];

/**
 * The H.264 codec string for a frame size: baseline profile (0x42), no
 * constraint flags, level 3.1 or the smallest level that covers the size.
 */
export function avcCodecString(width: number, height: number, frameRate: number): string {
  const frameMb = Math.ceil(width / 16) * Math.ceil(height / 16);
  const rateMb = frameMb * Math.max(1, Math.trunc(frameRate));
  const required =
    H264_LEVELS.find((entry) => entry.maxFrameMb >= frameMb && entry.maxRateMb >= rateMb) ??
    H264_LEVELS[H264_LEVELS.length - 1]!;
  const level = Math.max(31, required.level);
  return `avc1.4200${level.toString(16).padStart(2, '0')}`;
}

/** The encoder configuration both the writer and the support probe use. */
export function animationCodecConfig(
  format: 'webm' | 'mp4',
  width: number,
  height: number,
  frameRate: number,
): VideoEncoderConfig {
  const bitrate = animationVideoBitrate(width, height, frameRate);
  if (format === 'webm') {
    return { codec: 'vp09.00.10.08', width, height, bitrate, framerate: frameRate };
  }
  return {
    codec: avcCodecString(width, height, frameRate),
    width,
    height,
    bitrate,
    framerate: frameRate,
    // Phones encode H.264 in hardware; VP9 is often software-only and slow.
    // A preference, not a requirement: the encoder still falls back.
    hardwareAcceleration: 'prefer-hardware',
    // mp4-muxer wants length-prefixed AVC samples (avcC), not Annex B.
    avc: { format: 'avc' },
  };
}

/** The structural slice of both muxers the writer calls. */
interface VideoChunkSink {
  addVideoChunk(chunk: EncodedVideoChunk, meta?: EncodedVideoChunkMetadata): void;
  finalize(): void;
}

interface VideoTargetLike {
  buffer: ArrayBuffer;
}

export interface VideoWriterOptions {
  /** File stem (the finished file name is chosen by the export). */
  base: string;
  width: number;
  height: number;
  frameRate: number;
  /** Stream the container here instead of returning it from `finish()`. */
  sink?: AnimationSink;
}

/** How much of the file's start is kept to locate the WebM Duration field. */
const WEBM_HEADER_CAPTURE_BYTES = 64 * 1024;

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

// --- WebM duration ----------------------------------------------------------

/** Matroska/EBML element IDs the duration patch walks (IDs keep their markers). */
const EBML_ID_SEGMENT = 0x18538067;
const EBML_ID_INFO = 0x1549a966;
const EBML_ID_DURATION = 0x4489;

/** One parsed EBML element: its ID and where its payload starts/ends. */
interface EbmlElement {
  id: number;
  dataOffset: number;
  /** Payload length; an unknown-size element (streaming) runs to `end`. */
  size: number;
}

/** EBML IDs are 1–4 bytes; the first byte's leading zero count gives the length. */
function ebmlIdLength(first: number): number {
  if ((first & 0x80) !== 0) return 1;
  if ((first & 0x40) !== 0) return 2;
  if ((first & 0x20) !== 0) return 3;
  if ((first & 0x10) !== 0) return 4;
  return 0;
}

/**
 * An EBML variable-length size (1–8 bytes, marker bit stripped). `null` when
 * the bytes do not hold one.
 */
function readEbmlSize(bytes: Uint8Array, offset: number): { value: number; length: number } | null {
  if (offset >= bytes.length) return null;
  const first = bytes[offset]!;
  let length = 1;
  let mask = 0x80;
  while (length <= 8 && (first & mask) === 0) {
    mask >>= 1;
    length += 1;
  }
  if (length > 8 || offset + length > bytes.length) return null;
  let value = first & (mask - 1);
  for (let index = 1; index < length; index += 1) value = value * 256 + bytes[offset + index]!;
  // All value bits set is the "unknown size" marker (streaming segments).
  return { value, length };
}

/** Parse the element that starts at `offset`; `null` for malformed bytes. */
function readEbmlElement(bytes: Uint8Array, offset: number, end: number): EbmlElement | null {
  if (offset >= end) return null;
  const idLength = ebmlIdLength(bytes[offset]!);
  if (idLength === 0 || offset + idLength >= end) return null;
  let id = 0;
  for (let index = 0; index < idLength; index += 1) {
    id = id * 256 + bytes[offset + index]!;
  }
  const size = readEbmlSize(bytes, offset + idLength);
  if (!size) return null;
  const dataOffset = offset + idLength + size.length;
  if (dataOffset > end) return null;
  const unknown = size.value === 2 ** (7 * size.length) - 1;
  return { id, dataOffset, size: unknown ? end - dataOffset : size.value };
}

/** The first direct child with `id` in `[start, end)`, or null. */
function findEbmlChild(
  bytes: Uint8Array,
  start: number,
  end: number,
  id: number,
): EbmlElement | null {
  let offset = start;
  const limit = Math.min(end, bytes.length);
  while (offset < limit) {
    const element = readEbmlElement(bytes, offset, limit);
    if (!element) return null;
    if (element.id === id) return element;
    const next = element.dataOffset + element.size;
    if (next <= offset) return null;
    offset = next;
  }
  return null;
}

/**
 * Rewrite the finished WebM's Segment ▸ Info ▸ Duration to `durationMs`.
 *
 * `webm-muxer` 5.1.4 has no duration option (`MuxerOptions` declares none) and
 * its `finalize` writes the value derived in `writeBlock`:
 * `duration = max(duration, msTimestamp)`. That is the *start* of the last
 * frame, one frame short of the clip. The writer therefore sets the field in
 * the finalized buffer; the Duration element is always present for a
 * non-streaming muxer and is a Float64 (8-byte payload). Returns false when
 * the element cannot be found — the file is left playable, just with the
 * muxer's own value.
 */
export function writeWebmDuration(bytes: Uint8Array, durationMs: number): boolean {
  const offset = findWebmDurationOffset(bytes);
  if (offset < 0) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  view.setFloat64(offset, durationMs, false);
  return true;
}

/**
 * The absolute byte offset of Segment ▸ Info ▸ Duration, or -1. `bytes` may be
 * either the whole file or only its leading header (the streaming writer keeps
 * that prefix because the element is written before the first cluster); the
 * value is an absolute file offset either way.
 */
export function findWebmDurationOffset(bytes: Uint8Array): number {
  const segment = findEbmlChild(bytes, 0, bytes.length, EBML_ID_SEGMENT);
  if (!segment) return -1;
  const segmentEnd = segment.dataOffset + segment.size;
  const info = findEbmlChild(bytes, segment.dataOffset, segmentEnd, EBML_ID_INFO);
  if (!info) return -1;
  const infoEnd = info.dataOffset + info.size;
  const duration = findEbmlChild(bytes, info.dataOffset, infoEnd, EBML_ID_DURATION);
  if (!duration || duration.size !== 8) return -1;
  return duration.dataOffset;
}

/**
 * A WebCodecs `VideoEncoder` feeding one of the two muxers. Frames are built
 * from the render's raw RGBA (added to `RenderedFrame` for exactly this), so
 * nothing has to decode the PNG again.
 */
function createVideoWriter(
  format: 'webm' | 'mp4',
  options: VideoWriterOptions,
): AnimationFrameWriter {
  const width = Math.trunc(options.width);
  const height = Math.trunc(options.height);
  const frameRate = options.frameRate > 0 ? options.frameRate : 15;
  if (width <= 0 || height <= 0) throw new Error('the video frame size must be positive');
  if (format === 'mp4') {
    // H.264 4:2:0 needs even dimensions; failing here names the problem
    // instead of letting the encoder reject the configuration.
    const sizeError = animationMp4SizeError(width, height);
    if (sizeError) throw new Error(sizeError);
  }
  const Encoder = videoEncoderClass();
  if (!Encoder) {
    throw new Error(
      `${ANIMATION_FORMAT_LABEL[format]} output needs WebCodecs (VideoEncoder) in this browser`,
    );
  }

  const config = animationCodecConfig(format, width, height, frameRate);
  const output = options.sink ?? null;

  // The sink writes are queued in call order: a muxer seeks back (cluster
  // sizes, the segment size, the SeekHead, the MP4 `mdat`), so the sink must
  // receive positions rather than appends, and awaiting the queue in `add`
  // bounds how many written chunks are outstanding.
  let writes: Promise<void> = Promise.resolve();
  let sinkError: Error | null = null;
  /** The leading bytes, kept to locate the WebM Duration element after finalize. */
  const header = output ? new Uint8Array(WEBM_HEADER_CAPTURE_BYTES) : null;
  let headerLength = 0;

  const enqueueWrite = (data: Uint8Array, position: number): void => {
    if (!output || !header) return;
    if (position < header.length) {
      const count = Math.min(data.length, header.length - position);
      header.set(data.subarray(0, count), position);
      headerLength = Math.max(headerLength, position + count);
    }
    writes = writes
      .then(() => output.write(position, data))
      .catch((failure: unknown) => {
        sinkError ??= toError(failure);
      });
  };

  // Each branch constructs its own target type; the muxers are structurally
  // identical for the calls this module makes.
  let muxer: VideoChunkSink;
  let memoryTarget: VideoTargetLike | null = null;
  if (format === 'webm') {
    // `streaming: false` keeps the finalize pass that writes the Duration and
    // the SeekHead; a seekable sink receives those back-patched writes.
    const video = { codec: 'V_VP9' as const, width, height, frameRate };
    if (output) {
      muxer = new WebMMuxer({
        target: new WebMStreamTarget({ onData: enqueueWrite }),
        video,
      });
    } else {
      const webmTarget = new WebMArrayBufferTarget();
      muxer = new WebMMuxer({ target: webmTarget, video });
      memoryTarget = webmTarget;
    }
  } else {
    const video = { codec: 'avc' as const, width, height, frameRate };
    if (output) {
      // `fastStart: false` writes each sample into the `mdat` as it is encoded
      // and appends the `moov` at the end; the in-memory Fast Start layout has
      // to keep every sample until finalize, which is what this path avoids.
      muxer = new Mp4Muxer({
        target: new Mp4StreamTarget({ onData: enqueueWrite }),
        video,
        fastStart: false,
      });
    } else {
      const mp4Target = new Mp4ArrayBufferTarget();
      muxer = new Mp4Muxer({ target: mp4Target, video, fastStart: 'in-memory' });
      memoryTarget = mp4Target;
    }
  }

  let encoderError: Error | null = null;
  let closed = false;
  /** Frames handed to the encoder; the WebM Duration patch needs the count. */
  let framesWritten = 0;

  const encoder = new Encoder({
    output: (chunk, meta) => {
      try {
        // mp4-muxer needs the metadata's `decoderConfig` (the avcC box) on the
        // first chunk; webm-muxer takes it and ignores it where unused.
        muxer.addVideoChunk(chunk, meta);
      } catch (error) {
        encoderError ??= toError(error);
      }
    },
    error: (error) => {
      encoderError ??= toError(error);
    },
  });
  encoder.configure(config);

  const close = (): void => {
    if (closed) return;
    closed = true;
    try {
      encoder.close();
    } catch {
      // Already closed (an encoder error closes it).
    }
  };

  return {
    async add(index, frame) {
      if (closed) throw new Error('the video writer is already finished');
      if (encoderError) throw encoderError;
      const pixels = frame.rgba;
      if (!pixels) throw new Error('the frame has no raw RGBA pixels for the video encoder');
      const needed = width * height * 4;
      if (pixels.length < needed) {
        throw new Error(
          `the frame has ${pixels.length} RGBA bytes but ${width}×${height} needs ${needed}`,
        );
      }
      const duration = Math.round(1_000_000 / frameRate);
      const videoFrame = new VideoFrame(pixels.subarray(0, needed), {
        format: 'RGBA',
        codedWidth: width,
        codedHeight: height,
        timestamp: Math.round((index * 1_000_000) / frameRate),
        duration,
      });
      try {
        encoder.encode(videoFrame, { keyFrame: index % ANIMATION_KEY_FRAME_INTERVAL === 0 });
      } finally {
        videoFrame.close();
      }
      // The encoder runs off-thread; if the renderer is faster than it, wait
      // rather than growing the queue without bound.
      if (encoder.encodeQueueSize > MAX_ENCODE_QUEUE) await encoder.flush();
      await writes;
      if (encoderError) throw encoderError;
      if (sinkError) throw sinkError;
      framesWritten += 1;
    },
    async finish() {
      if (closed) throw new Error('the video writer is already finished');
      if (encoderError) throw encoderError;
      await encoder.flush();
      close();
      if (encoderError) throw encoderError;
      muxer.finalize();
      await writes;
      if (sinkError) throw sinkError;

      if (output) {
        // The muxer's Duration is the last frame's start; the header was
        // captured before the clusters, so rewrite the field at its absolute
        // offset after all its own back-patches have landed.
        if (format === 'webm' && framesWritten > 0 && header && headerLength > 0) {
          const offset = findWebmDurationOffset(header.subarray(0, headerLength));
          if (offset >= 0) {
            const patch = new Uint8Array(8);
            new DataView(patch.buffer).setFloat64(
              0,
              animationClipDurationMs(framesWritten, frameRate),
              false,
            );
            await output.write(offset, patch);
          }
        }
        await output.close();
        return null;
      }

      const bytes = new Uint8Array(memoryTarget!.buffer);
      if (format === 'webm' && framesWritten > 0) {
        // The muxer's field is the last frame's start; set the full clip.
        writeWebmDuration(bytes, animationClipDurationMs(framesWritten, frameRate));
      }
      return bytes;
    },
    async cancel() {
      close();
      if (output) await output.abort();
    },
  };
}

/** WebM (VP9) writer. */
export function createWebMWriter(options: VideoWriterOptions): AnimationFrameWriter {
  return createVideoWriter('webm', options);
}

/** MP4 (H.264 baseline; Fast Start when buffered, moov-at-end when streamed). */
export function createMp4Writer(options: VideoWriterOptions): AnimationFrameWriter {
  return createVideoWriter('mp4', options);
}

/** Pick the writer for a format; throws for a video format without WebCodecs. */
export function createAnimationWriter(config: AnimationWriterConfig): AnimationFrameWriter {
  if (config.format === 'png-zip') {
    return createPngZipWriter({ base: config.base, sink: config.sink });
  }
  if (config.format === 'webm') return createWebMWriter(config);
  return createMp4Writer(config);
}

/**
 * What this browser can encode, via `VideoEncoder.isConfigSupported`. Missing
 * WebCodecs (jsdom, older Safari) answers `false` for both instead of throwing.
 */
export async function animationFormatSupport(
  size?: AnimationProbeSize,
): Promise<AnimationFormatSupport> {
  const Encoder = videoEncoderClass();
  if (!Encoder) return { webm: false, mp4: false };
  const { width, height, frameRate } = size ?? DEFAULT_PROBE_SIZE;

  const probe = async (format: 'webm' | 'mp4'): Promise<boolean> => {
    try {
      const support = await Encoder.isConfigSupported(
        animationCodecConfig(format, width, height, frameRate),
      );
      return support.supported === true;
    } catch {
      return false;
    }
  };
  const [webm, mp4] = await Promise.all([probe('webm'), probe('mp4')]);
  return { webm, mp4 };
}

/**
 * The format a fresh Animation screen starts on: MP4 on a phone or tablet
 * (hardware H.264) when it is supported, otherwise the PNG sequence.
 */
export function defaultAnimationFormat(
  support: AnimationFormatSupport | null,
  coarsePointer: boolean,
): AnimationFormat {
  return coarsePointer && support?.mp4 ? 'mp4' : 'png-zip';
}
