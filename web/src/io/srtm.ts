/**
 * SRTM `.hgt` tiles: big-endian int16 elevations, 1201 × 1201 (3 arc-second)
 * or 3601 × 3601 (1 arc-second) samples covering one degree, north row first.
 * The south-west corner comes from the file name (`N46E007.hgt`). A void is
 * −32768, which becomes the no-data sentinel.
 *
 * Neighbouring tiles share their edge row/column, so a set of `.hgt` files
 * assembles through `io/region.ts` like the other overlapping sources.
 */
import type { HeightRasterSamples } from '@/io/heightImage';
import { metresPerDegree } from '@/scene/geo';

const SRTM3_SIDE = 1201;
const SRTM1_SIDE = 3601;

/** The side of an SRTM tile with exactly `byteLength` bytes, or null. */
export function srtmSideOf(byteLength: number): number | null {
  if (byteLength === SRTM3_SIDE * SRTM3_SIDE * 2) return SRTM3_SIDE;
  if (byteLength === SRTM1_SIDE * SRTM1_SIDE * 2) return SRTM1_SIDE;
  return null;
}

/** The south-west corner a tile name like `N46E007` or `s12w071.hgt` encodes. */
export function parseSrtmName(name: string): { lat: number; lon: number } | null {
  const match = /([NS])(\d{1,2})([EW])(\d{1,3})/i.exec(name.split(/[\\/]/).pop() ?? name);
  if (!match) return null;
  const lat = Number(match[2]) * (match[1]!.toUpperCase() === 'S' ? -1 : 1);
  const lon = Number(match[4]) * (match[3]!.toUpperCase() === 'W' ? -1 : 1);
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  return { lat, lon };
}

/** Decode one SRTM tile into float metres (row 0 = south). */
export function decodeSrtm(bytes: Uint8Array, fileName = ''): HeightRasterSamples {
  const side = srtmSideOf(bytes.byteLength);
  if (!side) {
    throw new Error(
      `${bytes.byteLength.toLocaleString()} bytes is not an SRTM tile ` +
        `(${SRTM3_SIDE}² or ${SRTM1_SIDE}² big-endian int16 samples)`,
    );
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const values = new Float32Array(side * side);
  for (let fileRow = 0; fileRow < side; fileRow += 1) {
    const gridRow = side - 1 - fileRow; // .hgt rows run north → south
    for (let col = 0; col < side; col += 1) {
      const sample = view.getInt16((fileRow * side + col) * 2, false);
      values[gridRow * side + col] = sample === -32768 ? Number.NaN : sample;
    }
  }
  const corner = parseSrtmName(fileName);
  const degrees = 1 / (side - 1);
  const warnings: string[] = [];
  if (!corner) {
    warnings.push(
      'the file name has no tile corner (e.g. N46E007.hgt); imported without location at the ' +
        'equator spacing',
    );
  }
  const centreLat = (corner?.lat ?? 0) + 0.5;
  const per = metresPerDegree(centreLat);
  const cellX = degrees * per.lon;
  const cellY = degrees * per.lat;
  const result: HeightRasterSamples = {
    width: side,
    height: side,
    values,
    cellX,
    cellY,
    // Tiles tile the lattice (one shared edge), which is how a set assembles.
    originX: corner ? corner.lon * (side - 1) * cellX : 0,
    originY: corner ? corner.lat * (side - 1) * cellY : 0,
    source: `SRTM ${side === SRTM3_SIDE ? '3' : '1'} arc-second tile`,
    warnings,
  };
  if (corner) {
    result.geo = {
      lat: centreLat,
      lon: corner.lon + 0.5,
      crs: 'EPSG:4326',
      source: `SRTM ${Math.abs(corner.lat) < 10 ? '0' : ''}${Math.abs(corner.lat)}${corner.lat < 0 ? 'S' : 'N'}`,
    };
  }
  return result;
}
