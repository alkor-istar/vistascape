/**
 * 16-bit PNG and GeoTIFF heightmap decoding (File ▸ Import ▸ height data).
 *
 * Why these live in TypeScript rather than the Rust kernel: both formats wrap
 * their samples in a zlib stream, and the platform already ships that
 * decompressor (`DecompressionStream('deflate')` — the same one the browser
 * uses for every PNG and that Node provides for the unit tests). The kernel
 * stays the owner of the grid layout and the int16 conversion; this module
 * only produces float metres, row 0 = **south** (the grid's order, see
 * `docs/formats/dem.md`).
 *
 * Supported:
 * - PNG: 16-bit greyscale or greyscale+alpha, non-interlaced, one IDAT stream
 *   (any number of IDAT chunks). 8-bit, palette, RGB/RGBA and interlaced PNGs
 *   are rejected with a reason.
 * - GeoTIFF: single-band 16-bit integer (unsigned or signed), strip-based
 *   (uncompressed, Deflate/Adobe Deflate or PackBits), Predictor 1 or 2,
 *   ModelPixelScale + ModelTiepoint (or ModelTransformation), projected
 *   (metric or feet) grids. Float32, LZW, JPEG, tiled and geographic
 *   (degree/arc-second) variants are rejected.
 *
 * Neither format carries a vertical unit in a way PNG files agree on, so a
 * PNG is metres at the documented default 30 m cell size; a GeoTIFF's vertical
 * unit is its GeoKey `VerticalUnits` (or the horizontal unit when absent).
 */

import { GEOKEY, parseGeoKeyDirectory, resolveCrs, utmToLatLon } from '@/io/geoKeys';
import { metresPerDegree } from '@/scene/geo';

/**
 * Where a raster lies on Earth: WGS84 degrees at the centre of its extent.
 * The importers fill it; `documentFromHeight` turns it into `document.geo`.
 */
export interface ImportGeo {
  lat: number;
  lon: number;
  crs: string;
  source: string;
}

/** A Web-Mercator tile address (Terrarium), kept so a tile set can be harmonised. */
export interface MercatorTile {
  z: number;
  x: number;
  y: number;
}

/** Float height samples in metres, row 0 = south. */
export interface HeightRasterSamples {
  width: number;
  height: number;
  values: Float32Array;
  cellX: number;
  cellY: number;
  originX: number;
  originY: number;
  /** Human label for the status bar. */
  source: string;
  warnings: string[];
  /** The real-world location, when the file carries a usable one. */
  geo?: ImportGeo;
  /**
   * True when neighbouring tiles abut instead of sharing one edge row/column
   * (Terrarium tiles), so a region assembly steps by the full tile size.
   */
  abutting?: boolean;
  /** The Terrarium tile address, when known. */
  mercator?: MercatorTile;
}

/** PNG heightmaps carry no metadata: the documented default cell size. */
export const DEFAULT_PNG_CELL_SIZE = 30;

/** Largest raster the kernel accepts (4096 working cells + 1 sample). */
const MAX_RASTER_SIDE = 4097;

const FEET = 0.3048;
/** US survey foot (1200/3937 m), GeoKey code 9003. */
const US_SURVEY_FEET = 1200 / 3937;

/** Metres per GeoKey linear unit (EPSG 9001 metre, 9002 foot, 9003 US survey foot). */
function unitFactor(code: number, kind: 'linear' | 'vertical'): number {
  if (code === 9001) return 1;
  if (code === 9002) return FEET;
  if (code === 9003) return US_SURVEY_FEET;
  throw new Error(`GeoTIFF ${kind} unit ${code} is not supported (use metres or feet)`);
}

function clampDimension(width: number, height: number, source: string): void {
  if (width < 2 || height < 2) {
    throw new Error(`${source} is ${width}×${height} samples; at least 2×2 is needed`);
  }
  if (width > MAX_RASTER_SIDE || height > MAX_RASTER_SIDE) {
    throw new Error(
      `${source} is ${width}×${height} samples; the largest landscape is ` +
        `${MAX_RASTER_SIDE}×${MAX_RASTER_SIDE}`,
    );
  }
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

/** Read a web stream into one buffer. */
async function readStream(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value) chunks.push(value);
  }
  return concatBytes(chunks);
}

