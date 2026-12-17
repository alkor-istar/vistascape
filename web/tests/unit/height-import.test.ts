/**
 * Modern height-data import: the 16-bit PNG / GeoTIFF decoders and the scene
 * document they build. The text formats are covered by the Rust kernel tests
 * (`kernel/src/formats/heightdata.rs`), because their parser lives there.
 *
 * Spec: docs/formats/dem.md § Modern height-data import.
 */
import { describe, expect, it } from 'vitest';

import { menuDefinitions } from '@/app/layout/MenuBar';
import { MemoryBlobStore } from '@/io/blobStore';
import { documentFromHeight, type ParsedHeight } from '@/io/heightImport';
import { DEFAULT_PNG_CELL_SIZE, decodeGeoTiffHeight, decodePngHeight } from '@/io/heightImage';

// --- byte helpers -----------------------------------------------------------

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function u32(value: number): Uint8Array {
  return new Uint8Array([
    value & 0xff,
    (value >>> 8) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 24) & 0xff,
  ]);
}

function u32be(value: number): Uint8Array {
  return new Uint8Array([
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  ]);
}

async function deflate(bytes: Uint8Array): Promise<Uint8Array> {
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
  const compress = new CompressionStream('deflate') as unknown as TransformStream<
    Uint8Array,
    Uint8Array
  >;
  const stream = source.pipeThrough(compress);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      total += value.length;
    }
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

async function pngChunk(type: string, data: Uint8Array): Promise<Uint8Array> {
  const tag = new TextEncoder().encode(type);
  // The decoder ignores CRCs; 0 keeps the fixture builder small.
  return concat([u32be(data.length), tag, data, u32be(0)]);
}

/** A 16-bit greyscale PNG; `values` is file order (row 0 = north). */
async function buildPng(
  width: number,
  height: number,
  values: number[],
  options: { bitDepth?: number; colourType?: number } = {},
): Promise<Uint8Array> {
  const bitDepth = options.bitDepth ?? 16;
  const colourType = options.colourType ?? 0;
  const channels = colourType === 2 ? 3 : colourType === 6 ? 4 : colourType === 4 ? 2 : 1;
  const bytesPerSample = bitDepth === 16 ? 2 : 1;
  const rowBytes = width * channels * bytesPerSample;
  const raw = new Uint8Array(height * (1 + rowBytes));
  for (let row = 0; row < height; row += 1) {
    raw[row * (1 + rowBytes)] = 0; // filter type None
    for (let col = 0; col < width; col += 1) {
      const value = values[row * width + col] ?? 0;
      for (let channel = 0; channel < channels; channel += 1) {
        const at = row * (1 + rowBytes) + 1 + (col * channels + channel) * bytesPerSample;
        if (bytesPerSample === 2) {
          raw[at] = (value >>> 8) & 0xff;
          raw[at + 1] = value & 0xff;
        } else {
          raw[at] = value & 0xff;
        }
      }
    }
  }
  const ihdr = new Uint8Array(13);
  ihdr.set(u32be(width), 0);
  ihdr.set(u32be(height), 4);
  ihdr[8] = bitDepth;
  ihdr[9] = colourType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return concat([
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    await pngChunk('IHDR', ihdr),
    await pngChunk('IDAT', await deflate(raw)),
    await pngChunk('IEND', new Uint8Array(0)),
  ]);
}

// --- TIFF builder -----------------------------------------------------------

interface TagSpec {
  tag: number;
  /** TIFF field type (3 = SHORT, 4 = LONG, 12 = DOUBLE). */
  type: number;
  values: number[];
}

function tagBytes(type: number, values: number[]): Uint8Array {
  const size = type === 3 ? 2 : type === 4 ? 4 : 8;
  const out = new Uint8Array(values.length * size);
  const view = new DataView(out.buffer);
  values.forEach((value, index) => {
    if (type === 3) view.setUint16(index * 2, value, true);
    else if (type === 4) view.setUint32(index * 4, value, true);
    else view.setFloat64(index * 8, value, true);
  });
  return out;
}

