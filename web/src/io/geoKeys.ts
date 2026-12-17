/**
 * GeoTIFF GeoKey interpretation and the UTM ↔ WGS84 maths.
 *
 * Pure: no I/O and no kernel. `heightImage.ts` reads the raw GeoKey directory
 * out of a TIFF and asks `resolveCrs` what it means. Only the coordinate
 * systems an elevation raster realistically uses are understood: geographic
 * degrees (EPSG 4326 and the other WGS84-class geographic codes) and UTM zones
 * (WGS84, NAD83 and ETRS89). Datum shifts between those are below the grid
 * spacing of any DEM and are ignored. Anything else resolves to
 * `unsupported`, and the importer then reports "imported without location"
 * instead of guessing.
 */

/** GeoKey ids (GeoTIFF 1.0 §6.3). */
export const GEOKEY = {
  modelType: 1024,
  rasterType: 1025,
  geographicType: 2048,
  geogAngularUnits: 2054,
  projectedType: 3072,
  projLinearUnits: 3076,
  verticalUnits: 4099,
} as const;

/** `GeoKeyDirectoryTag` (34735) → key id → short value (keys stored inline only). */
export function parseGeoKeyDirectory(directory: readonly number[]): Map<number, number> {
  const keys = new Map<number, number>();
  const count = directory[3] ?? 0;
  for (let index = 0; index < count; index += 1) {
    const at = 4 + index * 4;
    if (at + 3 >= directory.length) break;
    // TIFFTagLocation 0 means the value is stored in the entry itself.
    if ((directory[at + 1] ?? 0) !== 0) continue;
    keys.set(directory[at] ?? 0, directory[at + 3] ?? 0);
  }
  return keys;
}

/** What a raster's coordinates mean. */
export type ResolvedCrs =
  | { kind: 'none' }
  | { kind: 'geographic'; label: string }
  | { kind: 'utm'; label: string; zone: number; south: boolean }
  | { kind: 'unsupported'; label: string };

/** Geographic codes treated as degrees on WGS84 (differences are sub-metre to metres). */
const GEOGRAPHIC_CODES = new Set([4326, 4269, 4258, 4283, 4979, 4617, 4167]);

/** EPSG projected code → UTM zone, or null. */
export function utmZoneOfEpsg(code: number): { zone: number; south: boolean } | null {
  if (code >= 32601 && code <= 32660) return { zone: code - 32600, south: false };
  if (code >= 32701 && code <= 32760) return { zone: code - 32700, south: true };
  // NAD83 UTM zones 1N–23N.
  if (code >= 26901 && code <= 26923) return { zone: code - 26900, south: false };
  // ETRS89 UTM zones 28N–38N.
  if (code >= 25828 && code <= 25838) return { zone: code - 25800, south: false };
  return null;
}

/**
 * Interpret the model type and CRS keys. `get` returns a key's inline value or
 * null. A missing directory resolves to `none`.
 */
export function resolveCrs(get: (key: number) => number | null): ResolvedCrs {
  const modelType = get(GEOKEY.modelType);
  const projected = get(GEOKEY.projectedType);
  const geographic = get(GEOKEY.geographicType);
  if (modelType === 2 || (modelType === null && projected === null && geographic !== null)) {
    const angular = get(GEOKEY.geogAngularUnits);
    if (angular !== null && angular !== 9102) {
      return { kind: 'unsupported', label: `angular unit ${angular}` };
    }
    if (geographic !== null && geographic !== 32767 && !GEOGRAPHIC_CODES.has(geographic)) {
      return { kind: 'unsupported', label: `EPSG:${geographic}` };
    }
    return { kind: 'geographic', label: `EPSG:${geographic ?? 4326}` };
  }
  if (projected !== null && projected !== 32767) {
    const utm = utmZoneOfEpsg(projected);
    if (utm) {
      return {
        kind: 'utm',
        label: `EPSG:${projected} (UTM ${utm.zone}${utm.south ? 'S' : 'N'})`,
        zone: utm.zone,
        south: utm.south,
      };
    }
    return { kind: 'unsupported', label: `EPSG:${projected}` };
  }
  if (modelType === 1) return { kind: 'unsupported', label: 'user-defined projection' };
  return { kind: 'none' };
}

