/**
 * Pure helpers for the document's real-world location (`document.geo`).
 *
 * No I/O: the importers (`io/geoKeys.ts`, `io/srtm.ts`, `io/terrarium.ts`)
 * build the location, and the status bar and the topo map read it through the
 * helpers here.
 */
import type { GeoLocation } from '@/scene/document';
import type { SceneSettings } from '@/scene/schema.gen';

/** Metres per degree of latitude and longitude at `lat` degrees (WGS84 series). */
export function metresPerDegree(lat: number): { lat: number; lon: number } {
  const phi = (lat * Math.PI) / 180;
  return {
    lat: 111132.92 - 559.82 * Math.cos(2 * phi) + 1.175 * Math.cos(4 * phi),
    lon: 111412.84 * Math.cos(phi) - 93.5 * Math.cos(3 * phi),
  };
}

/** `46.5000°N 7.5000°E`. */
export function formatLatLon(lat: number, lon: number, digits = 4): string {
  const ns = lat < 0 ? 'S' : 'N';
  const ew = lon < 0 ? 'W' : 'E';
  return `${Math.abs(lat).toFixed(digits)}°${ns} ${Math.abs(lon).toFixed(digits)}°${ew}`;
}

/**
 * The latitude/longitude under a model point (metres, the topo map's cursor
 * coordinates). The document's `geo` is the centre of the imported extent, and
 * an import places the raster's south-west sample at model `(0, 0)`, so the
 * centre sits half the extent from the origin. A grid that is not north-up has
 * no such mapping and returns null.
 */
export function latLonAt(
  geo: GeoLocation,
  settings: Pick<SceneSettings, 'grid_size' | 'grid_spacing'>,
  x: number,
  y: number,
): { lat: number; lon: number } | null {
  if (!geo.northUp) return null;
  const centreX = ((settings.grid_size[0] - 2) * settings.grid_spacing[0]) / 2;
  const centreY = ((settings.grid_size[1] - 2) * settings.grid_spacing[1]) / 2;
  const per = metresPerDegree(geo.lat);
  const lat = geo.lat + (y - centreY) / per.lat;
  const lon = geo.lon + (x - centreX) / per.lon;
  if (!(Math.abs(lat) <= 90)) return null;
  return { lat, lon };
}

/** A one-line description for the status bar and the import summary. */
export function describeGeo(geo: GeoLocation): string {
  return `${formatLatLon(geo.lat, geo.lon)} (${geo.crs || 'unknown CRS'})`;
}