/** One-strip little-endian GeoTIFF with a metric GeoKey directory. */
async function buildTiff(options: {
  width: number;
  height: number;
  values: number[];
  sampleFormat?: number;
  compression?: 1 | 8;
  tiled?: boolean;
  geoKeys?: number[];
  noGeoKeys?: boolean;
}): Promise<Uint8Array> {
  const { width, height } = options;
  const sampleFormat = options.sampleFormat ?? 1;
  const compression = options.compression ?? 1;

  let strip: Uint8Array;
  if (sampleFormat === 3) {
    strip = new Uint8Array(width * height * 4);
    const view = new DataView(strip.buffer);
    options.values.forEach((value, index) => view.setFloat32(index * 4, value, true));
  } else {
    strip = new Uint8Array(width * height * 2);
    const view = new DataView(strip.buffer);
    options.values.forEach((value, index) => {
      if (sampleFormat === 2) view.setInt16(index * 2, value, true);
      else view.setUint16(index * 2, value, true);
    });
  }
  if (compression === 8) strip = await deflate(strip);

  const geoKeys = options.geoKeys ?? [
    1, 1, 0, 5, 1024, 0, 1, 1, 1025, 0, 1, 1, 3076, 0, 1, 9001, 4099, 0, 1, 9001,
  ];
  const tags: TagSpec[] = [
    { tag: 256, type: 4, values: [width] },
    { tag: 257, type: 4, values: [height] },
    { tag: 258, type: 3, values: [sampleFormat === 3 ? 32 : 16] },
    { tag: 259, type: 3, values: [compression] },
    { tag: 262, type: 3, values: [1] },
    { tag: 273, type: 4, values: [0] }, // patched with the strip offset
    { tag: 277, type: 3, values: [1] },
    { tag: 278, type: 4, values: [height] },
    { tag: 279, type: 4, values: [strip.length] },
    { tag: 284, type: 3, values: [1] },
    { tag: 317, type: 3, values: [1] },
    { tag: 339, type: 3, values: [sampleFormat] },
    { tag: 33550, type: 12, values: [30, 30, 0] },
    { tag: 33922, type: 12, values: [0, 0, 0, 500000, 4000000, 0] },
  ];
  if (options.tiled) tags.push({ tag: 322, type: 3, values: [16] });
  if (!options.noGeoKeys) tags.push({ tag: 34735, type: 3, values: geoKeys });
  tags.sort((a, b) => a.tag - b.tag);

  const ifdOffset = 8;
  const ifdSize = 2 + tags.length * 12 + 4;
  let next = ifdOffset + ifdSize;
  const payloads = tags.map((spec) => tagBytes(spec.type, spec.values));
  const offsets = payloads.map((payload) => {
    if (payload.length <= 4) return null;
    const offset = next;
    next += payload.length;
    return offset;
  });
  const stripOffset = next;
  const stripIndex = tags.findIndex((spec) => spec.tag === 273);
  tags[stripIndex]!.values = [stripOffset];
  payloads[stripIndex] = tagBytes(4, [stripOffset]);

  const header = concat([
    new Uint8Array([0x49, 0x49]), // "II"
    new Uint8Array([42, 0]),
    u32(ifdOffset),
  ]);
  const ifd = concat([
    new Uint8Array([tags.length & 0xff, tags.length >> 8]),
    ...tags.map((spec, index) => {
      const payload = payloads[index]!;
      const field = new Uint8Array(4);
      if (payload.length <= 4) field.set(payload);
      else field.set(u32(offsets[index] ?? 0));
      return concat([
        new Uint8Array([spec.tag & 0xff, spec.tag >> 8]),
        new Uint8Array([spec.type & 0xff, spec.type >> 8]),
        u32(spec.values.length),
        field,
      ]);
    }),
    u32(0), // no next IFD
  ]);
  const extras = concat(payloads.filter((payload) => payload.length > 4));
  return concat([header, ifd, extras, strip]);
}

// --- PNG --------------------------------------------------------------------

