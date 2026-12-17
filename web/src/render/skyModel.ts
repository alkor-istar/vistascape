/**
 * The physical sky model (Enhanced `physicalSky`, plan section 3): the
 * constants, the atlas layout, the per-tier sizes and a CPU mirror of the
 * GLSL in `shaders/sky.ts`.
 *
 * The model is Hillaire's (2020): the kernel precomputes the transmittance
 * and multi-scattering tables (`kernel/src/sky.rs`); the GPU renders a
 * sky-view table and an aerial-perspective volume from them each time the
 * sun or the camera altitude changes (`render/sky.ts`); a low-tier device
 * marches the sky per fragment against the two kernel tables instead.
 *
 * Everything is in kilometres over a 6360 km planet. Radiance is relative to
 * a white solar irradiance of 1, and `SKY_RADIANCE_SCALE` maps it into the
 * renderer's pre-gain 0..255 domain (see {@link skyToScene}).
 *
 * Every function here mirrors a GLSL function of the same name (minus the
 * `Cpu` suffix) line for line, and `tests/unit/sky-cpu.test.ts` pins them.
 */
import type { QualityTier } from './gpu/device';
import { tierValue } from './gpu/device';
import type { Rgb } from './lighting';

export const SKY_BOTTOM_RADIUS = 6360;
export const SKY_TOP_RADIUS = 6460;
export const RAYLEIGH_SCATTERING: Rgb = [5.802e-3, 13.558e-3, 33.1e-3];
export const RAYLEIGH_SCALE_HEIGHT = 8;
export const MIE_SCATTERING = 3.996e-3;
export const MIE_ABSORPTION = 4.4e-3;
export const MIE_SCALE_HEIGHT = 1.2;
export const OZONE_ABSORPTION: Rgb = [0.65e-3, 1.881e-3, 0.085e-3];
export const OZONE_CENTRE = 25;
export const OZONE_HALF_WIDTH = 15;

/** The kernel tables' sizes (fixed: they are cheap and tier-independent). */
export const TRANSMITTANCE_WIDTH = 256;
export const TRANSMITTANCE_HEIGHT = 64;
export const MULTI_SCATTER_SIZE = 32;

/**
 * Radiance (solar irradiance 1) → the renderer's pre-gain 0..255 scale. A
 * clear noon zenith (about 0.04) lands near 30 before the display encode,
 * about 100 after it, close to a typical sky slot.
 */
export const SKY_RADIANCE_SCALE = 800;
/** The display encode's exponent when the output is not linear (no HDR resolve). */
export const SKY_DISPLAY_GAMMA = 2.2;
/** How far the aerial-perspective volume reaches (km); farther clamps to its last slice. */
export const AERIAL_VOLUME_RANGE_KM = 300;
/** The aerial-perspective volume's slice size (texels), square. */
export const AERIAL_SLICE_SIZE = 32;
/** March steps: the sky-view table, an aerial-perspective froxel, the low-tier fallback. */
export const SKY_VIEW_STEPS = 30;
export const AERIAL_VOLUME_STEPS = 10;
export const SKY_FALLBACK_STEPS = 8;
/** The lowest the sky's sun may sit (degrees): deeper twilight is night. */
export const SKY_MIN_SUN_ELEVATION = -20;

/** The scene's `atmosphere` setting, sanitised like the kernel's `from_slice`. */
export interface AtmosphereParams {
  rayleighScale: number;
  mieDensity: number;
  mieG: number;
  ozoneScale: number;
  groundAlbedo: number;
}

export const DEFAULT_ATMOSPHERE: Readonly<AtmosphereParams> = Object.freeze({
  rayleighScale: 1,
  mieDensity: 1,
  mieG: 0.8,
  ozoneScale: 1,
  groundAlbedo: 0.3,
});

function sane(value: number | undefined, low: number, high: number, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(high, Math.max(low, value));
}

