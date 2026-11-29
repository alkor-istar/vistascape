/**
 * F1 — the 24-bit BMP and Targa writers. The header fields are checked at
 * their documented offsets, and both files are decoded back (BMP bottom-up
 * rows, TGA descriptor-0 origin, TGA RLE packets) so a byte-order or row-order
 * mistake fails instead of only a length assertion.
 */
import { describe, expect, it } from 'vitest';

import { bmpRowBytes, encodeBmp24, encodeTga24, type RgbaImage } from '@/io/imageEncode';

/** A 3×2 picture: top row red/green/blue, bottom white/black/a custom BGR. */
function picture(): RgbaImage {
  const rgba = new Uint8Array(3 * 2 * 4);
  const put = (index: number, r: number, g: number, b: number) => {
    rgba[index * 4] = r;
    rgba[index * 4 + 1] = g;
    rgba[index * 4 + 2] = b;
    rgba[index * 4 + 3] = 255;
  };
  put(0, 255, 0, 0);
  put(1, 0, 255, 0);
  put(2, 0, 0, 255);
  put(3, 255, 255, 255);
  put(4, 0, 0, 0);
  put(5, 128, 64, 32);
  return { width: 3, height: 2, rgba };
}

/** Top-down BGR triplets of a picture (what both files store). */
function expectedBgr(image: RgbaImage): number[] {
  const out: number[] = [];
  for (let index = 0; index < image.width * image.height; index += 1) {
    out.push(image.rgba[index * 4 + 2]!, image.rgba[index * 4 + 1]!, image.rgba[index * 4]!);
  }
  return out;
}

/** Decode a 24-bit uncompressed BMP back to top-down BGR triplets. */
function decodeBmp(bytes: Uint8Array): { width: number; height: number; pixels: number[] } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  expect(view.getUint16(0, true)).toBe(0x4d42);
  const offset = view.getUint32(10, true);
  const width = view.getInt32(18, true);
  const height = view.getInt32(22, true);
  const rowBytes = bmpRowBytes(width);
  const pixels: number[] = [];
  for (let outRow = 0; outRow < height; outRow += 1) {
    const srcRow = height - 1 - outRow;
    const rowAt = offset + srcRow * rowBytes;
    for (let col = 0; col < width; col += 1) {
      const at = rowAt + col * 3;
      pixels.push(bytes[at]!, bytes[at + 1]!, bytes[at + 2]!);
    }
  }
  return { width, height, pixels };
}

/** Decode a 24-bit type 2/10 TGA to top-down BGR triplets (descriptor 0). */
function decodeTga(bytes: Uint8Array): {
  type: number;
  width: number;
  height: number;
  descriptor: number;
  pixels: number[];
} {
  const type = bytes[2]!;
  const width = bytes[12]! | (bytes[13]! << 8);
  const height = bytes[14]! | (bytes[15]! << 8);
  const descriptor = bytes[17]!;
  expect(bytes[16]).toBe(24);
  const stored: number[] = [];
  if (type === 2) {
    for (let index = 18; index < bytes.length; index += 1) stored.push(bytes[index]!);
  } else if (type === 10) {
    let at = 18;
    while (stored.length < width * height * 3) {
      const header = bytes[at++]!;
      const count = (header & 0x7f) + 1;
      if (header & 0x80) {
        const b = bytes[at++]!;
        const g = bytes[at++]!;
        const r = bytes[at++]!;
        for (let index = 0; index < count; index += 1) stored.push(b, g, r);
      } else {
        for (let index = 0; index < count; index += 1) {
          stored.push(bytes[at++]!, bytes[at++]!, bytes[at++]!);
        }
      }
    }
  } else {
    throw new Error(`unexpected TGA type ${type}`);
  }
  const pixels: number[] = [];
  for (let outRow = 0; outRow < height; outRow += 1) {
    const srcRow = height - 1 - outRow;
    const rowAt = srcRow * width * 3;
    for (let index = 0; index < width * 3; index += 1) pixels.push(stored[rowAt + index]!);
  }
  return { type, width, height, descriptor, pixels };
}

