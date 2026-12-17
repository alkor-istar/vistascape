/**
 * U9: real-world DEM import with location. Pure decoders only (GeoKeys and UTM,
 * tiled/LZW/float GeoTIFF, SRTM, Terrarium, region assembly of abutting tiles,
 * the online tile helpers and the `document.geo` model); the kernel-backed
 * legacy-drop check lives in `geo-legacy-drop.test.ts`.
 */
import { zlibSync } from 'fflate';
import { describe, expect, it } from 'vitest';

import { DEFAULT_FEATURE_SETTINGS } from '@/app/featureSettings';
import {
  latLonToUtm,
  resolveCrs,
  utmToLatLon,
  utmZoneOfEpsg,
  parseGeoKeyDirectory,
} from '@/io/geoKeys';
import { decodeGeoTiffHeight, decodeLzw } from '@/io/heightImage';
import { documentFromHeight, summariseHeight, type ParsedHeight } from '@/io/heightImport';
import { MemoryBlobStore } from '@/io/blobStore';
import {
  DEFAULT_TILE_TEMPLATE,
  MAX_ONLINE_TILES,
  decodeTerrariumPixels,
  fetchTiles,
  mercatorTileXY,
  onlineAreaName,
  parseCoordinates,
  planArea,
  requestProblem,
  resampleArea,
  sourceMetresAt,
  templateProblem,
  tileUrl,
  type TerrariumPixels,
} from '@/io/onlineTiles';
import { assembleRegion, sniffHeightFile, type RegionTile } from '@/io/region';
import { decodeSrtm, parseSrtmName, srtmSideOf } from '@/io/srtm';
import {
  decodeTerrarium,
  mercatorMetresPerPixel,
  mercatorTileCentre,
  parseTerrariumName,
} from '@/io/terrarium';
import { harmoniseTerrariumTiles } from '@/io/regionTiles';
import { migrateDocument, migrateGeo, createDefaultDocument } from '@/scene/document';
import { latLonAt, metresPerDegree } from '@/scene/geo';
import { documentFromNative, documentToNative } from '@/scene/native';
import { areaOfPatchPath, createSceneStore } from '@/scene/store';

import { buildTiff, lzwEncode } from './helpers/tiff';

/** Row-major file-order ramp: value = row * 100 + col. */
function ramp(width: number, height: number): number[] {
  return Array.from({ length: width * height }, (_, index) => {
    const row = Math.floor(index / width);
    return row * 100 + (index % width);
  });
}

/** The raster's values in grid order (row 0 = south) for a file-order ramp. */
function gridOrder(width: number, height: number): number[] {
  const out: number[] = [];
  for (let row = height - 1; row >= 0; row -= 1) {
    for (let col = 0; col < width; col += 1) out.push(row * 100 + col);
  }
  return out;
}

// --- GeoKeys and UTM ---------------------------------------------------------

describe('GeoKey interpretation', () => {
  const keys = (flat: number[]) => {
    const map = parseGeoKeyDirectory(flat);
    return (key: number) => map.get(key) ?? null;
  };

  it('reads EPSG 4326 and a UTM zone, north and south', () => {
    expect(resolveCrs(keys([1, 1, 0, 2, 1024, 0, 1, 2, 2048, 0, 1, 4326]))).toEqual({
      kind: 'geographic',
      label: 'EPSG:4326',
    });
    expect(resolveCrs(keys([1, 1, 0, 2, 1024, 0, 1, 1, 3072, 0, 1, 32632]))).toMatchObject({
      kind: 'utm',
      zone: 32,
      south: false,
    });
    expect(resolveCrs(keys([1, 1, 0, 2, 1024, 0, 1, 1, 3072, 0, 1, 32756]))).toMatchObject({
      kind: 'utm',
      zone: 56,
      south: true,
    });
    expect(utmZoneOfEpsg(26910)).toEqual({ zone: 10, south: false });
    expect(utmZoneOfEpsg(25832)).toEqual({ zone: 32, south: false });
  });

  it('reports other projections as unsupported rather than guessing', () => {
    expect(resolveCrs(keys([1, 1, 0, 2, 1024, 0, 1, 1, 3072, 0, 1, 3857]))).toEqual({
      kind: 'unsupported',
      label: 'EPSG:3857',
    });
    expect(resolveCrs(() => null)).toEqual({ kind: 'none' });
  });

  it('round-trips UTM through WGS84 to the millimetre', () => {
    for (const [zone, south, lat, lon] of [
      [32, false, 46.5, 7.5],
      [10, false, 37.77, -122.42],
      [56, true, -33.86, 151.21],
    ] as const) {
      const { easting, northing } = latLonToUtm(zone, south, lat, lon);
      const back = utmToLatLon(zone, south, easting, northing);
      expect(back.lat).toBeCloseTo(lat, 8);
      expect(back.lon).toBeCloseTo(lon, 8);
    }
  });

  it('puts the central meridian at 500000 m easting', () => {
    const { easting, northing } = latLonToUtm(32, false, 0, 9);
    expect(easting).toBeCloseTo(500000, 3);
    expect(northing).toBeCloseTo(0, 3);
    // Quito-ish control point: 0°, 78.5°W is zone 17, 0.0 N.
    const origin = utmToLatLon(32, false, 500000, 5_000_000);
    expect(origin.lon).toBeCloseTo(9, 8);
    expect(origin.lat).toBeCloseTo(45.15, 1);
  });
});

