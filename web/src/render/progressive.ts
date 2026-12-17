/**
 * The progressive final render (`PROGRESSIVE_RENDER`): every tile of an HDR
 * final render is drawn `N` times with a different sub-pixel jitter, lens
 * position and sun-disc point, and the passes are averaged in float.
 *
 * ## What one pass varies
 *
 * - **Anti-aliasing.** A sub-pixel offset of the projection, in the drawn
 *   (supersampled) frame's pixels, from the Halton (2, 3) sequence. Averaged
 *   over the passes it integrates each source pixel's footprint, on top of the
 *   `image_supersample` / antialiasing reduce.
 * - **Depth of field.** A thin lens: the eye moves by a point of the aperture
 *   disc (Halton (5, 7) through the concentric disc map) in the camera's
 *   right/up plane, and the projection is sheared so the focus plane projects
 *   where it did. Points off that plane move, and the average blurs them by
 *   their circle of confusion. Aperture 0 is a pinhole: the matrix is not
 *   touched at all.
 * - **Soft shadows.** The shadow map's sun direction moves over the solar
 *   disc (Halton (11, 13)); the average gives each shadow edge the penumbra of
 *   the real sun. The lit passes and the sun disc keep the true direction.
 *
 * Pass 0 is the centre of every disc and pixel (the sequences are shifted by
 * half a period, a Cranley–Patterson rotation that keeps their discrepancy),
 * so one pass is exactly the ordinary render.
 *
 * ## Accumulation
 *
 * The passes are read back as halves and summed in a per-tile `Float32Array`
 * ({@link SampleAccumulator}). The sum of up to 2^13 halves of one value is
 * exact in float32, so a constant converges exactly, and the mean after `k`
 * passes is always a complete, finite image: a render stopped between passes
 * has a valid tile. The mean is handed to `FloatFrameReducer` as one tile's
 * halves, so the float path's reduce, bloom and resolve are unchanged.
 *
 * Everything here is a pure function of its arguments: the sequences are
 * deterministic and tested without a GPU (`tests/unit/render-progressive.test.ts`).
 */
import type { Mat4, Vec3 } from './camera';
import { tierValue, type PerTier, type QualityTier } from './gpu/device';
import { floatToHalf, halfRadianceTable } from './half';

/** The largest `progressive_samples` value the setting accepts. */
export const PROGRESSIVE_MAX_SAMPLES = 256;

/** Passes per tile each quality tier allows (the setting is capped, never raised). */
export const PROGRESSIVE_SAMPLE_CAP: PerTier<number> = Object.freeze({
  low: 16,
  mid: 64,
  high: PROGRESSIVE_MAX_SAMPLES,
});

/** The sun's mean angular radius (degrees), the soft-shadow disc. */
export const SUN_ANGULAR_RADIUS_DEG = 0.2665;

/** The default and smallest focus distance (metres). */
export const DOF_DEFAULT_FOCUS = 1000;
export const DOF_MIN_FOCUS = 1;
/** The largest aperture diameter the setting accepts (metres). */
export const DOF_MAX_APERTURE = 1000;

/** A progressive render's resolved parameters. */
export interface ProgressiveParams {
  /** Passes per tile (≥ 1; 1 is the ordinary render). */
  samples: number;
  /** Lens aperture diameter in metres (0 = pinhole, no depth of field). */
  aperture: number;
  /** Distance of the plane in focus, in metres along the view axis. */
  focus: number;
}

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/**
 * Unpack and clamp `progressive_samples` and `dof` ([aperture, focus]), with
 * the pass count capped by the device's quality tier.
 */
export function progressiveParamsOf(
  samplesSetting: unknown,
  dofSetting: unknown,
  tier: QualityTier,
): ProgressiveParams {
  const requested = Math.round(finiteOr(samplesSetting, 1));
  const cap = tierValue(tier, PROGRESSIVE_SAMPLE_CAP);
  const samples = Math.min(cap, Math.max(1, requested));
  const dof = Array.isArray(dofSetting) ? dofSetting : [];
  const aperture = Math.min(DOF_MAX_APERTURE, Math.max(0, finiteOr(dof[0], 0)));
  const focus = Math.max(DOF_MIN_FOCUS, finiteOr(dof[1], DOF_DEFAULT_FOCUS));
  return { samples, aperture, focus };
}

// --- sequences --------------------------------------------------------------

/** The radical inverse of `index` in `base` (the Halton / van der Corput digit mirror). */
export function radicalInverse(index: number, base: number): number {
  let result = 0;
  let scale = 1 / base;
  let n = Math.max(0, Math.floor(index));
  while (n > 0) {
    result += (n % base) * scale;
    n = Math.floor(n / base);
    scale /= base;
  }
  return result;
}