/** Inflate a zlib stream with the platform decompressor. */
async function inflateZlib(bytes: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('this browser has no DecompressionStream; it cannot decode compressed images');
  }
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
  // The DOM typings spell the writable side as `BufferSource`; the runtime
  // accepts any byte view, so narrow the pair to Uint8Array.
  const inflate = new DecompressionStream('deflate') as unknown as TransformStream<
    Uint8Array,
    Uint8Array
  >;
  return readStream(source.pipeThrough(inflate));
}

function readU16(bytes: Uint8Array, offset: number, little: boolean): number {
  const a = bytes[offset] ?? 0;
  const b = bytes[offset + 1] ?? 0;
  return little ? a | (b << 8) : (a << 8) | b;
}

function readU32(bytes: Uint8Array, offset: number, little: boolean): number {
  const a = bytes[offset] ?? 0;
  const b = bytes[offset + 1] ?? 0;
  const c = bytes[offset + 2] ?? 0;
  const d = bytes[offset + 3] ?? 0;
  return little
    ? (a | (b << 8) | (c << 16) | (d << 24)) >>> 0
    : ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;
}

function readF64(bytes: Uint8Array, offset: number, little: boolean): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset + offset, 8);
  return view.getFloat64(0, little);
}

// --- PNG --------------------------------------------------------------------

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function isPng(bytes: Uint8Array): boolean {
  return PNG_SIGNATURE.every((value, index) => bytes[index] === value);
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** The unfiltered pixels of a non-interlaced PNG. */
export interface PngPixels {
  width: number;
  height: number;
  colourType: number;
  bitDepth: number;
  /** Bytes per pixel (`channels × bitDepth / 8`). */
  bytesPerPixel: number;
  /** `height × width × bytesPerPixel` bytes, top row first. */
  pixels: Uint8Array;
}

/**
 * Decode a PNG's scanlines. `kind` selects what the IHDR must be: `height` is a
 * 16-bit greyscale (or grey+alpha) heightmap, `colour` an 8-bit RGB/RGBA image
 * (the Terrarium encoding).
 */
export async function readPngPixels(
  bytes: Uint8Array,
  kind: 'height' | 'colour',
): Promise<PngPixels> {
  if (!isPng(bytes)) throw new Error('not a PNG file (bad signature)');
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colourType = -1;
  let interlace: number;
  const idat: Uint8Array[] = [];
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const length = readU32(bytes, offset, false);
    const type = String.fromCharCode(
      bytes[offset + 4] ?? 0,
      bytes[offset + 5] ?? 0,
      bytes[offset + 6] ?? 0,
      bytes[offset + 7] ?? 0,
    );
    const start = offset + 8;
    const end = start + length;
    if (end + 4 > bytes.length) throw new Error(`PNG chunk ${type} runs past the file`);
    if (type === 'IHDR') {
      width = readU32(bytes, start, false);
      height = readU32(bytes, start + 4, false);
      bitDepth = bytes[start + 8] ?? 0;
      colourType = bytes[start + 9] ?? -1;
      const compression = bytes[start + 10] ?? 0;
      const filter = bytes[start + 11] ?? 0;
      interlace = bytes[start + 12] ?? 0;
      if (compression !== 0 || filter !== 0) {
        throw new Error('PNG uses a non-standard compression or filter method');
      }
      if (interlace !== 0) {
        throw new Error('interlaced PNGs are not supported; save a non-interlaced heightmap');
      }
      if (kind === 'colour') {
        if (bitDepth !== 8 || (colourType !== 2 && colourType !== 6)) {
          throw new Error(
            `PNG is ${bitDepth}-bit colour type ${colourType}; a Terrarium tile is an 8-bit RGB PNG`,
          );
        }
      } else {
        if (bitDepth !== 16) {
          throw new Error(
            `PNG is ${bitDepth}-bit; only 16-bit heightmaps are supported ` +
              '(8-bit would quantise the elevations to 256 levels)',
          );
        }
        if (colourType !== 0 && colourType !== 4) {
          throw new Error(
            `PNG colour type ${colourType} is not supported; use a single-band greyscale 16-bit PNG`,
          );
        }
      }
    } else if (type === 'IDAT') {
      idat.push(bytes.subarray(start, end));
    } else if (type === 'IEND') {
      break;
    }
    offset = end + 4; // skip the CRC
  }
  if (width === 0 || height === 0) throw new Error('PNG has no IHDR chunk');
  if (idat.length === 0) throw new Error('PNG has no image data (IDAT)');
  clampDimension(width, height, 'PNG');

  const raw = await inflateZlib(concatBytes(idat));

  const channels = colourType === 6 ? 4 : colourType === 2 ? 3 : colourType === 4 ? 2 : 1;
  const bytesPerPixel = channels * (bitDepth / 8);
  const stride = 1 + width * bytesPerPixel;
  if (raw.length !== height * stride) {
    throw new Error(
      `PNG image data is ${raw.length} bytes, expected ${height * stride}; the file is truncated`,
    );
  }
  // Unfilter into a per-row buffer (PNG filters are per scanline).
  const pixels = new Uint8Array(height * width * bytesPerPixel);
  for (let row = 0; row < height; row += 1) {
    const filter = raw[row * stride] ?? 0;
    const src = row * stride + 1;
    const dst = row * width * bytesPerPixel;
    const prior = (row - 1) * width * bytesPerPixel;
    for (let i = 0; i < width * bytesPerPixel; i += 1) {
      const value = raw[src + i] ?? 0;
      const left = i >= bytesPerPixel ? (pixels[dst + i - bytesPerPixel] ?? 0) : 0;
      const up = row > 0 ? (pixels[prior + i] ?? 0) : 0;
      const upLeft = row > 0 && i >= bytesPerPixel ? (pixels[prior + i - bytesPerPixel] ?? 0) : 0;
      let decoded: number;
      switch (filter) {
        case 0:
          decoded = value;
          break;
        case 1:
          decoded = value + left;
          break;
        case 2:
          decoded = value + up;
          break;
        case 3:
          decoded = value + ((left + up) >> 1);
          break;
        case 4:
          decoded = value + paeth(left, up, upLeft);
          break;
        default:
          throw new Error(`PNG row ${row} has unknown filter ${filter}`);
      }
      pixels[dst + i] = decoded & 0xff;
    }
  }
  return { width, height, colourType, bitDepth, bytesPerPixel, pixels };
}

