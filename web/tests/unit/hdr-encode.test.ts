import { unzlibSync } from 'fflate';
import { describe, expect, it } from 'vitest';

import { adler32, crc32, encodeExrHalf, encodePng16, exrSafeHalf } from '@/io/hdrEncode';
import { displayRow16 } from '@/render/displayFrame';
import type { FloatFrame } from '@/render/floatFrame';
import { floatToHalf, halfBitsToFloat } from '@/render/half';
import { linearToSrgb } from '@/render/shaders/outputEncoding';
import { toneCurveRgb } from '@/render/shaders/toneMap';

/** A minimal test-side PNG16 decoder that checks every chunk CRC and the zlib adler32. */
function decodePng16(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  expect(Array.from(bytes.subarray(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
  let offset = 8;
  const chunks: { type: string; data: Uint8Array }[] = [];
  while (offset < bytes.length) {
    const length = view.getUint32(offset);
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    expect(view.getUint32(offset + 8 + length)).toBe(
      crc32(bytes.subarray(offset + 4, offset + 8 + length)),
    );
    chunks.push({ type, data });
    offset += 12 + length;
  }
  expect(chunks.map((c) => c.type)).toEqual(['IHDR', 'sRGB', 'gAMA', 'IDAT', 'IEND']);
  const ihdr = new DataView(chunks[0]!.data.buffer, chunks[0]!.data.byteOffset, 13);
  const width = ihdr.getUint32(0);
  const height = ihdr.getUint32(4);
  expect(Array.from(chunks[0]!.data.subarray(8))).toEqual([16, 2, 0, 0, 0]);
  const zlib = chunks[3]!.data;
  const raw = unzlibSync(zlib);
  const trailer = new DataView(zlib.buffer, zlib.byteOffset, zlib.length);
  expect(trailer.getUint32(zlib.length - 4)).toBe(adler32(raw));
  const stride = width * 6;
  expect(raw.length).toBe((stride + 1) * height);
  const out = new Uint16Array(width * height * 3);
  const prev = new Uint8Array(stride);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)]!;
    const row = new Uint8Array(stride);
    for (let i = 0; i < stride; i += 1) {
      const value = raw[y * (stride + 1) + 1 + i]!;
      const left = i >= 6 ? row[i - 6]! : 0;
      const up = prev[i]!;
      const upLeft = i >= 6 ? prev[i - 6]! : 0;
      let predictor = 0;
      if (filter === 1) predictor = left;
      else if (filter === 2) predictor = up;
      else if (filter === 3) predictor = (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        predictor = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      }
      row[i] = (value + predictor) & 0xff;
    }
    prev.set(row);
    for (let i = 0; i < width * 3; i += 1) {
      out[y * width * 3 + i] = (row[i * 2]! << 8) | row[i * 2 + 1]!;
    }
  }
  return { width, height, samples: out };
}

/** A minimal EXR reader for the writer's own layout. */
function decodeExr(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  expect(Array.from(bytes.subarray(0, 4))).toEqual([0x76, 0x2f, 0x31, 0x01]);
  expect(view.getUint32(4, true)).toBe(2);
  let offset = 8;
  const attributes = new Map<string, DataView>();
  const text = (): string => {
    let end = offset;
    while (bytes[end] !== 0) end += 1;
    const value = String.fromCharCode(...bytes.subarray(offset, end));
    offset = end + 1;
    return value;
  };
  while (bytes[offset] !== 0) {
    const name = text();
    text(); // the attribute's type name
    const size = view.getUint32(offset, true);
    offset += 4;
    attributes.set(name, new DataView(bytes.buffer, bytes.byteOffset + offset, size));
    offset += size;
  }
  offset += 1;
  const window = attributes.get('dataWindow')!;
  const width = window.getInt32(8, true) - window.getInt32(0, true) + 1;
  const height = window.getInt32(12, true) - window.getInt32(4, true) + 1;
  const channels = attributes.get('channels')!;
  const names: string[] = [];
  let c = 0;
  while (channels.getUint8(c) !== 0) {
    names.push(String.fromCharCode(channels.getUint8(c)));
    expect(channels.getUint32(c + 2, true)).toBe(1); // HALF
    c += 2 + 16;
  }
  expect(names).toEqual(['A', 'B', 'G', 'R']);
  expect(attributes.get('compression')!.getUint8(0)).toBe(0);
  const rgba = new Uint16Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    const block = view.getUint32(offset + y * 8, true);
    expect(view.getUint32(offset + y * 8 + 4, true)).toBe(0);
    expect(view.getInt32(block, true)).toBe(y);
    expect(view.getUint32(block + 4, true)).toBe(width * 8);
    const line = block + 8;
    for (let x = 0; x < width; x += 1) {
      const at = (y * width + x) * 4;
      rgba[at + 3] = view.getUint16(line + x * 2, true);
      rgba[at + 2] = view.getUint16(line + (width + x) * 2, true);
      rgba[at + 1] = view.getUint16(line + (2 * width + x) * 2, true);
      rgba[at] = view.getUint16(line + (3 * width + x) * 2, true);
    }
  }
  expect(offset + height * 8 + height * (8 + width * 8)).toBe(bytes.length);
  return { width, height, rgba, attributes };
}

