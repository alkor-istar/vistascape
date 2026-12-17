/**
 * Solar position from date, time and location (NOAA / Meeus low-precision
 * algorithm, accurate to about 0.01° for years 1800-2200). Pure TypeScript.
 *
 * The result is geometric (no atmospheric refraction), so sunrise and sunset
 * are where the elevation crosses 0°.
 *
 * Conventions: {@link SolarPosition.azimuth} is the compass bearing, clockwise
 * from north (east = 90°). The scene stores the sun differently
 * (`sun_azimuth` counter-clockwise from north, west positive, in -180…180, and
 * `sun_declination` above the horizon in 0…90); {@link sceneSunAngles}
 * converts.
 */

export interface SunDateTime {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number; // local civil time
  minute: number;
}

export interface SolarPosition {
  /** Compass bearing in degrees, clockwise from north, [0, 360). */
  azimuth: number;
  /** Geometric elevation above the horizon in degrees, -90…90. */
  elevation: number;
}

const RAD = Math.PI / 180;

/** Julian day number of a proleptic Gregorian UTC date-time (fractional day). */
export function julianDay(year: number, month: number, day: number, utcHours: number): number {
  let y = year;
  let m = month;
  if (m <= 2) {
    y -= 1;
    m += 12;
  }
  const a = Math.floor(y / 100);
  const b = 2 - a + Math.floor(a / 4);
  return (
    Math.floor(365.25 * (y + 4716)) +
    Math.floor(30.6001 * (m + 1)) +
    day +
    b -
    1524.5 +
    utcHours / 24
  );
}

/**
 * Sun position for a UTC instant. `latitude` is north-positive, `longitude`
 * east-positive, both in degrees.
 */
export function solarPositionUtc(jd: number, latitude: number, longitude: number): SolarPosition {
  const t = (jd - 2451545.0) / 36525;
  const l0 = (((280.46646 + t * (36000.76983 + t * 0.0003032)) % 360) + 360) % 360;
  const m = 357.52911 + t * (35999.05029 - 0.0001537 * t);
  const e = 0.016708634 - t * (0.000042037 + 0.0000001267 * t);
  const mr = m * RAD;
  const c =
    Math.sin(mr) * (1.914602 - t * (0.004817 + 0.000014 * t)) +
    Math.sin(2 * mr) * (0.019993 - 0.000101 * t) +
    Math.sin(3 * mr) * 0.000289;
  const trueLong = l0 + c;
  const omega = 125.04 - 1934.136 * t;
  const appLong = trueLong - 0.00569 - 0.00478 * Math.sin(omega * RAD);
  const meanObliq = 23 + (26 + (21.448 - t * (46.815 + t * (0.00059 - t * 0.001813))) / 60) / 60;
  const obliq = meanObliq + 0.00256 * Math.cos(omega * RAD);
  const decl = Math.asin(Math.sin(obliq * RAD) * Math.sin(appLong * RAD));

  const y = Math.tan((obliq * RAD) / 2) ** 2;
  const l0r = l0 * RAD;
  // Equation of time in minutes.
  const eqTime =
    (4 *
      (y * Math.sin(2 * l0r) -
        2 * e * Math.sin(mr) +
        4 * e * y * Math.sin(mr) * Math.cos(2 * l0r) -
        0.5 * y * y * Math.sin(4 * l0r) -
        1.25 * e * e * Math.sin(2 * mr))) /
    RAD;

  // True solar time in minutes from the UTC fraction of the day.
  const utcMinutes = ((((jd + 0.5) % 1) + 1) % 1) * 1440;
  const solarMinutes = (((utcMinutes + eqTime + 4 * longitude) % 1440) + 1440) % 1440;
  const hourAngle = (solarMinutes / 4 - 180) * RAD;

  const lat = latitude * RAD;
  const cosZenith = Math.min(
    1,
    Math.max(
      -1,
      Math.sin(lat) * Math.sin(decl) + Math.cos(lat) * Math.cos(decl) * Math.cos(hourAngle),
    ),
  );
  const zenith = Math.acos(cosZenith);
  const elevation = 90 - zenith / RAD;

  // Azimuth from north, clockwise (east, west of local solar noon).
  const sinZ = Math.sin(zenith);
  let azimuth: number;
  if (sinZ < 1e-9) {
    azimuth = 180; // sun at the zenith or nadir: direction is undefined
  } else {
    const cosAz = (Math.sin(lat) * cosZenith - Math.sin(decl)) / (Math.cos(lat) * sinZ);
    const base = Math.acos(Math.min(1, Math.max(-1, cosAz))) / RAD;
    azimuth = hourAngle > 0 ? (base + 180) % 360 : 540 - base;
    azimuth %= 360;
    if (Math.cos(lat) < 1e-9) azimuth = 180; // at a pole the bearing is arbitrary
  }
  return { azimuth, elevation };
}

/** Sun position for a local civil date-time and its UTC offset in hours. */
export function solarPosition(
  when: SunDateTime,
  utcOffsetHours: number,
  latitude: number,
  longitude: number,
): SolarPosition {
  const utcHours = when.hour + when.minute / 60 - utcOffsetHours;
  return solarPositionUtc(
    julianDay(when.year, when.month, when.day, utcHours),
    latitude,
    longitude,
  );
}

/**
 * Convert a compass position into the scene's light angles: `sun_azimuth`
 * counter-clockwise from north (west positive) in -180…180 and
 * `sun_declination` above the horizon in 0…90. A sun below the horizon clamps
 * to declination 0 (the settings range), keeping the bearing.
 */
export function sceneSunAngles(position: SolarPosition): {
  sun_azimuth: number;
  sun_declination: number;
} {
  let az = -position.azimuth;
  az = ((((az + 180) % 360) + 360) % 360) - 180;
  if (az === -180) az = 180; // keep south as +180, like the preset
  return {
    sun_azimuth: Math.round(az * 100) / 100,
    sun_declination: Math.round(Math.min(90, Math.max(0, position.elevation)) * 100) / 100,
  };
}

/** The settings {@link sunAnglesFromSettings} reads. */
export interface SunTimeSettings {
  sun_datetime: readonly number[];
  utc_offset_h: number;
  geo_location: readonly number[];
}

/** The scene light angles for the date, time, zone and location in `settings`. */
export function sunAnglesFromSettings(settings: SunTimeSettings): {
  sun_azimuth: number;
  sun_declination: number;
} {
  const [year = 2026, month = 6, day = 21, hour = 12, minute = 0] = settings.sun_datetime;
  const [latitude = 0, longitude = 0] = settings.geo_location;
  return sceneSunAngles(
    solarPosition({ year, month, day, hour, minute }, settings.utc_offset_h, latitude, longitude),
  );
}