/** Decode a 16-bit greyscale PNG heightmap. */
export async function decodePngHeight(
  bytes: Uint8Array,
  options: { cellSize?: number } = {},
): Promise<HeightRasterSamples> {
  const { width, height, bytesPerPixel, pixels } = await readPngPixels(bytes, 'height');

  const cellSize = options.cellSize ?? DEFAULT_PNG_CELL_SIZE;
  const values = new Float32Array(width * height);
  for (let fileRow = 0; fileRow < height; fileRow += 1) {
    const gridRow = height - 1 - fileRow; // PNG rows run north → south
    for (let col = 0; col < width; col += 1) {
      const index = (fileRow * width + col) * bytesPerPixel;
      const value = ((pixels[index] ?? 0) << 8) | (pixels[index + 1] ?? 0);
      values[gridRow * width + col] = value;
    }
  }
  return {
    width,
    height,
    values,
    cellX: cellSize,
    cellY: cellSize,
    originX: 0,
    originY: 0,
    source: '16-bit PNG heightmap',
    warnings: [
      `PNG heightmaps carry no spacing or unit metadata; imported at the default ` +
        `${cellSize} m cell size, values taken as metres. Set Sample spacing afterwards if needed.`,
    ],
  };
}

// --- GeoTIFF ----------------------------------------------------------------

const TIFF_TYPE_SIZE: Record<number, number> = {
  1: 1, // BYTE
  2: 1, // ASCII
  3: 2, // SHORT
  4: 4, // LONG
  5: 8, // RATIONAL
  6: 1, // SBYTE
  7: 1, // UNDEFINED
  8: 2, // SSHORT
  9: 4, // SLONG
  10: 8, // SRATIONAL
  11: 4, // FLOAT
  12: 8, // DOUBLE
};

interface TiffEntry {
  tag: number;
  type: number;
  count: number;
  /** Byte offset of the entry's 4-byte value/offset field. */
  valueOffset: number;
  /** True when the value fits in that field. */
  inline: boolean;
}

interface Tiff {
  little: boolean;
  entries: Map<number, TiffEntry>;
}

