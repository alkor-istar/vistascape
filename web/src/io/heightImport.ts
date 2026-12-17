/**
 * Modern height-data import (File ▸ Import): ESRI ASCII grids, USGS ASCII
 * DEMs, raw binary int16 grids, 16-bit PNG heightmaps and GeoTIFFs.
 *
 * The text formats are parsed by the Rust kernel (`formats/heightdata.rs`); the
 * image formats are decoded here (`heightImage.ts`) and converted to the same
 * int16 grid by the kernel, so every import feeds the existing `imported`
 * terrain source: the topo map, renderer, colour map, trees and objects work
 * unchanged, and a smaller raster still goes through the placement prompt.
 *
 * A raw binary grid carries no header at all: the user supplies its width,
 * height, byte order, header skip and cell spacing (the renderer's
 * *Binary Elevation Data* dialog + ), and this module decodes it into
 * the same `HeightSamples` the region assembler feeds the kernel.
 *
 * Spec: `docs/formats/dem.md` § *Modern height-data import* (and § *Raw int16
 * elevations*).
 */
import type { BlobStore } from '@/io/blobStore';
import {
  decodeGeoTiffHeight,
  decodePngHeight,
  type HeightRasterSamples,
  type ImportGeo,
  type MercatorTile,
} from '@/io/heightImage';
import { fileBase, MAX_REGION_SAMPLES, NODATA_SAMPLE } from '@/io/region';
import { decodeSrtm } from '@/io/srtm';
import { decodeTerrarium } from '@/io/terrarium';
import { getKernelClient } from '@/kernel/singleton';
import { formatLatLon } from '@/scene/geo';
import { createDefaultDocument, type SceneDocument } from '@/scene/document';
import { headingPitchFrom } from '@/scene/derived';

/** The File ▸ Import height-data entries. */
export type HeightImportFormat =
  'esri-ascii' | 'usgs-ascii' | 'png16' | 'geotiff' | 'srtm' | 'terrarium';

export interface HeightImportDefinition {
  label: string;
  accept: string;
  description: string;
}

export const HEIGHT_IMPORTS: Record<HeightImportFormat, HeightImportDefinition> = {
  'esri-ascii': {
    label: 'ESRI ASCII Grid',
    accept: '.asc',
    description: 'ESRI ARC/INFO ASCII grid',
  },
  'usgs-ascii': {
    label: 'USGS ASCII DEM',
    accept: '.dem,.txt',
    description: 'USGS ASCII DEM',
  },
  png16: {
    label: '16-bit PNG Heightmap',
    accept: '.png',
    description: '16-bit PNG heightmap',
  },
  geotiff: {
    label: 'GeoTIFF Heightmap',
    accept: '.tif,.tiff',
    description: 'GeoTIFF heightmap',
  },
  srtm: {
    label: 'SRTM Tile',
    accept: '.hgt',
    description: 'SRTM .hgt elevation tile',
  },
  terrarium: {
    label: 'Terrarium Tile',
    accept: '.png',
    description: 'Terrarium elevation tile (8-bit RGB PNG)',
  },
};

/** The kernel's JSON metadata for one parsed height grid. */
export interface HeightImportMeta {
  min: number;
  max: number;
  cellX: number;
  cellY: number;
  originX: number;
  originY: number;
  name: string;
  format: string;
  warnings: string[];
  nodata: number;
}

/** A parsed height raster on its way to a scene document. */
export interface ParsedHeight {
  /** Working width; the imported source stores `width + 2` samples. */
  width: number;
  height: number;
  /** The `(height+2)×(width+2)` int16 buffer. */
  data: Int16Array;
  meta: HeightImportMeta;
  /** The real-world location (centre of the extent), when the file carries one. */
  geo?: ImportGeo;
  /** Tiles abut (no shared edge row/column), as Terrarium tiles do. */
  abutting?: boolean;
  /** The Terrarium tile address, so a tile set can be given one spacing. */
  mercator?: MercatorTile;
}

