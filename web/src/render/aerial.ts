/**
 * Enhanced aerial perspective (the `AERIAL_PERSPECTIVE` feature).
 *
 * Classic hazes a fragment with the renderer's fixed `H` shape
 * (`hazeH` / `hazeWeight` in `render/atmosphere.ts`): a distance-squared blend
 * whose colour is the lit haze slot, with no view or altitude physics. Enhanced
 * replaces that term with a single-scattering exponential atmosphere:
 *
 *   σ(z)  = σ₀ · exp(-(z - z_base) / H)          extinction per metre
 *   τ     = ∫₀^d σ(z(t)) dt                       optical depth along the ray
 *   T     = exp(-τ)                               transmittance
 *   C     = C_lit · T + L_in · (1 - T)            aerial perspective blend
 *
 * with `H` the haze scale height, `z_base` the scene's minimum elevation (the
 * same altitude base Classic uses, `uHazeColour.w`) and `σ₀ = hazeDensity ·
 * AERIAL_EXTINCTION_SCALE` (sub-linear in the Haze setting, see
 * `aerialExtinction`) so the scene's own Haze setting drives the density.
 * `L_in` is the lit haze slot tinted by a forward-scattering lobe on the view
 * and sun directions, so looking into the sun warms the haze and looking away
 * from it cools it. No new scene setting is introduced: density, haze colour,
 * sun/ambient light, camera and fragment altitude all come from the existing
 * `AtmosphereInputs` / per-frame uniforms.
 *
 * The optical depth has a closed form. With `Δz = z_point - z_camera`:
 *
 *   τ = σ₀ · d · k_camera · g(x),   x = Δz / H,
 *   g(x) = (1 - e^-x) / x,
 *
 * and `g` is evaluated by its series near zero so a level ray (`x = 0`) never
 * divides by zero. `g` is positive for every finite `x`, so τ grows strictly
 * with distance; τ is zero at the camera exactly. `k_camera = exp(-(z_camera -
 * z_base)/H)` falls with the camera altitude, so a ray at a fixed length loses
 * optical depth as the camera rises, and gains it below the layer.
 *
 * `shaders/aerial.ts` is the GLSL mirror; keep the two in step. The four model
 * constants the shader needs at run time live in `uAerialParams` (uploaded in
 * `renderer.ts`), and the two clamp constants are embedded as literals.
 */
import { dot, type Vec3 } from './camera';
import type { Rgb } from './lighting';

/** Exponential atmosphere scale height (metres). */
export const AERIAL_SCALE_HEIGHT = 1250;
/**
 * Extinction per metre per unit of the scene's Haze setting, at the reference
 * density (`AERIAL_DENSITY_REFERENCE`). 0.85 µ/m·unit is calibrated so a
 * typical Haze 100 scene is as hazy as Classic at long range.
 */
export const AERIAL_EXTINCTION_SCALE = 0.85e-6;
/** The Haze setting at which extinction is exactly `scale · density`. */
export const AERIAL_DENSITY_REFERENCE = 100;
/**
 * Sub-linear exponent of extinction in the Haze setting. Classic's haze weight
 * is linear in density but is squashed by `w / (w + 256)`, so strong settings
 * (e.g. mountain7's 476) saturate far less than a linear σ₀ would; an exponent
 * below one reproduces that compression. Verified against Classic's optical
 * depth `ln(1 + w/256)` for Haze 100 and 476 scenes (see the tests).
 */
export const AERIAL_DENSITY_EXPONENT = 0.6;
/** Peak sunward in-scatter boost (a fraction of the lit haze colour). */
export const AERIAL_SUN_GLOW = 0.5;
/** Forward-scattering lobe exponent. */
export const AERIAL_SUN_POWER = 8;
/** Hard cap on τ: keeps `exp(-τ)` finite (T ≈ 0 well before this). */
export const AERIAL_MAX_OPTICAL_DEPTH = 40;
/** Below this ray length the camera is treated as the fragment (T = 1). */
export const AERIAL_MIN_DISTANCE = 1e-4;
/** The exponent clamp that keeps `exp` inside a float32's range. */
const EXP_CLAMP = 60;