function readEntryNumbers(bytes: Uint8Array, tiff: Tiff, tag: number): number[] {
  const entry = tiff.entries.get(tag);
  if (!entry) return [];
  const size = TIFF_TYPE_SIZE[entry.type] ?? 1;
  const base = entry.inline ? entry.valueOffset : readU32(bytes, entry.valueOffset, tiff.little);
  const out: number[] = [];
  for (let index = 0; index < entry.count; index += 1) {
    const at = base + index * size;
    switch (entry.type) {
      case 1:
      case 2:
      case 6:
      case 7:
        out.push(bytes[at] ?? 0);
        break;
      case 3:
        out.push(readU16(bytes, at, tiff.little));
        break;
      case 8: {
        const value = readU16(bytes, at, tiff.little);
        out.push(value & 0x8000 ? value - 0x10000 : value);
        break;
      }
      case 4:
        out.push(readU32(bytes, at, tiff.little));
        break;
      case 9: {
        const value = readU32(bytes, at, tiff.little);
        out.push(value >= 0x80000000 ? value - 0x100000000 : value);
        break;
      }
      case 5:
        out.push(readU32(bytes, at, tiff.little) / (readU32(bytes, at + 4, tiff.little) || 1));
        break;
      case 10: {
        const numerator = readU32(bytes, at, tiff.little);
        const denominator = readU32(bytes, at + 4, tiff.little) || 1;
        out.push((numerator >= 0x80000000 ? numerator - 0x100000000 : numerator) / denominator);
        break;
      }
      case 11: {
        const view = new DataView(bytes.buffer, bytes.byteOffset + at, 4);
        out.push(view.getFloat32(0, tiff.little));
        break;
      }
      case 12:
        out.push(readF64(bytes, at, tiff.little));
        break;
      default:
        out.push(0);
    }
  }
  return out;
}

/** A GeoTIFF ASCII tag (e.g. GDAL_NODATA), trimmed at the NUL. */
function entryAscii(bytes: Uint8Array, tiff: Tiff, tag: number): string | null {
  const entry = tiff.entries.get(tag);
  if (!entry || entry.type !== 2) return null;
  const base = entry.inline ? entry.valueOffset : readU32(bytes, entry.valueOffset, tiff.little);
  let text = '';
  for (let index = 0; index < entry.count; index += 1) {
    const value = bytes[base + index] ?? 0;
    if (value === 0) break;
    text += String.fromCharCode(value);
  }
  return text;
}

function readTiff(bytes: Uint8Array): Tiff {
  if (bytes.length < 8) throw new Error('not a TIFF file (shorter than its header)');
  const order = String.fromCharCode(bytes[0] ?? 0, bytes[1] ?? 0);
  const little = order === 'II';
  if (!little && order !== 'MM') {
    throw new Error('not a TIFF file (unknown byte order marker); GeoTIFF expected');
  }
  const magic = readU16(bytes, 2, little);
  if (magic === 43) throw new Error('BigTIFF is not supported; save a classic 16-bit GeoTIFF');
  if (magic !== 42) throw new Error('not a TIFF file (bad magic)');
  const ifdOffset = readU32(bytes, 4, little);
  if (ifdOffset + 2 > bytes.length) throw new Error('TIFF image file directory is out of range');
  const count = readU16(bytes, ifdOffset, little);
  const entries = new Map<number, TiffEntry>();
  for (let index = 0; index < count; index += 1) {
    const at = ifdOffset + 2 + index * 12;
    if (at + 12 > bytes.length) throw new Error('TIFF directory entry runs past the file');
    const tag = readU16(bytes, at, little);
    const type = readU16(bytes, at + 2, little);
    const countValue = readU32(bytes, at + 4, little);
    const size = TIFF_TYPE_SIZE[type] ?? 1;
    const inline = size * countValue <= 4;
    entries.set(tag, {
      tag,
      type,
      count: countValue,
      valueOffset: at + 8,
      inline,
    });
  }
  return { little, entries };
}

/** PackBits (TIFF compression 32773). */
function decodePackBits(input: Uint8Array, expected: number): Uint8Array {
  const out = new Uint8Array(expected);
  let src = 0;
  let dst = 0;
  while (src < input.length && dst < expected) {
    const header = ((input[src] ?? 0) << 24) >> 24; // signed byte
    src += 1;
    if (header >= 0) {
      const count = header + 1;
      for (let i = 0; i < count && dst < expected; i += 1) out[dst++] = input[src++] ?? 0;
    } else if (header !== -128) {
      const count = 1 - header;
      const value = input[src++] ?? 0;
      for (let i = 0; i < count && dst < expected; i += 1) out[dst++] = value;
    }
  }
  if (dst !== expected) throw new Error('PackBits strip is truncated');
  return out;
}

