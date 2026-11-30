/**
 * The curated bright-star catalogue used by the Enhanced star field
 * (`STAR_CATALOGUE`).
 *
 * The table below is a compact list of the brightest named stars, hand-entered
 * from public-domain astronomical facts: J2000 right ascension (hours),
 * declination (degrees), visual magnitude (V) and the Johnson B−V colour
 * index. No external catalogue file or third-party database is bundled; the
 * values are rounded to the precision the renderer needs and are facts, not
 * copied rows from a database.
 *
 * Orientation
 * -----------
 * There is no date, time or observer-location control, so the sky uses one
 * fixed presentation for a documented default observer: latitude
 * `STAR_OBSERVER_LATITUDE` (45° N) and local sidereal time
 * `STAR_LOCAL_SIDEREAL_HOURS` (0h). Equatorial coordinates (`raDecToVector`:
 * pole along +Z, RA 0h along +X) are the catalogue's own frame; they are
 * turned into the world frame (X east, Y north, Z up, `render/camera.ts`) by
 * `starDirection`, which tilts the celestial pole to elevation = latitude (the
 * pole lies due north) and rotates by the local sidereal angle. Stars below the
 * horizon (world z < 0) are not emitted. The catalogue is not precessed from
 * J2000 and does not follow a clock: the stars are fixed in world space, the
 * same way the procedural field is.
 */
import type { Vec3 } from './camera';

/** One catalogue entry: astronomical facts, rounded for rendering. */
export interface StarEntry {
  /** Common name (used for tests and debugging, never drawn). */
  name: string;
  /** Right ascension in hours, J2000, [0, 24). */
  ra: number;
  /** Declination in degrees, J2000, [-90, 90]. */
  dec: number;
  /** Visual magnitude V (smaller is brighter). */
  mag: number;
  /** Johnson B−V colour index (smaller is bluer). */
  bv: number;
}

/**
 * The brightest named stars, roughly ordered by visual magnitude. The list is
 * deliberately finite: this is a *bright*-star catalogue, not a sky survey.
 */
