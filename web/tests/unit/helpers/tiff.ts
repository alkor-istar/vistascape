/**
 * A small synthetic GeoTIFF writer for the U9 tests: strips or tiles, 16/32-bit
 * integer or float samples, no compression / LZW / Deflate, predictors 1–3,
 * little- or big-endian, with an optional GeoKey directory. Fixtures are built
 * in the test from plain arrays; nothing here reads a file.
 */
import { zlibSync } from 'fflate';

export function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** TIFF LZW encoder (MSB-first codes, early change) matching the decoder under test. */
export function lzwEncode(data: Uint8Array): Uint8Array {
  const bytes: number[] = [];
  let buffer = 0;
  let bits = 0;
  const emit = (code: number, width: number): void => {
    buffer = (buffer << width) | code;
    bits += width;
    while (bits >= 8) {
      bytes.push((buffer >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
    buffer &= (1 << bits) - 1;
  };
  let dictionary = new Map<string, number>();
  let next = 258;
  let width = 9;
  const reset = (): void => {
    dictionary = new Map();
    next = 258;
    width = 9;
  };
  emit(256, width);
  let current = '';
  for (const byte of data) {
    const candidate = current + String.fromCharCode(byte);
    if (candidate.length === 1 || dictionary.has(candidate)) {
      current = candidate;
      continue;
    }
    emit(current.length === 1 ? current.charCodeAt(0) : dictionary.get(current)!, width);
    dictionary.set(candidate, next);
    next += 1;
    if (next > (1 << width) - 1 && width < 12) width += 1;
    if (next >= 4094) {
      emit(256, width);
      reset();
    }
    current = String.fromCharCode(byte);
  }
  if (current !== '') {
    emit(current.length === 1 ? current.charCodeAt(0) : dictionary.get(current)!, width);
    next += 1;
    if (next > (1 << width) - 1 && width < 12) width += 1;
  }
  emit(257, width);
  if (bits > 0) emit(0, 8 - bits);
  return Uint8Array.from(bytes);
}

export interface TiffOptions {
  width: number;
  height: number;
  /** File order, row 0 = north. */
  values: number[];
  bits?: 16 | 32 | 64;
  /** 1 = unsigned, 2 = signed, 3 = float. */
  sampleFormat?: 1 | 2 | 3;
  compression?: 1 | 5 | 8;
  predictor?: 1 | 2 | 3;
  tile?: { width: number; height: number };
  rowsPerStrip?: number;
  big?: boolean;
  /** Flat GeoKey directory (header included); omit for a metric UTM-less default. */
  geoKeys?: number[];
  scale?: [number, number];
  tiepoint?: [number, number, number, number, number, number];
  nodata?: string;
}

const DEFAULT_GEO_KEYS = [
  1, 1, 0, 5, 1024, 0, 1, 1, 1025, 0, 1, 1, 3076, 0, 1, 9001, 4099, 0, 1, 9001,
];

function encodeBlock(
  values: number[],
  rows: number,
  blockWidth: number,
  o: TiffOptions,
): Uint8Array {
  const bits = o.bits ?? 16;
  const bytesPer = bits / 8;
  const little = !o.big;
  const sampleFormat = o.sampleFormat ?? 1;
  const out = new Uint8Array(rows * blockWidth * bytesPer);
  const view = new DataView(out.buffer);
  const write = (index: number, value: number): void => {
    const at = index * bytesPer;
    if (sampleFormat === 3) {
      if (bits === 32) view.setFloat32(at, value, little);
      else view.setFloat64(at, value, little);
    } else if (bits === 16) {
      if (sampleFormat === 2) view.setInt16(at, value, little);
      else view.setUint16(at, value, little);
    } else if (sampleFormat === 2) view.setInt32(at, value, little);
    else view.setUint32(at, value, little);
  };
  values.forEach((value, index) => write(index, value));
  const predictor = o.predictor ?? 1;
  if (predictor === 2) {
    // Forward horizontal differencing, last column first.
    for (let row = 0; row < rows; row += 1) {
      for (let col = blockWidth - 1; col >= 1; col -= 1) {
        const at = (row * blockWidth + col) * bytesPer;
        if (bytesPer === 2) {
          const diff = (view.getUint16(at, little) - view.getUint16(at - 2, little)) & 0xffff;
          view.setUint16(at, diff, little);
        } else {
          const diff = (view.getUint32(at, little) - view.getUint32(at - 4, little)) >>> 0;
          view.setUint32(at, diff, little);
        }
      }
    }
  } else if (predictor === 3) {
    const planar = new Uint8Array(out.length);
    const rowBytes = blockWidth * bytesPer;
    for (let row = 0; row < rows; row += 1) {
      const base = row * rowBytes;
      for (let col = 0; col < blockWidth; col += 1) {
        for (let plane = 0; plane < bytesPer; plane += 1) {
          const source = little ? bytesPer - 1 - plane : plane;
          planar[base + plane * blockWidth + col] = out[base + col * bytesPer + source]!;
        }
      }
      for (let index = rowBytes - 1; index >= 1; index -= 1) {
        planar[base + index] = (planar[base + index]! - planar[base + index - 1]!) & 0xff;
      }
    }
    return compress(planar, o);
  }
  return compress(out, o);
}

function compress(block: Uint8Array, o: TiffOptions): Uint8Array {
  if (o.compression === 5) return lzwEncode(block);
  if (o.compression === 8) return zlibSync(block);
  return block;
}

interface Tag {
  tag: number;
  type: number;
  values: number[];
}

function typeBytes(tag: Tag, little: boolean): Uint8Array {
  const size = tag.type === 3 ? 2 : tag.type === 4 ? 4 : tag.type === 2 ? 1 : 8;
  const out = new Uint8Array(tag.values.length * size);
  const view = new DataView(out.buffer);
  tag.values.forEach((value, index) => {
    if (tag.type === 3) view.setUint16(index * 2, value, little);
    else if (tag.type === 4) view.setUint32(index * 4, value, little);
    else if (tag.type === 2) out[index] = value;
    else view.setFloat64(index * 8, value, little);
  });
  return out;
}

export function buildTiff(o: TiffOptions): Uint8Array {
  const little = !o.big;
  const bits = o.bits ?? 16;
  const sampleFormat = o.sampleFormat ?? 1;
  const blocks: Uint8Array[] = [];
  const tags: Tag[] = [];
  const tile = o.tile;
  if (tile) {
    const across = Math.ceil(o.width / tile.width);
    const down = Math.ceil(o.height / tile.height);
    for (let blockRow = 0; blockRow < down; blockRow += 1) {
      for (let blockCol = 0; blockCol < across; blockCol += 1) {
        const values: number[] = [];
        for (let row = 0; row < tile.height; row += 1) {
          for (let col = 0; col < tile.width; col += 1) {
            const y = blockRow * tile.height + row;
            const x = blockCol * tile.width + col;
            values.push(y < o.height && x < o.width ? o.values[y * o.width + x]! : 0);
          }
        }
        blocks.push(encodeBlock(values, tile.height, tile.width, o));
      }
    }
    tags.push(
      { tag: 322, type: 3, values: [tile.width] },
      { tag: 323, type: 3, values: [tile.height] },
    );
  } else {
    const rowsPerStrip = o.rowsPerStrip ?? o.height;
    for (let first = 0; first < o.height; first += rowsPerStrip) {
      const rows = Math.min(rowsPerStrip, o.height - first);
      blocks.push(
        encodeBlock(o.values.slice(first * o.width, (first + rows) * o.width), rows, o.width, o),
      );
    }
    tags.push({ tag: 278, type: 4, values: [rowsPerStrip] });
  }
  const offsetTag = tile ? 324 : 273;
  const countTag = tile ? 325 : 279;
  tags.push(
    { tag: 256, type: 4, values: [o.width] },
    { tag: 257, type: 4, values: [o.height] },
    { tag: 258, type: 3, values: [bits] },
    { tag: 259, type: 3, values: [o.compression ?? 1] },
    { tag: 262, type: 3, values: [1] },
    { tag: offsetTag, type: 4, values: blocks.map(() => 0) },
    { tag: 277, type: 3, values: [1] },
    { tag: countTag, type: 4, values: blocks.map((block) => block.length) },
    { tag: 284, type: 3, values: [1] },
    { tag: 317, type: 3, values: [o.predictor ?? 1] },
    { tag: 339, type: 3, values: [sampleFormat] },
    { tag: 33550, type: 12, values: [...(o.scale ?? [30, 30]), 0] },
    { tag: 33922, type: 12, values: o.tiepoint ?? [0, 0, 0, 500000, 4000000, 0] },
    { tag: 34735, type: 3, values: o.geoKeys ?? DEFAULT_GEO_KEYS },
  );
  if (o.nodata !== undefined) {
    tags.push({
      tag: 42113,
      type: 2,
      values: [...[...o.nodata].map((char) => char.charCodeAt(0)), 0],
    });
  }
  tags.sort((a, b) => a.tag - b.tag);

  const ifdOffset = 8;
  const ifdSize = 2 + tags.length * 12 + 4;
  let next = ifdOffset + ifdSize;
  const payloads = tags.map((tag) => typeBytes(tag, little));
  // Lay out the out-of-line tag values, then the blocks.
  const tagOffsets = payloads.map((payload) => {
    if (payload.length <= 4) return null;
    const offset = next;
    next += payload.length;
    return offset;
  });
  const blockOffsets = blocks.map((block) => {
    const offset = next;
    next += block.length;
    return offset;
  });
  const offsetIndex = tags.findIndex((tag) => tag.tag === offsetTag);
  tags[offsetIndex]!.values = blockOffsets;
  // The offsets tag may have moved from inline to out-of-line only by count; its
  // payload was sized with the right count already, so just rewrite the bytes.
  payloads[offsetIndex] = typeBytes(tags[offsetIndex]!, little);

  const u16 = (value: number): Uint8Array =>
    little ? Uint8Array.of(value & 0xff, value >> 8) : Uint8Array.of(value >> 8, value & 0xff);
  const u32 = (value: number): Uint8Array =>
    little
      ? Uint8Array.of(value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, value >>> 24)
      : Uint8Array.of(value >>> 24, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff);
  const header = concat([
    Uint8Array.of(...(little ? [0x49, 0x49] : [0x4d, 0x4d])),
    u16(42),
    u32(ifdOffset),
  ]);
  const ifd = concat([
    u16(tags.length),
    ...tags.map((tag, index) => {
      const payload = payloads[index]!;
      const field = new Uint8Array(4);
      if (payload.length <= 4) field.set(payload);
      else field.set(u32(tagOffsets[index] ?? 0));
      return concat([u16(tag.tag), u16(tag.type), u32(tag.values.length), field]);
    }),
    u32(0),
  ]);
  return concat([header, ifd, ...payloads.filter((payload) => payload.length > 4), ...blocks]);
}
