/**
 * The smooth sub-cell terrain surface (Enhanced `smoothTerrain`,
 * `SMOOTH_TERRAIN`): a monotone bicubic patch through the grid samples.
 *
 * Without the flag the renderer treats the terrain between grid samples as
 * linear: a subdivision midpoint is the average of its corners, and every grid
 * edge stays a crease however deep the quadtree goes. With it, the height at a
 * fractional grid point is a separable cubic Hermite interpolant:
 *
 *  - every grid sample is passed through exactly (`S(col, row) = h·scale`);
 *  - the knot tangent is the Fritsch–Butland harmonic mean
 *    `2·d₀·d₁ / (d₀ + d₁)` of the two neighbouring secants on monotone data,
 *    which is C1 and never overshoots;
 *  - at a local extremum along the axis (secants of opposite sign: a peak, a
 *    ridge or a valley floor) each side gets a one-sided tangent
 *    `s · sign(own) · min(|d₀|, |d₁|)`, with `s` the peak sharpness: `s = 0`
 *    rounds the peak into a dome, `s = 1` keeps a knife-edge kink at the knot.
 *    Using the smaller secant magnitude on both sides keeps the tangent a
 *    continuous function of the data (it goes to 0 as either secant does), so
 *    the second pass of the tensor product never jumps;
 *  - `smoothness` blends the linear interpolant (0) with the limited cubic (1);
 *  - the x-then-y and the y-then-x tensor products are averaged, so the
 *    surface is symmetric under transposition.
 *
 * The limiter keeps every interpolated value inside the range of the four
 * corners of its cell (each 1D pass is monotone on the cell). The value and
 * derivative are continuous across cell borders at `smoothness = 1`, except
 * the deliberate kink at an extremum knot when `s > 0`. The gradient is
 * analytic: the second pass carries the first pass's derivative through the
 * limiter as a dual number.
 *
 * Outside the grid the samples are extrapolated linearly (`2·h₀ − h₁`), so a
 * border cell keeps its slope instead of flattening into a shelf.
 *
 * Relation to the kernel's Refine edit (`kernel/src/terrain/refine.rs`,
 * `knot_tangents`/`hermite`): the same Hermite basis, harmonic-mean tangents,
 * flat tangents at a zero secant, linear/cubic blend and one-sided secants at
 * the grid ends (the linear extrapolation above gives exactly that tangent).
 * One deliberate difference: at an extremum Refine uses `s·d₀` / `s·d₁`,
 * while this surface uses `s · sign(own) · min(|d₀|, |d₁|)`. Refine only
 * evaluates knot midpoints of fixed data, but here the second pass runs on
 * values that vary continuously inside the cell, and a secant crossing zero
 * there would make Refine's tangent jump from ~0 to `s·d` (a step of metres
 * in the surface). The two agree on symmetric peaks and on all monotone data.
 *
 * This module is the CPU reference: the detail mesh (`detailMesh.ts`) uses it
 * for its midpoints, centres and jittered grid corners, and the terrain vertex
 * shader's `surfaceSample` (`shaders/terrain.ts`, `SURFACE_GLSL`) mirrors it
 * operation for operation. The unit tests pin the two together.
 */
import { SCENE_DEFAULTS } from '@/scene/schema.gen';
import type { TerrainGrid } from '@/scene/terrain';

/** The `surface_smoothness` setting, each component clamped to 0..1. */
export interface SurfaceParams {
  /** 0 = the linear interpolant, 1 = the limited cubic. */
  smoothness: number;
  /** 0 = rounded peaks and ridges, 1 = a knife-edge kink at the knot. */
  sharpness: number;
  /** How much the steep-face mask damps the subdivision z kicks (0 = none). */
  steep: number;
}

/** The setting's default `[smoothness, peak sharpness, steep-face damping]`. */
export const DEFAULT_SURFACE_SMOOTHNESS: readonly [number, number, number] =
  SCENE_DEFAULTS.surface_smoothness;

function unit(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0, value));
}

/** The surface parameters a `surface_smoothness` triple asks for. */
export function surfaceParams(setting: readonly number[] | null | undefined): SurfaceParams {
  const [s0, s1, s2] = DEFAULT_SURFACE_SMOOTHNESS;
  return {
    smoothness: unit(setting?.[0], s0),
    sharpness: unit(setting?.[1], s1),
    steep: unit(setting?.[2], s2),
  };
}