export const STAR_CATALOGUE: readonly StarEntry[] = [
  { name: 'Sirius', ra: 6.7525, dec: -16.72, mag: -1.46, bv: 0.0 },
  { name: 'Canopus', ra: 6.3992, dec: -52.7, mag: -0.74, bv: 0.15 },
  { name: 'Arcturus', ra: 14.261, dec: 19.18, mag: -0.05, bv: 1.23 },
  { name: 'Vega', ra: 18.6156, dec: 38.78, mag: 0.03, bv: 0.0 },
  { name: 'Capella', ra: 5.2782, dec: 46.0, mag: 0.08, bv: 0.8 },
  { name: 'Rigel', ra: 5.2423, dec: -8.2, mag: 0.13, bv: -0.03 },
  { name: 'Procyon', ra: 7.655, dec: 5.22, mag: 0.34, bv: 0.42 },
  { name: 'Achernar', ra: 1.6286, dec: -57.24, mag: 0.46, bv: -0.16 },
  { name: 'Betelgeuse', ra: 5.9195, dec: 7.41, mag: 0.5, bv: 1.85 },
  { name: 'Hadar', ra: 14.0637, dec: -60.37, mag: 0.61, bv: -0.23 },
  { name: 'Altair', ra: 19.8464, dec: 8.87, mag: 0.76, bv: 0.22 },
  { name: 'Acrux', ra: 12.4433, dec: -63.1, mag: 0.77, bv: -0.24 },
  { name: 'Aldebaran', ra: 4.5987, dec: 16.51, mag: 0.86, bv: 1.54 },
  { name: 'Spica', ra: 13.4199, dec: -11.16, mag: 1.04, bv: -0.23 },
  { name: 'Antares', ra: 16.4901, dec: -26.43, mag: 1.06, bv: 1.83 },
  { name: 'Pollux', ra: 7.7553, dec: 28.03, mag: 1.14, bv: 1.0 },
  { name: 'Fomalhaut', ra: 22.9608, dec: -29.62, mag: 1.16, bv: 0.09 },
  { name: 'Deneb', ra: 20.6905, dec: 45.28, mag: 1.25, bv: 0.09 },
  { name: 'Mimosa', ra: 12.7954, dec: -59.69, mag: 1.25, bv: -0.23 },
  { name: 'Regulus', ra: 10.1395, dec: 11.97, mag: 1.35, bv: -0.11 },
  { name: 'Adhara', ra: 6.9771, dec: -28.97, mag: 1.5, bv: -0.21 },
  { name: 'Castor', ra: 7.5767, dec: 31.89, mag: 1.58, bv: 0.03 },
  { name: 'Gacrux', ra: 12.5194, dec: -57.11, mag: 1.59, bv: 1.6 },
  { name: 'Shaula', ra: 17.5601, dec: -37.1, mag: 1.62, bv: -0.22 },
  { name: 'Bellatrix', ra: 5.4189, dec: 6.35, mag: 1.64, bv: -0.22 },
  { name: 'Elnath', ra: 5.4382, dec: 28.61, mag: 1.65, bv: -0.13 },
  { name: 'Miaplacidus', ra: 9.22, dec: -69.72, mag: 1.67, bv: 0.07 },
  { name: 'Alnilam', ra: 5.6036, dec: -1.2, mag: 1.69, bv: -0.18 },
  { name: 'Alnair', ra: 22.1372, dec: -46.96, mag: 1.74, bv: -0.13 },
  { name: 'Alioth', ra: 12.9004, dec: 55.96, mag: 1.76, bv: -0.02 },
  { name: 'Alnitak', ra: 5.6793, dec: -1.94, mag: 1.77, bv: -0.21 },
  { name: 'Dubhe', ra: 11.0621, dec: 61.75, mag: 1.79, bv: 1.07 },
  { name: 'Mirfak', ra: 3.4054, dec: 49.86, mag: 1.79, bv: 0.48 },
  { name: 'Kaus Australis', ra: 18.4029, dec: -34.38, mag: 1.79, bv: -0.03 },
  { name: 'Wezen', ra: 7.1397, dec: -26.39, mag: 1.83, bv: 0.68 },
  { name: 'Sargas', ra: 17.6219, dec: -43.0, mag: 1.86, bv: 0.41 },
  { name: 'Avior', ra: 8.3752, dec: -59.51, mag: 1.86, bv: 1.28 },
  { name: 'Alkaid', ra: 13.7923, dec: 49.31, mag: 1.86, bv: -0.1 },
  { name: 'Menkalinan', ra: 5.9921, dec: 44.95, mag: 1.9, bv: 0.08 },
  { name: 'Atria', ra: 16.8111, dec: -69.03, mag: 1.91, bv: 1.44 },
  { name: 'Alhena', ra: 6.6285, dec: 16.4, mag: 1.92, bv: 0.0 },
  { name: 'Peacock', ra: 20.4275, dec: -56.74, mag: 1.94, bv: -0.2 },
  { name: 'Alsephina', ra: 8.7451, dec: -54.71, mag: 1.96, bv: 0.04 },
  { name: 'Mirzam', ra: 6.3783, dec: -17.96, mag: 1.98, bv: -0.23 },
  { name: 'Alphard', ra: 9.4598, dec: -8.66, mag: 1.98, bv: 1.44 },
  { name: 'Polaris', ra: 2.5303, dec: 89.26, mag: 1.98, bv: 0.6 },
  { name: 'Hamal', ra: 2.1195, dec: 23.46, mag: 2.0, bv: 1.15 },
  { name: 'Algieba', ra: 10.3329, dec: 19.84, mag: 2.01, bv: 1.13 },
  { name: 'Diphda', ra: 0.7265, dec: -17.99, mag: 2.02, bv: 1.02 },
  { name: 'Nunki', ra: 18.9211, dec: -26.3, mag: 2.05, bv: -0.13 },
  { name: 'Menkent', ra: 14.1114, dec: -36.37, mag: 2.06, bv: 1.01 },
  { name: 'Alpheratz', ra: 0.1398, dec: 29.09, mag: 2.06, bv: -0.11 },
  { name: 'Saiph', ra: 5.7959, dec: -9.67, mag: 2.06, bv: -0.18 },
  { name: 'Kochab', ra: 14.8451, dec: 74.16, mag: 2.08, bv: 1.47 },
  { name: 'Rasalhague', ra: 17.5822, dec: 12.56, mag: 2.08, bv: 0.15 },
  { name: 'Almach', ra: 2.065, dec: 42.33, mag: 2.1, bv: 1.37 },
  { name: 'Algol', ra: 3.1361, dec: 40.96, mag: 2.12, bv: -0.05 },
  { name: 'Denebola', ra: 11.8177, dec: 14.57, mag: 2.14, bv: 0.09 },
  { name: 'Muhlifain', ra: 12.6919, dec: -48.96, mag: 2.17, bv: -0.01 },
  { name: 'Aspidiske', ra: 9.2848, dec: -59.28, mag: 2.21, bv: 0.18 },
  { name: 'Suhail', ra: 9.1333, dec: -43.43, mag: 2.21, bv: 1.66 },
  { name: 'Alphecca', ra: 15.5781, dec: 26.72, mag: 2.22, bv: -0.03 },
  { name: 'Mizar', ra: 13.3988, dec: 54.93, mag: 2.23, bv: 0.02 },
  { name: 'Sadr', ra: 20.3705, dec: 40.26, mag: 2.23, bv: 0.68 },
  { name: 'Mintaka', ra: 5.5333, dec: -0.3, mag: 2.23, bv: -0.22 },
  { name: 'Eltanin', ra: 17.9434, dec: 51.49, mag: 2.24, bv: 1.52 },
  { name: 'Schedar', ra: 0.6751, dec: 56.54, mag: 2.24, bv: 1.17 },
  { name: 'Naos', ra: 8.0597, dec: -40.0, mag: 2.25, bv: -0.27 },
  { name: 'Caph', ra: 0.153, dec: 59.15, mag: 2.28, bv: 0.34 },
  { name: 'Larawag', ra: 16.8362, dec: -34.29, mag: 2.29, bv: 1.14 },
  { name: 'Dschubba', ra: 16.0056, dec: -22.62, mag: 2.31, bv: -0.18 },
  { name: 'Izar', ra: 14.7498, dec: 27.07, mag: 2.37, bv: 0.97 },
  { name: 'Merak', ra: 11.0307, dec: 56.38, mag: 2.37, bv: 0.03 },
  { name: 'Girtab', ra: 17.7081, dec: -39.03, mag: 2.39, bv: -0.18 },
  { name: 'Enif', ra: 21.7364, dec: 9.88, mag: 2.39, bv: 1.52 },
  { name: 'Ankaa', ra: 0.4381, dec: -42.31, mag: 2.4, bv: 1.09 },
  { name: 'Scheat', ra: 23.0629, dec: 28.08, mag: 2.42, bv: 1.67 },
  { name: 'Sabik', ra: 17.173, dec: -15.73, mag: 2.43, bv: 0.07 },
  { name: 'Phecda', ra: 11.8972, dec: 53.7, mag: 2.44, bv: 0.0 },
  { name: 'Aludra', ra: 7.4016, dec: -29.3, mag: 2.45, bv: -0.21 },
  { name: 'Alderamin', ra: 21.3096, dec: 62.59, mag: 2.45, bv: 0.22 },
  { name: 'Markab', ra: 23.0794, dec: 15.21, mag: 2.48, bv: -0.04 },
  { name: 'Aljanah', ra: 20.7702, dec: 33.97, mag: 2.48, bv: 0.94 },
  { name: 'Zosma', ra: 11.2351, dec: 20.52, mag: 2.56, bv: 0.13 },
  { name: 'Acrab', ra: 16.0906, dec: -19.81, mag: 2.56, bv: -0.07 },
  { name: 'Zubeneschamali', ra: 15.2834, dec: -9.38, mag: 2.61, bv: -0.07 },
  { name: 'Unukalhai', ra: 15.7378, dec: 6.43, mag: 2.63, bv: 1.17 },
  { name: 'Sheratan', ra: 1.9106, dec: 20.81, mag: 2.64, bv: 0.13 },
  { name: 'Phact', ra: 5.6608, dec: -34.07, mag: 2.65, bv: -0.13 },
  { name: 'Kraz', ra: 12.5731, dec: -23.4, mag: 2.65, bv: 0.89 },
  { name: 'Ruchbah', ra: 1.4303, dec: 60.24, mag: 2.68, bv: 0.13 },
  { name: 'Muphrid', ra: 13.9114, dec: 18.4, mag: 2.68, bv: 0.58 },
  { name: 'Hassaleh', ra: 5.0328, dec: 43.82, mag: 2.69, bv: 1.03 },
  { name: 'Tarazed', ra: 19.7709, dec: 10.61, mag: 2.72, bv: 1.52 },
  { name: 'Zubenelgenubi', ra: 14.8479, dec: -16.04, mag: 2.75, bv: 0.15 },
  { name: 'Alcyone', ra: 3.7914, dec: 24.11, mag: 2.87, bv: -0.09 },
  { name: 'Albireo', ra: 19.512, dec: 27.96, mag: 3.05, bv: 1.13 },
  { name: 'Megrez', ra: 12.2571, dec: 57.03, mag: 3.31, bv: 0.08 },
  { name: 'Thuban', ra: 14.0731, dec: 64.38, mag: 3.65, bv: 0.21 },
  { name: 'Alcor', ra: 13.4204, dec: 54.99, mag: 3.99, bv: 0.16 },
];