/** TIFF LZW (compression 5): MSB-first codes, 9–12 bits, early change. */
export function decodeLzw(input: Uint8Array, expected: number): Uint8Array {
  const out = new Uint8Array(expected);
  const prefix = new Int16Array(4096);
  const suffix = new Uint8Array(4096);
  const length = new Uint16Array(4096);
  const firstByte = new Uint8Array(4096);
  for (let index = 0; index < 256; index += 1) {
    prefix[index] = -1;
    suffix[index] = index;
    length[index] = 1;
    firstByte[index] = index;
  }
  let width = 9;
  let next = 258;
  let bitBuffer = 0;
  let bitCount = 0;
  let position = 0;
  let dst = 0;
  let previous = -1;

  const writeString = (code: number): void => {
    const size = length[code] ?? 0;
    let at = dst + size - 1;
    let node = code;
    while (node >= 0 && at >= dst) {
      if (at < expected) out[at] = suffix[node] ?? 0;
      node = prefix[node] ?? -1;
      at -= 1;
    }
    dst += size;
  };

  while (dst < expected) {
    while (bitCount < width && position < input.length) {
      bitBuffer = ((bitBuffer << 8) | (input[position] ?? 0)) >>> 0;
      position += 1;
      bitCount += 8;
    }
    if (bitCount < width) break;
    const code = (bitBuffer >>> (bitCount - width)) & ((1 << width) - 1);
    bitCount -= width;
    bitBuffer &= (1 << bitCount) - 1;
    if (code === 257) break;
    if (code === 256) {
      width = 9;
      next = 258;
      previous = -1;
      continue;
    }
    if (previous === -1) {
      if (code > 255) throw new Error('LZW block is corrupt (bad first code)');
      writeString(code);
      previous = code;
      continue;
    }
    if (code > next) throw new Error('LZW block is corrupt (code past the table)');
    if (next < 4096) {
      prefix[next] = previous;
      suffix[next] = code < next ? (firstByte[code] ?? 0) : (firstByte[previous] ?? 0);
      length[next] = (length[previous] ?? 0) + 1;
      firstByte[next] = firstByte[previous] ?? 0;
      next += 1;
    }
    writeString(code);
    previous = code;
    if (next >= (1 << width) - 1 && width < 12) width += 1;
  }
  return out;
}

async function decodeBlock(
  bytes: Uint8Array,
  compression: number,
  offset: number,
  length: number,
  expected: number,
): Promise<Uint8Array> {
  const end = offset + length;
  if (end > bytes.length) throw new Error('GeoTIFF block runs past the file');
  const raw = bytes.subarray(offset, end);
  switch (compression) {
    case 1:
      return raw;
    case 5:
      return decodeLzw(raw, expected);
    case 8:
    case 32946:
      return inflateZlib(raw);
    case 32773:
      return decodePackBits(raw, expected);
    case 2:
    case 3:
    case 4:
    case 6:
    case 7:
      throw new Error(
        `GeoTIFF compression ${compression} is not supported; save with Deflate, LZW or none`,
      );
    default:
      throw new Error(`GeoTIFF compression ${compression} is not supported`);
  }
}

/** Undo TIFF predictor 2 (horizontal differencing) in place for 16/32-bit samples. */
function undoHorizontalPredictor(
  data: Uint8Array,
  rows: number,
  rowWidth: number,
  bytesPerSample: number,
  little: boolean,
): void {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  for (let row = 0; row < rows; row += 1) {
    const base = row * rowWidth * bytesPerSample;
    if (bytesPerSample === 2) {
      let previous = view.getUint16(base, little);
      for (let col = 1; col < rowWidth; col += 1) {
        previous = (view.getUint16(base + col * 2, little) + previous) & 0xffff;
        view.setUint16(base + col * 2, previous, little);
      }
    } else {
      let previous = view.getUint32(base, little);
      for (let col = 1; col < rowWidth; col += 1) {
        previous = (view.getUint32(base + col * 4, little) + previous) >>> 0;
        view.setUint32(base + col * 4, previous, little);
      }
    }
  }
}