/** tan²(30°): below this slope the kicks are untouched. */
export const STEEP_SLOPE2_LOW = 1 / 3;
/** tan²(55°): above this slope the damping is complete. */
export const STEEP_SLOPE2_HIGH = Math.tan((55 * Math.PI) / 180) ** 2;

/**
 * The steep-face kick factor `1 − steep · smoothstep(tan²30°, tan²55°, |∇h|²)`
 * for a world-space gradient (m/m). Squared slopes, so no `atan`/`sqrt`.
 */
export function steepKickScale(gradX: number, gradY: number, steep: number): number {
  if (steep === 0) return 1;
  const g2 = gradX * gradX + gradY * gradY;
  const t = Math.min(
    1,
    Math.max(0, (g2 - STEEP_SLOPE2_LOW) / (STEEP_SLOPE2_HIGH - STEEP_SLOPE2_LOW)),
  );
  return 1 - steep * (t * t * (3 - 2 * t));
}

/**
 * The limited knot tangent on one side of a knot: `own` is the secant of the
 * cell being evaluated, `other` the secant on the far side of the knot.
 */
export function limitedTangent(own: number, other: number, sharpness: number): number {
  const product = own * other;
  if (product > 0) return (2 * product) / (own + other);
  if (product < 0) return sharpness * Math.sign(own) * Math.min(Math.abs(own), Math.abs(other));
  return 0;
}

/**
 * The tangent's derivative along a direction in which `own` changes by
 * `dOwn` and `other` by `dOther` (the dual part of `limitedTangent`).
 */
function limitedTangentDual(
  own: number,
  other: number,
  dOwn: number,
  dOther: number,
  sharpness: number,
): number {
  const product = own * other;
  if (product > 0) {
    const sum = own + other;
    return (2 * (other * other * dOwn + own * own * dOther)) / (sum * sum);
  }
  if (product < 0) {
    return Math.abs(own) <= Math.abs(other)
      ? sharpness * dOwn
      : sharpness * Math.sign(own) * Math.sign(other) * dOther;
  }
  return 0;
}

/**
 * One 1D cell `[p1, p2]` of the blended interpolant at `t` ∈ [0, 1], with the
 * outer samples `p0` and `p3` for the tangents. Writes the value and d/dt into
 * `out[0..1]`; with `dp` (the samples' derivatives along another axis) also
 * the value's derivative along that axis into `out[2]`.
 */
function cell1d(
  p0: number,
  p1: number,
  p2: number,
  p3: number,
  t: number,
  smoothness: number,
  sharpness: number,
  out: Float64Array,
  dp: Float64Array | null,
  dpAt: number,
): void {
  const a = p1 - p0;
  const d = p2 - p1;
  const b = p3 - p2;
  const m1 = limitedTangent(d, a, sharpness);
  const m2 = limitedTangent(d, b, sharpness);
  const t2 = t * t;
  const t3 = t2 * t;
  const h00 = 2 * t3 - 3 * t2 + 1;
  const h01 = 3 * t2 - 2 * t3;
  const h10 = t3 - 2 * t2 + t;
  const h11 = t3 - t2;
  const linear = (1 - t) * p1 + t * p2;
  const cubic = h00 * p1 + h01 * p2 + h10 * m1 + h11 * m2;
  out[0] = linear + smoothness * (cubic - linear);
  const dh00 = 6 * t2 - 6 * t;
  const cubicDt = dh00 * p1 - dh00 * p2 + (3 * t2 - 4 * t + 1) * m1 + (3 * t2 - 2 * t) * m2;
  out[1] = d + smoothness * (cubicDt - d);
  if (dp) {
    const dp0 = dp[dpAt]!;
    const dp1 = dp[dpAt + 1]!;
    const dp2 = dp[dpAt + 2]!;
    const dp3 = dp[dpAt + 3]!;
    const da = dp1 - dp0;
    const dd = dp2 - dp1;
    const db = dp3 - dp2;
    const dm1 = limitedTangentDual(d, a, dd, da, sharpness);
    const dm2 = limitedTangentDual(d, b, dd, db, sharpness);
    const dLinear = (1 - t) * dp1 + t * dp2;
    const dCubic = h00 * dp1 + h01 * dp2 + h10 * dm1 + h11 * dm2;
    out[2] = dLinear + smoothness * (dCubic - dLinear);
  }
}

/**
 * The surface over one grid, at its vertical scale. `sample` is allocation
 * free; one instance is not re-entrant (it keeps scratch buffers).
 */