/** The per-fragment inputs of the aerial model (CPU mirror of the uniforms). */
export interface AerialInputs {
  /** The eye. */
  camera: Vec3;
  /** The shaded fragment (world metres). */
  point: Vec3;
  /** The scene's Haze setting (`uAmbient.w`). */
  density: number;
  /** The lit haze colour, 0..255 (`uHazeColour.rgb`, or the sky-haze slot). */
  hazeColour: Rgb;
  /** Unit vector toward the sun (guarded here). */
  sunDir: Vec3;
  /** The lit sun coefficient, 0..255 (`uLight.rgb`). */
  sun: Rgb;
  /** The lit ambient coefficient, 0..255 (`uAmbient.rgb`). */
  ambient: Rgb;
  /** The altitude the exponential is measured from (`uHazeColour.w`). */
  baseAltitude: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** A unit vector, or `fallback` when the input (or its length) is unusable. */
function safeDirection(vector: Vec3, fallback: Vec3): Vec3 {
  const length = Math.hypot(vector[0], vector[1], vector[2]);
  if (!Number.isFinite(length) || length < 1e-6) return fallback;
  return [vector[0] / length, vector[1] / length, vector[2] / length];
}

/**
 * `g(x) = (1 - e^-x) / x`, with the series `1 - x/2 + x²/6` near zero.
 * Positive for every finite `x`, so the optical depth is monotonic.
 */
function opticalDepthShape(x: number): number {
  const clamped = clamp(x, -EXP_CLAMP, EXP_CLAMP);
  if (Math.abs(clamped) > 1e-4) return (1 - Math.exp(-clamped)) / clamped;
  return 1 - 0.5 * clamped + (clamped * clamped) / 6;
}

/** `σ₀` (extinction per metre at the base altitude) for a Haze setting. */
export function aerialExtinction(
  density: number,
  extinctionScale = AERIAL_EXTINCTION_SCALE,
): number {
  if (!(density > 0)) return 0;
  return (
    extinctionScale *
    AERIAL_DENSITY_REFERENCE *
    Math.pow(density / AERIAL_DENSITY_REFERENCE, AERIAL_DENSITY_EXPONENT)
  );
}

/** Per-channel relative luminance of an 0..255 colour, clamped to 0..1. */
function luminance(rgb: Rgb): number {
  return clamp((rgb[0] * 0.299 + rgb[1] * 0.587 + rgb[2] * 0.114) / 255, 0, 1);
}

/**
 * The optical depth from `camera` to `point` through the exponential
 * atmosphere. Zero when the Haze setting is zero and exactly at the camera;
 * finite at the horizon and for a camera below or above the layer.
 */
export function aerialOpticalDepth(
  camera: Vec3,
  point: Vec3,
  density: number,
  baseAltitude: number,
  scaleHeight = AERIAL_SCALE_HEIGHT,
  extinctionScale = AERIAL_EXTINCTION_SCALE,
): number {
  if (!(density > 0)) return 0;
  const dx = point[0] - camera[0];
  const dy = point[1] - camera[1];
  const dz = point[2] - camera[2];
  const distance = Math.hypot(dx, dy, dz);
  if (!(distance > AERIAL_MIN_DISTANCE)) return 0;
  const height = scaleHeight > 0 ? scaleHeight : AERIAL_SCALE_HEIGHT;
  const cameraHeight = clamp((camera[2] - baseAltitude) / height, -EXP_CLAMP, EXP_CLAMP);
  const cameraDensity = Math.exp(-cameraHeight);
  const shape = opticalDepthShape(dz / height);
  const depth = aerialExtinction(density, extinctionScale) * distance * cameraDensity * shape;
  if (!Number.isFinite(depth)) return AERIAL_MAX_OPTICAL_DEPTH;
  return clamp(depth, 0, AERIAL_MAX_OPTICAL_DEPTH);
}

/** The optical depth's transmittance `T = exp(-τ)`. */
export function aerialTransmittance(depth: number): number {
  return Math.exp(-clamp(depth, 0, AERIAL_MAX_OPTICAL_DEPTH));
}

/**
 * The in-scatter colour (0..255): the lit haze slot with a forward-scattering
 * sun lobe. `sun` and `ambient` are the scene's coefficients, so a night sky
 * (a dark sun slot) keeps the lobe suppressed. Zero-length view/sun vectors
 * fall back to a neutral direction rather than producing NaN.
 */
export function aerialInscatter(inputs: AerialInputs): Rgb {
  const toPoint: Vec3 = [
    inputs.point[0] - inputs.camera[0],
    inputs.point[1] - inputs.camera[1],
    inputs.point[2] - inputs.camera[2],
  ];
  const view = safeDirection(toPoint, [0, 0, 1]);
  const sun = safeDirection(inputs.sunDir, [0, 0, 1]);
  const forward = clamp(dot(view, sun), 0, 1);
  const sunLuminance = luminance(inputs.sun);
  const ambientWeight = 0.5 + 0.5 * luminance(inputs.ambient);
  const glow = AERIAL_SUN_GLOW * Math.pow(forward, AERIAL_SUN_POWER) * sunLuminance * ambientWeight;
  return [
    clamp(inputs.hazeColour[0] * (1 + glow), 0, 255),
    clamp(inputs.hazeColour[1] * (1 + glow), 0, 255),
    clamp(inputs.hazeColour[2] * (1 + glow), 0, 255),
  ];
}

/** One channel of the aerial blend: `lit · T + L_in · (1 - T)`. */
export function aerialChannel(lit: number, channel: 0 | 1 | 2, inputs: AerialInputs): number {
  const depth = aerialOpticalDepth(
    inputs.camera,
    inputs.point,
    inputs.density,
    inputs.baseAltitude,
  );
  if (depth <= 0) return lit;
  const transmittance = aerialTransmittance(depth);
  const inscatter = aerialInscatter(inputs);
  return lit * transmittance + inscatter[channel] * (1 - transmittance);
}

/** The RGB aerial blend. `lit` is the shaded material in 0..255. */
export function aerialPerspective(lit: Rgb, inputs: AerialInputs): Rgb {
  return [
    aerialChannel(lit[0], 0, inputs),
    aerialChannel(lit[1], 1, inputs),
    aerialChannel(lit[2], 2, inputs),
  ];
}

/**
 * The constants the GLSL mirror receives in `uAerialParams`, in declaration
 * order: `(scale height, extinction scale, sun glow, sun power)`.
 */
export const AERIAL_PARAMS: readonly [number, number, number, number] = [
  AERIAL_SCALE_HEIGHT,
  AERIAL_EXTINCTION_SCALE,
  AERIAL_SUN_GLOW,
  AERIAL_SUN_POWER,
];