interface KernelHeightResult {
  width: number;
  height: number;
  data: Int16Array;
  meta: string;
}

function decodeKernelResult(result: KernelHeightResult): ParsedHeight {
  return {
    width: result.width,
    height: result.height,
    data: result.data,
    meta: JSON.parse(result.meta) as HeightImportMeta,
  };
}

/** The raster-decoding formats (everything the kernel's text parsers do not read). */
async function decodeRaster(
  bytes: Uint8Array,
  format: 'png16' | 'geotiff' | 'srtm' | 'terrarium',
  fileName: string,
): Promise<HeightRasterSamples> {
  switch (format) {
    case 'png16':
      return decodePngHeight(bytes);
    case 'geotiff':
      return decodeGeoTiffHeight(bytes);
    case 'srtm':
      return decodeSrtm(bytes, fileName);
    case 'terrarium':
      return decodeTerrarium(bytes, fileName);
  }
}

/**
 * Parse one height file by its File ▸ Import entry. `fileName` matters for the
 * formats whose location is in the name (SRTM `N46E007.hgt`, Terrarium `z_x_y`).
 */
export async function parseHeightFile(
  bytes: Uint8Array,
  format: HeightImportFormat,
  fileName = '',
): Promise<ParsedHeight> {
  const kernel = getKernelClient();
  if (format === 'esri-ascii' || format === 'usgs-ascii') {
    return decodeKernelResult(await kernel.parseHeightData(bytes, format));
  }
  const raster = await decodeRaster(bytes, format, fileName);
  const result = decodeKernelResult(
    await kernel.heightGridFromValues(
      raster.values,
      raster.width,
      raster.height,
      raster.cellX,
      raster.cellY,
      raster.originX,
      raster.originY,
    ),
  );
  // The image decoder owns the source label and its "no metadata" warnings;
  // the kernel owns the grid, range and spacing metadata.
  result.meta = {
    ...result.meta,
    format: raster.source,
    name: '',
    warnings: [...raster.warnings, ...result.meta.warnings],
  };
  if (raster.geo) result.geo = raster.geo;
  if (raster.abutting) result.abutting = true;
  if (raster.mercator) result.mercator = raster.mercator;
  return result;
}

/** A short label for the status bar. */
export function describeHeightImport(parsed: ParsedHeight): string {
  const { width, height, meta } = parsed;
  return `${meta.format}: ${width + 1} × ${height + 1} samples, ${meta.cellX} m spacing, ${meta.min} … ${meta.max} m`;
}

/** What the import summary step shows before a georeferenced raster is installed. */
export interface HeightSummary {
  fileName: string;
  format: string;
  samplesX: number;
  samplesY: number;
  cellX: number;
  cellY: number;
  /** Ground extent between the outer samples, metres. */
  extentX: number;
  extentY: number;
  min: number;
  max: number;
  /** The landscape grid the raster becomes (working cells). */
  cellsX: number;
  cellsY: number;
  /** `46.5000°N 7.5000°E` and the CRS label, or null when the file has no location. */
  location: string | null;
  crs: string | null;
  warnings: string[];
}

/** Summarise a parsed raster for the import dialog (pure). */
export function summariseHeight(parsed: ParsedHeight, fileName: string): HeightSummary {
  const { width, height, meta, geo } = parsed;
  return {
    fileName,
    format: meta.format,
    samplesX: width + 1,
    samplesY: height + 1,
    cellX: meta.cellX,
    cellY: meta.cellY,
    extentX: width * meta.cellX,
    extentY: height * meta.cellY,
    min: meta.min,
    max: meta.max,
    cellsX: width,
    cellsY: height,
    location: geo ? formatLatLon(geo.lat, geo.lon) : null,
    crs: geo ? geo.crs : null,
    warnings: meta.warnings,
  };
}

