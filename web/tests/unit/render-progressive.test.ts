/**
 * The progressive final render's CPU side (`render/progressive.ts`): the pass
 * sequences, the jittered camera and sun, and the float accumulation that the
 * renderer feeds into the float reducer. Everything is deterministic, so the
 * tests pin exact values.
 */
import { describe, expect, it } from 'vitest';

import { cameraFrame, transformPoint, viewProjection, type Mat4, type Vec3 } from '@/render/camera';
import { FLOAT_FRAME_BUDGET_BYTES, floatFrameMemory } from '@/render/floatFrame';
import { floatToHalf, halfBitsToFloat } from '@/render/half';
import {
  DOF_DEFAULT_FOCUS,
  PROGRESSIVE_MAX_SAMPLES,
  SUN_ANGULAR_RADIUS_DEG,
  SampleAccumulator,
  accumulatePasses,
  concentricDisk,
  jitterSunDirection,
  jitterViewProjection,
  progressiveParamsOf,
  progressiveSample,
  progressiveSequence,
  progressiveTileBytes,
  radicalInverse,
} from '@/render/progressive';

/** A deterministic pseudo-random generator (LCG) for the fixtures. */
function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

/** Exact 2-D star discrepancy of points in [0, 1)² (boxes anchored at the origin). */
function starDiscrepancy(points: readonly (readonly [number, number])[]): number {
  const n = points.length;
  const xs = [...new Set([...points.map((p) => p[0]), 1])].sort((a, b) => a - b);
  const ys = [...new Set([...points.map((p) => p[1]), 1])].sort((a, b) => a - b);
  let worst = 0;
  for (const a of xs) {
    for (const b of ys) {
      let open = 0;
      let closed = 0;
      for (const [x, y] of points) {
        if (x < a && y < b) open += 1;
        if (x <= a && y <= b) closed += 1;
      }
      const volume = a * b;
      worst = Math.max(worst, volume - open / n, closed / n - volume);
    }
  }
  return worst;
}

/** Pixel offsets moved back to [0, 1)². */
function unitPixels(count: number): [number, number][] {
  return progressiveSequence(count).map((s) => [s.pixel[0] + 0.5, s.pixel[1] + 0.5]);
}

function randomHalves(length: number, random: () => number, scale = 4): Uint16Array {
  const out = new Uint16Array(length);
  for (let i = 0; i < length; i += 1) out[i] = floatToHalf(random() * scale);
  return out;
}

describe('pass sequences', () => {
  it('uses the radical inverse (Halton) digits', () => {
    expect(radicalInverse(0, 2)).toBe(0);
    expect(radicalInverse(1, 2)).toBe(0.5);
    expect(radicalInverse(2, 2)).toBe(0.25);
    expect(radicalInverse(3, 2)).toBe(0.75);
    expect(radicalInverse(6, 2)).toBe(0.375);
    expect(radicalInverse(1, 3)).toBeCloseTo(1 / 3, 15);
    expect(radicalInverse(2, 3)).toBeCloseTo(2 / 3, 15);
    expect(radicalInverse(3, 3)).toBeCloseTo(1 / 9, 15);
    expect(radicalInverse(5, 3)).toBeCloseTo(7 / 9, 15);
  });

  it('starts at the centre of the pixel, the lens and the sun', () => {
    expect(progressiveSample(0)).toEqual({ pixel: [0, 0], lens: [0, 0], sun: [0, 0] });
    // Pass 1: Halton (1/2, 1/3) rotated by half a period, minus the centre.
    const first = progressiveSample(1);
    expect(first.pixel[0]).toBe(-0.5);
    expect(first.pixel[1]).toBeCloseTo(1 / 3, 12);
  });

  it('is deterministic and stays in range', () => {
    const a = progressiveSequence(256);
    const b = progressiveSequence(256);
    expect(a).toEqual(b);
    for (const sample of a) {
      for (const offset of sample.pixel) {
        expect(offset).toBeGreaterThanOrEqual(-0.5);
        expect(offset).toBeLessThan(0.5);
      }
      expect(Math.hypot(...sample.lens)).toBeLessThanOrEqual(1 + 1e-12);
      expect(Math.hypot(...sample.sun)).toBeLessThanOrEqual(1 + 1e-12);
    }
    // No two passes share a pixel offset.
    const keys = new Set(a.map((s) => s.pixel.join(',')));
    expect(keys.size).toBe(a.length);
  });

  it('is low-discrepancy: far more even than random points, and improving like log²N/N', () => {
    const random = lcg(7);
    for (const n of [16, 64, 256]) {
      const halton = starDiscrepancy(unitPixels(n));
      const scattered = starDiscrepancy(
        Array.from({ length: n }, () => [random(), random()] as [number, number]),
      );
      expect(halton).toBeLessThan(scattered);
      // A comfortable constant on the Halton bound; random points scale as 1/√N.
      expect(halton).toBeLessThan((0.6 * Math.log(n) ** 2) / n);
    }
    expect(starDiscrepancy(unitPixels(256))).toBeLessThan(starDiscrepancy(unitPixels(16)) / 4);
  });

  it('spreads the lens and sun points evenly over their discs', () => {
    const samples = progressiveSequence(64);
    for (const key of ['lens', 'sun'] as const) {
      const meanX = samples.reduce((sum, s) => sum + s[key][0], 0) / samples.length;
      const meanY = samples.reduce((sum, s) => sum + s[key][1], 0) / samples.length;
      expect(Math.abs(meanX)).toBeLessThan(0.05);
      expect(Math.abs(meanY)).toBeLessThan(0.05);
      // Area-preserving: about half the points fall inside radius 1/√2.
      const inner = samples.filter((s) => Math.hypot(...s[key]) < Math.SQRT1_2).length;
      expect(Math.abs(inner / samples.length - 0.5)).toBeLessThan(0.1);
    }
  });

  it('maps the square onto the disc concentrically', () => {
    expect(concentricDisk(0.5, 0.5)).toEqual([0, 0]);
    const right = concentricDisk(1, 0.5);
    expect(right[0]).toBeCloseTo(1, 12);
    expect(right[1]).toBeCloseTo(0, 12);
    const top = concentricDisk(0.5, 1);
    expect(top[0]).toBeCloseTo(0, 12);
    expect(top[1]).toBeCloseTo(1, 12);
    const corner = concentricDisk(1, 1);
    expect(Math.hypot(...corner)).toBeCloseTo(1, 12);
  });
});

