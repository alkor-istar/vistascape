/**
 * HDR bloom (`BLOOM`) and the emissive flare: parameters, pyramid geometry
 * and a CPU mirror of the GPU passes in `shaders/post.ts`.
 *
 * ## The pyramid
 *
 * Bloom works on a **base** image, the frame box-averaged by an integer
 * factor `s` (`bloomFactor`), so the base's larger side is about
 * `BLOOM_BASE_SIZE` pixels whatever the frame size: the halo then has the same
 * size relative to the picture in the preview and in a 4096² final render.
 * The base is **prefiltered** while it is built:
 *
 * 1. the box average of the frame's radiance is multiplied by the exposure
 *    (2^EV) and passed through the soft threshold (`softThreshold`);
 * 2. the **emissive flare** is added: every source pixel whose colour slot has
 *    a flare intensity contributes `radiance × flareEmissiveGain(slot)`
 *    (`flare` setting on). This replaces the Classic 8-bit flare pass under
 *    the HDR pipeline: the water glint and the sun disc glow through the bloom
 *    where the old flare brightened their surroundings.
 *
 * Then, after Jimenez (2014): `D_0` is the prefiltered base; `D_k` is the
 * 13-tap downsample of `D_{k−1}` at half the size (k < mips). The upsample
 * walks back: `U_{n−1} = D_{n−1}`, `U_k = mix(D_k, tent(U_{k+1}), a)` with
 * `a = radius / (1 + radius)`. `U_0` is the bloom. Every step is a weighted
 * average, so the bloom keeps the base's energy: with threshold 0 and no
 * emissive term, `mix(radiance, bloom, intensity)` keeps the picture's total
 * light (`tests/unit/render-bloom.test.ts`).
 *
 * The resolve samples `U_0` bilinearly at the output pixel and mixes it in
 * after the exposure, before the tone curve (`RESOLVE_FRAGMENT`).
 *
 * ## Orientation
 *
 * The pyramid lives in GL orientation (row 0 at the bottom). The base's
 * blocks are aligned to the frame's bottom-left corner on the GPU and in the
 * CPU builder (`BloomBaseBuilder`), so a block always covers source rows
 * `j·s .. j·s + s − 1` counted from the bottom, and the resolve finds an output
 * pixel's base position as `pixel · supersample / s`.
 */
import { tierValue, type PerTier, type QualityTier } from './gpu/device';
import { halfRadianceTable, sanitizeRadiance } from './half';

/** The bloom port setting, unpacked. */
export interface BloomParams {
  /** Mix fraction of the bloom (0 = off). */
  intensity: number;
  /** Exposed linear level below which light does not bloom (0 = all light). */
  threshold: number;
  /** Halo spread: 0 tight, 1 balanced, larger wider. */
  radius: number;
}

/** The setting's defaults (`bloom` = [0.04, 0, 1]). */
export const BLOOM_DEFAULTS: Readonly<BloomParams> = Object.freeze({
  intensity: 0.04,
  threshold: 0,
  radius: 1,
});

/** The target larger side of the bloom base, in pixels. */
export const BLOOM_BASE_SIZE = 960;

/** The largest box factor the GPU prefilter loops over (`BLOOM_PREFILTER_FRAGMENT`). */
export const BLOOM_MAX_GPU_FACTOR = 16;

/** Pyramid levels per quality tier (the plan's 4 on low, 6 on high). */
export const BLOOM_MIPS: PerTier<number> = Object.freeze({ low: 4, mid: 5, high: 6 });

/** The soft threshold's knee, as a fraction of the threshold. */
export const BLOOM_KNEE = 0.5;

/**
 * The emissive flare's gain for a slot with flare intensity 100 and radius
 * 10 (the default water and sun slots carry 80 / 5..10): the slot's radiance
 * enters the bloom `1 + gain` times.
 */
export const FLARE_EMISSIVE_GAIN = 4;

/** The largest emissive gain a slot can reach (intensity 100, radius 100 clamp). */
export const FLARE_EMISSIVE_MAX = 16;

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** Unpack and clamp the `bloom` setting ([intensity, threshold, radius]). */
export function bloomParamsOf(setting: unknown): BloomParams {
  const values = Array.isArray(setting) ? setting : [];
  return {
    intensity: Math.min(1, Math.max(0, finiteOr(values[0], BLOOM_DEFAULTS.intensity))),
    threshold: Math.min(16, Math.max(0, finiteOr(values[1], BLOOM_DEFAULTS.threshold))),
    radius: Math.min(8, Math.max(0, finiteOr(values[2], BLOOM_DEFAULTS.radius))),
  };
}

/** The upsample's coarse-level weight `a = radius / (1 + radius)`. */
export function bloomUpsampleMix(radius: number): number {
  const r = Math.max(0, radius);
  return r / (1 + r);
}