export function atmosphereParams(values: readonly number[]): AtmosphereParams {
  const d = DEFAULT_ATMOSPHERE;
  return {
    rayleighScale: sane(values[0], 0, 10, d.rayleighScale),
    mieDensity: sane(values[1], 0, 50, d.mieDensity),
    mieG: sane(values[2], -0.99, 0.99, d.mieG),
    ozoneScale: sane(values[3], 0, 10, d.ozoneScale),
    groundAlbedo: sane(values[4], 0, 1, d.groundAlbedo),
  };
}

/** The atmosphere as the kernel wants it (`[Rayleigh, Mie, g, ozone, albedo]`). */
export function atmosphereVector(params: AtmosphereParams): number[] {
  return [
    params.rayleighScale,
    params.mieDensity,
    params.mieG,
    params.ozoneScale,
    params.groundAlbedo,
  ];
}

// --- Atlas layout ------------------------------------------------------------

/**
 * Where each table sits in the one RGBA16F atlas the lit passes sample (one
 * texture unit, plan "texture units"):
 *
 *   transmittance  (0, 0)    256 × 64      kernel
 *   multi-scatter  (256, 0)  32 × 32       kernel
 *   sky-view       (288, 0)  w × h         GPU, per tier
 *   aerial volume  (0, 108)  32·slices × 32  GPU, per tier
 *
 * The low tier keeps only the two kernel tables (288 × 64) and marches.
 */
export const ATLAS_TRANSMITTANCE_ORIGIN: [number, number] = [0, 0];
export const ATLAS_MULTI_SCATTER_ORIGIN: [number, number] = [TRANSMITTANCE_WIDTH, 0];
export const ATLAS_SKY_VIEW_ORIGIN: [number, number] = [
  TRANSMITTANCE_WIDTH + MULTI_SCATTER_SIZE,
  0,
];
export const ATLAS_AERIAL_ORIGIN: [number, number] = [0, 108];
/** The kernel tables' own texture (the GPU passes' input): 288 × 64. */
export const SKY_SOURCE_WIDTH = TRANSMITTANCE_WIDTH + MULTI_SCATTER_SIZE;
export const SKY_SOURCE_HEIGHT = TRANSMITTANCE_HEIGHT;

/** How a device evaluates the physical sky. */
export interface SkyPlan {
  /** True: sky-view + aerial-perspective tables on the GPU; false: per-fragment march. */
  luts: boolean;
  skyViewWidth: number;
  skyViewHeight: number;
  aerialSlices: number;
  atlasWidth: number;
  atlasHeight: number;
}

/**
 * The per-tier plan. The low tier, or any device that cannot render to a
 * half-float target, takes the fallback: no sky-view, no volume, 8 march
 * steps per fragment against the kernel tables.
 */
export function skyPlan(tier: QualityTier, halfFloatRenderable: boolean): SkyPlan {
  const luts = tier !== 'low' && halfFloatRenderable;
  if (!luts) {
    return {
      luts: false,
      skyViewWidth: 0,
      skyViewHeight: 0,
      aerialSlices: 0,
      atlasWidth: SKY_SOURCE_WIDTH,
      atlasHeight: SKY_SOURCE_HEIGHT,
    };
  }
  const [skyViewWidth, skyViewHeight] = tierValue<[number, number]>(tier, {
    low: [96, 54],
    mid: [128, 72],
    high: [192, 108],
  });
  const aerialSlices = tierValue(tier, { low: 16, mid: 16, high: 32 });
  return {
    luts: true,
    skyViewWidth,
    skyViewHeight,
    aerialSlices,
    atlasWidth: Math.max(ATLAS_SKY_VIEW_ORIGIN[0] + skyViewWidth, aerialSlices * AERIAL_SLICE_SIZE),
    atlasHeight: ATLAS_AERIAL_ORIGIN[1] + AERIAL_SLICE_SIZE,
  };
}

// --- Half floats -------------------------------------------------------------