describe('scene/geo helpers', () => {
  it('converts degrees to metres with cos(lat)', () => {
    const equator = metresPerDegree(0);
    const sixty = metresPerDegree(60);
    expect(equator.lon).toBeCloseTo(111319.5, 0);
    expect(sixty.lon / equator.lon).toBeCloseTo(0.5, 2);
    expect(equator.lat).toBeCloseTo(110574, -1);
  });

  it('maps a model point to a latitude/longitude around the centre', () => {
    const geo = {
      lat: 46.5,
      lon: 7.5,
      crs: 'EPSG:4326',
      cellMetres: [30, 30],
      northUp: true,
      source: '',
    } as const;
    // A 102 × 102 buffer is a 100-cell working grid at 30 m: the centre is (1500, 1500).
    const settings = { grid_size: [102, 102], grid_spacing: [30, 30, 1] } as never;
    const centre = latLonAt({ ...geo, cellMetres: [30, 30] }, settings, 1500, 1500)!;
    expect(centre.lat).toBeCloseTo(46.5, 9);
    expect(centre.lon).toBeCloseTo(7.5, 9);
    const north = latLonAt({ ...geo, cellMetres: [30, 30] }, settings, 1500, 1500 + 1000)!;
    expect(north.lat).toBeGreaterThan(46.5);
    expect(latLonAt({ ...geo, northUp: false, cellMetres: [30, 30] }, settings, 0, 0)).toBeNull();
  });
});

// --- GeoTIFF: tiles, LZW, float, GeoKeys --------------------------------------

describe('LZW', () => {
  it('round-trips data that grows the code width past 9, 10 and 11 bits', () => {
    const data = Uint8Array.from({ length: 6000 }, (_, index) => (index * 7 + (index >> 5)) & 0xff);
    expect(Array.from(decodeLzw(lzwEncode(data), data.length))).toEqual(Array.from(data));
  });

  it('round-trips a run of one byte (the KwKwK case)', () => {
    const data = new Uint8Array(1500).fill(5);
    expect(Array.from(decodeLzw(lzwEncode(data), data.length))).toEqual(Array.from(data));
  });
});