describe('BMP 24-bit writer', () => {
  it('writes the BITMAPFILEHEADER and BITMAPINFOHEADER fields', () => {
    const bytes = encodeBmp24(picture());
    const view = new DataView(bytes.buffer);
    expect(bytes.length).toBe(54 + bmpRowBytes(3) * 2);
    expect(String.fromCharCode(bytes[0]!, bytes[1]!)).toBe('BM');
    expect(view.getUint32(2, true)).toBe(bytes.length);
    expect(view.getUint32(10, true)).toBe(54);
    expect(view.getUint32(14, true)).toBe(40);
    expect(view.getInt32(18, true)).toBe(3);
    expect(view.getInt32(22, true)).toBe(2); // positive = bottom-up
    expect(view.getUint16(26, true)).toBe(1);
    expect(view.getUint16(28, true)).toBe(24);
    expect(view.getUint32(30, true)).toBe(0); // BI_RGB
    expect(view.getUint32(34, true)).toBe(bmpRowBytes(3) * 2);
  });

  it('stores BGR, bottom row first, padded to 4 bytes', () => {
    const bytes = encodeBmp24(picture());
    const decoded = decodeBmp(bytes);
    expect(decoded.width).toBe(3);
    expect(decoded.height).toBe(2);
    expect(decoded.pixels).toEqual(expectedBgr(picture()));
    // 3 px × 3 bytes = 9, padded to 12: three zero bytes after each row.
    expect([...bytes.subarray(54 + 9, 54 + 12)]).toEqual([0, 0, 0]);
  });

  it('rejects an image whose rows are not RGBA bytes', () => {
    expect(() => encodeBmp24({ width: 2, height: 2, rgba: new Uint8Array(4) })).toThrow(
      /width × height × 4/,
    );
  });
});

describe('Targa 24-bit writer', () => {
  it('writes a type 2 header with the bottom-left origin', () => {
    const bytes = encodeTga24(picture());
    expect(bytes.length).toBe(18 + 3 * 2 * 3);
    expect(bytes[0]).toBe(0); // id length
    expect(bytes[1]).toBe(0); // colour-map type
    expect(bytes[2]).toBe(2); // uncompressed true colour
    expect(bytes[12]! | (bytes[13]! << 8)).toBe(3);
    expect(bytes[14]! | (bytes[15]! << 8)).toBe(2);
    expect(bytes[16]).toBe(24);
    expect(bytes[17]).toBe(0); // bottom-left, no alpha bits
    const decoded = decodeTga(bytes);
    expect(decoded.type).toBe(2);
    expect(decoded.pixels).toEqual(expectedBgr(picture()));
  });

  it('honours targa_rle: type 10 decodes to the same pixels', () => {
    const image: RgbaImage = {
      width: 4,
      height: 2,
      rgba: new Uint8Array(4 * 2 * 4).map((_, index) => {
        const pixel = Math.floor(index / 4);
        const channel = index % 4;
        // A solid red row and a row of two-pixel runs: both packet kinds.
        if (channel === 3) return 255;
        if (pixel < 4) return channel === 0 ? 255 : 0;
        return channel === 1 ? (pixel % 2 === 0 ? 0 : 128) : 0;
      }),
    };
    const raw = encodeTga24(image);
    const rle = encodeTga24(image, { rle: true });
    expect(rle[2]).toBe(10);
    expect(rle.length).toBeLessThan(raw.length);
    expect(decodeTga(rle).pixels).toEqual(expectedBgr(image));
    expect(decodeTga(rle).pixels).toEqual(decodeTga(raw).pixels);
  });

  it('keeps runs and raw packets within the 128-pixel limit', () => {
    const width = 300;
    const image: RgbaImage = { width, height: 1, rgba: new Uint8Array(width * 4).fill(200) };
    const rle = encodeTga24(image, { rle: true });
    expect(rle[2]).toBe(10);
    expect(decodeTga(rle).pixels).toEqual(expectedBgr(image));
    // Three run packets for 300 identical pixels: 128 + 128 + 44.
    expect(rle.length).toBe(18 + 3 * 4);
  });
});
