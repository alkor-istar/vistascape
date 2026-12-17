/**
 * SH sky ambient (Enhanced `shAmbient`, plan section 5b): the terrain's
 * ambient coefficient as the irradiance of the sky, projected onto L2 real
 * spherical harmonics on the CPU and uploaded as nine `vec3` uniforms
 * (`uShAmbient`, `shaders/ambient.ts`). No texture: the terrain fragment's
 * sampler budget is full.
 *
 * ## The sky
 *
 * - **Physical sky** (`sky_model` 1 with its kernel tables): the radiance of
 *   the upper hemisphere is marched with the CPU mirror of the sky model
 *   (`skyMarchCpu` over the kernel's transmittance and multi-scattering
 *   tables, {@link SKY_AMBIENT_STEPS} steps), the same tables the GPU
 *   sky-view LUT is rendered from.
 * - **Slot sky** otherwise: the horizon slot at the horizon blending to the
 *   sky slot at the zenith (`sqrt` of the elevation fraction, the placeholder
 *   sky's profile without its 35 % cap), decoded from sRGB to linear.
 * - **Ground bounce** below the horizon, uniform and Lambertian:
 *   `albedo / π · E_ground`, the albedo being the `atmosphere` setting's
 *   ground albedo. Under the physical sky `E_ground` is the sky irradiance
 *   on the ground plus the sun's (`T_sun · sin e`); under the slot sky only
 *   the sky's, as its units carry no sun.
 *
 * ## Projection
 *
 * Gauss–Legendre in `z = cos θ` on each hemisphere separately (the horizon
 * is where the sky meets the ground) and the midpoint rule in azimuth: exact
 * for a polynomial sky, so a constant or a linear sky reproduces the
 * analytic irradiance to rounding. The radiance coefficients
 * `L_lm` become irradiance with Ramamoorthi and Hanrahan's (2001) cosine-lobe
 * factors `Â_0 = π`, `Â_1 = 2π/3`, `Â_2 = π/4`.
 *
 * ## Scale
 *
 * The Classic ambient is a 0..255 coefficient from the ambient slot and the
 * contrast; it stays the user's control. The irradiance is divided, per
 * channel, by a **reference** irradiance on an upward normal and multiplied
 * by that coefficient: under the slot sky the reference is the same sky (so
 * flat open ground keeps exactly the Classic ambient and only the
 * orientation varies), under the physical sky it is the same atmosphere with
 * the sun at the zenith (so, like `physicalSunCoefficient`, a high sun keeps
 * the slot colour and a low or set sun dims and tints the ambient).
 */
import type { Rgb } from './lighting';
import { srgbToLinear } from './shaders/outputEncoding';
import {
  decodeSkyTables,
  skyMarchCpu,
  skyTransmittanceCpu,
  SKY_BOTTOM_RADIUS,
  type AtmosphereParams,
  type SkyFrame,
  type SkyTables,
} from './skyModel';

/** A read-only RGB input. */
type RgbIn = readonly [number, number, number];

/** Nine RGB coefficients, basis order of {@link shBasis}. */
export type ShRgb = Rgb[];

/** Quadrature: Gauss–Legendre nodes in `z` per hemisphere, steps in azimuth. */
export const SKY_AMBIENT_Z_NODES = 8;
export const SKY_AMBIENT_AZIMUTH_STEPS = 32;
/** March steps per sky direction. */
export const SKY_AMBIENT_STEPS = 12;
/** The cosine-lobe convolution per band (Ramamoorthi and Hanrahan 2001). */
export const SH_COSINE_LOBE: readonly number[] = [Math.PI, (2 * Math.PI) / 3, Math.PI / 4];
const BAND_OF = [0, 1, 1, 1, 2, 2, 2, 2, 2];

/** The real SH normalisation constants (the GLSL rounds them to 8 digits). */
const SH_C0 = 0.5 * Math.sqrt(1 / Math.PI);
const SH_C1 = 0.5 * Math.sqrt(3 / Math.PI);
const SH_C2 = 0.5 * Math.sqrt(15 / Math.PI);
const SH_C20 = 0.25 * Math.sqrt(5 / Math.PI);
const SH_C22 = 0.25 * Math.sqrt(15 / Math.PI);

/**
 * The nine real SH basis functions at unit direction `(x, y, z)`: Y00,
 * Y1-1 (y), Y10 (z), Y11 (x), Y2-2 (xy), Y2-1 (yz), Y20 (3z²−1), Y21 (xz),
 * Y22 (x²−y²). The GLSL twin is `shAmbient` in `shaders/ambient.ts`.
 */
export function shBasis(x: number, y: number, z: number): number[] {
  return [
    SH_C0,
    SH_C1 * y,
    SH_C1 * z,
    SH_C1 * x,
    SH_C2 * x * y,
    SH_C2 * y * z,
    SH_C20 * (3 * z * z - 1),
    SH_C2 * x * z,
    SH_C22 * (x * x - y * y),
  ];
}