/** The value of an IEEE binary16. */
export function halfToFloat(bits: number): number {
  const sign = bits & 0x8000 ? -1 : 1;
  const exponent = (bits >> 10) & 0x1f;
  const mantissa = bits & 0x3ff;
  if (exponent === 0) return sign * mantissa * 2 ** -24;
  if (exponent === 0x1f) return mantissa === 0 ? sign * Infinity : NaN;
  return sign * (1 + mantissa / 1024) * 2 ** (exponent - 15);
}

/** The kernel tables decoded to floats (the CPU mirror's input). */
export interface SkyTables {
  transmittance: Float32Array;
  multiScatter: Float32Array;
}

/** Split and decode the kernel's `sky_luts` output (RGBA halves). */
export function decodeSkyTables(halves: Uint16Array): SkyTables {
  const split = TRANSMITTANCE_WIDTH * TRANSMITTANCE_HEIGHT * 4;
  const decode = (from: number, to: number): Float32Array => {
    const out = new Float32Array(to - from);
    for (let i = from; i < to; i += 1) out[i - from] = halfToFloat(halves[i]!);
    return out;
  };
  return {
    transmittance: decode(0, split),
    multiScatter: decode(split, split + MULTI_SCATTER_SIZE * MULTI_SCATTER_SIZE * 4),
  };
}

function sampleTable(
  table: Float32Array,
  width: number,
  height: number,
  u: number,
  v: number,
): Rgb {
  const fx = Math.min(1, Math.max(0, u)) * (width - 1);
  const fy = Math.min(1, Math.max(0, v)) * (height - 1);
  const x0 = Math.min(width - 1, Math.floor(fx));
  const y0 = Math.min(height - 1, Math.floor(fy));
  const x1 = Math.min(width - 1, x0 + 1);
  const y1 = Math.min(height - 1, y0 + 1);
  const tx = fx - x0;
  const ty = fy - y0;
  const out: Rgb = [0, 0, 0];
  for (let c = 0; c < 3; c += 1) {
    const at = (x: number, y: number): number => table[(y * width + x) * 4 + c]!;
    const top = at(x0, y0) * (1 - tx) + at(x1, y0) * tx;
    const bottom = at(x0, y1) * (1 - tx) + at(x1, y1) * tx;
    out[c] = top * (1 - ty) + bottom * ty;
  }
  return out;
}

// --- The model (mirrors shaders/sky.ts) ---------------------------------------

/** True when the ray from radius `r` with cosine `mu` hits the ground. */
export function skyHitsGround(r: number, mu: number): boolean {
  return mu < 0 && r * r * (mu * mu - 1) + SKY_BOTTOM_RADIUS * SKY_BOTTOM_RADIUS >= 0;
}

function distanceToTop(r: number, mu: number): number {
  const discriminant = r * r * (mu * mu - 1) + SKY_TOP_RADIUS * SKY_TOP_RADIUS;
  return Math.max(0, -r * mu + Math.sqrt(Math.max(discriminant, 0)));
}

function distanceToGround(r: number, mu: number): number {
  const discriminant = r * r * (mu * mu - 1) + SKY_BOTTOM_RADIUS * SKY_BOTTOM_RADIUS;
  return Math.max(0, -r * mu - Math.sqrt(Math.max(discriminant, 0)));
}

/** `(r, mu)` → the transmittance table's unit coordinates (Bruneton). */
export function transmittanceUnit(r: number, mu: number): [number, number] {
  const h = Math.sqrt(SKY_TOP_RADIUS ** 2 - SKY_BOTTOM_RADIUS ** 2);
  const radius = Math.min(SKY_TOP_RADIUS, Math.max(SKY_BOTTOM_RADIUS, r));
  const rho = Math.sqrt(Math.max(radius * radius - SKY_BOTTOM_RADIUS ** 2, 0));
  const d = distanceToTop(radius, mu);
  const dMin = SKY_TOP_RADIUS - radius;
  const dMax = rho + h;
  const xMu = dMax > dMin ? (d - dMin) / (dMax - dMin) : 0;
  return [Math.min(1, Math.max(0, xMu)), Math.min(1, Math.max(0, rho / h))];
}

