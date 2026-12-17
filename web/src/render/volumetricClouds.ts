/**
 * Volumetric clouds (Enhanced `volumetricClouds`, plan section 8) — the CPU
 * half: the density, phase and transmittance model the GLSL in
 * `shaders/clouds3d.ts` mirrors, the per-tier march plans, and the top-down
 * cloud-shadow map the terrain samples.
 *
 * ## Model
 *
 * The clouds fill a slab from `cloud_altitude` to `cloud_altitude +
 * cloud_thickness` (metres). At a point the extinction is
 *
 *     σ = cloud_density · CLOUD_SIGMA · d,   d ∈ [0, 1]
 *
 * where `d` comes from
 *
 * - the **coverage** α: the scene's 256² cloud pattern through the Classic
 *   cloud table's alpha (`cloud_coverage` / `cloud_sharpness` thresholds,
 *   exactly the flat layer's per-corner opacity), bilinear between the
 *   pattern cells on the same mirrored world tiling as the Enhanced flat
 *   layer (`clouds.ts`), faded out radially around the camera like it;
 * - a **height shape**: a soft base and a top that rises with α (thin cover
 *   gives low clouds, full cover towers);
 * - a tiling 64³ **Perlin–Worley noise** (`kernel/src/cloud_noise.rs`): the
 *   base channel times the height shape is remapped from `[1 − α, 1]`, then
 *   eroded by a 5× finer Worley channel at the edges;
 * - **fractal detail** (`cloud_detail`): two more Worley samples displace the
 *   base noise, breaking the surface into billows. Level 0 adds nothing.
 *
 * Lighting per sample: the sun's optical depth through a short cone of
 * samples toward it, a Beer–Powder term, a dual-lobe Henyey–Greenstein phase
 * (strong forward lobe, weak back lobe), multiple scattering as three
 * octaves of ever softer attenuation and ever more isotropic phase,
 * plus a sky ambient that brightens with height. The colour uses the cloud
 * colour slot as the albedo and the frame's sun / ambient coefficients — the
 * terrain's own light — so the physical sky's reddened sun (section 3) and
 * the slot-sky light both apply. The integrated cloud gets the frame's aerial
 * perspective at its transmittance-weighted mean depth.
 *
 * ## Cost and tiers
 *
 * The preview marches at a reduced resolution and upsamples with a
 * depth-aware (bilateral) filter; the final render marches every pixel with
 * 128 steps. {@link cloudSamplesPerPixel} is the deterministic cost model
 * (density evaluations per *output* pixel); the tests hold each tier to
 * {@link CLOUD_PREVIEW_BUDGET}.
 *
 * ## Cloud shadows
 *
 * The terrain fragment is at its 16 texture-unit limit, so the shadow map
 * cannot take a sampler of its own. It is a small region of the `RG16F`
 * water surface texture on the `uWave` unit (`waterShading.ts`), computed
 * here on the CPU from this same density: texel `q` (a point on the cloud
 * base plane) holds the transmittance of the sun ray from `q` up through the
 * slab. A terrain point `p` reads it at `q = p.xy + s · (base − p.z)`, where
 * `s` is the sun's horizontal slope ({@link cloudShadowUv}), so one map serves
 * every terrain height. The map depends on the clouds, the sun and the
 * terrain extent only (not the camera), so it is recomputed rarely.
 */
import { CLOUD_PATCH, cloudFadeRange, mirrorCloudCell } from './clouds';
import type { Vec3 } from './camera';
import type { PerTier, QualityTier } from './gpu/device';