describe('decodePngHeight', () => {
  it('flips the file rows so row 0 is south and uses the documented spacing', async () => {
    const png = await buildPng(3, 2, [1, 2, 3, 4, 5, 6]);
    const raster = await decodePngHeight(png);
    expect(raster.width).toBe(3);
    expect(raster.height).toBe(2);
    expect(raster.cellX).toBe(DEFAULT_PNG_CELL_SIZE);
    expect(raster.cellY).toBe(DEFAULT_PNG_CELL_SIZE);
    expect(raster.originX).toBe(0);
    expect(raster.originY).toBe(0);
    // The file's last row is the southern row.
    expect(Array.from(raster.values)).toEqual([4, 5, 6, 1, 2, 3]);
    expect(raster.warnings[0]).toContain('default');
  });

  it('rejects an 8-bit PNG', async () => {
    const png = await buildPng(2, 2, [1, 2, 3, 4], { bitDepth: 8 });
    await expect(decodePngHeight(png)).rejects.toThrow(/8-bit/);
  });

  it('rejects an RGB PNG', async () => {
    const png = await buildPng(2, 2, [1, 2, 3, 4], { colourType: 2 });
    await expect(decodePngHeight(png)).rejects.toThrow(/greyscale/);
  });

  it('rejects a file that is not a PNG', async () => {
    await expect(decodePngHeight(new Uint8Array([1, 2, 3]))).rejects.toThrow(/signature/);
  });
});

// --- GeoTIFF ----------------------------------------------------------------

describe('decodeGeoTiffHeight', () => {
  it('reads an uncompressed 16-bit strip, spacing and tiepoint', async () => {
    const tiff = await buildTiff({ width: 3, height: 2, values: [1, 2, 3, 4, 5, 6] });
    const raster = await decodeGeoTiffHeight(tiff);
    expect(raster.width).toBe(3);
    expect(raster.height).toBe(2);
    expect(raster.cellX).toBe(30);
    expect(raster.cellY).toBe(30);
    // PixelIsArea: the tiepoint is the corner, so the SW sample sits half a
    // cell in (500000 + 15, 4000000 − (2 − 0.5) · 30).
    expect(raster.originX).toBe(500015);
    expect(raster.originY).toBe(3999955);
    expect(Array.from(raster.values)).toEqual([4, 5, 6, 1, 2, 3]);
    expect(raster.source).toBe('GeoTIFF heightmap');
  });

  it('inflates a Deflate-compressed strip', async () => {
    const tiff = await buildTiff({
      width: 3,
      height: 2,
      values: [10, 20, 30, 40, 50, 60],
      compression: 8,
    });
    const raster = await decodeGeoTiffHeight(tiff);
    expect(Array.from(raster.values)).toEqual([40, 50, 60, 10, 20, 30]);
  });

  it('reads float32 samples (ported: float used to be rejected; see geotiff-geo.test.ts)', async () => {
    const tiff = await buildTiff({ width: 2, height: 2, values: [1, 2, 3, 4], sampleFormat: 3 });
    const raster = await decodeGeoTiffHeight(tiff);
    expect(Array.from(raster.values)).toEqual([3, 4, 1, 2]);
    expect(raster.warnings.join(' ')).toContain('whole metres');
  });

  it('rejects a tiled GeoTIFF that does not declare its tile length', async () => {
    const tiff = await buildTiff({ width: 2, height: 2, values: [1, 2, 3, 4], tiled: true });
    await expect(decodeGeoTiffHeight(tiff)).rejects.toThrow(/tile/);
  });

  it('reads a geographic GeoKey directory as degrees with a location', async () => {
    const tiff = await buildTiff({
      width: 2,
      height: 2,
      values: [1, 2, 3, 4],
      geoKeys: [1, 1, 0, 1, 1024, 0, 1, 2],
    });
    const raster = await decodeGeoTiffHeight(tiff);
    expect(raster.geo?.crs).toBe('EPSG:4326');
    expect(raster.originX).toBe(0);
  });
});