/**
 * Undo TIFF predictor 3 (floating-point): per row, bytes are byte-delta coded
 * and stored as planes, most significant byte plane first.
 */
function undoFloatPredictor(
  data: Uint8Array,
  rows: number,
  rowWidth: number,
  bytesPerSample: number,
  little: boolean,
): Uint8Array {
  const rowBytes = rowWidth * bytesPerSample;
  const out = new Uint8Array(rows * rowBytes);
  const scratch = new Uint8Array(rowBytes);
  for (let row = 0; row < rows; row += 1) {
    const base = row * rowBytes;
    scratch[0] = data[base] ?? 0;
    for (let index = 1; index < rowBytes; index += 1) {
      scratch[index] = ((data[base + index] ?? 0) + (scratch[index - 1] ?? 0)) & 0xff;
    }
    for (let col = 0; col < rowWidth; col += 1) {
      for (let plane = 0; plane < bytesPerSample; plane += 1) {
        const target = little ? bytesPerSample - 1 - plane : plane;
        out[base + col * bytesPerSample + target] = scratch[plane * rowWidth + col] ?? 0;
      }
    }
  }
  return out;
}

type SampleReader = (view: DataView, at: number, little: boolean) => number;

/** The raster's sample reader for its bit depth and sample format. */
function sampleReader(bits: number, sampleFormat: number): SampleReader | null {
  if (sampleFormat === 3) {
    if (bits === 32) return (view, at, little) => view.getFloat32(at, little);
    if (bits === 64) return (view, at, little) => view.getFloat64(at, little);
    return null;
  }
  if (sampleFormat !== 1 && sampleFormat !== 2) return null;
  const signed = sampleFormat === 2;
  if (bits === 16) {
    return signed
      ? (view, at, little) => view.getInt16(at, little)
      : (view, at, little) => view.getUint16(at, little);
  }
  if (bits === 32) {
    return signed
      ? (view, at, little) => view.getInt32(at, little)
      : (view, at, little) => view.getUint32(at, little);
  }
  return null;
}

/**
 * Decode a single-band elevation GeoTIFF: strip or tiled, 16/32-bit integer or
 * 32/64-bit float, uncompressed / Deflate / LZW / PackBits, predictor 1–3.
 * Float and 32-bit data are converted to metres here and quantised to whole
 * metres by the kernel (`height_grid_from_values`), which the warnings say.
 */