describe('checksums', () => {
  it('match the standard check values', () => {
    const digits = new TextEncoder().encode('123456789');
    expect(crc32(digits)).toBe(0xcbf43926);
    expect(adler32(digits)).toBe(0x091e01de);
    expect(adler32(new Uint8Array(0))).toBe(1);
    // Larger than one NMAX block: 20000 bytes of 255 (a = 1 + 20000·255 mod 65521).
    expect(adler32(new Uint8Array(20000).fill(255)) & 0xffff).toBe((1 + 20000 * 255) % 65521);
  });
});

describe('encodePng16', () => {
  it('round-trips 16-bit samples bit-exactly with valid CRCs and adler32', async () => {
    const width = 7;
    const height = 5;
    const source = new Uint16Array(width * height * 3);
    let seed = 12345;
    for (let i = 0; i < source.length; i += 1) {
      seed = (seed * 1103515245 + 12345) >>> 0;
      source[i] = seed >>> 16;
    }
    source.set([0, 65535, 256, 255, 1, 65534], 0);
    const bytes = await encodePng16({
      width,
      height,
      rows: (y, out) => out.set(source.subarray(y * width * 3, (y + 1) * width * 3)),
    });
    const decoded = decodePng16(bytes);
    expect([decoded.width, decoded.height]).toEqual([width, height]);
    expect(Array.from(decoded.samples)).toEqual(Array.from(source));
  });

  it('rejects an empty size', async () => {
    await expect(encodePng16({ width: 0, height: 1, rows: () => undefined })).rejects.toThrow();
  });
});

describe('displayRow16', () => {
  function frameOf(values: number[][], curve: number, exposure: number): FloatFrame {
    const rgba = new Uint16Array(values.length * 4);
    values.forEach((v, i) => {
      rgba[i * 4] = floatToHalf(v[0]!);
      rgba[i * 4 + 1] = floatToHalf(v[1]!);
      rgba[i * 4 + 2] = floatToHalf(v[2]!);
      rgba[i * 4 + 3] = floatToHalf(1);
    });
    return { width: values.length, height: 1, rgba, exposure, curve };
  }

  it('applies EV, the tone curve and the sRGB OETF at 16 bits', () => {
    const values = [
      [0, 0, 0],
      [0.18, 0.2, 0.1],
      [4, 1, 0.5],
    ];
    for (const curve of [0, 1, 2]) {
      const out = new Uint16Array(9);
      displayRow16(frameOf(values, curve, 2), 0, out);
      values.forEach((v, i) => {
        const exposed = v.map((c) => halfBitsToFloat(floatToHalf(c)) * 2) as [
          number,
          number,
          number,
        ];
        const mapped = toneCurveRgb(exposed, curve);
        for (let c = 0; c < 3; c += 1) {
          expect(out[i * 3 + c]).toBe(Math.round(linearToSrgb(mapped[c]!) * 65535));
        }
      });
      expect(Array.from(out.subarray(0, 3))).toEqual([0, 0, 0]);
    }
  });

  it('mixes the bloom in before the curve', () => {
    const frame = frameOf([[0.5, 0.5, 0.5]], 0, 1);
    frame.bloom = {
      image: { width: 1, height: 1, data: new Float32Array([1, 1, 1, 1]) },
      intensity: 0.5,
      scale: [1, 1],
    };
    const out = new Uint16Array(3);
    displayRow16(frame, 0, out);
    const mapped = toneCurveRgb([0.75, 0.75, 0.75], 0);
    expect(out[0]).toBe(Math.round(linearToSrgb(mapped[0]) * 65535));
  });
});

describe('encodeExrHalf', () => {
  it('round-trips half bits for 0, 1, 65504, negatives and subnormals', () => {
    const pixels = [0, 1, 65504, -2, 6e-8, 0.333];
    const rgba = new Uint16Array(3 * 2 * 4);
    for (let i = 0; i < rgba.length; i += 1) {
      rgba[i] = i % 4 === 3 ? 0 : floatToHalf(pixels[i % pixels.length]!);
    }
    const bytes = encodeExrHalf({ width: 3, height: 2, rgba, exposure: 4, curve: 2 });
    const decoded = decodeExr(bytes);
    expect([decoded.width, decoded.height]).toEqual([3, 2]);
    for (let i = 0; i < rgba.length; i += 1) {
      expect(decoded.rgba[i]).toBe(i % 4 === 3 ? 0x3c00 : rgba[i]);
    }
    expect(decoded.attributes.get('vistascapeExposure')!.getFloat32(0, true)).toBe(4);
    expect(decoded.attributes.get('vistascapeToneCurve')!.getInt32(0, true)).toBe(2);
    expect(decoded.attributes.get('lineOrder')!.getUint8(0)).toBe(0);
  });

  it('writes NaN as 0 and infinity as the largest finite half', () => {
    expect(exrSafeHalf(0x7e00)).toBe(0);
    expect(exrSafeHalf(0x7c00)).toBe(0x7bff);
    expect(exrSafeHalf(0xfc00)).toBe(0xfbff);
    expect(exrSafeHalf(0x3c00)).toBe(0x3c00);
    const rgba = new Uint16Array([0x7e00, 0x7c00, 0x3c00, 0x3c00]);
    const decoded = decodeExr(encodeExrHalf({ width: 1, height: 1, rgba }));
    expect(Array.from(decoded.rgba)).toEqual([0, 0x7bff, 0x3c00, 0x3c00]);
  });

  it('rejects a frame of the wrong length', () => {
    expect(() => encodeExrHalf({ width: 2, height: 2, rgba: new Uint16Array(4) })).toThrow();
  });
});