/** Transmittance to the top from the kernel table; zero in the planet's shadow. */
export function skyTransmittanceCpu(tables: SkyTables, r: number, mu: number): Rgb {
  if (skyHitsGround(r, mu)) return [0, 0, 0];
  const [u, v] = transmittanceUnit(r, mu);
  return sampleTable(tables.transmittance, TRANSMITTANCE_WIDTH, TRANSMITTANCE_HEIGHT, u, v);
}

/** The multiple-scattering term `Psi_ms` from the kernel table. */
export function skyMultiScatterCpu(tables: SkyTables, r: number, muSun: number): Rgb {
  const u = muSun * 0.5 + 0.5;
  const v = (r - SKY_BOTTOM_RADIUS) / (SKY_TOP_RADIUS - SKY_BOTTOM_RADIUS);
  return sampleTable(tables.multiScatter, MULTI_SCATTER_SIZE, MULTI_SCATTER_SIZE, u, v);
}

/** Scattering (Rayleigh RGB, Mie scalar) and extinction RGB at altitude `h` km. */
export function skyMedium(
  params: AtmosphereParams,
  h: number,
): { rayleigh: Rgb; mie: number; extinction: Rgb } {
  const altitude = Math.max(h, 0);
  const rayleighDensity = Math.exp(-altitude / RAYLEIGH_SCALE_HEIGHT) * params.rayleighScale;
  const mieDensity = Math.exp(-altitude / MIE_SCALE_HEIGHT) * params.mieDensity;
  const ozone =
    Math.max(0, 1 - Math.abs(altitude - OZONE_CENTRE) / OZONE_HALF_WIDTH) * params.ozoneScale;
  const rayleigh = RAYLEIGH_SCATTERING.map((b) => b * rayleighDensity) as Rgb;
  const mie = MIE_SCATTERING * mieDensity;
  const extinction = rayleigh.map(
    (r, c) => r + (MIE_SCATTERING + MIE_ABSORPTION) * mieDensity + OZONE_ABSORPTION[c]! * ozone,
  ) as Rgb;
  return { rayleigh, mie, extinction };
}

export function rayleighPhase(cosine: number): number {
  return (3 / (16 * Math.PI)) * (1 + cosine * cosine);
}

/** Cornette-Shanks Mie phase. */
export function miePhase(cosine: number, g: number): number {
  const g2 = g * g;
  const denominator = Math.max(1 + g2 - 2 * g * cosine, 1e-6);
  return (
    ((3 / (8 * Math.PI)) * (1 - g2) * (1 + cosine * cosine)) /
    ((2 + g2) * denominator * Math.sqrt(denominator))
  );
}

/** The inputs of a march: the frame's sky uniforms. */
export interface SkyFrame {
  params: AtmosphereParams;
  /** Unit vector toward the sky's sun (x east, y north, z up), may be below the horizon. */
  sun: Rgb;
  /** Camera altitude (km). */
  altitude: number;
  /** The haze-slot tint on Mie scattering. */
  mieTint: Rgb;
}

/**
 * Single scattering (plus the multi-scattering term) along `dir` from the
 * camera for at most `maxDistance` km, with `steps` quadratic segments.
 * Returns the in-scattered radiance and the mean transmittance.
 */