// --- UTM <-> WGS84 (Krüger series, accurate to millimetres inside a zone) ----

const WGS84_A = 6378137;
const WGS84_F = 1 / 298.257223563;
const K0 = 0.9996;
const N1 = WGS84_F / (2 - WGS84_F);
const N2 = N1 * N1;
const N3 = N2 * N1;
const N4 = N2 * N2;
const A_RADIUS = (WGS84_A / (1 + N1)) * (1 + N2 / 4 + N4 / 64);
const BETA = [
  N1 / 2 - (2 * N2) / 3 + (37 * N3) / 96 - N4 / 360,
  N2 / 48 + N3 / 15 - (437 * N4) / 1440,
  (17 * N3) / 480 - (37 * N4) / 840,
  (4397 * N4) / 161280,
];
const DELTA = [
  2 * N1 - (2 * N2) / 3 - 2 * N3 + (116 * N4) / 45,
  (7 * N2) / 3 - (8 * N3) / 5 - (227 * N4) / 45,
  (56 * N3) / 15 - (136 * N4) / 35,
  (4279 * N4) / 630,
];
const ALPHA = [
  N1 / 2 - (2 * N2) / 3 + (5 * N3) / 16 + (41 * N4) / 180,
  (13 * N2) / 48 - (3 * N3) / 5 + (557 * N4) / 1440,
  (61 * N3) / 240 - (103 * N4) / 140,
  (49561 * N4) / 161280,
];

const DEG = Math.PI / 180;

/** The central meridian of a UTM zone, degrees. */
export function utmCentralMeridian(zone: number): number {
  return (zone - 1) * 6 - 180 + 3;
}

/** UTM easting/northing (metres) → WGS84 latitude/longitude (degrees). */
export function utmToLatLon(
  zone: number,
  south: boolean,
  easting: number,
  northing: number,
): { lat: number; lon: number } {
  const xi = (northing - (south ? 10000000 : 0)) / (K0 * A_RADIUS);
  const eta = (easting - 500000) / (K0 * A_RADIUS);
  let xiP = xi;
  let etaP = eta;
  for (let j = 1; j <= 4; j += 1) {
    xiP -= BETA[j - 1]! * Math.sin(2 * j * xi) * Math.cosh(2 * j * eta);
    etaP -= BETA[j - 1]! * Math.cos(2 * j * xi) * Math.sinh(2 * j * eta);
  }
  const chi = Math.asin(Math.sin(xiP) / Math.cosh(etaP));
  let phi = chi;
  for (let j = 1; j <= 4; j += 1) phi += DELTA[j - 1]! * Math.sin(2 * j * chi);
  const lambda = Math.atan2(Math.sinh(etaP), Math.cos(xiP));
  return { lat: phi / DEG, lon: utmCentralMeridian(zone) + lambda / DEG };
}

/** WGS84 latitude/longitude (degrees) → UTM easting/northing in `zone`. */
export function latLonToUtm(
  zone: number,
  south: boolean,
  lat: number,
  lon: number,
): { easting: number; northing: number } {
  const phi = lat * DEG;
  const lambda = (lon - utmCentralMeridian(zone)) * DEG;
  const c = (2 * Math.sqrt(N1)) / (1 + N1);
  const t = Math.sinh(Math.atanh(Math.sin(phi)) - c * Math.atanh(c * Math.sin(phi)));
  const xiP = Math.atan2(t, Math.cos(lambda));
  const etaP = Math.atanh(Math.sin(lambda) / Math.sqrt(1 + t * t));
  let xi = xiP;
  let eta = etaP;
  for (let j = 1; j <= 4; j += 1) {
    xi += ALPHA[j - 1]! * Math.sin(2 * j * xiP) * Math.cosh(2 * j * etaP);
    eta += ALPHA[j - 1]! * Math.cos(2 * j * xiP) * Math.sinh(2 * j * etaP);
  }
  return {
    easting: 500000 + K0 * A_RADIUS * eta,
    northing: (south ? 10000000 : 0) + K0 * A_RADIUS * xi,
  };
}