describe('settings', () => {
  it('clamps the passes, caps them per tier and fills the lens defaults', () => {
    expect(progressiveParamsOf(1, [0, 1000], 'high')).toEqual({
      samples: 1,
      aperture: 0,
      focus: 1000,
    });
    expect(progressiveParamsOf(999, [5, 200], 'high').samples).toBe(PROGRESSIVE_MAX_SAMPLES);
    expect(progressiveParamsOf(999, null, 'mid').samples).toBe(64);
    expect(progressiveParamsOf(32, null, 'low').samples).toBe(16);
    expect(progressiveParamsOf(0, null, 'high').samples).toBe(1);
    expect(progressiveParamsOf(Number.NaN, 'x', 'high')).toEqual({
      samples: 1,
      aperture: 0,
      focus: DOF_DEFAULT_FOCUS,
    });
    expect(progressiveParamsOf(8, [-3, 0], 'high')).toEqual({ samples: 8, aperture: 0, focus: 1 });
  });
});

describe('jittered camera', () => {
  const camera: Vec3 = [1000, 2000, 500];
  const frame = cameraFrame(camera, [5000, 9000, 100]);
  const factor = 1.6;
  const viewProj = viewProjection(camera, frame, factor, 640, 480, 2, 1e6);

  /** NDC of a world point. */
  function ndc(m: Mat4, p: Vec3): [number, number] {
    const [x, y, , w] = transformPoint(m, p);
    return [x / w, y / w];
  }

  /** A world point at camera-space (vx, vy, vz). */
  function pointAt(vx: number, vy: number, vz: number): Vec3 {
    return [
      camera[0] + frame.right[0] * vx + frame.up[0] * vy + frame.forward[0] * vz,
      camera[1] + frame.right[1] * vx + frame.up[1] * vy + frame.forward[1] * vz,
      camera[2] + frame.right[2] * vx + frame.up[2] * vy + frame.forward[2] * vz,
    ];
  }

  it('returns the matrix itself for the centred pinhole pass', () => {
    const same = jitterViewProjection(viewProj, {
      pixel: [0, 0],
      frameSide: 640,
      factor,
      lens: [0, 0],
      focus: 300,
    });
    expect(same).toBe(viewProj);
  });

  it('moves every point by exactly the pixel offset', () => {
    const side = 640;
    const moved = jitterViewProjection(viewProj, {
      pixel: [0.25, -0.375],
      frameSide: side,
      factor,
      lens: [0, 0],
      focus: 300,
    });
    for (const depth of [10, 300, 50_000]) {
      const p = pointAt(depth * 0.1, -depth * 0.05, depth);
      const [x0, y0] = ndc(viewProj, p);
      const [x1, y1] = ndc(moved, p);
      expect(((x1 - x0) * side) / 2).toBeCloseTo(0.25, 2);
      expect(((y1 - y0) * side) / 2).toBeCloseTo(-0.375, 2);
    }
  });

  it('keeps the focus plane fixed and blurs by the thin-lens circle of confusion', () => {
    const focus = 400;
    const lens: [number, number] = [0.8, -0.3];
    const moved = jitterViewProjection(viewProj, {
      pixel: [0, 0],
      frameSide: 640,
      factor,
      lens,
      focus,
    });
    const inFocus = pointAt(35, 12, focus);
    const [fx0, fy0] = ndc(viewProj, inFocus);
    const [fx1, fy1] = ndc(moved, inFocus);
    expect(fx1).toBeCloseTo(fx0, 5);
    expect(fy1).toBeCloseTo(fy0, 5);
    for (const depth of [50, 4000]) {
      const p = pointAt(5, -2, depth);
      const [x0, y0] = ndc(viewProj, p);
      const [x1, y1] = ndc(moved, p);
      expect(x1 - x0).toBeCloseTo(factor * lens[0] * (1 / focus - 1 / depth), 5);
      expect(y1 - y0).toBeCloseTo(factor * lens[1] * (1 / focus - 1 / depth), 5);
    }
  });

  it('is the projection from the moved eye, sheared onto the focus plane', () => {
    const focus = 250;
    const lens: [number, number] = [1.5, 0.5];
    const moved = jitterViewProjection(viewProj, {
      pixel: [0, 0],
      frameSide: 640,
      factor,
      lens,
      focus,
    });
    const eye: Vec3 = [
      camera[0] + frame.right[0] * lens[0] + frame.up[0] * lens[1],
      camera[1] + frame.right[1] * lens[0] + frame.up[1] * lens[1],
      camera[2] + frame.right[2] * lens[0] + frame.up[2] * lens[1],
    ];
    const fromEye = viewProjection(eye, frame, factor, 640, 480, 2, 1e6);
    const p = pointAt(-20, 7, 900);
    const [x0, y0] = ndc(fromEye, p);
    const [x1, y1] = ndc(moved, p);
    expect(x1 - x0).toBeCloseTo((factor * lens[0]) / focus, 5);
    expect(y1 - y0).toBeCloseTo((factor * lens[1]) / focus, 5);
  });

  it('with aperture 0 is exactly the render without depth of field', () => {
    const pixel: [number, number] = [0.1, 0.2];
    // The renderer scales the pass's lens point by the aperture radius.
    const aperture = 0;
    const [ux, uy] = progressiveSample(5).lens;
    const plain = jitterViewProjection(viewProj, {
      pixel,
      frameSide: 640,
      factor,
      lens: [0, 0],
      focus: 1000,
    });
    const otherFocus = jitterViewProjection(viewProj, {
      pixel,
      frameSide: 640,
      factor,
      lens: [(ux * aperture) / 2, (uy * aperture) / 2],
      focus: 12,
    });
    expect(Array.from(otherFocus)).toEqual(Array.from(plain));
  });
});