// --- menu wiring ------------------------------------------------------------

describe('File ▸ Import menu', () => {
  it('wires the four height formats and states the SDTS gap', () => {
    const file = menuDefinitions.find((menu) => menu.id === 'file');
    const importEntry = file?.items.find(
      (entry) => entry.kind === 'item' && entry.label === 'Import',
    );
    if (importEntry?.kind !== 'item') throw new Error('Import submenu is missing');
    const items = (importEntry.items ?? []).filter((entry) => entry.kind === 'item');
    const actions = items.map((entry) => (entry.kind === 'item' ? entry.action : undefined));
    expect(actions).toEqual([
      'import-esri-ascii',
      'import-usgs-ascii',
      undefined, // USGS SDTS: disabled, "(excluded — import ASCII or a heightmap)"
      'import-png16',
      'import-geotiff',
      'import-srtm',
      'import-terrarium',
      'import-online-tiles',
      undefined, // Elevations ▶ (F2 placeholders)
      undefined, // Ground Colors ▶ (F2 placeholders)
    ]);
    expect(items.map((entry) => (entry.kind === 'item' ? entry.label : ''))).toContain(
      'USGS SDTS DEM (.ddf)… (excluded — import ASCII or a heightmap)',
    );
  });
});

// --- document ---------------------------------------------------------------

function parsedHeight(): ParsedHeight {
  // Working 3 × 2 → the buffer is 5 × 4.
  const data = Int16Array.from({ length: 5 * 4 }, (_, index) => index);
  return {
    width: 3,
    height: 2,
    data,
    meta: {
      min: 100,
      max: 900,
      cellX: 30,
      cellY: 40,
      originX: 100.4,
      originY: 200.6,
      name: 'quad',
      format: 'ESRI ASCII grid',
      warnings: [],
      nodata: 0,
    },
  };
}

describe('documentFromHeight', () => {
  it('builds the imported source, spacing, origin and a framing camera', async () => {
    const blobs = new MemoryBlobStore();
    const parsed = parsedHeight();
    const document = await documentFromHeight(parsed, blobs, { name: 'My Grid.asc' });
    expect(document.settings.grid_size).toEqual([5, 4]);
    expect(document.settings.grid_spacing).toEqual([30, 40, 1]);
    expect(document.settings.origin).toEqual([100, 201, 0]);
    expect(document.settings.vertical_scale).toBe(1);
    expect(document.settings.sea_level).toBe(0);
    expect(document.settings.name[0]).toBe('quad');
    expect(document.terrain.source.kind).toBe('imported');
    if (document.terrain.source.kind !== 'imported') throw new Error('unreachable');
    expect(document.terrain.source.width).toBe(5);
    expect(document.terrain.source.height).toBe(4);
    expect(document.terrain.source.minElevation).toBe(100);
    expect(document.terrain.source.maxElevation).toBe(900);
    const bytes = await blobs.get(document.terrain.source.blobId);
    expect(bytes?.byteLength).toBe(5 * 4 * 2);
    // A bird's-eye camera above the highest sample, aimed at the grid centre.
    expect(document.settings.camera_position[1]).toBe(0);
    expect(document.settings.camera_position[2]).toBeGreaterThan(900);
    expect(document.settings.target_position[0]).toBe((3 * 30) / 2);
    expect(document.settings.target_position[1]).toBe((2 * 40) / 2);
    expect(document.settings.heading).toBeCloseTo(0, 6);
    expect(document.settings.pitch).toBeLessThan(0);
  });

  it('falls back to the file name and keeps the fixed size mode', async () => {
    const parsed = parsedHeight();
    parsed.meta.name = '';
    const base = await documentFromHeight(parsedHeight(), new MemoryBlobStore());
    base.settings.landscape_size_mode = 2;
    const document = await documentFromHeight(parsed, new MemoryBlobStore(), {
      name: 'folder/topo.PNG',
      base,
    });
    expect(document.settings.name[0]).toBe('topo');
    expect(document.settings.landscape_size_mode).toBe(2);
  });
});