/** The noise volume's side (voxels) and its seed. */
export const CLOUD_NOISE_SIZE = 64;
export const CLOUD_NOISE_SEED = 0x5eed;
/** World metres per noise tile (horizontal and vertical). */
export const CLOUD_NOISE_METRES = 6000;
/** The detail channel's frequency relative to the base channel. */
export const CLOUD_DETAIL_SCALE = 5;
/** How much the detail noise erodes a cloud's edge. */
export const CLOUD_DETAIL_EROSION = 0.35;
/** The `cloud_detail` level that gives the full fractal detail. */
export const CLOUD_FRACTAL_LEVELS = 10;
/** The fine channel's weight in the fractal detail noise (the rest is coarse). */
export const CLOUD_FRACTAL_FINE = 0.35;
/** The coarse fractal channel's frequency relative to the base channel. */
export const CLOUD_FRACTAL_SCALE = 2;
/** How far full fractal detail displaces the base noise, per unit of fractal noise. */
export const CLOUD_FRACTAL_STRENGTH = 0.8;
/** The fractal noise value that leaves the surface where it is (about its mean). */
export const CLOUD_FRACTAL_MIDPOINT = 0.5;
/** Extinction (1/m) of a cloud core at `cloud_density` 1. */
export const CLOUD_SIGMA = 0.02;
/** `cloud_density` limits. */
export const CLOUD_DENSITY_RANGE = [0.05, 10] as const;
/** `cloud_thickness` limits (m); 0 selects the flat layer. */
export const CLOUD_THICKNESS_MAX = 10000;
/** The light march's reach toward the sun (m, capped by the thickness). */
export const CLOUD_LIGHT_REACH = 2400;
/** The cone's lateral spread per metre along the sun ray. */
export const CLOUD_CONE_SPREAD = 0.3;
/** The cone's lateral offsets (sun-perpendicular basis), sample by sample. */
export const CLOUD_CONE: readonly (readonly [number, number])[] = [
  [0, 0],
  [0.6, 0.2],
  [-0.3, 0.55],
  [-0.45, -0.4],
  [0.35, -0.6],
  [0, 0],
];
/** The dual-lobe phase: forward g, backward g, forward weight. */
export const CLOUD_PHASE = [0.8, -0.25, 0.7] as const;
/**
 * Multiple scattering as octaves (Wrenninge's approximation): octave `k`
 * scatters `a^k` of the light with the phase anisotropy scaled by `c^k`
 * through the optical depth scaled by `b^k`. `[a, b, c]`, then the count.
 */
export const CLOUD_MULTI_SCATTER = [0.5, 0.5, 0.5] as const;
export const CLOUD_OCTAVES = 3;
/** Beer–Powder: the powder's reference length (m) and its depth. */
export const CLOUD_POWDER_METRES = 50;
export const CLOUD_POWDER_STRENGTH = 0.5;
/** The sky ambient on a cloud: `a + b·h` of the ambient coefficient. */
export const CLOUD_AMBIENT = [0.45, 0.55] as const;
/** The march stops once the view transmittance falls below this. */
export const CLOUD_MIN_TRANSMITTANCE = 0.01;
/** The smallest sun elevation sine the shadow projection uses. */
export const CLOUD_MIN_SUN_Z = 0.1;
/** The shadow map's march steps through the slab. */
export const CLOUD_SHADOW_STEPS = 8;
/** The shadow map's side, texels (preview / final render). */
export const CLOUD_SHADOW_SIZE = { preview: 128, final: 256 } as const;

// --- the march plans --------------------------------------------------------

/** How one frame marches the clouds. */
export interface CloudMarchPlan {
  /** Pixels per cloud-buffer texel along each axis (1 = full resolution). */
  scale: number;
  /** View-ray steps through the slab. */
  steps: number;
  /** Cone samples toward the sun per view step. */
  lightSamples: number;
}

/** The preview's plan per quality tier. */
export const CLOUD_PREVIEW_PLANS: PerTier<CloudMarchPlan> = {
  low: { scale: 4, steps: 16, lightSamples: 3 },
  mid: { scale: 2, steps: 24, lightSamples: 4 },
  high: { scale: 2, steps: 32, lightSamples: 6 },
};

/** The final render's plan (every tier: it is not interactive). */
export const CLOUD_FINAL_PLAN: CloudMarchPlan = { scale: 1, steps: 128, lightSamples: 6 };

/**
 * The preview's upper bound on density evaluations per output pixel, per
 * tier. The low tier's bound is what keeps a 720p preview at ≥ 30 fps on a
 * low-end GPU: 4 evaluations per pixel (3.7 M per 1280×720 frame, each two
 * filtered fetches) on top of a 4-tap upsample.
 */
export const CLOUD_PREVIEW_BUDGET: PerTier<number> = { low: 4, mid: 32, high: 64 };

let planOverride: CloudMarchPlan | null = null;