/** The base's box factor for a frame (≥ 2: the pyramid starts at half size or below). */
export function bloomFactor(width: number, height: number): number {
  return Math.max(2, Math.ceil(Math.max(width, height) / BLOOM_BASE_SIZE));
}

/** The base size for a frame and box factor (partial blocks at the top and right). */
export function bloomBaseSize(
  width: number,
  height: number,
  factor: number,
): { width: number; height: number } {
  return { width: Math.ceil(width / factor), height: Math.ceil(height / factor) };
}

/** The pyramid's level sizes from the base: at most `mips`, never below 1×1. */
export function bloomLevelSizes(
  width: number,
  height: number,
  mips: number,
): { width: number; height: number }[] {
  const levels = [{ width, height }];
  while (levels.length < mips) {
    const last = levels[levels.length - 1]!;
    if (last.width <= 1 && last.height <= 1) break;
    levels.push({
      width: Math.max(1, Math.ceil(last.width / 2)),
      height: Math.max(1, Math.ceil(last.height / 2)),
    });
  }
  return levels;
}

/** The pyramid depth for a quality tier. */
export function bloomMips(tier: QualityTier): number {
  return tierValue(tier, BLOOM_MIPS);
}

/**
 * The emissive gain of a slot's flare attributes (the raw bytes): 0 without
 * an intensity, else `GAIN · (I/100) · (r/10)` with the Classic clamps
 * (`I`, `r` in 1..100), capped at `FLARE_EMISSIVE_MAX`. The old flare's added
 * light grew with the intensity and the disc's area; the bloom already
 * spreads the light, so the radius only scales the energy (linearly, so the
 * default radii 5 and 10 stay within a factor two).
 */
export function flareEmissiveGain(intensity: number, radius: number): number {
  const i = Math.round(intensity);
  if (!(i > 0)) return 0;
  const ci = Math.min(100, i);
  const cr = Math.max(1, Math.min(100, Math.round(radius) || 0));
  return Math.min(FLARE_EMISSIVE_MAX, (FLARE_EMISSIVE_GAIN * (ci / 100) * cr) / 10);
}

/**
 * The 256-slot emissive gain table from the colour slots, or null when no
 * slot glows (then nothing reads the slot attachment).
 */
export function flareGainTable(
  slots: readonly { attributes: { flare_intensity: number; flare_radius: number } }[],
): Float32Array | null {
  const gains = new Float32Array(256);
  let any = false;
  for (let slot = 0; slot < 256; slot += 1) {
    const attributes = slots[slot]?.attributes;
    const gain = attributes
      ? flareEmissiveGain(attributes.flare_intensity, attributes.flare_radius)
      : 0;
    gains[slot] = gain;
    if (gain > 0) any = true;
  }
  return any ? gains : null;
}

/**
 * The soft threshold's scale for an exposed colour (Unity-style quadratic
 * knee on the brightest channel). `threshold` 0 is the identity (1 for any
 * non-black colour); below `threshold − knee` light is removed, above
 * `threshold + knee` the colour loses exactly `threshold` of its peak.
 */
export function softThresholdScale(peak: number, threshold: number): number {
  if (!(peak > 0)) return 0;
  if (!(threshold > 0)) return 1;
  const knee = threshold * BLOOM_KNEE;
  let soft = Math.min(2 * knee, Math.max(0, peak - threshold + knee));
  soft = (soft * soft) / (4 * knee + 1e-5);
  return Math.max(soft, peak - threshold) / Math.max(peak, 1e-5);
}

/** An RGBA float image in GL orientation (row 0 at the bottom). */
export interface BloomImage {
  width: number;
  height: number;
  /** `width · height · 4` floats; alpha is unused (1). */
  data: Float32Array;
}

/**
 * Streams source rows of a frame into its prefiltered bloom base (the CPU
 * side of the final render; the preview builds the same base on the GPU in
 * `BLOOM_PREFILTER_FRAGMENT`). Rows may arrive in any order.
 */
export class BloomBaseBuilder {
  readonly width: number;
  readonly height: number;
  private readonly sourceWidth: number;
  private readonly sourceHeight: number;
  private readonly factor: number;
  private readonly gains: Float32Array | null;
  /** Per base pixel: radiance r, g, b, then (with gains) emissive r, g, b. */
  private readonly sums: Float32Array;
  private readonly stride: number;
  private readonly table = halfRadianceTable();

  constructor(
    sourceWidth: number,
    sourceHeight: number,
    factor: number,
    gains: Float32Array | null,
  ) {
    this.sourceWidth = sourceWidth;
    this.sourceHeight = sourceHeight;
    this.factor = Math.max(1, Math.round(factor));
    const size = bloomBaseSize(sourceWidth, sourceHeight, this.factor);
    this.width = size.width;
    this.height = size.height;
    this.gains = gains;
    this.stride = gains ? 6 : 3;
    this.sums = new Float32Array(this.width * this.height * this.stride);
  }

