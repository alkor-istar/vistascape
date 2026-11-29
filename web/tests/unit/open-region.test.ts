/**
 * File ▸ Open Region… (T3): tile layout inference, the one-row/column overlap
 * assembly, the mismatch rejections and the menu wiring.
 *
 * The overlap rule comes from the tile writer (257² tiles at 256-cell steps, one
 * shared row/column) and the renderer's Open Region loader (which reads
 * `w−1 × h−1`); see docs/formats/dem.md § Region assembly. Everything here is
 * pure: the kernel round trip is covered by the existing height-grid tests.
 */
import { describe, expect, it, vi } from 'vitest';

import { menuDefinitions } from '@/app/layout/MenuBar';
import { openFiles } from '@/io/fileAccess';
import {
  NODATA_SAMPLE,
  assembleRegion,
  describeRegion,
  inferRegionLayout,
  sniffHeightFile,
} from '@/io/region';
import type { RegionTile } from '@/io/region';
import { heightValuesFromSamples } from '@/io/heightImport';

/** The format's tile size: 257 samples = 256 cells plus one shared edge. */
const TILE = 257;
const STEP = TILE - 1;

/** A unique, in-range elevation for a global region sample. */
function heightAt(row: number, col: number): number {
  return row * 50 + col;
}

/** A 257² tile whose samples already follow the global region values. */
function tile(row: number, col: number, overrides: Partial<RegionTile> = {}): RegionTile {
  const baseRow = row * STEP;
  const baseCol = col * STEP;
  const samples = new Int16Array(TILE * TILE);
  for (let y = 0; y < TILE; y += 1) {
    for (let x = 0; x < TILE; x += 1) {
      samples[y * TILE + x] = heightAt(baseRow + y, baseCol + x);
    }
  }
  return {
    name: `region_${row + 1}_${col + 1}.dem`,
    width: TILE,
    height: TILE,
    samples,
    cellX: 30,
    cellY: 30,
    // Every tile carries the *region's* SW corner, not its own (a format quirk).
    originX: 500000,
    originY: 4000000,
    unit: 'metres',
    format: 'Vista DEM tile',
    warnings: [],
    ...overrides,
  };
}

/** Every assembled sample must equal the analytic region value. */
function countMismatches(region: ReturnType<typeof assembleRegion>): number {
  let mismatches = 0;
  for (let row = 0; row < region.height; row += 1) {
    for (let col = 0; col < region.width; col += 1) {
      if (region.samples[row * region.width + col] !== heightAt(row, col)) mismatches += 1;
    }
  }
  return mismatches;
}