/**
 * Force every frame's plan (dev/test only: the browser test bridge renders a
 * final frame with a preview tier's reduced buffer and upsample). `null`
 * restores the normal plans.
 */
export function setCloudPlanOverride(plan: CloudMarchPlan | null): void {
  planOverride = plan;
}

/** The plan a frame uses. */
export function cloudMarchPlan(target: 'preview' | 'final', tier: QualityTier): CloudMarchPlan {
  if (planOverride) return planOverride;
  return target === 'final' ? CLOUD_FINAL_PLAN : CLOUD_PREVIEW_PLANS[tier];
}

/**
 * Worst-case density evaluations per output pixel: every view step inside a
 * cloud also marches its light cone, shared by `scale²` output pixels.
 */
export function cloudSamplesPerPixel(plan: CloudMarchPlan): number {
  return (plan.steps * (1 + plan.lightSamples)) / (plan.scale * plan.scale);
}

/** The reduced cloud buffer's size for a `width × height` target. */
export function cloudBufferSize(
  width: number,
  height: number,
  scale: number,
): { width: number; height: number } {
  const s = Math.max(1, Math.trunc(scale));
  return { width: Math.max(1, Math.ceil(width / s)), height: Math.max(1, Math.ceil(height / s)) };
}

/** The full-resolution pixel a cloud-buffer texel marches (its block's centre, clamped). */
export function cloudRepresentative(texel: number, scale: number, size: number): number {
  return Math.min(texel * scale + Math.floor(scale / 2), size - 1);
}

// --- inputs -----------------------------------------------------------------

/** Everything the density depends on. */
export interface CloudField {
  /** 256 × 256 coverage bytes (the cloud table's alpha of each pattern cell). */
  coverage: Uint8Array;
  /** The `size³` RGBA8 noise volume. */
  noise: Uint8Array;
  noiseSize: number;
  /** Slab base and top (m). */
  base: number;
  top: number;
  /** Extinction scale (1/m at d = 1). */
  sigma: number;
  /** Fractal detail, 0..1 ({@link cloudFractalAmount}); absent is 0. */
  fractal?: number;
  /** Grid spacing (the pattern cell is 16 · spacing). */
  spacingX: number;
  spacingY: number;
  /** The radial fade's centre (the camera) and `[start, end]`, or null for none. */
  fade: { centre: readonly [number, number]; range: readonly [number, number] } | null;
}

/** The scene settings the clouds read. */
export interface CloudSettings {
  cloud_altitude: number;
  cloud_thickness: number;
  cloud_density: number;
}

/** The fractal detail amount (0..1) for a `cloud_detail` level. */
export function cloudFractalAmount(level: number): number {
  return Number.isFinite(level) ? Math.min(1, Math.max(0, level / CLOUD_FRACTAL_LEVELS)) : 0;
}

/** The slab (base, top) and σ the settings ask for, or null for the flat layer. */
export function cloudSlab(
  settings: CloudSettings,
): { base: number; top: number; sigma: number } | null {
  const thickness = Number(settings.cloud_thickness);
  if (!Number.isFinite(thickness) || thickness <= 0) return null;
  const base = Number.isFinite(Number(settings.cloud_altitude))
    ? Number(settings.cloud_altitude)
    : 4000;
  const density = Number.isFinite(Number(settings.cloud_density))
    ? Math.min(CLOUD_DENSITY_RANGE[1], Math.max(CLOUD_DENSITY_RANGE[0], settings.cloud_density))
    : 1;
  return {
    base,
    top: base + Math.min(thickness, CLOUD_THICKNESS_MAX),
    sigma: CLOUD_SIGMA * density,
  };
}

/**
 * The coverage map: each pattern byte through the cloud table's alpha
 * (`256 × 4` RGBA from the kernel's `cloud_table`).
 */
export function cloudCoverageBytes(pattern: Uint8Array, table: Uint8Array): Uint8Array {
  const out = new Uint8Array(CLOUD_PATCH * CLOUD_PATCH);
  for (let i = 0; i < out.length; i += 1) out[i] = table[(pattern[i] ?? 0) * 4 + 3] ?? 0;
  return out;
}

/**
 * The Classic thresholds (`cloud_thresholds`) as an opacity: the flat
 * layer's per-corner alpha for a pattern value, 0..1 (the table's integer
 * ramp divided by 255).
 */