export function skyMarchCpu(
  tables: SkyTables,
  frame: SkyFrame,
  dir: Rgb,
  maxDistance: number,
  steps: number,
): { radiance: Rgb; transmittance: number } {
  const r = SKY_BOTTOM_RADIUS + frame.altitude;
  const mu = dir[2];
  const end = skyHitsGround(r, mu) ? distanceToGround(r, mu) : distanceToTop(r, mu);
  const length = Math.min(end, maxDistance);
  const cosine = dir[0] * frame.sun[0] + dir[1] * frame.sun[1] + dir[2] * frame.sun[2];
  const phaseR = rayleighPhase(cosine);
  const phaseM = miePhase(cosine, frame.params.mieG);
  const radiance: Rgb = [0, 0, 0];
  const throughput: Rgb = [1, 1, 1];
  let previous = 0;
  for (let i = 0; i < steps; i += 1) {
    const next = length * ((i + 1) / steps) ** 2;
    const dt = next - previous;
    const t = (previous + next) * 0.5;
    previous = next;
    const p: Rgb = [dir[0] * t, dir[1] * t, r + dir[2] * t];
    const radius = Math.hypot(p[0], p[1], p[2]);
    const muSun = (p[0] * frame.sun[0] + p[1] * frame.sun[1] + p[2] * frame.sun[2]) / radius;
    const sunT = skyTransmittanceCpu(tables, radius, muSun);
    const ms = skyMultiScatterCpu(tables, radius, muSun);
    const medium = skyMedium(frame.params, radius - SKY_BOTTOM_RADIUS);
    for (let c = 0; c < 3; c += 1) {
      const mie = medium.mie * frame.mieTint[c]!;
      const scattering = medium.rayleigh[c]! + mie;
      const source = sunT[c]! * (medium.rayleigh[c]! * phaseR + mie * phaseM) + ms[c]! * scattering;
      const extinction = Math.max(medium.extinction[c]!, 1e-9);
      const stepT = Math.exp(-extinction * dt);
      radiance[c]! += (throughput[c]! * (source - source * stepT)) / extinction;
      throughput[c]! *= stepT;
    }
  }
  return {
    radiance,
    transmittance: (throughput[0] + throughput[1] + throughput[2]) / 3,
  };
}

/**
 * Sky-view parametrisation (Hillaire 2020): `u` is the view's azimuth from
 * the sun (`sqrt` around the sun), `v` the zenith angle with the horizon at
 * 0.5 (`sqrt`-compressed toward it).
 */
export function skyViewUnit(
  altitude: number,
  viewZenithCos: number,
  lightViewCos: number,
): [number, number] {
  const r = SKY_BOTTOM_RADIUS + Math.max(altitude, 0);
  const horizonDistance = Math.sqrt(Math.max(r * r - SKY_BOTTOM_RADIUS ** 2, 0));
  const beta = Math.acos(Math.min(1, horizonDistance / r));
  const zenithHorizonAngle = Math.PI - beta;
  const viewZenithAngle = Math.acos(Math.min(1, Math.max(-1, viewZenithCos)));
  let v: number;
  if (viewZenithAngle < zenithHorizonAngle) {
    const coord = 1 - Math.sqrt(Math.max(1 - viewZenithAngle / zenithHorizonAngle, 0));
    v = coord * 0.5;
  } else {
    const coord = Math.sqrt(Math.max((viewZenithAngle - zenithHorizonAngle) / beta, 0));
    v = coord * 0.5 + 0.5;
  }
  const u = Math.sqrt(Math.min(1, Math.max(0, -lightViewCos * 0.5 + 0.5)));
  return [u, Math.min(1, v)];
}

/** The inverse of {@link skyViewUnit}: `(cos zenith, cos azimuth-from-sun)`. */
export function skyViewDirection(altitude: number, u: number, v: number): [number, number] {
  const r = SKY_BOTTOM_RADIUS + Math.max(altitude, 0);
  const horizonDistance = Math.sqrt(Math.max(r * r - SKY_BOTTOM_RADIUS ** 2, 0));
  const beta = Math.acos(Math.min(1, horizonDistance / r));
  const zenithHorizonAngle = Math.PI - beta;
  let viewZenithAngle: number;
  if (v < 0.5) {
    const coord = 1 - 2 * v;
    viewZenithAngle = zenithHorizonAngle * (1 - coord * coord);
  } else {
    const coord = v * 2 - 1;
    viewZenithAngle = zenithHorizonAngle + beta * coord * coord;
  }
  const lightViewCos = -(u * u * 2 - 1);
  return [Math.cos(viewZenithAngle), lightViewCos];
}