describe('decodeGeoTiffHeight extensions', () => {
  it('reads an LZW tiled GeoTIFF with horizontal predictor and padded edge tiles', async () => {
    const tiff = buildTiff({
      width: 20,
      height: 18,
      values: ramp(20, 18),
      compression: 5,
      predictor: 2,
      tile: { width: 16, height: 16 },
    });
    const raster = await decodeGeoTiffHeight(tiff);
    expect(raster.width).toBe(20);
    expect(raster.height).toBe(18);
    expect(Array.from(raster.values)).toEqual(gridOrder(20, 18));
  });

  it('reads Deflate strips of 32-bit integers (big-endian) with several strips', async () => {
    const tiff = buildTiff({
      width: 5,
      height: 7,
      values: ramp(5, 7),
      bits: 32,
      sampleFormat: 2,
      compression: 8,
      rowsPerStrip: 3,
      big: true,
    });
    const raster = await decodeGeoTiffHeight(tiff);
    expect(Array.from(raster.values)).toEqual(gridOrder(5, 7));
    expect(raster.warnings.join(' ')).toContain('32-bit');
  });

  it.each([
    ['little-endian', false],
    ['big-endian', true],
  ])('reads float32 with the floating-point predictor (%s)', async (_label, big) => {
    const values = Array.from({ length: 6 * 5 }, (_, index) => index * 1.5 - 20.25);
    const tiff = buildTiff({
      width: 6,
      height: 5,
      values,
      bits: 32,
      sampleFormat: 3,
      compression: 5,
      predictor: 3,
      big,
      tile: { width: 4, height: 4 },
    });
    const raster = await decodeGeoTiffHeight(tiff);
    const expected: number[] = [];
    for (let row = 4; row >= 0; row -= 1) {
      for (let col = 0; col < 6; col += 1) expected.push(Math.fround(values[row * 6 + col]!));
    }
    expect(Array.from(raster.values)).toEqual(expected);
    expect(raster.warnings.join(' ')).toContain('whole metres');
  });

  it('maps GDAL_NODATA and non-finite floats to no-data (NaN)', async () => {
    const tiff = buildTiff({
      width: 3,
      height: 2,
      values: [10, -9999, Number.NaN, 4, 5, 6],
      bits: 32,
      sampleFormat: 3,
      nodata: '-9999',
    });
    const raster = await decodeGeoTiffHeight(tiff);
    expect(raster.values[3]).toBe(10);
    expect(raster.values[4]).toBeNaN();
    expect(raster.values[5]).toBeNaN();
  });

  it('reads a geographic raster: degrees become metres at the centre latitude', async () => {
    const tiff = buildTiff({
      width: 11,
      height: 11,
      values: ramp(11, 11),
      scale: [0.001, 0.001],
      // Pixel corner of the top-left sample: 7.0°E, 46.51°N, so the centre sample is 46.5045 N / 7.0055 E.
      tiepoint: [0, 0, 0, 7.0, 46.51, 0],
      geoKeys: [1, 1, 0, 3, 1024, 0, 1, 2, 1025, 0, 1, 1, 2048, 0, 1, 4326],
    });
    const raster = await decodeGeoTiffHeight(tiff);
    expect(raster.geo?.crs).toBe('EPSG:4326');
    expect(raster.geo?.lat).toBeCloseTo(46.5045, 6);
    expect(raster.geo?.lon).toBeCloseTo(7.0055, 6);
    const per = metresPerDegree(46.5045);
    expect(raster.cellX).toBeCloseTo(0.001 * per.lon, 6);
    expect(raster.cellY).toBeCloseTo(0.001 * per.lat, 6);
    // cellX < cellY away from the equator.
    expect(raster.cellX).toBeLessThan(raster.cellY);
    expect(raster.originX).toBe(0);
  });

  it('reads a UTM raster and locates it', async () => {
    const e = 380000;
    const n = 5150000;
    const tiff = buildTiff({
      width: 4,
      height: 4,
      values: ramp(4, 4),
      tiepoint: [0, 0, 0, e, n, 0],
      geoKeys: [1, 1, 0, 4, 1024, 0, 1, 1, 1025, 0, 1, 1, 3072, 0, 1, 32632, 3076, 0, 1, 9001],
    });
    const raster = await decodeGeoTiffHeight(tiff);
    expect(raster.cellX).toBe(30);
    expect(raster.geo?.crs).toBe('EPSG:32632 (UTM 32N)');
    const expected = utmToLatLon(32, false, e + 60, n - 60);
    expect(raster.geo?.lat).toBeCloseTo(expected.lat, 9);
    expect(raster.geo?.lon).toBeCloseTo(expected.lon, 9);
  });

  it('imports an unsupported CRS without a location and says so', async () => {
    const tiff = buildTiff({
      width: 3,
      height: 3,
      values: ramp(3, 3),
      geoKeys: [1, 1, 0, 4, 1024, 0, 1, 1, 1025, 0, 1, 1, 3072, 0, 1, 3857, 3076, 0, 1, 9001],
    });
    const raster = await decodeGeoTiffHeight(tiff);
    expect(raster.geo).toBeUndefined();
    expect(raster.warnings.join(' ')).toContain(
      'unsupported CRS (EPSG:3857), imported without location',
    );
  });
});

// --- SRTM ---------------------------------------------------------------------