export function classicCloudAlpha(value: number, coverage: number, sharpness: number): number {
  const c = Math.min(100, Math.max(0, Math.trunc(coverage)));
  const s = Math.min(100, Math.max(0, Math.trunc(sharpness)));
  const mid = Math.trunc(((100 - c) * 255) / 100);
  const half = Math.trunc((100 - s) / 2);
  const lo = mid - half;
  const hi = mid + half;
  const span = hi - lo === 0 ? 1 : hi - lo;
  const v = Math.trunc(value);
  const a = v < lo ? 0 : v > hi ? 255 : Math.trunc(((v - lo) * 255) / span);
  return Math.min(255, Math.max(0, a)) / 255;
}

// --- the density ------------------------------------------------------------

const clamp01 = (x: number): number => (x < 0 ? 0 : x > 1 ? 1 : x);

/** GLSL `smoothstep`. */
export function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

/** The coverage α at a world point: bilinear between mirrored pattern cells. */
export function cloudCoverageAt(field: CloudField, x: number, y: number): number {
  const u = x / (16 * (field.spacingX || 1)) + 120;
  const v = y / (16 * (field.spacingY || 1)) + 120;
  const i = Math.floor(u);
  const j = Math.floor(v);
  const fx = u - i;
  const fy = v - j;
  const at = (ci: number, cj: number): number =>
    (field.coverage[mirrorCloudCell(ci) + mirrorCloudCell(cj) * CLOUD_PATCH] ?? 0) / 255;
  const a = at(i, j) + (at(i + 1, j) - at(i, j)) * fx;
  const b = at(i, j + 1) + (at(i + 1, j + 1) - at(i, j + 1)) * fx;
  return a + (b - a) * fy;
}

/** The radial fade around the camera (1 inside the start, 0 past the end). */
export function cloudFadeAt(field: CloudField, x: number, y: number): number {
  if (!field.fade) return 1;
  const dx = x - field.fade.centre[0];
  const dy = y - field.fade.centre[1];
  return 1 - smoothstep(field.fade.range[0], field.fade.range[1], Math.sqrt(dx * dx + dy * dy));
}

/** The height profile at slab fraction `h` for coverage `alpha`. */
export function cloudHeightShape(h: number, alpha: number): number {
  if (h <= 0 || h >= 1) return 0;
  const top = 0.4 + 0.6 * clamp01(alpha);
  return smoothstep(0, 0.08, h) * (1 - smoothstep(top * 0.55, top, h));
}

/**
 * One channel of the noise volume at volume coordinate `p` (period 1), with
 * the GPU's `REPEAT` + `LINEAR` convention: voxel centres at `(i + 0.5)/n`.
 */
export function sampleCloudNoise(
  noise: Uint8Array,
  size: number,
  p: readonly [number, number, number],
  channel: number,
): number {
  const coords = [p[0] * size - 0.5, p[1] * size - 0.5, p[2] * size - 0.5];
  const i0 = coords.map(Math.floor);
  const f = coords.map((c, k) => c - i0[k]!);
  const wrap = (v: number): number => ((v % size) + size) % size;
  let sum = 0;
  for (let corner = 0; corner < 8; corner += 1) {
    const ox = corner & 1;
    const oy = (corner >> 1) & 1;
    const oz = (corner >> 2) & 1;
    const w = (ox ? f[0]! : 1 - f[0]!) * (oy ? f[1]! : 1 - f[1]!) * (oz ? f[2]! : 1 - f[2]!);
    if (w === 0) continue;
    const x = wrap(i0[0]! + ox);
    const y = wrap(i0[1]! + oy);
    const z = wrap(i0[2]! + oz);
    sum += w * (noise[((z * size + y) * size + x) * 4 + channel] ?? 0);
  }
  return sum / 255;
}

/**
 * The density remap: the base noise times the height shape, remapped from
 * `[1 − α, 1]` to `[0, 1]`, then the detail erosion. Pure, for the tests.
 */