/** The sphere radius the camera-relative star positions use (metres). */
export const STAR_CATALOGUE_RADIUS = 16000;

/** Brightest and faintest magnitudes the catalogue's mappings clamp to. */
export const MAGNITUDE_BRIGHT = -1.5;
export const MAGNITUDE_FAINT = 4;

/** The per-star point-size multiplier range (`magnitudeSize`). */
export const STAR_SIZE_MIN = 1;
export const STAR_SIZE_MAX = 2.4;

const DEG = Math.PI / 180;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Right ascension / declination → a unit vector in the fixed equatorial frame.
 *
 * RA is in hours and is wrapped modulo 24, so 0h and 24h are the same
 * direction; Dec is clamped to the poles. The mapping is documented at the top
 * of this module: NCP along +Z, RA 0h along +X, RA increasing toward +Y.
 */
export function raDecToVector(raHours: number, decDegrees: number): Vec3 {
  const wrapped = ((raHours % 24) + 24) % 24;
  const ra = wrapped * 15 * DEG;
  const dec = clamp(decDegrees, -90, 90) * DEG;
  const cosDec = Math.cos(dec);
  return [cosDec * Math.cos(ra), cosDec * Math.sin(ra), Math.sin(dec)];
}

/** The default observer latitude (degrees north) of the Enhanced star field. */
export const STAR_OBSERVER_LATITUDE = 45;
/** The default local sidereal time (hours) of the Enhanced star field. */
export const STAR_LOCAL_SIDEREAL_HOURS = 0;