/** An in-memory int16 sample raster (row 0 = south) on its way to a grid. */
export interface HeightSamples {
  samples: Int16Array;
  /** Samples per row. */
  width: number;
  /** Sample rows, south → north. */
  height: number;
  /** Metres between samples. */
  cellX: number;
  cellY: number;
  /** The south-west sample's model position, metres. */
  originX: number;
  originY: number;
  name?: string;
  format?: string;
  warnings?: string[];
  /** The real-world location, carried through to `document.geo`. */
  geo?: ImportGeo;
}

/**
 * int16 samples → the kernel's float entry point. The sentinel is handed over
 * as `NaN`, not as `-32768`: the kernel's float entry point maps `NaN` to the
 * `-0x8000` sentinel and would otherwise clamp a literal `-32768` to `-32767`.
 */
export function heightValuesFromSamples(samples: Int16Array): Float32Array {
  const values = new Float32Array(samples.length);
  for (let index = 0; index < samples.length; index += 1) {
    const value = samples[index]!;
    values[index] = value === NODATA_SAMPLE ? Number.NaN : value;
  }
  return values;
}

/**
 * Turn an int16 sample raster into the `imported` working grid through the
 * kernel (the same `height_grid_from_values` the PNG/GeoTIFF decoders use).
 * This is the File ▸ Open Region… assembly's last step (`io/region.ts`).
 */
export async function heightGridFromSamples(input: HeightSamples): Promise<ParsedHeight> {
  const values = heightValuesFromSamples(input.samples);
  const result = decodeKernelResult(
    await getKernelClient().heightGridFromValues(
      values,
      input.width,
      input.height,
      input.cellX,
      input.cellY,
      input.originX,
      input.originY,
    ),
  );
  result.meta = {
    ...result.meta,
    name: input.name ?? result.meta.name,
    format: input.format ?? result.meta.format,
    warnings: [...(input.warnings ?? []), ...result.meta.warnings],
  };
  if (input.geo) result.geo = input.geo;
  return result;
}

// --- raw binary elevations -------------------------------------------------

/** The cell spacing a raw grid gets when neither the user nor a script says. */
export const DEFAULT_BINARY_CELL_SIZE = 30;

/** The byte order of a raw grid's int16 samples. */
export type BinaryByteOrder = 'little' | 'big';

/** What a raw binary grid needs to be decoded (`LoadBinaryDEM`'s dialog). */
export interface BinaryElevationOptions {
  /** Samples per row. */
  width: number;
  /** Rows. */
  height: number;
  /** Defaults to `little` (the renderer's on-disk order). */
  byteOrder?: BinaryByteOrder;
  /** Bytes to skip before row 0 (the renderer's "header" field); default 0. */
  headerSkip?: number;
  /** Metres between samples; defaults to `DEFAULT_BINARY_CELL_SIZE`. */
  cellSize?: number;
}

/** What the Binary Elevation Data dialog is opened with. */
export interface BinaryElevationRequest {
  fileName: string;
  byteLength: number;
  /** Dimensions guessed from the file name or size, prefilled into the fields. */
  guess: BinaryLayoutGuess;
}

/** A prefilled raw-grid layout. */
export interface BinaryLayoutGuess {
  width: number;
  height: number;
  headerSkip: number;
  cellSize: number;
  byteOrder: BinaryByteOrder;
  /** Where the two dimensions came from. */
  inferred: 'name' | 'size' | 'grid';
}

/**
 * The exact byte count a raw grid needs: `headerSkip + width · height · 2`.
 * The renderer freads `w` int16 per row for `h` rows after seeking `skip`
 * bytes; VistaScape requires that the file is exactly that long (or
 * says so), so a mis-typed dimension is an error instead of a silently
 * truncated landscape.
 */
export function binaryElevationByteLength(width: number, height: number, headerSkip = 0): number {
  return headerSkip + width * height * 2;
}