describe('SRTM .hgt', () => {
  /** A 1201² tile built in memory: elevation = row * 3 + col % 7, one void. */
  function hgt(): Uint8Array {
    const side = 1201;
    const bytes = new Uint8Array(side * side * 2);
    const view = new DataView(bytes.buffer);
    for (let row = 0; row < side; row += 1) {
      for (let col = 0; col < side; col += 1) {
        view.setInt16((row * side + col) * 2, (row * 3 + (col % 7)) | 0, false);
      }
    }
    view.setInt16(0, -32768, false);
    return bytes;
  }

  it('parses the tile corner from the file name', () => {
    expect(parseSrtmName('N46E007.hgt')).toEqual({ lat: 46, lon: 7 });
    expect(parseSrtmName('/data/s12w071.HGT')).toEqual({ lat: -12, lon: -71 });
    expect(parseSrtmName('terrain.hgt')).toBeNull();
    expect(srtmSideOf(1201 * 1201 * 2)).toBe(1201);
    expect(srtmSideOf(3601 * 3601 * 2)).toBe(3601);
    expect(srtmSideOf(100)).toBeNull();
  });

  it('decodes big-endian samples north-first into a south-first grid with metre spacing', () => {
    const raster = decodeSrtm(hgt(), 'N46E007.hgt');
    expect(raster.width).toBe(1201);
    // File row 0 (north) is the last grid row; its first sample was the void.
    expect(raster.values[1200 * 1201]).toBeNaN();
    expect(raster.values[1200 * 1201 + 1]).toBe(1);
    // File row 1200 (south) is grid row 0.
    expect(raster.values[0]).toBe(3600 + 0);
    const per = metresPerDegree(46.5);
    expect(raster.cellX).toBeCloseTo(per.lon / 1200, 6);
    expect(raster.cellY).toBeCloseTo(per.lat / 1200, 6);
    expect(raster.geo).toMatchObject({ lat: 46.5, lon: 7.5, crs: 'EPSG:4326' });
  });

  it('imports a nameless tile without a location', () => {
    const raster = decodeSrtm(hgt(), 'tile.hgt');
    expect(raster.geo).toBeUndefined();
    expect(raster.warnings.join(' ')).toContain('without location');
  });

  it('is sniffed by its exact size and refuses other sizes', () => {
    expect(sniffHeightFile(hgt())).toBe('srtm');
    expect(() => decodeSrtm(new Uint8Array(10), 'N00E000.hgt')).toThrow(/not an SRTM tile/);
  });

  it('neighbouring tiles share an edge and assemble by origin', () => {
    const west = decodeSrtm(hgt(), 'N46E007.hgt');
    const east = decodeSrtm(hgt(), 'N46E008.hgt');
    expect(east.originX - west.originX).toBeCloseTo((west.width - 1) * west.cellX, 6);
  });
});

// --- Terrarium ----------------------------------------------------------------

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** An 8-bit RGB PNG from `[r, g, b]` pixels in file order, encoded with fflate. */
function rgbPng(width: number, height: number, pixels: [number, number, number][]): Uint8Array {
  const raw = new Uint8Array(height * (1 + width * 3));
  for (let row = 0; row < height; row += 1) {
    for (let col = 0; col < width; col += 1) {
      raw.set(pixels[row * width + col]!, row * (1 + width * 3) + 1 + col * 3);
    }
  }
  const chunk = (type: string, data: Uint8Array): Uint8Array => {
    const body = new Uint8Array(4 + data.length);
    body.set(new TextEncoder().encode(type), 0);
    body.set(data, 4);
    const out = new Uint8Array(12 + data.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, data.length);
    out.set(body, 4);
    view.setUint32(8 + data.length, crc32(body));
    return out;
  };
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const parts = [
    Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlibSync(raw)),
    chunk('IEND', new Uint8Array(0)),
  ];
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** Terrarium pixel for `metres`. */
function terrariumPixel(metres: number): [number, number, number] {
  const value = metres + 32768;
  return [Math.floor(value / 256), Math.floor(value) % 256, Math.floor((value % 1) * 256)];
}