/** `radicalInverse` rotated by half a period, so index 0 is 0.5 (the centre). */
function centred(index: number, base: number): number {
  const value = radicalInverse(index, base) + 0.5;
  return value >= 1 ? value - 1 : value;
}

/**
 * Shirley–Chiu concentric map of the unit square onto the unit disc. Area
 * preserving and continuous, so a low-discrepancy square stays well spread on
 * the disc; (0.5, 0.5) maps to the centre.
 */
export function concentricDisk(u: number, v: number): [number, number] {
  const a = 2 * u - 1;
  const b = 2 * v - 1;
  if (a === 0 && b === 0) return [0, 0];
  if (Math.abs(a) > Math.abs(b)) {
    const phi = (Math.PI / 4) * (b / a);
    return [a * Math.cos(phi), a * Math.sin(phi)];
  }
  const phi = Math.PI / 2 - (Math.PI / 4) * (a / b);
  return [b * Math.cos(phi), b * Math.sin(phi)];
}

/** What one progressive pass varies. */
export interface ProgressiveSample {
  /** Sub-pixel offset in drawn-frame pixels, each in [−0.5, 0.5). */
  pixel: [number, number];
  /** Point on the unit lens disc. */
  lens: [number, number];
  /** Point on the unit sun disc. */
  sun: [number, number];
}

/** Pass `index`'s offsets; pass 0 is the centre of everything. */
export function progressiveSample(index: number): ProgressiveSample {
  return {
    pixel: [centred(index, 2) - 0.5, centred(index, 3) - 0.5],
    lens: concentricDisk(centred(index, 5), centred(index, 7)),
    sun: concentricDisk(centred(index, 11), centred(index, 13)),
  };
}

/** The first `count` passes. */
export function progressiveSequence(count: number): ProgressiveSample[] {
  const samples: ProgressiveSample[] = [];
  for (let index = 0; index < count; index += 1) samples.push(progressiveSample(index));
  return samples;
}

// --- camera and sun ---------------------------------------------------------

/** How one pass moves the camera projection. */
export interface ProjectionJitter {
  /** Sub-pixel offset in drawn-frame pixels. */
  pixel: readonly [number, number];
  /** The drawn frame's square side `M = max(width, height)` (one pixel is 2/M in NDC). */
  frameSide: number;
  /** The projection's lens factor `F` (clip x = F·vx). */
  factor: number;
  /** Eye offset on the lens in metres, along the camera's right and up axes. */
  lens: readonly [number, number];
  /** Focus distance in metres (camera-space depth that stays put). */
  focus: number;
}

/**
 * `viewProj` (the renderer's `P·V`: clip x = F·vx, clip y = F·vy, w = vz) for
 * one progressive pass. With the eye moved to `(lx, ly)` on the lens and the
 * focus plane at depth `f`,
 *
 * ```
 * x' = F·(vx − lx) + (F·lx/f + 2·jx/M)·w
 * ```
 *
 * (and the same for y): a point at depth `f` lands where it did, a point at
 * depth `z` moves by `F·lx·(1/f − 1/z)` in NDC, and every point moves by the
 * pixel jitter. A zero jitter returns `viewProj` itself, so a pinhole,
 * unjittered pass draws with the very same matrix.
 */
export function jitterViewProjection(viewProj: Mat4, jitter: ProjectionJitter): Mat4 {
  const [jx, jy] = jitter.pixel;
  const [lx, ly] = jitter.lens;
  if (jx === 0 && jy === 0 && lx === 0 && ly === 0) return viewProj;
  const side = Math.max(1, jitter.frameSide);
  const focus = Math.max(DOF_MIN_FOCUS, jitter.focus);
  const kx = (jitter.factor * lx) / focus + (2 * jx) / side;
  const ky = (jitter.factor * ly) / focus + (2 * jy) / side;
  const out = new Float32Array(viewProj);
  for (let column = 0; column < 4; column += 1) {
    out[column * 4 + 0] = viewProj[column * 4 + 0]! + kx * viewProj[column * 4 + 3]!;
    out[column * 4 + 1] = viewProj[column * 4 + 1]! + ky * viewProj[column * 4 + 3]!;
  }
  out[12] = out[12]! - jitter.factor * lx;
  out[13] = out[13]! - jitter.factor * ly;
  return out;
}

/**
 * `sunDir` (unit, towards the sun) moved to the point `disk` of the solar disc
 * of angular radius `radiusDeg`. The centre returns `sunDir` itself.
 */