export class TerrainSurface {
  readonly smoothness: number;
  readonly sharpness: number;
  readonly steep: number;
  private readonly data: Int16Array;
  private readonly stride: number;
  private readonly maxCol: number;
  private readonly maxRow: number;
  private readonly scale: number;
  /** The 4×4 neighbourhood, row-major (`patch[r·4 + c]`). */
  private readonly patch = new Float64Array(16);
  /** First-pass values and derivatives (4 each). */
  private readonly passValue = new Float64Array(4);
  private readonly passSlope = new Float64Array(4);
  private readonly cell = new Float64Array(3);

  constructor(grid: TerrainGrid, verticalScale: number, params: SurfaceParams) {
    this.data = grid.data;
    this.stride = grid.width + 2;
    this.maxCol = Math.max(0, grid.width);
    this.maxRow = Math.max(0, grid.height);
    this.scale = verticalScale;
    this.smoothness = params.smoothness;
    this.sharpness = params.sharpness;
    this.steep = params.steep;
  }

  /** A grid sample at its vertical scale (indices clamped into the grid). */
  heightAt(col: number, row: number): number {
    const c = Math.min(this.maxCol, Math.max(0, col));
    const r = Math.min(this.maxRow, Math.max(0, row));
    return (this.data[r * this.stride + c] ?? 0) * this.scale;
  }

  /**
   * The height and its gradient per grid unit at the fractional grid point
   * `(gx, gy)` = world / spacing: `out = [h, ∂h/∂gx, ∂h/∂gy]`. The point is
   * clamped into the grid, like the shader's sampler.
   */
  sample(gx: number, gy: number, out: Float64Array): void {
    const x = Math.min(this.maxCol, Math.max(0, gx));
    const y = Math.min(this.maxRow, Math.max(0, gy));
    const col = Math.max(0, Math.min(Math.floor(x), this.maxCol - 1));
    const row = Math.max(0, Math.min(Math.floor(y), this.maxRow - 1));
    const tx = x - col;
    const ty = y - row;
    this.loadPatch(col, row);
    const p = this.patch;
    const cell = this.cell;
    const values = this.passValue;
    const slopes = this.passSlope;
    const s = this.smoothness;
    const k = this.sharpness;

    // x then y: each row along x, then the four results along y.
    for (let r = 0; r < 4; r += 1) {
      const o = r * 4;
      cell1d(p[o]!, p[o + 1]!, p[o + 2]!, p[o + 3]!, tx, s, k, cell, null, 0);
      values[r] = cell[0]!;
      slopes[r] = cell[1]!;
    }
    cell1d(values[0]!, values[1]!, values[2]!, values[3]!, ty, s, k, cell, slopes, 0);
    const hXY = cell[0]!;
    const gyXY = cell[1]!;
    const gxXY = cell[2]!;

    // y then x: each column along y, then the four results along x.
    for (let c = 0; c < 4; c += 1) {
      cell1d(p[c]!, p[4 + c]!, p[8 + c]!, p[12 + c]!, ty, s, k, cell, null, 0);
      values[c] = cell[0]!;
      slopes[c] = cell[1]!;
    }
    cell1d(values[0]!, values[1]!, values[2]!, values[3]!, tx, s, k, cell, slopes, 0);
    const hYX = cell[0]!;
    const gxYX = cell[1]!;
    const gyYX = cell[2]!;

    out[0] = (hXY + hYX) / 2;
    out[1] = (gxXY + gxYX) / 2;
    out[2] = (gyXY + gyYX) / 2;
  }

  /** The 4×4 samples around cell `(col, row)`, extrapolated past the grid. */
  private loadPatch(col: number, row: number): void {
    const p = this.patch;
    for (let r = 0; r < 4; r += 1) {
      for (let c = 0; c < 4; c += 1) p[r * 4 + c] = this.heightAt(col - 1 + c, row - 1 + r);
    }
    const lowCol = col - 1 < 0;
    const highCol = col + 2 > this.maxCol;
    const lowRow = row - 1 < 0;
    const highRow = row + 2 > this.maxRow;
    if (lowCol || highCol) {
      for (let r = 0; r < 4; r += 1) {
        const o = r * 4;
        if (lowCol) p[o] = 2 * p[o + 1]! - p[o + 2]!;
        if (highCol) p[o + 3] = 2 * p[o + 2]! - p[o + 1]!;
      }
    }
    if (lowRow || highRow) {
      for (let c = 0; c < 4; c += 1) {
        if (lowRow) p[c] = 2 * p[4 + c]! - p[8 + c]!;
        if (highRow) p[12 + c] = 2 * p[8 + c]! - p[4 + c]!;
      }
    }
  }
}
