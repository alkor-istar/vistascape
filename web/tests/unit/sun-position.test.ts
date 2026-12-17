/**
 * The sun almanac (plan section 3): reference points, the conversion into the
 * scene's angle convention, and the one-undo-entry store action.
 */
import { describe, expect, it } from 'vitest';

import { sunVector } from '@/render/lighting';
import {
  sceneSunAngles,
  solarPosition,
  sunAnglesFromSettings,
  type SolarPosition,
} from '@/render/sunPosition';
import { applySunSettings } from '@/scene/sunActions';
import { createSceneStore } from '@/scene/store';

/** Tolerance of the declination-derived reference elevations, in degrees. */
const TOL = 0.1;

/** Highest elevation of a local day (minute resolution) and its bearing. */
function noon(
  year: number,
  month: number,
  day: number,
  offset: number,
  lat: number,
  lon: number,
): SolarPosition {
  let best: SolarPosition = { azimuth: 0, elevation: -91 };
  for (let minute = 0; minute < 1440; minute++) {
    const p = solarPosition(
      { year, month, day, hour: Math.floor(minute / 60), minute: minute % 60 },
      offset,
      lat,
      lon,
    );
    if (p.elevation > best.elevation) best = p;
  }
  return best;
}

describe('solar position reference points', () => {
  // Declination at the 2026 solstices is +/-23.44 degrees (within 0.01).
  it.each([0, 20, 40, 60])('June solstice noon at latitude %d', (lat) => {
    const p = noon(2026, 6, 21, 0, lat, 0);
    expect(Math.abs(p.elevation - (90 - Math.abs(lat - 23.44)))).toBeLessThan(TOL);
  });

  it.each([0, 30, 50])('December solstice noon at latitude %d', (lat) => {
    const p = noon(2026, 12, 21, 0, lat, 0);
    expect(Math.abs(p.elevation - (90 - Math.abs(lat + 23.44)))).toBeLessThan(TOL);
  });

  it.each([0, 35, 65])('September equinox noon at latitude %d', (lat) => {
    // The equinox is 2026-09-23 00:05 UTC; declination there is within 0.25 deg of 0 at noon.
    const p = noon(2026, 9, 23, 0, lat, 0);
    expect(Math.abs(p.elevation - (90 - lat))).toBeLessThan(0.3);
  });

  it('noon bearing is south in the north and north in the south', () => {
    expect(Math.abs(noon(2026, 6, 21, 0, 50, 0).azimuth - 180)).toBeLessThan(0.5);
    // Sydney, December: the sun culminates north of the zenith.
    const sydney = noon(2026, 12, 21, 11, -33.87, 151.2);
    const az = Math.min(sydney.azimuth, 360 - sydney.azimuth);
    expect(az).toBeLessThan(1);
    expect(Math.abs(sydney.elevation - (90 - Math.abs(-33.87 + 23.44)))).toBeLessThan(TOL);
  });

  it('known instant: equator at the March equinox is overhead at solar noon', () => {
    // 2026-03-20 14:46 UTC, longitude about -(14.77 - 12 + 0.12) * 15 = -43.3 deg.
    const p = noon(2026, 3, 20, 0, 0, -43.3);
    expect(p.elevation).toBeGreaterThan(89);
  });

  it('sunrise and sunset are on the horizon at the expected bearings', () => {
    // London on the June solstice: sunrise near 03:47 UTC at bearing ~49, sunset
    // near 20:17 UTC at ~311 (geometric centre; 0.833 deg above the official times).
    const at = (h: number, m: number) =>
      solarPosition({ year: 2026, month: 6, day: 21, hour: h, minute: m }, 0, 51.5, -0.12);
    let rise = -1;
    let set = -1;
    for (let minute = 1; minute < 1440; minute++) {
      const a = at(Math.floor((minute - 1) / 60), (minute - 1) % 60).elevation;
      const b = at(Math.floor(minute / 60), minute % 60).elevation;
      if (a < 0 && b >= 0) rise = minute;
      if (a >= 0 && b < 0) set = minute;
    }
    expect(Math.abs(rise - (3 * 60 + 47))).toBeLessThanOrEqual(5);
    expect(Math.abs(set - (20 * 60 + 17))).toBeLessThanOrEqual(5);
    const r = at(Math.floor(rise / 60), rise % 60);
    expect(Math.abs(r.elevation)).toBeLessThan(0.3);
    expect(Math.abs(r.azimuth - 49)).toBeLessThan(1.5);
    const s = at(Math.floor(set / 60), set % 60);
    expect(Math.abs(s.elevation)).toBeLessThan(0.3);
    expect(Math.abs(s.azimuth - 311)).toBeLessThan(1.5);
  });

  it('equinox sunrise is due east at the equator', () => {
    let prev = -1;
    for (let minute = 0; minute < 1440; minute++) {
      const p = solarPosition(
        { year: 2026, month: 9, day: 23, hour: Math.floor(minute / 60), minute: minute % 60 },
        0,
        0,
        0,
      );
      if (prev < 0 && p.elevation >= 0) {
        expect(Math.abs(p.azimuth - 90)).toBeLessThan(1);
        return;
      }
      prev = p.elevation;
    }
    throw new Error('no sunrise found');
  });

  it('is the same instant at the date line from both sides', () => {
    const east = solarPosition({ year: 2026, month: 6, day: 22, hour: 12, minute: 0 }, 12, 0, 180);
    const west = solarPosition(
      { year: 2026, month: 6, day: 21, hour: 12, minute: 0 },
      -12,
      0,
      -180,
    );
    // Same longitude, and local times 24 h apart for the same UTC instant
    // (12:00 at +12 is 00:00 UTC on the 22nd, 12:00 at -12 is 24:00 on the 21st).
    expect(east.elevation).toBeCloseTo(west.elevation, 6);
    expect(east.azimuth).toBeCloseTo(west.azimuth, 6);
    // Local noon on the line: high sun, bearing south of the zenith... at the
    // equator in June the sun is north of the zenith.
    expect(east.elevation).toBeGreaterThan(65);
    expect(Math.min(east.azimuth, 360 - east.azimuth)).toBeLessThan(10);
  });

  it('is continuous across longitude 180 / -180', () => {
    const a = solarPosition({ year: 2026, month: 3, day: 3, hour: 9, minute: 0 }, 12, 10, 179.99);
    const b = solarPosition({ year: 2026, month: 3, day: 3, hour: 9, minute: 0 }, 12, 10, -179.99);
    expect(Math.abs(a.elevation - b.elevation)).toBeLessThan(0.03);
  });

  it('stays finite at the poles and at the zenith', () => {
    for (const lat of [90, -90]) {
      const p = solarPosition({ year: 2026, month: 6, day: 21, hour: 12, minute: 0 }, 0, lat, 0);
      expect(Number.isFinite(p.azimuth)).toBe(true);
      expect(Number.isFinite(p.elevation)).toBe(true);
    }
  });
});