/**
 * Equatorial (RA/Dec) → the observer's horizon frame (X east, Y north, Z up)
 * for a latitude (degrees north) and a local sidereal time (hours). With the
 * hour angle `H = LST − RA`: east = −cosδ·sinH, north = cosφ·sinδ − sinφ·cosδ·cosH,
 * up = sinφ·sinδ + cosφ·cosδ·cosH. The pole therefore sits due north at an
 * elevation equal to the latitude.
 */
export function celestialToHorizon(
  raHours: number,
  decDegrees: number,
  latitudeDegrees = STAR_OBSERVER_LATITUDE,
  siderealHours = STAR_LOCAL_SIDEREAL_HOURS,
): Vec3 {
  const hourAngle = (siderealHours - raHours) * 15 * DEG;
  const dec = clamp(decDegrees, -90, 90) * DEG;
  const lat = clamp(latitudeDegrees, -90, 90) * DEG;
  const cosDec = Math.cos(dec);
  const east = -cosDec * Math.sin(hourAngle);
  const north = Math.cos(lat) * Math.sin(dec) - Math.sin(lat) * cosDec * Math.cos(hourAngle);
  const up = Math.sin(lat) * Math.sin(dec) + Math.cos(lat) * cosDec * Math.cos(hourAngle);
  return [east, north, up];
}

/** One catalogue entry as a unit direction in the world (horizon) frame. */
export function starDirection(
  entry: StarEntry,
  latitudeDegrees = STAR_OBSERVER_LATITUDE,
  siderealHours = STAR_LOCAL_SIDEREAL_HOURS,
): Vec3 {
  return celestialToHorizon(entry.ra, entry.dec, latitudeDegrees, siderealHours);
}

/**
 * B−V colour index → effective temperature in kelvin (Ballesteros' formula,
 * clamped to a plausible stellar range). The result is a small, monotonic
 * mapping: bluer stars are hotter.
 */
export function bvToKelvin(bv: number): number {
  const x = clamp(bv, -0.4, 2.0);
  return 4600 * (1 / (0.92 * x + 1.7) + 1 / (0.92 * x + 0.62));
}

/**
 * Black-body temperature → a normalised RGB triple (Tanner Helland's
 * approximation of the Planckian locus). The largest channel is 1, so the
 * result is a chromaticity that `magnitudeBrightness` can scale.
 */