/** A raw grid's dimensions when the file size (or name) settles them. */
export function guessBinaryLayout(
  byteLength: number,
  options: { name?: string; fallback?: readonly [number, number] } = {},
): BinaryLayoutGuess {
  const fallback = options.fallback;
  const grid: [number, number] =
    fallback && fallback[0] >= 2 && fallback[1] >= 2
      ? [
          Math.min(MAX_REGION_SAMPLES, Math.trunc(fallback[0])),
          Math.min(MAX_REGION_SAMPLES, Math.trunc(fallback[1])),
        ]
      : [258, 258];
  const samples = byteLength > 0 && byteLength % 2 === 0 ? byteLength / 2 : 0;
  const valid = (value: number): boolean =>
    Number.isInteger(value) && value >= 2 && value <= MAX_REGION_SAMPLES;

  const guess = (width: number, height: number, inferred: BinaryLayoutGuess['inferred']) => ({
    width,
    height,
    headerSkip: 0,
    cellSize: DEFAULT_BINARY_CELL_SIZE,
    byteOrder: 'little' as const,
    inferred,
  });

  // A name like `terrain_512x1024.bin` is only trusted when its product matches
  // the file's sample count.
  const pattern = /(\d+)\s*[x×]\s*(\d+)/gi;
  for (const match of (options.name ?? '').matchAll(pattern)) {
    const width = Number(match[1]);
    const height = Number(match[2]);
    if (valid(width) && valid(height) && width * height === samples) {
      return guess(width, height, 'name');
    }
  }

  // A square raster (the common DEM tile) needs no other information.
  const root = Math.sqrt(samples);
  if (Number.isInteger(root) && valid(root)) return guess(root, root, 'size');
  return guess(grid[0], grid[1], 'grid');
}

function checkBinarySide(value: number, label: 'width' | 'height'): number {
  const side = Math.trunc(value);
  if (!Number.isFinite(side) || side < 2 || side > MAX_REGION_SAMPLES) {
    throw new Error(`the ${label} must be 2 … ${MAX_REGION_SAMPLES} samples, not ${String(value)}`);
  }
  return side;
}

/**
 * Decode a raw int16 elevation file into row-major samples, row 0 = **south**.
 *
 * Row order follows the renderer:  copies its rows straight into
 * grid rows 0…h−1 and the grid's row 0 is the southern row (`y = row · dy`,
 * `docs/architecture.md` rule 1) — the same convention the PCX importer's
 * explicit bottom-up copy confirms. So the file's first sample is
 * its south-west corner, and nothing is flipped here.
 *
 * The samples are taken as metres (the renderer applies no unit conversion to
 * this import); `-0x8000` stays the no-data sentinel through
 * `heightValuesFromSamples`.
 */
export function readBinaryElevation(
  bytes: Uint8Array,
  options: BinaryElevationOptions,
): HeightSamples {
  const width = checkBinarySide(options.width, 'width');
  const height = checkBinarySide(options.height, 'height');
  const headerSkip = Math.trunc(options.headerSkip ?? 0);
  if (!Number.isFinite(headerSkip) || headerSkip < 0) {
    throw new Error(`the header skip must be 0 bytes or more, not ${String(options.headerSkip)}`);
  }
  const expected = binaryElevationByteLength(width, height, headerSkip);
  if (bytes.byteLength !== expected) {
    throw new Error(
      `the file is ${bytes.byteLength.toLocaleString()} bytes, but a ${width} × ${height} grid ` +
        `of int16 samples${headerSkip ? ` after a ${headerSkip}-byte header` : ''} needs exactly ` +
        `${expected.toLocaleString()} bytes (${width * height} samples × 2); ` +
        `check the width and height${headerSkip ? ' and the header skip' : ''}`,
    );
  }
  const cellSize = Number(options.cellSize ?? DEFAULT_BINARY_CELL_SIZE);
  if (!Number.isFinite(cellSize) || cellSize <= 0) {
    throw new Error(`the cell spacing must be positive, not ${String(options.cellSize)}`);
  }
  const byteOrder: BinaryByteOrder = options.byteOrder === 'big' ? 'big' : 'little';
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const little = byteOrder === 'little';
  const samples = new Int16Array(width * height);
  for (let index = 0; index < samples.length; index += 1) {
    samples[index] = view.getInt16(headerSkip + index * 2, little);
  }
  return {
    samples,
    width,
    height,
    cellX: cellSize,
    cellY: cellSize,
    originX: 0,
    originY: 0,
    format: `Binary int16 elevations (${byteOrder}-endian)`,
    warnings: [
      // The format declares neither spacing nor a unit; a caller that passed a
      // spacing chose it, so only the defaulted one is worth a warning.
      ...(options.cellSize === undefined
        ? [`raw int16 elevations carry no spacing: ${DEFAULT_BINARY_CELL_SIZE} m cells assumed`]
        : []),
      'samples are taken as metres (the format declares no elevation unit)',
    ],
  };
}

