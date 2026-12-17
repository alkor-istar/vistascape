/**
 * HDR image writers (R3c): 16-bit PNG and OpenEXR.
 *
 * Both are pure functions over typed arrays, written in TypeScript with no
 * dependency beyond `fflate`'s zlib (already used for the scene container), so
 * they are unit-tested without a browser.
 *
 * - **PNG16**: colour type 2 (RGB), 16 bits per channel, big-endian samples,
 *   `Sub` filtered, with `sRGB` (perceptual) and `gAMA` chunks. The pixels are
 *   the display-referred image (`render/displayFrame.ts`): EV, bloom, tone
 *   curve and the sRGB OETF.
 * - **EXR**: a single-part scanline file, `NO_COMPRESSION`, `HALF` channels
 *   `A`, `B`, `G`, `R`, increasing-Y line order. The pixels are the float
 *   frame's scene-linear radiance as rendered (before EV, bloom and the tone
 *   curve), top-down. The exposure the render used is stored as the custom
 *   attributes `vistascapeExposure` (float, a linear scale) and
 *   `vistascapeToneCurve` (int), so a compositor can reproduce the display.
 *   Alpha is 1 everywhere: the frame's alpha is an internal coverage mask for
 *   the 8-bit reduce, not scene opacity.
 */
import { zlibSync } from 'fflate';

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

let crcTable: Uint32Array | null = null;