  /** Bytes the builder holds (the memory estimate). */
  get byteLength(): number {
    return this.sums.byteLength;
  }

  /**
   * Add top-down source row `y`: `halves` is `sourceWidth` RGBA half pixels,
   * `slots` (needed with gains) one slot byte per pixel.
   */
  addRow(y: number, halves: Uint16Array, slots: Uint8Array | null): void {
    if (y < 0 || y >= this.sourceHeight) return;
    const table = this.table;
    const glRow = this.sourceHeight - 1 - y;
    const blockRow = Math.floor(glRow / this.factor);
    const rowBase = blockRow * this.width;
    const stride = this.stride;
    const sums = this.sums;
    const gains = this.gains;
    for (let x = 0; x < this.sourceWidth; x += 1) {
      const index = x * 4;
      const r = table[halves[index]!]!;
      const g = table[halves[index + 1]!]!;
      const b = table[halves[index + 2]!]!;
      const o = (rowBase + Math.floor(x / this.factor)) * stride;
      sums[o] = sums[o]! + r;
      sums[o + 1] = sums[o + 1]! + g;
      sums[o + 2] = sums[o + 2]! + b;
      if (gains && slots) {
        const gain = gains[slots[x]!]!;
        if (gain > 0) {
          sums[o + 3] = sums[o + 3]! + r * gain;
          sums[o + 4] = sums[o + 4]! + g * gain;
          sums[o + 5] = sums[o + 5]! + b * gain;
        }
      }
    }
  }

  /** The prefiltered base (`D_0`), GL orientation, after every row arrived. */
  finish(exposure: number, threshold: number): BloomImage {
    const data = new Float32Array(this.width * this.height * 4);
    const stride = this.stride;
    for (let row = 0; row < this.height; row += 1) {
      const rows = Math.min(this.factor, this.sourceHeight - row * this.factor);
      for (let column = 0; column < this.width; column += 1) {
        const columns = Math.min(this.factor, this.sourceWidth - column * this.factor);
        const index = row * this.width + column;
        const scale = exposure / (rows * columns);
        const o = index * stride;
        const colour: [number, number, number] = [
          this.sums[o]! * scale,
          this.sums[o + 1]! * scale,
          this.sums[o + 2]! * scale,
        ];
        const emissive: [number, number, number] = this.gains
          ? [this.sums[o + 3]! * scale, this.sums[o + 4]! * scale, this.sums[o + 5]! * scale]
          : [0, 0, 0];
        const out = prefilterColour(colour, emissive, threshold);
        data.set([out[0], out[1], out[2], 1], index * 4);
      }
    }
    return { width: this.width, height: this.height, data };
  }
}

/** The prefilter of one exposed base colour plus its emissive term (sanitized). */
export function prefilterColour(
  colour: readonly [number, number, number],
  emissive: readonly [number, number, number],
  threshold: number,
): [number, number, number] {
  const c = colour.map(sanitizeRadiance) as [number, number, number];
  const e = emissive.map(sanitizeRadiance);
  const scale = softThresholdScale(Math.max(c[0], c[1], c[2]), threshold);
  return [
    sanitizeRadiance(c[0] * scale + e[0]!),
    sanitizeRadiance(c[1] * scale + e[1]!),
    sanitizeRadiance(c[2] * scale + e[2]!),
  ];
}

/** `texture()` with LINEAR filtering and clamp-to-edge, at normalized `(u, v)`. */
export function sampleBilinear(image: BloomImage, u: number, v: number, out: Float32Array): void {
  const { width, height, data } = image;
  const x = u * width - 0.5;
  const y = v * height - 0.5;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = x - x0;
  const fy = y - y0;
  const cx0 = Math.min(width - 1, Math.max(0, x0));
  const cx1 = Math.min(width - 1, Math.max(0, x0 + 1));
  const cy0 = Math.min(height - 1, Math.max(0, y0));
  const cy1 = Math.min(height - 1, Math.max(0, y0 + 1));
  for (let channel = 0; channel < 3; channel += 1) {
    const a = data[(cy0 * width + cx0) * 4 + channel]!;
    const b = data[(cy0 * width + cx1) * 4 + channel]!;
    const c = data[(cy1 * width + cx0) * 4 + channel]!;
    const d = data[(cy1 * width + cx1) * 4 + channel]!;
    out[channel] = (a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + d * fx) * fy;
  }
}

/** The 13-tap downsample's offsets (source texels) and weights (sum 1). */
export const DOWNSAMPLE_TAPS: readonly (readonly [number, number, number])[] = [
  [0, 0, 0.125],
  [-1, -1, 0.125],
  [1, -1, 0.125],
  [-1, 1, 0.125],
  [1, 1, 0.125],
  [-2, -2, 0.03125],
  [2, -2, 0.03125],
  [-2, 2, 0.03125],
  [2, 2, 0.03125],
  [0, -2, 0.0625],
  [-2, 0, 0.0625],
  [2, 0, 0.0625],
  [0, 2, 0.0625],
];