describe('Terrarium', () => {
  it('reads the tile address from the file name', () => {
    expect(parseTerrariumName('12_2146_1458.png')).toEqual({ z: 12, x: 2146, y: 1458 });
    expect(parseTerrariumName('tiles/z10_x535_y361.png')).toEqual({ z: 10, x: 535, y: 361 });
    expect(parseTerrariumName('map.png')).toBeNull();
    // x out of range for the zoom.
    expect(parseTerrariumName('3_9_1.png')).toBeNull();
  });

  it('decodes a 2 x 2 tile (R*256 + G + B/256 - 32768), north row first', async () => {
    const png = rgbPng(2, 2, [
      terrariumPixel(100),
      terrariumPixel(250),
      terrariumPixel(-5),
      terrariumPixel(0),
    ]);
    expect(sniffHeightFile(png)).toBe('terrarium');
    const raster = await decodeTerrarium(png, '10_535_361.png');
    // The file's last row is south.
    expect(Array.from(raster.values)).toEqual([-5, 0, 100, 250]);
    const centre = mercatorTileCentre({ z: 10, x: 535, y: 361 });
    expect(raster.geo?.lat).toBeCloseTo(centre.lat, 9);
    expect(raster.geo?.lon).toBeCloseTo(centre.lon, 9);
    expect(raster.cellX).toBeCloseTo(mercatorMetresPerPixel(10, 2, centre.lat), 9);
    expect(raster.abutting).toBe(true);
  });

  it('keeps fractional blue-channel metres by rounding to the nearest metre', async () => {
    const png = rgbPng(2, 2, [
      terrariumPixel(10.6),
      terrariumPixel(10.4),
      terrariumPixel(0),
      terrariumPixel(0),
    ]);
    const raster = await decodeTerrarium(png, '5_1_1.png');
    expect(Array.from(raster.values)).toEqual([0, 0, 11, 10]);
  });

  it('imports without a location when the name has no tile address', async () => {
    const raster = await decodeTerrarium(
      rgbPng(2, 2, [terrariumPixel(1), terrariumPixel(2), terrariumPixel(3), terrariumPixel(4)]),
      'x.png',
    );
    expect(raster.geo).toBeUndefined();
    expect(raster.warnings.join(' ')).toContain('without location');
  });

  it('rejects a 16-bit greyscale PNG as a Terrarium tile', async () => {
    const grey = Uint8Array.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0,
      1, 0, 0, 0, 1, 16, 0, 0, 0, 0, 0, 0, 0, 0,
    ]);
    await expect(decodeTerrarium(grey, '1_0_0.png')).rejects.toThrow(/8-bit RGB/);
  });
});

// --- Region assembly of abutting tiles ----------------------------------------

function terrariumRegionTile(x: number, y: number, fill: number): RegionTile {
  const tile = { z: 8, x, y };
  const centre = mercatorTileCentre(tile);
  return {
    name: `8_${x}_${y}.png`,
    width: 4,
    height: 4,
    samples: new Int16Array(16).fill(fill),
    cellX: 100,
    cellY: 100,
    originX: 0,
    originY: 0,
    unit: 'metres',
    format: 'Terrarium tile',
    warnings: [],
    abutting: true,
    mercator: tile,
    geo: { lat: centre.lat, lon: centre.lon, crs: 'EPSG:3857 (Web Mercator tiles)', source: 'T' },
  };
}

describe('Terrarium tile sets', () => {
  it('assembles abutting tiles without dropping a row and averages the location', () => {
    const tiles = [
      terrariumRegionTile(10, 20, 1), // north-west
      terrariumRegionTile(11, 20, 2), // north-east
      terrariumRegionTile(10, 21, 3), // south-west
      terrariumRegionTile(11, 21, 4), // south-east
    ];
    harmoniseTerrariumTiles(tiles);
    // One spacing for the whole set.
    expect(new Set(tiles.map((tile) => tile.cellX)).size).toBe(1);
    const region = assembleRegion(tiles);
    expect(region.width).toBe(8);
    expect(region.height).toBe(8);
    expect(region.layout.source).toBe('origin');
    // Row 0 is south: the south-west tile (3) is bottom-left, the north-east (2) top-right.
    expect(region.samples[0]).toBe(3);
    expect(region.samples[7]).toBe(4);
    expect(region.samples[7 * 8]).toBe(1);
    expect(region.samples[7 * 8 + 7]).toBe(2);
    const lats = tiles.map((tile) => tile.geo!.lat);
    expect(region.geo?.lat).toBeCloseTo(lats.reduce((a, b) => a + b, 0) / 4, 9);
  });

  it('refuses tiles at different zoom levels', () => {
    const a = terrariumRegionTile(10, 20, 1);
    const b = terrariumRegionTile(11, 20, 1);
    b.mercator = { z: 9, x: 11, y: 20 };
    expect(() => harmoniseTerrariumTiles([a, b])).toThrow(/different zoom/);
  });

  it('reports a missing tile in the block', () => {
    const tiles = [terrariumRegionTile(10, 20, 1), terrariumRegionTile(12, 20, 1)];
    harmoniseTerrariumTiles(tiles);
    expect(() => assembleRegion(tiles)).toThrow(/complete|missing/);
  });
});