export function kelvinToRgb(kelvin: number): [number, number, number] {
  const t = clamp(kelvin, 1000, 40000) / 100;
  let r: number;
  let g: number;
  let b: number;
  if (t <= 66) {
    r = 255;
    g = 99.4708025861 * Math.log(t) - 161.1195681661;
  } else {
    r = 329.698727446 * Math.pow(t - 60, -0.1332047592);
    g = 288.1221695283 * Math.pow(t - 60, -0.0755148492);
  }
  if (t >= 66) b = 255;
  else if (t <= 19) b = 0;
  else b = 138.5177312231 * Math.log(t - 10) - 305.0447927307;
  return [clamp(r, 0, 255) / 255, clamp(g, 0, 255) / 255, clamp(b, 0, 255) / 255];
}

/** B−V colour index → normalised RGB chromaticity. */
export function bvToRgb(bv: number): [number, number, number] {
  return kelvinToRgb(bvToKelvin(bv));
}

/**
 * Visual magnitude → a linear brightness multiplier.
 *
 * The physical flux ratio is `10^(−0.4·(m − m_bright))`; a fourth-root
 * compression keeps the faint end of the catalogue visible instead of letting
 * Sirius swamp it, and a constant floor keeps every catalogue star above the
 * sky. The result lies in (0.35, 1] so the brightest star never exceeds white
 * (a colour above 1 would clip per channel and shift its hue). The mapping is
 * strictly decreasing in magnitude.
 */
export function magnitudeBrightness(magnitude: number): number {
  const m = clamp(magnitude, MAGNITUDE_BRIGHT, MAGNITUDE_FAINT);
  const flux = Math.pow(10, -0.4 * (m - MAGNITUDE_BRIGHT));
  return 0.35 + 0.65 * Math.pow(flux, 0.4);
}

/**
 * Visual magnitude → a point-size multiplier. Brighter stars draw larger
 * points when antialiasing is off; the antialiased 3×3 → 2×2 splat keeps its
 * fixed coverage block, so this never disturbs the decoded AA rules.
 */
export function magnitudeSize(magnitude: number): number {
  const m = clamp(magnitude, MAGNITUDE_BRIGHT, MAGNITUDE_FAINT);
  const t = 1 - (m - MAGNITUDE_BRIGHT) / (MAGNITUDE_FAINT - MAGNITUDE_BRIGHT);
  return STAR_SIZE_MIN + (STAR_SIZE_MAX - STAR_SIZE_MIN) * t;
}

/** The camera-relative star field built from the catalogue. */
export interface CatalogueStarField {
  positions: Float32Array;
  colours: Float32Array;
  /** Per-star point-size multiplier (see `magnitudeSize`). */
  sizes: Float32Array;
  count: number;
}

/**
 * Build the camera-relative catalogue field: one star per entry above the
 * horizon, placed on the celestial sphere around the camera for the given
 * observer, coloured by B−V and scaled by magnitude. Pure and deterministic
 * for a given camera, observer and table.
 */
export function catalogueStarField(
  camera: Vec3,
  entries: readonly StarEntry[] = STAR_CATALOGUE,
  latitudeDegrees = STAR_OBSERVER_LATITUDE,
  siderealHours = STAR_LOCAL_SIDEREAL_HOURS,
): CatalogueStarField {
  const visible: { entry: StarEntry; dir: Vec3 }[] = [];
  for (const entry of entries) {
    const dir = starDirection(entry, latitudeDegrees, siderealHours);
    if (dir[2] >= 0) visible.push({ entry, dir });
  }
  const count = visible.length;
  const positions = new Float32Array(count * 3);
  const colours = new Float32Array(count * 3);
  const sizes = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    const { entry, dir } = visible[i]!;
    positions[i * 3] = camera[0] + dir[0] * STAR_CATALOGUE_RADIUS;
    positions[i * 3 + 1] = camera[1] + dir[1] * STAR_CATALOGUE_RADIUS;
    positions[i * 3 + 2] = camera[2] + dir[2] * STAR_CATALOGUE_RADIUS;
    const rgb = bvToRgb(entry.bv);
    const brightness = magnitudeBrightness(entry.mag);
    colours[i * 3] = rgb[0] * brightness;
    colours[i * 3 + 1] = rgb[1] * brightness;
    colours[i * 3 + 2] = rgb[2] * brightness;
    sizes[i] = magnitudeSize(entry.mag);
  }
  return { positions, colours, sizes, count };
}