/** The 3×3 tent's offsets (coarse texels) and weights (sum 1). */
export const TENT_TAPS: readonly (readonly [number, number, number])[] = [
  [-1, -1, 1 / 16],
  [0, -1, 2 / 16],
  [1, -1, 1 / 16],
  [-1, 0, 2 / 16],
  [0, 0, 4 / 16],
  [1, 0, 2 / 16],
  [-1, 1, 1 / 16],
  [0, 1, 2 / 16],
  [1, 1, 1 / 16],
];

/** `BLOOM_DOWNSAMPLE_FRAGMENT` on the CPU. */
export function bloomDownsample(source: BloomImage, width: number, height: number): BloomImage {
  const data = new Float32Array(width * height * 4);
  const tap = new Float32Array(3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const u = (x + 0.5) / width;
      const v = (y + 0.5) / height;
      let r = 0;
      let g = 0;
      let b = 0;
      for (const [dx, dy, w] of DOWNSAMPLE_TAPS) {
        sampleBilinear(source, u + dx / source.width, v + dy / source.height, tap);
        r += tap[0]! * w;
        g += tap[1]! * w;
        b += tap[2]! * w;
      }
      data.set([r, g, b, 1], (y * width + x) * 4);
    }
  }
  return { width, height, data };
}

/** `BLOOM_UPSAMPLE_FRAGMENT` on the CPU: `mix(fine, tent(coarse), mix)`. */
export function bloomUpsample(fine: BloomImage, coarse: BloomImage, mix: number): BloomImage {
  const { width, height } = fine;
  const data = new Float32Array(width * height * 4);
  const tap = new Float32Array(3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const u = (x + 0.5) / width;
      const v = (y + 0.5) / height;
      let r = 0;
      let g = 0;
      let b = 0;
      for (const [dx, dy, w] of TENT_TAPS) {
        sampleBilinear(coarse, u + dx / coarse.width, v + dy / coarse.height, tap);
        r += tap[0]! * w;
        g += tap[1]! * w;
        b += tap[2]! * w;
      }
      const o = (y * width + x) * 4;
      data[o] = fine.data[o]! * (1 - mix) + r * mix;
      data[o + 1] = fine.data[o + 1]! * (1 - mix) + g * mix;
      data[o + 2] = fine.data[o + 2]! * (1 - mix) + b * mix;
      data[o + 3] = 1;
    }
  }
  return { width, height, data };
}

/** The whole pyramid on the CPU: the prefiltered base → `U_0`. */
export function bloomPyramid(base: BloomImage, mips: number, radius: number): BloomImage {
  const sizes = bloomLevelSizes(base.width, base.height, mips);
  const down: BloomImage[] = [base];
  for (let level = 1; level < sizes.length; level += 1) {
    const size = sizes[level]!;
    down.push(bloomDownsample(down[level - 1]!, size.width, size.height));
  }
  const a = bloomUpsampleMix(radius);
  let up = down[down.length - 1]!;
  for (let level = down.length - 2; level >= 0; level -= 1) {
    up = bloomUpsample(down[level]!, up, a);
  }
  return up;
}

/** The resolve's bloom mix for one exposed pixel: `mix(radiance, bloom, intensity)`. */
export function bloomComposite(radiance: number, bloom: number, intensity: number): number {
  return radiance * (1 - intensity) + bloom * intensity;
}

/**
 * The bloom's base position scale for the resolve: an output pixel `p`
 * (GL orientation, whole frame) samples the base at `p · scale` (normalized).
 */
export function bloomSampleScale(
  base: { width: number; height: number },
  supersample: number,
  factor: number,
): [number, number] {
  return [supersample / (factor * base.width), supersample / (factor * base.height)];
}

/** `D_0` from a whole GL-orientation half frame (tests; the CPU builder in one go). */
export function bloomBaseFromHalves(
  halves: Uint16Array,
  width: number,
  height: number,
  factor: number,
  exposure: number,
  threshold: number,
  slots: Uint8Array | null = null,
  gains: Float32Array | null = null,
): BloomImage {
  const builder = new BloomBaseBuilder(width, height, factor, slots ? gains : null);
  // The builder takes top-down rows; GL row g is top-down row height − 1 − g.
  for (let g = 0; g < height; g += 1) {
    builder.addRow(
      height - 1 - g,
      halves.subarray(g * width * 4, (g + 1) * width * 4),
      slots ? slots.subarray(g * width, (g + 1) * width) : null,
    );
  }
  return builder.finish(exposure, threshold);
}