export function jitterSunDirection(
  sunDir: Vec3,
  disk: readonly [number, number],
  radiusDeg = SUN_ANGULAR_RADIUS_DEG,
): Vec3 {
  const [u, v] = disk;
  if ((u === 0 && v === 0) || radiusDeg === 0) return sunDir;
  const [x, y, z] = sunDir;
  // A tangent basis that stays defined for a sun at the zenith.
  const helper: Vec3 = Math.abs(z) < 0.9 ? [0, 0, 1] : [1, 0, 0];
  let t1: Vec3 = [
    y * helper[2] - z * helper[1],
    z * helper[0] - x * helper[2],
    x * helper[1] - y * helper[0],
  ];
  const l1 = Math.hypot(...t1);
  t1 = [t1[0] / l1, t1[1] / l1, t1[2] / l1];
  const t2: Vec3 = [y * t1[2] - z * t1[1], z * t1[0] - x * t1[2], x * t1[1] - y * t1[0]];
  const spread = Math.tan((radiusDeg * Math.PI) / 180);
  const d: Vec3 = [
    x + spread * (u * t1[0] + v * t2[0]),
    y + spread * (u * t1[1] + v * t2[1]),
    z + spread * (u * t1[2] + v * t2[2]),
  ];
  const length = Math.hypot(...d);
  return [d[0] / length, d[1] / length, d[2] / length];
}

// --- accumulation -----------------------------------------------------------

/**
 * Sums progressive passes of one tile (RGBA halves) in float32 and hands back
 * their mean as halves. The mean is defined after the first pass, so a render
 * stopped between passes always has a complete, finite tile.
 */
export class SampleAccumulator {
  /** Per-channel running sums of the decoded radiance. */
  readonly sum: Float32Array;
  /** Passes added so far. */
  count = 0;
  private readonly table = halfRadianceTable();

  constructor(readonly length: number) {
    this.sum = new Float32Array(length);
  }

  /** Bytes held (the progressive tile's memory). */
  get byteLength(): number {
    return this.sum.byteLength;
  }

  /** Forget every pass (reuse for the next tile of the same size). */
  reset(): void {
    this.sum.fill(0);
    this.count = 0;
  }

  /** Add one pass. NaN, Inf and negatives decode as safe radiance (`halfRadianceTable`). */
  add(halves: Uint16Array): void {
    if (halves.length < this.length) throw new Error('progressive pass is smaller than its tile');
    const sum = this.sum;
    const table = this.table;
    for (let index = 0; index < this.length; index += 1) sum[index]! += table[halves[index]!]!;
    this.count += 1;
  }

  /** The mean so far as float radiance. */
  mean(out?: Float32Array): Float32Array {
    if (this.count === 0) throw new Error('no progressive pass has been added');
    const result = out && out.length >= this.length ? out : new Float32Array(this.length);
    const inverse = 1 / this.count;
    for (let index = 0; index < this.length; index += 1) result[index] = this.sum[index]! * inverse;
    return result;
  }

  /** The mean so far as half bits (what the float reducer takes). */
  meanHalves(out?: Uint16Array): Uint16Array {
    if (this.count === 0) throw new Error('no progressive pass has been added');
    const result = out && out.length >= this.length ? out : new Uint16Array(this.length);
    const count = this.count;
    for (let index = 0; index < this.length; index += 1) {
      result[index] = floatToHalf(this.sum[index]! / count);
    }
    return result;
  }
}

/**
 * Run up to `count` passes into `accumulator` (sync form): `renderPass(index)`
 * draws pass `index` and returns its halves, or null when the draw failed.
 * `isCancelled` is checked before every pass after the first. Returns the
 * number of passes added and whether a cancel stopped it early.
 */
export function accumulatePasses(
  accumulator: SampleAccumulator,
  count: number,
  renderPass: (index: number) => Uint16Array | null,
  isCancelled?: () => boolean,
): { passes: number; cancelled: boolean; failed: boolean } {
  for (let index = 0; index < count; index += 1) {
    if (index > 0 && isCancelled?.()) {
      return { passes: accumulator.count, cancelled: true, failed: false };
    }
    const halves = renderPass(index);
    if (!halves) return { passes: accumulator.count, cancelled: false, failed: true };
    accumulator.add(halves);
  }
  return { passes: accumulator.count, cancelled: false, failed: false };
}

/** The progressive accumulator's bytes for tiles of at most `tileLimit` a side. */
export function progressiveTileBytes(tileLimit: number): number {
  return tileLimit * tileLimit * 4 * 4;
}