export function cloudDensityRemap(
  alpha: number,
  baseNoise: number,
  shape: number,
  detail: number,
): number {
  if (alpha <= 0 || shape <= 0) return 0;
  const d = clamp01((baseNoise * shape - (1 - alpha)) / Math.max(alpha, 1e-3));
  if (d <= 0) return 0;
  const erode = CLOUD_DETAIL_EROSION * detail * (1 - d);
  return clamp01((d - erode) / (1 - erode));
}

/** Extinction σ (1/m) at a world point. */
export function cloudDensity(field: CloudField, p: readonly [number, number, number]): number {
  const h = (p[2] - field.base) / (field.top - field.base);
  if (!(h > 0 && h < 1)) return 0;
  const alpha = cloudCoverageAt(field, p[0], p[1]) * cloudFadeAt(field, p[0], p[1]);
  if (alpha <= 0) return 0;
  const shape = cloudHeightShape(h, alpha);
  if (shape <= 0) return 0;
  const q: [number, number, number] = [
    p[0] / CLOUD_NOISE_METRES,
    p[1] / CLOUD_NOISE_METRES,
    p[2] / CLOUD_NOISE_METRES,
  ];
  const at = (scale: number, channel: number): number =>
    sampleCloudNoise(
      field.noise,
      field.noiseSize,
      [q[0] * scale, q[1] * scale, q[2] * scale],
      channel,
    );
  let base = at(1, 0);
  const strength = (field.fractal ?? 0) * CLOUD_FRACTAL_STRENGTH;
  // The largest outward displacement: skip the extra fetches beyond its reach.
  if ((base + strength * (1 - CLOUD_FRACTAL_MIDPOINT)) * shape <= 1 - alpha) return 0;
  if (strength > 0) {
    // Fractal detail: billows and a finer octave displace the cloud surface.
    const fractal =
      at(CLOUD_FRACTAL_SCALE, 1) * (1 - CLOUD_FRACTAL_FINE) +
      at(CLOUD_DETAIL_SCALE, 2) * CLOUD_FRACTAL_FINE;
    base += strength * (fractal - CLOUD_FRACTAL_MIDPOINT);
    if (base * shape <= 1 - alpha) return 0;
  }
  return cloudDensityRemap(alpha, base, shape, at(CLOUD_DETAIL_SCALE, 1)) * field.sigma;
}

// --- light ------------------------------------------------------------------

/** Henyey–Greenstein, normalised over the sphere (1/sr). */
export function henyeyGreenstein(cosTheta: number, g: number): number {
  const g2 = g * g;
  const denom = Math.pow(Math.max(1 + g2 - 2 * g * cosTheta, 1e-6), 1.5);
  return (1 - g2) / (4 * Math.PI * denom);
}

/**
 * The clouds' dual-lobe phase function (1/sr; integrates to 1). `scale`
 * multiplies both anisotropies (the softer lobes of the scattering octaves).
 */
export function cloudPhase(cosTheta: number, scale = 1): number {
  const [forward, back, weight] = CLOUD_PHASE;
  return (
    weight * henyeyGreenstein(cosTheta, forward * scale) +
    (1 - weight) * henyeyGreenstein(cosTheta, back * scale)
  );
}

/** Beer–Powder's powder factor: thin cloud (small local σ) scatters less toward the eye. */
export function cloudPowder(sigma: number): number {
  const powder = 1 - Math.exp(-2 * Math.max(sigma, 0) * CLOUD_POWDER_METRES);
  return 1 - CLOUD_POWDER_STRENGTH * (1 - powder);
}

/**
 * The sun light a cloud sample scatters toward the eye, relative to an
 * isotropic, unattenuated scatterer: the Beer–Lambert transmittance of the
 * sun's optical depth τ, times 4π·phase, summed over the multiple-scattering
 * octaves, times the powder.
 */
export function cloudSunScatter(tau: number, cosTheta: number, sigma: number): number {
  const [a, b, c] = CLOUD_MULTI_SCATTER;
  const t = Math.max(tau, 0);
  let sum = 0;
  for (let k = 0; k < CLOUD_OCTAVES; k += 1) {
    sum += a ** k * 4 * Math.PI * cloudPhase(cosTheta, c ** k) * Math.exp(-t * b ** k);
  }
  return sum * cloudPowder(sigma);
}