/**
 * Radiance → the renderer's pre-gain 0..255 domain. With `linear` (the HDR
 * resolve does the display transform) this is the plain scale; otherwise a
 * display encode, so the sky reads correctly through the 8-bit path.
 */
export function skyToScene(radiance: Rgb, linear: boolean): Rgb {
  return radiance.map((value) => {
    const scene = Math.max(value, 0) * SKY_RADIANCE_SCALE;
    return linear ? scene : 255 * Math.pow(scene / 255, 1 / SKY_DISPLAY_GAMMA);
  }) as Rgb;
}

// --- CPU-only helpers (no GLSL counterpart) -----------------------------------

/** Transmittance to the top, integrated directly (64 midpoint steps, like the kernel). */
export function transmittanceToTop(params: AtmosphereParams, r: number, mu: number): Rgb {
  const radius = Math.min(SKY_TOP_RADIUS, Math.max(SKY_BOTTOM_RADIUS, r));
  if (skyHitsGround(radius, mu)) return [0, 0, 0];
  const length = distanceToTop(radius, mu);
  const steps = 64;
  const dt = length / steps;
  const depth: Rgb = [0, 0, 0];
  for (let i = 0; i < steps; i += 1) {
    const t = (i + 0.5) * dt;
    const h = Math.sqrt(radius * radius + t * t + 2 * radius * mu * t) - SKY_BOTTOM_RADIUS;
    const { extinction } = skyMedium(params, h);
    for (let c = 0; c < 3; c += 1) depth[c]! += extinction[c]! * dt;
  }
  return depth.map((d) => Math.exp(-d)) as Rgb;
}

/**
 * The physical sun colour: the slot's sun coefficient times the transmittance
 * toward the sky's sun at the camera, normalised by the zenith transmittance
 * so a high sun keeps the slot colour and a low one reddens and dims. A sun
 * below the horizon gives zero (twilight: the terrain keeps the ambient).
 */
export function physicalSunCoefficient(
  sun: Rgb,
  params: AtmosphereParams,
  altitude: number,
  sunElevationSin: number,
): Rgb {
  const r = SKY_BOTTOM_RADIUS + Math.max(altitude, 0);
  const toward = transmittanceToTop(params, r, sunElevationSin);
  const zenith = transmittanceToTop(params, r, 1);
  return sun.map((value, c) =>
    Math.trunc(value * Math.min(1, toward[c]! / Math.max(zenith[c]!, 1e-6))),
  ) as Rgb;
}

/** The haze slot as a Mie tint: unit luminance, each channel ≤ 3; black → white. */
export function mieTint(haze: Rgb): Rgb {
  const luminance = 0.2126 * haze[0] + 0.7152 * haze[1] + 0.0722 * haze[2];
  if (luminance < 1) return [1, 1, 1];
  return haze.map((c) => Math.min(3, c / luminance)) as Rgb;
}

/** Camera altitude in km for the sky (world z metres above datum 0). */
export function skyAltitudeKm(cameraZ: number): number {
  return Math.min(SKY_TOP_RADIUS - SKY_BOTTOM_RADIUS - 1, Math.max(0.001, cameraZ / 1000));
}

/**
 * The sky's sun direction. With `sun_from_time` on it is the *true* sun from
 * the date, time and location (so twilight works below the horizon, down to
 * {@link SKY_MIN_SUN_ELEVATION}); otherwise the stored angles, which are
 * clamped to the horizon. The bearing is always the stored `sun_azimuth`.
 */
export function skySunDirection(azimuthDeg: number, elevationDeg: number): Rgb {
  const elevation = Math.max(SKY_MIN_SUN_ELEVATION, Math.min(90, elevationDeg));
  const a = (azimuthDeg * Math.PI) / 180;
  const d = (elevation * Math.PI) / 180;
  return [-Math.cos(d) * Math.sin(a), Math.cos(d) * Math.cos(a), Math.sin(d)];
}