describe('assembleRegion: the one-row/column overlap', () => {
  it('assembles a 2 × 2 tile set without duplicating the seams', () => {
    const region = assembleRegion([tile(0, 0), tile(0, 1), tile(1, 0), tile(1, 1)]);
    // 2 tiles of 257 samples sharing one row/column: 2·256 + 1, not 2·257.
    expect(region.width).toBe(2 * TILE - 1);
    expect(region.height).toBe(2 * TILE - 1);
    expect(countMismatches(region)).toBe(0);
    // Row 0 around the first vertical seam: each global sample once, no doubled
    // line and no one-sample shift.
    const row = region.samples.subarray(0, region.width);
    expect(row[255]).toBe(heightAt(0, 255));
    expect(row[256]).toBe(heightAt(0, 256));
    expect(row[257]).toBe(heightAt(0, 257));
    expect(row.filter((value) => value === heightAt(0, 256))).toHaveLength(1);
    // The horizontal seam is equally single.
    const column = Array.from(
      { length: region.height },
      (_, y) => region.samples[y * region.width],
    );
    expect(column.filter((value) => value === heightAt(256, 0))).toHaveLength(1);
    expect(region.layout.source).toBe('filename');
    expect(region.layout.rows).toBe(2);
    expect(region.layout.cols).toBe(2);
    expect(region.min).toBe(heightAt(0, 0));
    expect(region.max).toBe(heightAt(512, 512));
  });

  it('assembles a 1 × 3 strip by tile names', () => {
    const tiles = [5, 6, 7].map((column, index) => ({
      ...tile(0, index),
      name: `ridge_010_${column}.dem`,
    }));
    const region = assembleRegion(tiles);
    expect(region.layout).toMatchObject({ rows: 1, cols: 3, source: 'filename', base: 'ridge' });
    expect(region.width).toBe(3 * TILE - 2);
    expect(region.height).toBe(TILE);
    expect(countMismatches(region)).toBe(0);
    const row = region.samples.subarray(0, region.width);
    // Both seams single.
    expect(row.filter((value) => value === heightAt(0, 256))).toHaveLength(1);
    expect(row.filter((value) => value === heightAt(0, 512))).toHaveLength(1);
  });

  it('keeps a single tile intact (normal import behaviour)', () => {
    const region = assembleRegion([tile(0, 0)]);
    expect(region.width).toBe(TILE);
    expect(region.height).toBe(TILE);
    expect(region.layout.source).toBe('single');
    expect(countMismatches(region)).toBe(0);
    expect(region.name).toBe('region');
    expect(describeRegion(region)).toContain('1 tile (single tile)');
  });

  it('infers the layout from distinct tile origins when names carry no row/col', () => {
    const origins = (row: number, col: number) => ({
      originX: 500000 + col * STEP * 30,
      originY: 4000000 + row * STEP * 30,
    });
    const tiles = [
      { ...tile(0, 0, origins(0, 0)), name: 'a.dem' },
      { ...tile(0, 1, origins(0, 1)), name: 'b.dem' },
      { ...tile(1, 0, origins(1, 0)), name: 'c.dem' },
      { ...tile(1, 1, origins(1, 1)), name: 'd.dem' },
    ];
    const layout = inferRegionLayout(tiles);
    expect(layout.source).toBe('origin');
    expect(layout.grid[0]![1]!.name).toBe('b.dem');
    expect(layout.grid[1]![0]!.name).toBe('c.dem');
    const region = assembleRegion(tiles);
    expect(countMismatches(region)).toBe(0);
    expect(region.originX).toBe(500000);
    expect(region.originY).toBe(4000000);
  });

  it('keeps the no-data sentinel through the assembly', () => {
    const west = tile(0, 0);
    const east = tile(0, 1);
    // The shared seam sample is no-data on both sides (so the pieces agree).
    west.samples[3 * TILE + (TILE - 1)] = NODATA_SAMPLE;
    east.samples[3 * TILE] = NODATA_SAMPLE;
    const region = assembleRegion([west, east]);
    expect(region.samples[3 * region.width + (TILE - 1)]).toBe(NODATA_SAMPLE);
    // The sentinel is skipped by the range scan.
    expect(region.min).toBe(0);
  });
});

describe('assembleRegion: rejections', () => {
  it('rejects mixed sample spacings', () => {
    expect(() => assembleRegion([tile(0, 0), tile(0, 1, { cellX: 25 })])).toThrow(
      /same sample spacing/,
    );
  });

  it('rejects mixed tile sizes', () => {
    const small = { ...tile(0, 1), width: 129, height: 129, samples: new Int16Array(129 * 129) };
    expect(() => assembleRegion([tile(0, 0), small])).toThrow(/same sample size/);
  });

  it('rejects mixed units', () => {
    expect(() => assembleRegion([tile(0, 0), tile(0, 1, { unit: 'feet' })])).toThrow(/units/);
  });

  it('rejects origins that do not line up with the named layout', () => {
    const east = tile(0, 1, { originX: 500100 });
    expect(() => assembleRegion([tile(0, 0), east])).toThrow(/origins are inconsistent/);
  });

  it('rejects a mismatched seam instead of baking a broken landscape', () => {
    const east = tile(0, 1);
    east.samples[5 * TILE] = heightAt(5, STEP) + 7;
    expect(() => assembleRegion([tile(0, 0), east])).toThrow(/shared edge/);
  });

  it('rejects an incomplete tile layout', () => {
    const tiles = [
      { ...tile(0, 0), name: 'region_1_1.dem' },
      { ...tile(0, 2), name: 'region_1_3.dem' },
    ];
    expect(() => assembleRegion(tiles)).toThrow(/complete 1 × 3 region.*row 1, column 2/);
  });

  it('rejects two tiles claiming one position', () => {
    expect(() => assembleRegion([tile(0, 0), tile(0, 1, { name: 'region_1_1.dem' })])).toThrow(
      /two tiles claim/,
    );
  });

  it('rejects a set whose layout cannot be inferred', () => {
    const tiles = [
      { ...tile(0, 0), name: 'a.dem' },
      { ...tile(0, 1), name: 'b.dem' },
    ];
    expect(() => assembleRegion(tiles)).toThrow(/cannot infer the tiling/);
  });
});

