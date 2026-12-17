/**
 * Terrarium elevation tiles: 8-bit RGB PNGs on the Web-Mercator tile grid,
 * `height = R · 256 + G + B / 256 − 32768` metres. The tile address `z/x/y`
 * comes from the file name (`12_2146_1458.png`, `z12_x2146_y1458.png`) and
 * gives the tile's latitude/longitude and its ground resolution.
 *
 * Tiles do not share an edge row, so they carry `abutting: true` and a region
 * assembly steps by the full tile size. Spacing is the ground size of a pixel at
 * the tile's centre latitude; a tile set is harmonised to one spacing by
 * `harmoniseTerrariumTiles` before it is assembled.
 */
import { readPngPixels, type HeightRasterSamples, type MercatorTile } from '@/io/heightImage';

/** Equatorial circumference of the Web-Mercator sphere, metres. */
const EQUATOR = 40075016.686;

/** The tile address in a file name, or null. */
export function parseTerrariumName(name: string): MercatorTile | null {
  const file = (name.split(/[\\/]/).pop() ?? name).replace(/\.[a-z0-9]+$/i, '');
  const labelled = /z(\d{1,2})[_\-.]x(\d+)[_\-.]y(\d+)/i.exec(file);
  const plain = /(?:^|[^0-9])(\d{1,2})[_\-. ](\d+)[_\-. ](\d+)(?:$|[^0-9])/.exec(file);
  const match = labelled ?? plain;
  if (!match) return null;
  const z = Number(match[1]);
  const x = Number(match[2]);
  const y = Number(match[3]);
  const span = 2 ** z;
  if (!(z >= 0 && z <= 22) || x >= span || y >= span) return null;
  return { z, x, y };
}

/** WGS84 latitude/longitude of a tile's centre. */
export function mercatorTileCentre(tile: MercatorTile): { lat: number; lon: number } {
  const span = 2 ** tile.z;
  const lon = ((tile.x + 0.5) / span) * 360 - 180;
  const lat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * (tile.y + 0.5)) / span))) * 180) / Math.PI;
  return { lat, lon };
}

/** Ground metres per pixel of a `pixels`-wide tile at zoom `z` and latitude `lat`. */
export function mercatorMetresPerPixel(z: number, pixels: number, lat: number): number {
  return (EQUATOR * Math.cos((lat * Math.PI) / 180)) / (2 ** z * pixels);
}

/** The spacing and lattice origin of a tile for a given cell size. */
export function terrariumPlacement(
  tile: MercatorTile,
  width: number,
  height: number,
  cell: number,
): { originX: number; originY: number } {
  // y grows southwards; the lattice origin is the tile's south-west sample.
  return { originX: tile.x * width * cell, originY: -(tile.y + 1) * height * cell };
}

/** Decode a Terrarium tile into float metres (row 0 = south). */
export async function decodeTerrarium(
  bytes: Uint8Array,
  fileName = '',
): Promise<HeightRasterSamples> {
  const { width, height, bytesPerPixel, pixels } = await readPngPixels(bytes, 'colour');
  if (width > 4097 || height > 4097) {
    throw new Error(`Terrarium tile is ${width}×${height}; the largest landscape is 4097×4097`);
  }
  const values = new Float32Array(width * height);
  for (let fileRow = 0; fileRow < height; fileRow += 1) {
    const gridRow = height - 1 - fileRow; // PNG rows run north → south
    for (let col = 0; col < width; col += 1) {
      const at = (fileRow * width + col) * bytesPerPixel;
      const metres =
        (pixels[at] ?? 0) * 256 + (pixels[at + 1] ?? 0) + (pixels[at + 2] ?? 0) / 256 - 32768;
      // The kernel truncates floats; round to the nearest whole metre instead.
      values[gridRow * width + col] = Math.round(metres);
    }
  }
  const tile = parseTerrariumName(fileName);
  const warnings = ['Terrarium elevations are stored as whole metres (the grid is 16-bit)'];
  if (!tile) {
    warnings.push(
      'the file name has no tile address (z_x_y); imported without location at the default 30 m cell size',
    );
    return {
      width,
      height,
      values,
      cellX: 30,
      cellY: 30,
      originX: 0,
      originY: 0,
      source: 'Terrarium tile',
      warnings,
    };
  }
  const centre = mercatorTileCentre(tile);
  const cell = mercatorMetresPerPixel(tile.z, width, centre.lat);
  return {
    width,
    height,
    values,
    cellX: cell,
    cellY: cell,
    ...terrariumPlacement(tile, width, height, cell),
    source: `Terrarium tile z${tile.z}`,
    warnings,
    geo: {
      lat: centre.lat,
      lon: centre.lon,
      crs: 'EPSG:3857 (Web Mercator tiles)',
      source: `Terrarium z${tile.z}/${tile.x}/${tile.y}`,
    },
    abutting: true,
    mercator: tile,
  };
}