/** Project a radiance function of direction onto L2 SH (radiance coefficients). */
export function projectSh(
  radiance: (x: number, y: number, z: number) => Rgb,
  zNodes = SKY_AMBIENT_Z_NODES,
  azimuthSteps = SKY_AMBIENT_AZIMUTH_STEPS,
): ShRgb {
  const out: ShRgb = Array.from({ length: 9 }, () => [0, 0, 0] as Rgb);
  const { nodes, weights } = gaussLegendre(zNodes);
  const dPhi = (2 * Math.PI) / azimuthSteps;
  // Each hemisphere on its own, so the horizon is a quadrature boundary.
  for (const hemisphere of [-1, 1]) {
    for (let i = 0; i < zNodes; i += 1) {
      // Node on [0, 1] (weights sum to 1 there).
      const z = hemisphere * 0.5 * (nodes[i]! + 1);
      const cell = 0.5 * weights[i]! * dPhi;
      const ring = Math.sqrt(Math.max(0, 1 - z * z));
      for (let j = 0; j < azimuthSteps; j += 1) {
        const phi = (j + 0.5) * dPhi;
        const x = ring * Math.cos(phi);
        const y = ring * Math.sin(phi);
        const value = radiance(x, y, z);
        const basis = shBasis(x, y, z);
        for (let k = 0; k < 9; k += 1) {
          const w = basis[k]! * cell;
          out[k]![0] += value[0] * w;
          out[k]![1] += value[1] * w;
          out[k]![2] += value[2] * w;
        }
      }
    }
  }
  return out;
}

const legendre = new Map<number, { nodes: number[]; weights: number[] }>();

/** Gauss–Legendre nodes and weights on [−1, 1] (Newton on P_n), cached. */
export function gaussLegendre(n: number): { nodes: number[]; weights: number[] } {
  const cached = legendre.get(n);
  if (cached) return cached;
  const nodes: number[] = [];
  const weights: number[] = [];
  for (let i = 0; i < n; i += 1) {
    let x = Math.cos((Math.PI * (i + 0.75)) / (n + 0.5));
    let derivative = 1;
    for (let iteration = 0; iteration < 100; iteration += 1) {
      let p0 = 1;
      let p1 = x;
      for (let k = 2; k <= n; k += 1) {
        const p2 = ((2 * k - 1) * x * p1 - (k - 1) * p0) / k;
        p0 = p1;
        p1 = p2;
      }
      if (n === 1) p0 = 1;
      derivative = (n * (x * p1 - p0)) / (x * x - 1);
      const step = p1 / derivative;
      x -= step;
      if (Math.abs(step) < 1e-15) break;
    }
    nodes.push(x);
    weights.push(2 / ((1 - x * x) * derivative * derivative));
  }
  const result = { nodes, weights };
  legendre.set(n, result);
  return result;
}

/** Radiance coefficients → irradiance coefficients (cosine-lobe convolution). */
export function irradianceSh(radiance: ShRgb): ShRgb {
  return radiance.map((c, k) => {
    const a = SH_COSINE_LOBE[BAND_OF[k]!]!;
    return [c[0] * a, c[1] * a, c[2] * a] as Rgb;
  });
}

/** Evaluate coefficients at a unit normal (unclamped). */
export function evalSh(coefficients: ShRgb, n: readonly [number, number, number]): Rgb {
  const basis = shBasis(n[0], n[1], n[2]);
  const out: Rgb = [0, 0, 0];
  for (let k = 0; k < 9; k += 1) {
    for (let c = 0; c < 3; c += 1) out[c]! += coefficients[k]![c]! * basis[k]!;
  }
  return out;
}

function add(a: ShRgb, b: ShRgb, scale: Rgb): ShRgb {
  return a.map((c, k) => c.map((v, ch) => v + b[k]![ch]! * scale[ch]!) as Rgb);
}

/** The projection of the lower hemisphere's indicator (unit ground radiance). */
let groundIndicator: ShRgb | null = null;
function lowerHemisphere(): ShRgb {
  groundIndicator ??= projectSh((_x, _y, z) => (z < 0 ? [1, 1, 1] : [0, 0, 0]));
  return groundIndicator;
}

const UP: [number, number, number] = [0, 0, 1];

/**
 * Radiance SH of a sky given on the upper hemisphere, plus a uniform
 * Lambertian ground of `albedo` lit by that sky and by `groundSun` (the
 * direct irradiance on the ground, in the sky's units).
 */
export function skyWithGroundSh(
  sky: (x: number, y: number, z: number) => Rgb,
  albedo: number,
  groundSun: Rgb = [0, 0, 0],
): ShRgb {
  const upper = projectSh((x, y, z) => (z >= 0 ? sky(x, y, z) : [0, 0, 0]));
  const skyOnGround = evalSh(irradianceSh(upper), UP);
  const ground = skyOnGround.map(
    (e, c) => (albedo / Math.PI) * (Math.max(e, 0) + groundSun[c]!),
  ) as Rgb;
  return add(upper, lowerHemisphere(), ground);
}