/**
 * Decode a raw grid and build its `imported` working grid through the kernel —
 * the File ▸ Import ▸ Binary Elevation Data leaf and `LoadBinaryDEM` both end
 * here, exactly like the ESRI/USGS/PNG imports.
 */
export async function parseBinaryHeight(
  fileName: string,
  bytes: Uint8Array,
  options: BinaryElevationOptions,
): Promise<ParsedHeight> {
  const raster = readBinaryElevation(bytes, options);
  return heightGridFromSamples({ ...raster, name: fileBase(fileName) });
}

/** Round a model coordinate into the i32 the header stores. */
function originInt(value: number): number {
  const rounded = Math.round(value);
  if (!Number.isFinite(rounded)) return 0;
  return Math.max(-2147483648, Math.min(2147483647, rounded));
}

/**
 * Build the scene document for a parsed height grid.
 *
 * The grid becomes the document's whole landscape (`source.kind = imported`,
 * blob, buffer dimensions, spacing and origin), with the non-destructive
 * vertical scale/sea level reset as a file load does. `base` supplies only the
 * landscape size mode: in fixed mode the caller then runs the Manual/Auto placement
 * prompt for a smaller raster, exactly like opening a smaller landscape.
 */
export async function documentFromHeight(
  parsed: ParsedHeight,
  blobs: BlobStore,
  options: { name?: string; base?: SceneDocument | null } = {},
): Promise<SceneDocument> {
  const { width, height, data, meta } = parsed;
  const document = createDefaultDocument();
  const settings = document.settings;
  const bufferWidth = width + 2;
  const bufferHeight = height + 2;
  settings.grid_size = [bufferWidth, bufferHeight];
  settings.grid_spacing = [meta.cellX, meta.cellY, 1];
  settings.origin = [originInt(meta.originX), originInt(meta.originY), 0];
  settings.vertical_scale = 1;
  settings.sea_level = 0;
  settings.bbox = [0, 0, 0, width, height];
  settings.name = [meta.name || fileBase(options.name ?? 'landscape'), ''];
  if (options.base) settings.landscape_size_mode = options.base.settings.landscape_size_mode;

  document.terrain = {
    source: {
      kind: 'imported',
      blobId: await blobs.put(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)),
      width: bufferWidth,
      height: bufferHeight,
      minElevation: meta.min,
      maxElevation: meta.max,
    },
    edits: [],
  };

  // A heightmap has no camera: frame the whole landscape from the south edge,
  // so the first preview shows it instead of the default 256-cell camera.
  const extentX = width * meta.cellX;
  const extentY = height * meta.cellY;
  const camera: [number, number, number] = [
    extentX / 2,
    0,
    Math.max(meta.max, 0) + Math.max(100, Math.max(extentX, extentY) * 0.25),
  ];
  const target: [number, number, number] = [extentX / 2, extentY / 2, (meta.min + meta.max) / 2];
  // The real-world location (optional, dropped on legacy export).
  if (parsed.geo) {
    document.geo = {
      ...parsed.geo,
      cellMetres: [meta.cellX, meta.cellY],
      northUp: true,
    };
  }
  settings.camera_position = camera;
  settings.target_position = target;
  const { heading, pitch } = headingPitchFrom(camera, target);
  settings.heading = heading;
  settings.pitch = pitch;
  return document;
}