export async function decodeGeoTiffHeight(bytes: Uint8Array): Promise<HeightRasterSamples> {
  const tiff = readTiff(bytes);
  const { little } = tiff;
  const numbers = (tag: number): number[] => readEntryNumbers(bytes, tiff, tag);

  const width = numbers(256)[0] ?? 0;
  const height = numbers(257)[0] ?? 0;
  clampDimension(width, height, 'GeoTIFF');
  const bits = numbers(258)[0] ?? 0;
  const samplesPerPixel = numbers(277)[0] ?? 1;
  if (samplesPerPixel !== 1) {
    throw new Error(
      `GeoTIFF has ${samplesPerPixel} bands; only a single-band heightmap is supported`,
    );
  }
  const sampleFormat = numbers(339)[0] ?? 1;
  const read = sampleReader(bits, sampleFormat);
  if (!read) {
    throw new Error(
      `GeoTIFF sample is ${bits || 'unknown'}-bit format ${sampleFormat}; supported are 16/32-bit ` +
        'integer and 32/64-bit float heightmaps',
    );
  }
  const bytesPerSample = bits / 8;
  const isFloat = sampleFormat === 3;
  const planar = numbers(284)[0] ?? 1;
  if (planar !== 1) throw new Error('planar GeoTIFFs are not supported');
  const photometric = numbers(262)[0] ?? 1;
  if (photometric !== 1) {
    throw new Error(
      `GeoTIFF photometric interpretation ${photometric} is not supported; ` +
        'save a single-band BlackIsZero heightmap',
    );
  }
  const compression = numbers(259)[0] ?? 1;
  const predictor = numbers(317)[0] ?? 1;
  if (predictor !== 1 && predictor !== 2 && predictor !== 3) {
    throw new Error(`GeoTIFF predictor ${predictor} is not supported`);
  }
  if (predictor === 3 && !isFloat) {
    throw new Error('GeoTIFF predictor 3 is only valid for floating-point samples');
  }
  if (predictor === 2 && isFloat) {
    throw new Error('GeoTIFF predictor 2 on floating-point samples is not supported');
  }

  // --- georeferencing ------------------------------------------------------
  const geoKeys = parseGeoKeyDirectory(numbers(34735));
  const geoKey = (key: number): number | null => geoKeys.get(key) ?? null;
  const crs = resolveCrs(geoKey);
  const geographic = crs.kind === 'geographic';
  const linearUnit = geoKey(GEOKEY.projLinearUnits);
  const horizontalFactor = geographic || linearUnit === null ? 1 : unitFactor(linearUnit, 'linear');
  const verticalUnit = geoKey(GEOKEY.verticalUnits);
  const verticalFactor =
    verticalUnit === null
      ? geographic
        ? 1
        : horizontalFactor
      : unitFactor(verticalUnit, 'vertical');

  const scale = numbers(33550);
  const tiepoint = numbers(33922);
  let scaleX: number;
  let scaleY: number;
  let originX: number;
  let originY: number;
  const pixelIsPoint = geoKey(GEOKEY.rasterType) === 2;
  if (scale.length >= 2 && tiepoint.length >= 6) {
    scaleX = scale[0] ?? 1;
    scaleY = scale[1] ?? 1;
    const i = tiepoint[0] ?? 0;
    const j = tiepoint[1] ?? 0;
    const x = tiepoint[3] ?? 0;
    const y = tiepoint[4] ?? 0;
    // ModelTiepoint: PixelIsArea ties the *corner* of the top-left pixel,
    // PixelIsPoint its centre (GeoTIFF 1.0 §2.5.2). VistaScape wants the model
    // coordinate of the south-west sample.
    const half = pixelIsPoint ? 0 : 0.5;
    originX = x + (half - i) * scaleX;
    originY = y - (height - 1 + half - j) * scaleY;
  } else {
    const matrix = numbers(34264);
    if (matrix.length < 8) {
      throw new Error(
        'GeoTIFF has no ModelPixelScale/ModelTiepoint or ModelTransformation; it cannot be placed',
      );
    }
    if ((matrix[1] ?? 0) !== 0 || (matrix[4] ?? 0) !== 0) {
      throw new Error('rotated GeoTIFFs are not supported; save a north-up grid');
    }
    if ((matrix[0] ?? 0) <= 0 || (matrix[5] ?? 0) >= 0) {
      throw new Error('only north-up GeoTIFFs are supported (south-up/left-up grids are rejected)');
    }
    scaleX = Math.abs(matrix[0] ?? 0);
    scaleY = Math.abs(matrix[5] ?? 0);
    const half = pixelIsPoint ? 0 : 0.5;
    originX = (matrix[3] ?? 0) + half * scaleX;
    originY = (matrix[7] ?? 0) + (matrix[5] ?? 0) * (height - 1 + half);
  }
  if (!(scaleX > 0) || !(scaleY > 0)) {
    throw new Error('GeoTIFF pixel scale is zero or negative; the grid cannot be built');
  }

  // The location: the extent's centre in WGS84 degrees, when the CRS is understood.
  const centreX = (originX + ((width - 1) / 2) * scaleX) * horizontalFactor;
  const centreY = (originY + ((height - 1) / 2) * scaleY) * horizontalFactor;
  let geo: ImportGeo | undefined;
  const warnings: string[] = [];
  let cellX: number;
  let cellY: number;
  if (crs.kind === 'geographic') {
    // Degrees → metres at the centre latitude (`cos(lat)` for longitude).
    const per = metresPerDegree(centreY);
    cellX = scaleX * per.lon;
    cellY = scaleY * per.lat;
    originX = 0;
    originY = 0;
    geo = { lat: centreY, lon: centreX, crs: crs.label, source: 'GeoTIFF' };
  } else {
    originX *= horizontalFactor;
    originY *= horizontalFactor;
    cellX = scaleX * horizontalFactor;
    cellY = scaleY * horizontalFactor;
    if (crs.kind === 'utm') {
      const { lat, lon } = utmToLatLon(crs.zone, crs.south, centreX, centreY);
      geo = { lat, lon, crs: crs.label, source: 'GeoTIFF' };
    } else if (crs.kind === 'unsupported') {
      warnings.push(`unsupported CRS (${crs.label}), imported without location`);
    }
  }

  const nodataText = entryAscii(bytes, tiff, 42113);
  const nodata = nodataText === null ? null : Number.parseFloat(nodataText);

  // --- samples -------------------------------------------------------------
  const values = new Float32Array(width * height);
  const tiled = tiff.entries.has(322) || tiff.entries.has(323);
  let blockWidth: number;
  let blockHeight: number;
  let offsets: number[];
  let counts: number[];
  if (tiled) {
    blockWidth = numbers(322)[0] ?? 0;
    blockHeight = numbers(323)[0] ?? 0;
    offsets = numbers(324);
    counts = numbers(325);
    if (blockWidth < 1 || blockHeight < 1) throw new Error('GeoTIFF tile size is missing');
  } else {
    blockWidth = width;
    blockHeight = Math.max(1, Math.min(numbers(278)[0] ?? height, height));
    offsets = numbers(273);
    counts = numbers(279);
  }
  if (offsets.length === 0 || counts.length !== offsets.length) {
    throw new Error(`GeoTIFF has no usable ${tiled ? 'tile' : 'strip'} offsets/counts`);
  }
  const blocksAcross = Math.ceil(width / blockWidth);
  const blocksDown = Math.ceil(height / blockHeight);
  if (offsets.length < blocksAcross * blocksDown) {
    throw new Error(
      `GeoTIFF ${tiled ? 'tiles' : 'strips'} cover ${offsets.length} of ${blocksAcross * blocksDown} blocks`,
    );
  }
  const rowBytes = blockWidth * bytesPerSample;
  for (let blockRow = 0; blockRow < blocksDown; blockRow += 1) {
    for (let blockCol = 0; blockCol < blocksAcross; blockCol += 1) {
      const index = blockRow * blocksAcross + blockCol;
      // Strips are as tall as the rows left; tiles are always full-size.
      const rows = tiled ? blockHeight : Math.min(blockHeight, height - blockRow * blockHeight);
      const expected = rows * rowBytes;
      let data = await decodeBlock(
        bytes,
        compression,
        offsets[index] ?? 0,
        counts[index] ?? 0,
        expected,
      );
      if (data.length < expected) {
        throw new Error(
          `GeoTIFF ${tiled ? 'tile' : 'strip'} ${index + 1} is truncated (${data.length} of ${expected} bytes)`,
        );
      }
      if (predictor === 2) {
        data = data.slice(0, expected);
        undoHorizontalPredictor(data, rows, blockWidth, bytesPerSample, little);
      } else if (predictor === 3) {
        data = undoFloatPredictor(
          data.subarray(0, expected),
          rows,
          blockWidth,
          bytesPerSample,
          little,
        );
      }
      const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
      const firstRow = blockRow * blockHeight;
      const firstCol = blockCol * blockWidth;
      const usableRows = Math.min(rows, height - firstRow);
      const usableCols = Math.min(blockWidth, width - firstCol);
      for (let row = 0; row < usableRows; row += 1) {
        const gridRow = height - 1 - (firstRow + row);
        for (let col = 0; col < usableCols; col += 1) {
          const sample = read(view, row * rowBytes + col * bytesPerSample, little);
          const missing =
            !Number.isFinite(sample) ||
            (nodata !== null && Number.isFinite(nodata) && sample === nodata);
          values[gridRow * width + firstCol + col] = missing ? Number.NaN : sample * verticalFactor;
        }
      }
    }
  }

  if (verticalFactor !== 1) {
    warnings.push('GeoTIFF elevations were converted from feet to metres');
  }
  if (isFloat || bits === 32) {
    warnings.push(
      `${isFloat ? 'float' : '32-bit'} elevations are stored as whole metres (the grid is 16-bit)`,
    );
  }
  if (linearUnit === null && crs.kind !== 'geographic') {
    warnings.push('GeoTIFF declares no linear unit; the grid is taken as metres');
  }
  if (geographic) {
    warnings.push(
      'geographic raster: cell spacing is converted from degrees at the centre latitude',
    );
  }
  const result: HeightRasterSamples = {
    width,
    height,
    values,
    cellX,
    cellY,
    originX,
    originY,
    source: 'GeoTIFF heightmap',
    warnings,
  };
  if (geo) result.geo = geo;
  return result;
}