describe('sniffHeightFile', () => {
  const ascii = (text: string): Uint8Array => new TextEncoder().encode(text);

  function usgsHeader(): Uint8Array {
    const bytes = new Uint8Array(864);
    bytes.fill(0x20);
    bytes.set(ascii('     1'), 150); // elevation pattern
    bytes.set(ascii('     1'), 156); // UTM
    return bytes;
  }

  it('recognises the supported region tile contents', () => {
    expect(sniffHeightFile(ascii('Vista DEM File'))).toBe('vista');
    expect(sniffHeightFile(ascii('VP4 DEM File'))).toBe('vista');
    expect(sniffHeightFile(usgsHeader())).toBe('usgs-ascii');
    expect(sniffHeightFile(ascii('ncols 3\nnrows 2\ncellsize 30\n1 2 3\n4 5 6\n'))).toBe(
      'esri-ascii',
    );
    expect(sniffHeightFile(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(
      'png16',
    );
    expect(sniffHeightFile(new Uint8Array([0x49, 0x49, 42, 0]))).toBe('geotiff');
    expect(sniffHeightFile(new Uint8Array([0x4d, 0x4d, 0, 42]))).toBe('geotiff');
  });

  it('returns null for something that is not a height tile', () => {
    expect(sniffHeightFile(ascii('hello world'))).toBeNull();
    expect(sniffHeightFile(new Uint8Array())).toBeNull();
  });
});

describe('openFiles (the multi-file picker)', () => {
  type PickerGlobal = { showOpenFilePicker?: unknown };

  it('returns every picked file with its bytes', async () => {
    const handle = (name: string, ...bytes: number[]) => ({
      name,
      getFile: async () => ({
        name,
        arrayBuffer: async () => new Uint8Array(bytes).buffer,
      }),
    });
    (globalThis as PickerGlobal).showOpenFilePicker = vi.fn(async () => [
      handle('region_1_1.dem', 1, 2),
      handle('region_1_2.dem', 3, 4, 5),
    ]);
    try {
      const files = await openFiles('.dem', 'tiles');
      expect(files.map((file) => file.name)).toEqual(['region_1_1.dem', 'region_1_2.dem']);
      expect(Array.from(files[0]!.bytes)).toEqual([1, 2]);
      expect(Array.from(files[1]!.bytes)).toEqual([3, 4, 5]);
    } finally {
      delete (globalThis as PickerGlobal).showOpenFilePicker;
    }
  });

  it('treats AbortError as a cancelled picker', async () => {
    (globalThis as PickerGlobal).showOpenFilePicker = vi.fn(async () => {
      throw new DOMException('cancelled', 'AbortError');
    });
    try {
      await expect(openFiles('.dem', 'tiles')).resolves.toEqual([]);
    } finally {
      delete (globalThis as PickerGlobal).showOpenFilePicker;
    }
  });
});

describe('File ▸ Open Region menu wiring', () => {
  it('wires Open Region… to the open-region action', () => {
    const file = menuDefinitions.find((menu) => menu.id === 'file');
    const region = file?.items.find(
      (entry) => entry.kind === 'item' && entry.label === 'Open Region…',
    );
    if (region?.kind !== 'item') throw new Error('Open Region… is missing from the File menu');
    expect(region.action).toBe('open-region');
  });
});

describe('heightValuesFromSamples', () => {
  it('hands the no-data sentinel to the kernel as NaN, keeping heights exact', () => {
    const values = heightValuesFromSamples(Int16Array.from([NODATA_SAMPLE, -5, 0, 32767]));
    expect(Number.isNaN(values[0])).toBe(true);
    expect(Array.from(values.subarray(1))).toEqual([-5, 0, 32767]);
  });
});