// --- Online fetch -----------------------------------------------------------------

describe('online elevation tiles', () => {
  it('defaults to the AWS Terrain Tiles template and stays switchable', () => {
    expect(DEFAULT_FEATURE_SETTINGS.onlineDem).toBe(true);
    expect(DEFAULT_FEATURE_SETTINGS.demTileTemplate).toBe(DEFAULT_TILE_TEMPLATE);
    expect(templateProblem(DEFAULT_TILE_TEMPLATE)).toBeNull();
    expect(templateProblem('')).toMatch(/Enter a tile URL template/);
  });

  it('validates the template', () => {
    expect(templateProblem('https://example.test/{z}/{x}/{y}.png')).toBeNull();
    expect(templateProblem('https://example.test/{z}/{x}.png')).toMatch(/\{y\}/);
    expect(templateProblem('ftp://example.test/{z}/{x}/{y}')).toMatch(/http/);
    expect(templateProblem('not a url {z}{x}{y}')).toMatch(/valid URL/);
    expect(tileUrl('https://t.test/{z}/{x}/{y}.png', { z: 3, x: 4, y: 5 })).toBe(
      'https://t.test/3/4/5.png',
    );
  });

  it('parses pasted coordinates', () => {
    expect(parseCoordinates('46.5577, 7.9814')).toEqual({ lat: 46.5577, lon: 7.9814 });
    expect(parseCoordinates('  -33.86 151.21 ')).toEqual({ lat: -33.86, lon: 151.21 });
    expect(parseCoordinates('46.5577°N 7.9814°W')).toEqual({ lat: 46.5577, lon: -7.9814 });
    expect(parseCoordinates('12.5 S, 70 E')).toEqual({ lat: -12.5, lon: 70 });
    // Longitude first, with hemispheres.
    expect(parseCoordinates('7.98 E, 46.55 N')).toEqual({ lat: 46.55, lon: 7.98 });
    expect(parseCoordinates('46.5')).toBeNull();
    expect(parseCoordinates('91, 0')).toBeNull();
    expect(parseCoordinates('0, 181')).toBeNull();
    expect(parseCoordinates('1, 2, 3')).toBeNull();
  });

  it('picks the coarsest zoom whose pixels are no larger than the spacing', () => {
    const request = { lat: 0, lon: 0, samples: 257, spacing: 30 };
    const plan = planArea(request);
    expect(plan.sourceMetres).toBeLessThanOrEqual(30);
    expect(sourceMetresAt(plan.zoom - 1, 0)).toBeGreaterThan(30);
    expect(plan.extentMetres).toBe(256 * 30);
    expect(plan.tiles).toHaveLength(plan.columns * plan.rows);
    // The centre point's tile is in the block.
    const centre = mercatorTileXY(0, 0, plan.zoom);
    expect(plan.tiles).toContainEqual({
      z: plan.zoom,
      x: Math.floor(centre.x),
      y: Math.floor(centre.y),
    });
    expect(plan.warnings).toEqual([]);
    // Higher latitudes have smaller Mercator pixels: the same spacing needs a lower zoom.
    expect(planArea({ ...request, lat: 70 }).zoom).toBeLessThan(plan.zoom);
  });

  it('lowers the zoom to stay within the tile budget and says so', () => {
    const plan = planArea({ lat: 46.5, lon: 7.5, samples: 4097, spacing: 5 });
    expect(plan.tiles.length).toBeLessThanOrEqual(MAX_ONLINE_TILES);
    expect(plan.sourceMetres).toBeGreaterThan(5);
    expect(plan.warnings.join(' ')).toMatch(/limited to zoom/);
  });

  it('wraps tile columns across the antimeridian', () => {
    const plan = planArea({ lat: 0, lon: 179.99, samples: 513, spacing: 30 });
    const count = 2 ** plan.zoom;
    const xs = new Set(plan.tiles.map((tile) => tile.x));
    expect(xs.has(count - 1)).toBe(true);
    expect(xs.has(0)).toBe(true);
    expect(plan.tiles.every((tile) => tile.x >= 0 && tile.x < count)).toBe(true);
  });

  it('rejects requests outside the supported ranges', () => {
    const ok = { lat: 46.5, lon: 7.5, samples: 513, spacing: 30 };
    expect(requestProblem(ok)).toBeNull();
    expect(requestProblem({ ...ok, lat: 86 })).toMatch(/latitude/);
    expect(requestProblem({ ...ok, lat: 85, spacing: 500 })).toMatch(/85/);
    expect(requestProblem({ ...ok, lon: 200 })).toMatch(/longitude/);
    expect(requestProblem({ ...ok, samples: 300 })).toMatch(/size/);
    expect(requestProblem({ ...ok, spacing: 0 })).toMatch(/spacing/);
    expect(() => planArea({ ...ok, samples: 300 })).toThrow(/size/);
  });

  it('resamples the mosaic onto a south-first grid centred on the point', () => {
    const request = { lat: 46.5, lon: 7.5, samples: 257, spacing: 30 };
    const plan = planArea(request);
    const size = 256;
    // Synthetic tiles: elevation = the mosaic's pixel column (west → east) or
    // pixel row (north → south), so bilinear sampling returns the position.
    const tilesBy = (axis: 'x' | 'y'): TerrariumPixels[] =>
      plan.tiles.map((_, index) => {
        const values = new Float32Array(size * size);
        const left = (index % plan.columns) * size;
        const top = Math.floor(index / plan.columns) * size;
        for (let row = 0; row < size; row += 1) {
          for (let col = 0; col < size; col += 1) {
            values[row * size + col] = axis === 'x' ? left + col : top + row;
          }
        }
        return { size, values };
      });
    const byX = resampleArea(request, plan, tilesBy('x'));
    const byY = resampleArea(request, plan, tilesBy('y'));
    const n = request.samples;
    const mid = (n - 1) / 2;
    const centre = mercatorTileXY(request.lat, request.lon, plan.zoom);
    expect(byX[mid * n + mid]).toBe(Math.round((centre.x - plan.tileX0) * size - 0.5));
    expect(byY[mid * n + mid]).toBe(Math.round((centre.y - plan.tileY0) * size - 0.5));
    // Columns run west → east; row 0 is south, so mosaic rows decrease with the row index.
    expect(byX[mid * n + n - 1]!).toBeGreaterThan(byX[mid * n]!);
    expect(byY[(n - 1) * n + mid]!).toBeLessThan(byY[mid]!);
    // One grid step is about one 30 m step of ~20 m source pixels.
    const step = (byX[mid * n + n - 1]! - byX[mid * n]!) / (n - 1);
    expect(step).toBeCloseTo(30 / plan.sourceMetres, 1);
    expect(() => resampleArea(request, plan, tilesBy('x').slice(1))).toThrow(/tiles/);
  });

  it('decodes tiles to float metres without rounding', async () => {
    const tile = await decodeTerrariumPixels(
      rgbPng(2, 2, [
        terrariumPixel(10.5),
        terrariumPixel(-3),
        terrariumPixel(0),
        terrariumPixel(1),
      ]),
    );
    expect(tile.size).toBe(2);
    expect(Array.from(tile.values)).toEqual([10.5, -3, 0, 1]);
  });

  it('names the landscape after the point in ASCII', () => {
    expect(onlineAreaName({ lat: -33.8688, lon: 151.2093, samples: 257, spacing: 30 })).toBe(
      'S33.869 E151.209',
    );
  });

  it('fetches with no credentials or referrer and names tiles z_x_y.png', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const files = await fetchTiles(
      'https://t.test/{z}/{x}/{y}.png',
      [{ z: 4, x: 5, y: 6 }],
      async (url, init) => {
        calls.push({ url, init });
        return new Response(Uint8Array.of(1, 2, 3));
      },
    );
    expect(calls[0]!.url).toBe('https://t.test/4/5/6.png');
    expect(calls[0]!.init.credentials).toBe('omit');
    expect(calls[0]!.init.referrerPolicy).toBe('no-referrer');
    expect(files[0]!.name).toBe('4_5_6.png');
    expect(Array.from(files[0]!.bytes)).toEqual([1, 2, 3]);
  });

  it('downloads in parallel, keeps the tile order and reports progress', async () => {
    const tiles = Array.from({ length: 9 }, (_, x) => ({ z: 4, x, y: 1 }));
    let inFlight = 0;
    let peak = 0;
    const progress: number[] = [];
    const files = await fetchTiles(
      'https://t.test/{z}/{x}/{y}.png',
      tiles,
      async (url) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        const x = Number(url.split('/')[4]);
        // Later tiles finish first.
        await new Promise((resolve) => setTimeout(resolve, (9 - x) * 2));
        inFlight -= 1;
        return new Response(Uint8Array.of(x));
      },
      { concurrency: 3, onProgress: (done) => progress.push(done) },
    );
    expect(files.map((file) => file.bytes[0])).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    expect(peak).toBe(3);
    expect(progress).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it('aborts the whole fetch on an HTTP error or a network failure', async () => {
    await expect(
      fetchTiles(
        'https://t.test/{z}/{x}/{y}',
        [{ z: 1, x: 0, y: 0 }],
        async () => new Response('', { status: 404 }),
      ),
    ).rejects.toThrow(/HTTP 404/);
    await expect(
      fetchTiles('https://t.test/{z}/{x}/{y}', [{ z: 1, x: 0, y: 0 }], async () => {
        throw new TypeError('Failed to fetch');
      }),
    ).rejects.toThrow(/cross-origin/);
  });

  it('never fetches without a template (the guard runs before any request)', async () => {
    let called = false;
    await expect(
      fetchTiles('', [{ z: 1, x: 0, y: 0 }], async () => {
        called = true;
        return new Response('');
      }),
    ).rejects.toThrow(/template/);
    expect(called).toBe(false);
  });
});