describe('sun disc', () => {
  const sun: Vec3 = [0.3, -0.5, Math.sqrt(1 - 0.34)];
  const angle = (a: Vec3, b: Vec3) =>
    (Math.acos(Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2])) * 180) / Math.PI;

  it('returns the sun itself at the centre', () => {
    expect(jitterSunDirection(sun, [0, 0])).toBe(sun);
  });

  it('stays a unit vector inside the solar disc', () => {
    for (const sample of progressiveSequence(64)) {
      const d = jitterSunDirection(sun, sample.sun);
      expect(Math.hypot(...d)).toBeCloseTo(1, 12);
      expect(angle(d, sun)).toBeLessThanOrEqual(SUN_ANGULAR_RADIUS_DEG + 1e-6);
    }
    expect(angle(jitterSunDirection(sun, [1, 0]), sun)).toBeCloseTo(SUN_ANGULAR_RADIUS_DEG, 6);
    // A sun at the zenith still has a tangent basis.
    const zenith: Vec3 = [0, 0, 1];
    const d = jitterSunDirection(zenith, [0, 1]);
    expect(angle(d, zenith)).toBeCloseTo(SUN_ANGULAR_RADIUS_DEG, 6);
  });
});

describe('accumulation', () => {
  it('converges exactly for N passes of a constant', () => {
    const values = [0, 0.1, 1, 3.14159, 1234.5, 65504, 6e-8];
    const halves = Uint16Array.from(values.flatMap((v) => [v, v, v, 1]).map(floatToHalf));
    for (const n of [1, 2, 3, 7, 16, 255, 256]) {
      const accumulator = new SampleAccumulator(halves.length);
      for (let i = 0; i < n; i += 1) accumulator.add(halves);
      expect(Array.from(accumulator.meanHalves())).toEqual(Array.from(halves));
    }
  });

  it('gives identical frames back as the single frame', () => {
    const frame = randomHalves(4 * 37 * 11, lcg(3), 50);
    const accumulator = new SampleAccumulator(frame.length);
    for (let i = 0; i < 9; i += 1) accumulator.add(frame);
    expect(Array.from(accumulator.meanHalves())).toEqual(Array.from(frame));
  });

  it('keeps a running mean equal to the batch mean of the passes so far', () => {
    const random = lcg(11);
    const length = 4 * 64;
    const passes = Array.from({ length: 12 }, () => randomHalves(length, random));
    const accumulator = new SampleAccumulator(length);
    passes.forEach((pass, k) => {
      accumulator.add(pass);
      const running = accumulator.mean();
      const runningHalves = accumulator.meanHalves();
      for (let i = 0; i < length; i += 1) {
        let batch = 0;
        for (let j = 0; j <= k; j += 1) batch += halfBitsToFloat(passes[j]![i]!);
        batch /= k + 1;
        expect(running[i]).toBeCloseTo(batch, 5);
        // The halves are the batch mean rounded to a half (one step at most).
        expect(Math.abs(runningHalves[i]! - floatToHalf(batch))).toBeLessThanOrEqual(1);
      }
    });
  });

  it('leaves a valid image when cancelled mid-way', () => {
    const random = lcg(5);
    const length = 4 * 48;
    const passes = Array.from({ length: 8 }, () => randomHalves(length, random));
    // A pass with NaN, Inf and negative values still accumulates safely.
    passes[1]![0] = 0x7e00;
    passes[1]![1] = 0x7c00;
    passes[1]![2] = floatToHalf(-3);
    let drawn = 0;
    const accumulator = new SampleAccumulator(length);
    const result = accumulatePasses(
      accumulator,
      passes.length,
      (index) => {
        drawn += 1;
        return passes[index]!;
      },
      () => drawn >= 3,
    );
    expect(result).toEqual({ passes: 3, cancelled: true, failed: false });
    const mean = accumulator.mean();
    expect(mean.every((v) => Number.isFinite(v) && v >= 0)).toBe(true);
    const halves = accumulator.meanHalves();
    expect(halves.every((h) => (h & 0x7c00) !== 0x7c00)).toBe(true);
    const reference = new SampleAccumulator(length);
    for (let i = 0; i < 3; i += 1) reference.add(passes[i]!);
    expect(Array.from(halves)).toEqual(Array.from(reference.meanHalves()));
    expect(mean[1]).toBeCloseTo(
      (halfBitsToFloat(passes[0]![1]!) + 65504 + halfBitsToFloat(passes[2]![1]!)) / 3,
      1,
    );
  });

  it('runs every pass when not cancelled and stops on a failed draw', () => {
    const pass = randomHalves(8, lcg(1));
    const full = new SampleAccumulator(8);
    expect(accumulatePasses(full, 5, () => pass)).toEqual({
      passes: 5,
      cancelled: false,
      failed: false,
    });
    const failing = new SampleAccumulator(8);
    expect(accumulatePasses(failing, 5, (index) => (index < 2 ? pass : null))).toEqual({
      passes: 2,
      cancelled: false,
      failed: true,
    });
    // The first pass always runs, so a cancelled render still has one.
    const first = new SampleAccumulator(8);
    expect(
      accumulatePasses(
        first,
        5,
        () => pass,
        () => true,
      ).passes,
    ).toBe(1);
    expect(() => new SampleAccumulator(8).meanHalves()).toThrow();
  });

  it('adds only one tile of float sums to the float path memory budget', () => {
    const memory = floatFrameMemory({
      width: 4096,
      height: 4096,
      factor: 2,
      tileLimit: 800,
      baseWidth: 960,
      baseHeight: 960,
    });
    const accumulator = new SampleAccumulator(800 * 800 * 4);
    expect(accumulator.byteLength).toBe(progressiveTileBytes(800));
    expect(memory.total + progressiveTileBytes(800)).toBeLessThan(FLOAT_FRAME_BUDGET_BYTES);
  });
});