/** The slot sky's radiance: horizon slot → sky slot (0..1 sRGB colours, decoded). */
export function slotSkyRadiance(
  horizon: RgbIn,
  zenith: RgbIn,
): (x: number, y: number, z: number) => Rgb {
  const h = horizon.map(srgbToLinear) as Rgb;
  const s = zenith.map(srgbToLinear) as Rgb;
  return (_x, _y, z) => {
    const elevation = Math.asin(Math.min(1, Math.max(0, z))) / (Math.PI / 2);
    const t = Math.sqrt(elevation);
    return [h[0] + (s[0] - h[0]) * t, h[1] + (s[1] - h[1]) * t, h[2] + (s[2] - h[2]) * t];
  };
}

/** The physical sky's radiance (solar irradiance 1) from the kernel tables. */
export function physicalSkyRadiance(
  tables: SkyTables,
  frame: SkyFrame,
): (x: number, y: number, z: number) => Rgb {
  return (x, y, z) =>
    skyMarchCpu(tables, frame, [x, y, Math.max(z, 1e-4)], Infinity, SKY_AMBIENT_STEPS).radiance;
}

/** The sun's direct irradiance on the ground at the camera (sky units). */
function sunOnGround(tables: SkyTables, frame: SkyFrame): Rgb {
  const elevation = frame.sun[2];
  if (elevation <= 0) return [0, 0, 0];
  const t = skyTransmittanceCpu(tables, SKY_BOTTOM_RADIUS + frame.altitude, elevation);
  return t.map((v) => v * elevation) as Rgb;
}

/** Scale irradiance SH so its value at `UP` per channel maps reference → `ambient`. */
export function scaleToAmbient(irradiance: ShRgb, reference: RgbIn, ambient: RgbIn): ShRgb {
  const scale = reference.map((r, c) => ambient[c]! / Math.max(r, 1e-6)) as Rgb;
  return irradiance.map((c) => c.map((v, ch) => v * scale[ch]!) as Rgb);
}

/** What the frame's ambient SH depends on. */
export interface SkyAmbientInputs {
  /** The Classic ambient coefficient (0..255 per channel). */
  ambient: RgbIn;
  /** The ground albedo (the `atmosphere` setting's fifth value). */
  albedo: number;
  /** The physical sky, or null for the slot sky. */
  physical: {
    tables: Uint16Array;
    params: AtmosphereParams;
    sun: Rgb;
    altitude: number;
    mieTint: Rgb;
  } | null;
  /** The slot sky's horizon and zenith colours (0..1, sRGB). */
  horizon: RgbIn;
  zenith: RgbIn;
}

/** The frame's `uShAmbient` coefficients (irradiance, ambient-coefficient units). */
export function skyAmbientSh(inputs: SkyAmbientInputs): ShRgb {
  const albedo = Math.min(1, Math.max(0, inputs.albedo));
  if (!inputs.physical) {
    const sky = irradianceSh(
      skyWithGroundSh(slotSkyRadiance(inputs.horizon, inputs.zenith), albedo),
    );
    return scaleToAmbient(sky, evalSh(sky, UP), inputs.ambient);
  }
  const { tables: halves, params, sun, altitude, mieTint } = inputs.physical;
  const tables = decodedTables(halves);
  const frame: SkyFrame = { params, sun, altitude, mieTint };
  const sky = irradianceSh(
    skyWithGroundSh(physicalSkyRadiance(tables, frame), albedo, sunOnGround(tables, frame)),
  );
  const noon: SkyFrame = { ...frame, sun: [0, 0, 1] };
  const reference = irradianceSh(
    skyWithGroundSh(physicalSkyRadiance(tables, noon), albedo, sunOnGround(tables, noon)),
  );
  return scaleToAmbient(sky, evalSh(reference, UP), inputs.ambient);
}

let lastHalves: Uint16Array | null = null;
let lastTables: SkyTables | null = null;
function decodedTables(halves: Uint16Array): SkyTables {
  if (halves !== lastHalves) {
    lastTables = decodeSkyTables(halves);
    lastHalves = halves;
  }
  return lastTables!;
}

let lastKey: string | null = null;
let lastValue: Float32Array | null = null;

/**
 * {@link skyAmbientSh} flattened for `uniform3fv` (27 floats), memoised on
 * the inputs (the sun, the atmosphere, the ambient, the slot colours), so a
 * frame that changes none of them costs a key comparison.
 */
export function skyAmbientUniform(inputs: SkyAmbientInputs): Float32Array {
  const physical = inputs.physical;
  const key = JSON.stringify([
    inputs.ambient,
    inputs.albedo,
    inputs.horizon,
    inputs.zenith,
    physical
      ? [physical.params, physical.sun, physical.altitude, physical.mieTint, physical.tables.length]
      : null,
  ]);
  if (key === lastKey && lastValue && (!physical || physical.tables === lastHalves)) {
    return lastValue;
  }
  const value = new Float32Array(27);
  skyAmbientSh(inputs).forEach((c, k) => value.set(c, k * 3));
  lastKey = key;
  lastValue = value;
  return value;
}