/** A unit sun-perpendicular basis (the cone's lateral axes). */
export function sunBasis(sun: Vec3): [Vec3, Vec3] {
  const helper: Vec3 = Math.abs(sun[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
  const a: Vec3 = [
    sun[1] * helper[2] - sun[2] * helper[1],
    sun[2] * helper[0] - sun[0] * helper[2],
    sun[0] * helper[1] - sun[1] * helper[0],
  ];
  const len = Math.hypot(a[0], a[1], a[2]) || 1;
  const t1: Vec3 = [a[0] / len, a[1] / len, a[2] / len];
  const t2: Vec3 = [
    sun[1] * t1[2] - sun[2] * t1[1],
    sun[2] * t1[0] - sun[0] * t1[2],
    sun[0] * t1[1] - sun[1] * t1[0],
  ];
  return [t1, t2];
}

/** Optical depth toward the sun from `p`: `samples` cone samples over the light reach. */
export function cloudLightDepth(
  field: CloudField,
  p: readonly [number, number, number],
  sun: Vec3,
  samples: number,
): number {
  const n = Math.max(1, Math.min(CLOUD_CONE.length, Math.trunc(samples)));
  const reach = Math.min(CLOUD_LIGHT_REACH, field.top - field.base);
  const step = reach / n;
  const [t1, t2] = sunBasis(sun);
  let tau = 0;
  for (let k = 0; k < n; k += 1) {
    const s = (k + 0.5) * step;
    const cone = CLOUD_CONE[k]!;
    const lateral = s * CLOUD_CONE_SPREAD;
    const q: [number, number, number] = [
      p[0] + sun[0] * s + (t1[0] * cone[0] + t2[0] * cone[1]) * lateral,
      p[1] + sun[1] * s + (t1[1] * cone[0] + t2[1] * cone[1]) * lateral,
      p[2] + sun[2] * s + (t1[2] * cone[0] + t2[2] * cone[1]) * lateral,
    ];
    tau += cloudDensity(field, q) * step;
  }
  return tau;
}

/** The view ray's `[t0, t1]` inside the slab (and before `maxT`), or null. */
export function cloudSlabInterval(
  origin: readonly [number, number, number],
  dir: readonly [number, number, number],
  base: number,
  top: number,
  maxT: number,
): [number, number] | null {
  let t0: number;
  let t1: number;
  if (Math.abs(dir[2]) < 1e-6) {
    if (origin[2] <= base || origin[2] >= top) return null;
    t0 = 0;
    t1 = maxT;
  } else {
    const a = (base - origin[2]) / dir[2];
    const b = (top - origin[2]) / dir[2];
    t0 = Math.max(Math.min(a, b), 0);
    t1 = Math.min(Math.max(a, b), maxT);
  }
  return t1 > t0 ? [t0, t1] : null;
}

/** What one view ray collects (energies are per unit sun / ambient coefficient). */
export interface CloudMarchResult {
  /** View transmittance through the clouds, 0..1. */
  transmittance: number;
  /** Sun-scattered energy (premultiplied by the cloud's opacity). */
  sun: number;
  /** Ambient energy (premultiplied). */
  ambient: number;
  /** The transmittance-weighted mean distance of the scattering (m), or 0. */
  depth: number;
}

/**
 * March one view ray (the GLSL `marchClouds` mirror). Each step integrates
 * the in-scattering analytically over its segment, `T·(1 − e^{−σΔ})·S`, so
 * the result converges as the steps grow and `1 − T` is the cloud's opacity.
 */
export function marchCloudRay(
  field: CloudField,
  origin: readonly [number, number, number],
  dir: readonly [number, number, number],
  maxT: number,
  sun: Vec3,
  plan: Pick<CloudMarchPlan, 'steps' | 'lightSamples'>,
  jitter = 0.5,
): CloudMarchResult {
  const result: CloudMarchResult = { transmittance: 1, sun: 0, ambient: 0, depth: 0 };
  const span = cloudSlabInterval(origin, dir, field.base, field.top, maxT);
  if (!span) return result;
  const steps = Math.max(1, Math.trunc(plan.steps));
  const dt = (span[1] - span[0]) / steps;
  const cosTheta = dir[0] * sun[0] + dir[1] * sun[1] + dir[2] * sun[2];
  let transmittance = 1;
  let weightedDepth = 0;
  for (let i = 0; i < steps; i += 1) {
    const t = span[0] + (i + jitter) * dt;
    const p: [number, number, number] = [
      origin[0] + dir[0] * t,
      origin[1] + dir[1] * t,
      origin[2] + dir[2] * t,
    ];
    const sigma = cloudDensity(field, p);
    if (sigma <= 0) continue;
    const h = (p[2] - field.base) / (field.top - field.base);
    const tau = cloudLightDepth(field, p, sun, plan.lightSamples);
    const step = Math.exp(-sigma * dt);
    const weight = transmittance * (1 - step);
    result.sun += weight * cloudSunScatter(tau, cosTheta, sigma);
    result.ambient += weight * (CLOUD_AMBIENT[0] + CLOUD_AMBIENT[1] * h);
    weightedDepth += weight * t;
    transmittance *= step;
    if (transmittance < CLOUD_MIN_TRANSMITTANCE) break;
  }
  result.transmittance = transmittance;
  const opacity = 1 - transmittance;
  result.depth = opacity > 0 ? weightedDepth / opacity : 0;
  return result;
}

// --- cloud shadows ----------------------------------------------------------

/** The sun's horizontal slope `xy / max(z, CLOUD_MIN_SUN_Z)`: metres per metre of rise. */
export function cloudSunSlope(sun: Vec3): [number, number] {
  const z = Math.max(sun[2], CLOUD_MIN_SUN_Z);
  return [sun[0] / z, sun[1] / z];
}

/** The base-plane rectangle the shadow map covers. */
export interface CloudShadowRegion {
  originX: number;
  originY: number;
  spanX: number;
  spanY: number;
  size: number;
}

/**
 * The region that covers every lookup of a terrain spanning
 * `[0, extentX] × [0, extentY]` with heights in `[minZ, maxZ]`.
 */
export function cloudShadowRegion(
  extentX: number,
  extentY: number,
  minZ: number,
  maxZ: number,
  base: number,
  sun: Vec3,
  size: number,
): CloudShadowRegion {
  const [sx, sy] = cloudSunSlope(sun);
  const lo = Math.min(base - minZ, base - maxZ);
  const hi = Math.max(base - minZ, base - maxZ);
  const x0 = Math.min(sx * lo, sx * hi);
  const x1 = extentX + Math.max(sx * lo, sx * hi);
  const y0 = Math.min(sy * lo, sy * hi);
  const y1 = extentY + Math.max(sy * lo, sy * hi);
  return {
    originX: x0,
    originY: y0,
    spanX: Math.max(x1 - x0, 1),
    spanY: Math.max(y1 - y0, 1),
    size,
  };
}

/** The base-plane point `q` and the map uv (0..1) a terrain point reads. */
export function cloudShadowUv(
  p: readonly [number, number, number],
  sun: Vec3,
  base: number,
  region: CloudShadowRegion,
): { q: [number, number]; uv: [number, number] } {
  const [sx, sy] = cloudSunSlope(sun);
  const q: [number, number] = [p[0] + sx * (base - p[2]), p[1] + sy * (base - p[2])];
  return {
    q,
    uv: [(q[0] - region.originX) / region.spanX, (q[1] - region.originY) / region.spanY],
  };
}

/** Sun transmittance from base-plane point `q` up through the slab (the map's texel value). */
export function cloudColumnTransmittance(
  field: CloudField,
  q: readonly [number, number],
  sun: Vec3,
  steps = CLOUD_SHADOW_STEPS,
): number {
  const [sx, sy] = cloudSunSlope(sun);
  const n = Math.max(1, Math.trunc(steps));
  const dz = (field.top - field.base) / n;
  // Path length per metre of rise along the (clamped) sun ray.
  const stretch = Math.sqrt(1 + sx * sx + sy * sy);
  let tau = 0;
  for (let k = 0; k < n; k += 1) {
    const rise = (k + 0.5) * dz;
    tau += cloudDensity(field, [q[0] + sx * rise, q[1] + sy * rise, field.base + rise]) * dz;
  }
  return Math.exp(-tau * stretch);
}

/** The shadow map: `size²` transmittances, row-major from the region origin. */
export function cloudShadowMap(
  field: CloudField,
  region: CloudShadowRegion,
  sun: Vec3,
  steps = CLOUD_SHADOW_STEPS,
): Float32Array {
  const n = region.size;
  const out = new Float32Array(n * n);
  for (let j = 0; j < n; j += 1) {
    const y = region.originY + ((j + 0.5) / n) * region.spanY;
    for (let i = 0; i < n; i += 1) {
      const x = region.originX + ((i + 0.5) / n) * region.spanX;
      out[j * n + i] = cloudColumnTransmittance(field, [x, y], sun, steps);
    }
  }
  return out;
}

/** Bilinear lookup of the map at uv (texel centres, clamped), the shader's sample. */
export function sampleCloudShadowMap(
  map: Float32Array,
  size: number,
  uv: [number, number],
): number {
  const fx = Math.min(Math.max(uv[0] * size, 0.5), size - 0.5) - 0.5;
  const fy = Math.min(Math.max(uv[1] * size, 0.5), size - 0.5) - 0.5;
  const i = Math.floor(fx);
  const j = Math.floor(fy);
  const tx = fx - i;
  const ty = fy - j;
  const at = (x: number, y: number): number =>
    map[Math.min(y, size - 1) * size + Math.min(x, size - 1)]!;
  const a = at(i, j) + (at(i + 1, j) - at(i, j)) * tx;
  const b = at(i, j + 1) + (at(i + 1, j + 1) - at(i, j + 1)) * tx;
  return a + (b - a) * ty;
}

/**
 * The cloud shadow a terrain point receives (the terrain shader's
 * `cloudShadow`): the map at its projection, faded to none as the point
 * rises through the slab.
 */
export function cloudShadowAt(
  map: Float32Array,
  region: CloudShadowRegion,
  p: readonly [number, number, number],
  sun: Vec3,
  base: number,
  top: number,
): number {
  const { uv } = cloudShadowUv(p, sun, base, region);
  const t = sampleCloudShadowMap(map, region.size, uv);
  const inside = clamp01((p[2] - base) / Math.max(top - base, 1));
  return t + (1 - t) * inside;
}

/** The radial fade range for a frame (the flat layer's). */
export function cloudFade(
  camera: Vec3,
  spacingX: number,
  spacingY: number,
): NonNullable<CloudField['fade']> {
  return { centre: [camera[0], camera[1]], range: cloudFadeRange(spacingX, spacingY) };
}

/** A frame's shadow map with the region it covers. */
export interface CloudShadowFrame {
  region: CloudShadowRegion;
  /** `region.size²` transmittances (the water surface texture's `SurfaceCloud`). */
  map: { size: number; data: Float32Array };
}

/** The terrain bounds a shadow map must cover. */
export interface CloudShadowTerrain {
  extentX: number;
  extentY: number;
  minZ: number;
  maxZ: number;
}

/**
 * The last two shadow maps, keyed by everything they depend on (the field
 * without its camera fade, the sun, the terrain bounds and the map size): a
 * camera move never recomputes one, and the preview and a final render
 * (different sizes) keep one each.
 */
export class CloudShadowCache {
  private readonly entries: { key: string; field: CloudField; frame: CloudShadowFrame }[] = [];

  get(field: CloudField, sun: Vec3, terrain: CloudShadowTerrain, size: number): CloudShadowFrame {
    const key = JSON.stringify([
      field.base,
      field.top,
      field.sigma,
      field.fractal ?? 0,
      field.spacingX,
      field.spacingY,
      field.noiseSize,
      sun,
      terrain,
      size,
    ]);
    const hit = this.entries.find(
      (entry) =>
        entry.key === key &&
        entry.field.coverage === field.coverage &&
        entry.field.noise === field.noise,
    );
    if (hit) return hit.frame;
    const region = cloudShadowRegion(
      terrain.extentX,
      terrain.extentY,
      terrain.minZ,
      terrain.maxZ,
      field.base,
      sun,
      size,
    );
    const frame: CloudShadowFrame = {
      region,
      map: { size, data: cloudShadowMap({ ...field, fade: null }, region, sun) },
    };
    this.entries.unshift({ key, field, frame });
    this.entries.length = Math.min(this.entries.length, 2);
    return frame;
  }
}