describe('scene angle convention', () => {
  it('maps compass bearings to counter-clockwise-from-north angles', () => {
    expect(sceneSunAngles({ azimuth: 0, elevation: 30 })).toEqual({
      sun_azimuth: 0,
      sun_declination: 30,
    });
    // East (compass 90) is -90 in the scene, west (270) is +90, south is 180.
    expect(sceneSunAngles({ azimuth: 90, elevation: 10 }).sun_azimuth).toBe(-90);
    expect(sceneSunAngles({ azimuth: 270, elevation: 10 }).sun_azimuth).toBe(90);
    expect(sceneSunAngles({ azimuth: 180, elevation: 10 }).sun_azimuth).toBe(180);
  });

  it('clamps a sun below the horizon to declination 0', () => {
    expect(sceneSunAngles({ azimuth: 10, elevation: -12 }).sun_declination).toBe(0);
  });

  it('points the render sun vector at the true direction (east morning sun)', () => {
    // Equator, equinox, 08:00 solar time: the sun is east of north-south, so
    // the world-space vector (x east, y north) has a positive x.
    const angles = sunAnglesFromSettings({
      sun_datetime: [2026, 9, 23, 8, 0],
      utc_offset_h: 0,
      geo_location: [0, 0],
    });
    const [x, , z] = sunVector(angles.sun_azimuth, angles.sun_declination);
    expect(x).toBeGreaterThan(0.5);
    expect(z).toBeGreaterThan(0.5);
    const pm = sunAnglesFromSettings({
      sun_datetime: [2026, 9, 23, 16, 0],
      utc_offset_h: 0,
      geo_location: [0, 0],
    });
    expect(sunVector(pm.sun_azimuth, pm.sun_declination)[0]).toBeLessThan(-0.5);
  });
});

describe('applySunSettings', () => {
  it('writes the time settings and the sun angles as one undo entry', () => {
    const store = createSceneStore();
    const before = { ...store.getState().document.settings };
    applySunSettings({ sun_from_time: 1, geo_location: [40, 0] }, undefined, store);
    const s = store.getState().document.settings;
    expect(s.sun_from_time).toBe(1);
    expect(s.sun_declination).toBeGreaterThan(70);
    expect(store.getState().past).toHaveLength(1);
    store.getState().undo();
    const restored = store.getState().document.settings;
    expect(restored.sun_azimuth).toBe(before.sun_azimuth);
    expect(restored.sun_declination).toBe(before.sun_declination);
    expect(restored.sun_from_time).toBe(0);
  });

  it('recomputes the angles when the time changes, one entry per action', () => {
    const store = createSceneStore();
    applySunSettings({ sun_from_time: 1 }, undefined, store);
    applySunSettings({ sun_datetime: [2026, 6, 21, 6, 0] }, undefined, store);
    const s = store.getState().document.settings;
    expect(s.sun_azimuth).toBeLessThan(0); // morning: east
    expect(s.sun_declination).toBeLessThan(30);
    expect(store.getState().past).toHaveLength(2);
  });

  it('a manual direction switches the computed sun off', () => {
    const store = createSceneStore();
    applySunSettings({ sun_from_time: 1 }, undefined, store);
    applySunSettings({ sun_azimuth: 45, sun_declination: 20 }, undefined, store);
    const s = store.getState().document.settings;
    expect(s.sun_from_time).toBe(0);
    expect([s.sun_azimuth, s.sun_declination]).toEqual([45, 20]);
  });
});