// --- document.geo ---------------------------------------------------------------

function parsedWithGeo(): ParsedHeight {
  return {
    width: 3,
    height: 2,
    data: new Int16Array(5 * 4),
    meta: {
      min: 100,
      max: 900,
      cellX: 25,
      cellY: 30,
      originX: 0,
      originY: 0,
      name: 'alps',
      format: 'GeoTIFF heightmap',
      warnings: ['w'],
      nodata: -32768,
    },
    geo: { lat: 46.5, lon: 7.5, crs: 'EPSG:4326', source: 'GeoTIFF' },
  };
}

describe('document.geo', () => {
  it('is written by documentFromHeight with the spacing in metres', async () => {
    const document = await documentFromHeight(parsedWithGeo(), new MemoryBlobStore());
    expect(document.geo).toEqual({
      lat: 46.5,
      lon: 7.5,
      crs: 'EPSG:4326',
      cellMetres: [25, 30],
      northUp: true,
      source: 'GeoTIFF',
    });
    const plain = await documentFromHeight(
      { ...parsedWithGeo(), geo: undefined },
      new MemoryBlobStore(),
    );
    expect('geo' in plain).toBe(false);
  });

  it('summarises extent, cell size, range and location for the import step', () => {
    const summary = summariseHeight(parsedWithGeo(), 'alps.tif');
    expect(summary).toMatchObject({
      samplesX: 4,
      samplesY: 3,
      extentX: 75,
      extentY: 60,
      min: 100,
      max: 900,
      cellsX: 3,
      cellsY: 2,
      crs: 'EPSG:4326',
    });
    expect(summary.location).toBe('46.5000°N 7.5000°E');
  });

  it('survives migrateDocument and the .vscape round trip', async () => {
    const source = createDefaultDocument();
    source.geo = {
      lat: -33.5,
      lon: 151.25,
      crs: 'EPSG:32756 (UTM 56S)',
      cellMetres: [10, 10],
      northUp: true,
      source: 'GeoTIFF',
    };
    expect(migrateDocument(JSON.parse(JSON.stringify(source))).geo).toEqual(source.geo);
    const blobs = new MemoryBlobStore();
    const reopened = await documentFromNative(await documentToNative(source, blobs), blobs);
    expect(reopened.geo).toEqual(source.geo);
  });

  it('drops malformed geo blocks and keeps the key absent', () => {
    expect(migrateGeo({ lat: 200, lon: 0, cellMetres: [1, 1] })).toBeUndefined();
    expect(migrateGeo({ lat: 1, lon: 1, cellMetres: [0, 1] })).toBeUndefined();
    expect(migrateGeo('x')).toBeUndefined();
    const raw = { ...createDefaultDocument(), geo: { lat: 'x' } };
    expect('geo' in migrateDocument(raw)).toBe(false);
  });

  it('is a settings-area edit, undoable through the store', () => {
    expect(areaOfPatchPath(['geo', 'lat'])).toBe('settings');
    const store = createSceneStore();
    const before = store.getState().revisions.settings;
    store.getState().update((draft) => {
      draft.geo = {
        lat: 1,
        lon: 2,
        crs: 'EPSG:4326',
        cellMetres: [30, 30],
        northUp: true,
        source: '',
      };
    });
    expect(store.getState().revisions.settings).toBe(before + 1);
    store.getState().undo();
    expect(store.getState().document.geo).toBeUndefined();
  });
});