/** The CRC-32 (PNG, ISO 3309) of `bytes`. */
export function crc32(bytes: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) c = crcTable[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** The Adler-32 checksum (zlib's trailer) of `bytes`. */
export function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  const NMAX = 5552;
  for (let offset = 0; offset < bytes.length; offset += NMAX) {
    const end = Math.min(bytes.length, offset + NMAX);
    for (let i = offset; i < end; i += 1) {
      a += bytes[i]!;
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/** A source of display rows: fill `out` (3 · width values, 0..65535) with row `y`, top-down. */
export type Rgb16RowSource = (y: number, out: Uint16Array) => void;

export interface EncodePng16Options {
  width: number;
  height: number;
  rows: Rgb16RowSource;
  /** Called with `rows done / height` now and then. */
  onProgress?: (fraction: number) => void;
}

const YIELD_EVERY_MS = 50;

/** Let the event loop (and the UI) run. */
function nextTask(): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, 0));
}

/**
 * Encode a 16-bit RGB PNG from a row source. Rows are `Sub`-filtered as they
 * arrive into one buffer, and the loop yields to the event loop about every
 * 50 ms, so a large export does not freeze the page.
 */
export async function encodePng16(options: EncodePng16Options): Promise<Uint8Array> {
  const { width, height } = options;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new Error('PNG16: the image size is not a positive integer');
  }
  const rowBytes = width * 6;
  const raw = new Uint8Array((rowBytes + 1) * height);
  const samples = new Uint16Array(width * 3);
  const row = new Uint8Array(rowBytes);
  let last = performance.now();
  for (let y = 0; y < height; y += 1) {
    options.rows(y, samples);
    for (let i = 0; i < samples.length; i += 1) {
      row[i * 2] = samples[i]! >>> 8;
      row[i * 2 + 1] = samples[i]! & 0xff;
    }
    const base = y * (rowBytes + 1);
    raw[base] = 1; // Sub: each byte minus the byte one pixel (6 bytes) to its left
    for (let i = 0; i < rowBytes; i += 1) {
      raw[base + 1 + i] = (row[i]! - (i >= 6 ? row[i - 6]! : 0)) & 0xff;
    }
    const now = performance.now();
    if (now - last > YIELD_EVERY_MS) {
      last = now;
      options.onProgress?.(y / height);
      await nextTask();
    }
  }
  options.onProgress?.(1);
  const idat = zlibSync(raw, { level: 6 });

  const header = new Uint8Array(13);
  const headerView = new DataView(header.buffer);
  headerView.setUint32(0, width);
  headerView.setUint32(4, height);
  header[8] = 16; // bit depth
  header[9] = 2; // colour type: truecolour
  const gamma = new Uint8Array(4);
  new DataView(gamma.buffer).setUint32(0, 45455); // 1 / 2.2, the sRGB-compatible gAMA
  const parts = [
    new Uint8Array(PNG_SIGNATURE),
    chunk('IHDR', header),
    chunk('sRGB', new Uint8Array([0])),
    chunk('gAMA', gamma),
    chunk('IDAT', idat),
    chunk('IEND', new Uint8Array(0)),
  ];
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

const EXR_MAGIC = [0x76, 0x2f, 0x31, 0x01];

/** The half bits made safe for a file: NaN → 0, ±Inf → ±65504. */
export function exrSafeHalf(bits: number): number {
  if ((bits & 0x7c00) !== 0x7c00) return bits;
  return (bits & 0x3ff) !== 0 ? 0 : (bits & 0x8000) | 0x7bff;
}

class ByteWriter {
  readonly bytes: number[] = [];

  string(text: string): void {
    for (let i = 0; i < text.length; i += 1) this.bytes.push(text.charCodeAt(i));
    this.bytes.push(0);
  }

  u32(value: number): void {
    this.bytes.push(
      value & 0xff,
      (value >>> 8) & 0xff,
      (value >>> 16) & 0xff,
      (value >>> 24) & 0xff,
    );
  }

  f32(value: number): void {
    const view = new DataView(new ArrayBuffer(4));
    view.setFloat32(0, value, true);
    for (let i = 0; i < 4; i += 1) this.bytes.push(view.getUint8(i));
  }

  attribute(name: string, type: string, payload: (writer: ByteWriter) => void): void {
    const body = new ByteWriter();
    payload(body);
    this.string(name);
    this.string(type);
    this.u32(body.bytes.length);
    this.bytes.push(...body.bytes);
  }
}

export interface ExrHalfOptions {
  width: number;
  height: number;
  /** `width · height · 4` half bits, top-down, linear RGBA (A is ignored). */
  rgba: Uint16Array;
  /** The exposure scale (2^EV) the render displayed this frame with. */
  exposure?: number;
  /** The tone curve id the render displayed this frame with. */
  curve?: number;
}

/** Half bits of 1.0. */
const HALF_ONE = 0x3c00;

/** Encode a scene-linear half RGBA frame as an uncompressed scanline OpenEXR file. */
export function encodeExrHalf(options: ExrHalfOptions): Uint8Array {
  const { width, height, rgba } = options;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new Error('EXR: the image size is not a positive integer');
  }
  if (rgba.length !== width * height * 4) {
    throw new Error('EXR: the frame is not width × height × 4 halves');
  }
  const head = new ByteWriter();
  head.bytes.push(...EXR_MAGIC);
  head.u32(2); // version 2, no flags (single part, scanline)
  head.attribute('channels', 'chlist', (w) => {
    for (const name of ['A', 'B', 'G', 'R']) {
      w.string(name);
      w.u32(1); // pixel type HALF
      w.u32(0); // pLinear 0, reserved[3]
      w.u32(1); // xSampling
      w.u32(1); // ySampling
    }
    w.bytes.push(0);
  });
  head.attribute('compression', 'compression', (w) => w.bytes.push(0));
  const box = (w: ByteWriter) => {
    w.u32(0);
    w.u32(0);
    w.u32(width - 1);
    w.u32(height - 1);
  };
  head.attribute('dataWindow', 'box2i', box);
  head.attribute('displayWindow', 'box2i', box);
  head.attribute('lineOrder', 'lineOrder', (w) => w.bytes.push(0)); // INCREASING_Y
  head.attribute('pixelAspectRatio', 'float', (w) => w.f32(1));
  head.attribute('screenWindowCenter', 'v2f', (w) => {
    w.f32(0);
    w.f32(0);
  });
  head.attribute('screenWindowWidth', 'float', (w) => w.f32(1));
  head.attribute('vistascapeExposure', 'float', (w) => w.f32(options.exposure ?? 1));
  head.attribute('vistascapeToneCurve', 'int', (w) => w.u32(options.curve ?? 0));
  head.bytes.push(0); // end of header

  const lineBytes = width * 2 * 4;
  const blockBytes = 8 + lineBytes;
  const tableOffset = head.bytes.length;
  const dataOffset = tableOffset + height * 8;
  const out = new Uint8Array(dataOffset + height * blockBytes);
  out.set(head.bytes, 0);
  const view = new DataView(out.buffer);
  for (let y = 0; y < height; y += 1) {
    const block = dataOffset + y * blockBytes;
    // Offsets are uint64: the low word, then the high word.
    view.setUint32(tableOffset + y * 8, block % 0x100000000, true);
    view.setUint32(tableOffset + y * 8 + 4, Math.floor(block / 0x100000000), true);
    view.setInt32(block, y, true);
    view.setUint32(block + 4, lineBytes, true);
    const line = block + 8;
    const source = y * width * 4;
    // Channel planes within the line, in file order: A, B, G, R.
    for (let x = 0; x < width; x += 1) {
      const s = source + x * 4;
      view.setUint16(line + x * 2, HALF_ONE, true);
      view.setUint16(line + (width + x) * 2, exrSafeHalf(rgba[s + 2]!), true);
      view.setUint16(line + (2 * width + x) * 2, exrSafeHalf(rgba[s + 1]!), true);
      view.setUint16(line + (3 * width + x) * 2, exrSafeHalf(rgba[s]!), true);
    }
  }
  return out;
}
