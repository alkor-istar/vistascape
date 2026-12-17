/**
 * The smooth sub-cell surface (`render/terrainSurface.ts`, Enhanced
 * `smoothTerrain`): a monotone, limited bicubic through the grid samples.
 *
 * Pinned here: exact pass-through at the samples, C1 continuity of value and
 * gradient across cell borders, the analytic gradient against a finite
 * difference, the overshoot bound (every value inside its cell's corner
 * range), plane reproduction, monotonicity, transpose symmetry, the
 * peak-sharpness kink and the steep-face kick mask.
 */
import { describe, expect, it } from 'vitest';

import { SURFACE_GLSL, TERRAIN_VERTEX } from '@/render/shaders/terrain';
import {
  DEFAULT_SURFACE_SMOOTHNESS,
  STEEP_SLOPE2_HIGH,
  STEEP_SLOPE2_LOW,
  TerrainSurface,
  limitedTangent,
  steepKickScale,
  surfaceParams,
  type SurfaceParams,
} from '@/render/terrainSurface';
import type { TerrainGrid } from '@/scene/terrain';

/** A `(w+2)·(h+2)` grid with `value(col, row)` on `0..=w × 0..=h`. */
function grid(width: number, height: number, value: (c: number, r: number) => number): TerrainGrid {
  const data = new Int16Array((width + 2) * (height + 2));
  for (let r = 0; r <= height; r += 1) {
    for (let c = 0; c <= width; c += 1) data[r * (width + 2) + c] = Math.round(value(c, r));
  }
  return { width, height, data };
}

/** A deterministic pseudo-random sequence in [0, 1). */
function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

/** Rough random terrain whose neighbouring samples are never equal. */
function roughGrid(width: number, height: number, seed: number): TerrainGrid {
  const rand = lcg(seed);
  const raw: number[][] = [];
  for (let r = 0; r <= height; r += 1) {
    raw.push([]);
    for (let c = 0; c <= width; c += 1) raw[r]!.push(Math.round(rand() * 800) * 2 + ((c + r) & 1));
  }
  return grid(width, height, (c, r) => raw[r]![c]!);
}

/** The source with `SMOOTH_TERRAIN = 0`; other conditionals keep all branches. */
function withoutSmoothTerrain(source: string): string {
  const stack: { parent: boolean; smooth: boolean }[] = [];
  let active = true;
  const kept: string[] = [];
  for (const line of source.split('\n')) {
    const directive = /^\s*#(if|elif|else|endif)\b\s*(.*)$/.exec(line);
    if (!directive) {
      if (active) kept.push(line);
      continue;
    }
    const [, kind, expr] = directive;
    if (kind === 'if') {
      const smooth = expr!.trim() === 'SMOOTH_TERRAIN';
      stack.push({ parent: active, smooth });
      active = active && !smooth;
    } else if (kind === 'else' || kind === 'elif') {
      const top = stack[stack.length - 1]!;
      active = top.parent && (top.smooth ? kind === 'else' : true);
    } else {
      active = stack.pop()!.parent;
    }
  }
  return kept.join('\n');
}

const SMOOTH: SurfaceParams = { smoothness: 1, sharpness: 0, steep: 0 };

function sampler(g: TerrainGrid, params: SurfaceParams = SMOOTH, scale = 1) {
  const surface = new TerrainSurface(g, scale, params);
  const out = new Float64Array(3);
  return (x: number, y: number): [number, number, number] => {
    surface.sample(x, y, out);
    return [out[0]!, out[1]!, out[2]!];
  };
}

describe('terrain surface', () => {
  it('passes through every grid sample exactly, at any setting', () => {
    const g = roughGrid(9, 7, 1);
    for (const params of [
      SMOOTH,
      { smoothness: 0.37, sharpness: 0.8, steep: 0 },
      { smoothness: 0, sharpness: 1, steep: 0 },
    ]) {
      for (const scale of [1, 1.25, 0.3]) {
        const s = sampler(g, params, scale);
        for (let r = 0; r <= 7; r += 1) {
          for (let c = 0; c <= 9; c += 1) {
            expect(s(c, r)[0]).toBe(g.data[r * 11 + c]! * scale);
          }
        }
      }
    }
  });

  it('is C1 across cell borders: value and gradient are continuous', () => {
    const g = roughGrid(8, 8, 7);
    const s = sampler(g);
    const eps = 1e-9;
    let worstValue = 0;
    let worstGradient = 0;
    for (let k = 1; k < 8; k += 1) {
      for (let i = 0; i < 16; i += 1) {
        const along = 0.03 + (i * 7.94) / 16;
        // Across a column border (x = k) and a row border (y = k).
        for (const [a, b] of [
          [s(k - eps, along), s(k + eps, along)],
          [s(along, k - eps), s(along, k + eps)],
        ] as const) {
          worstValue = Math.max(worstValue, Math.abs(a[0] - b[0]));
          worstGradient = Math.max(worstGradient, Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));
        }
      }
    }
    // Samples are up to 1600 m apart, so a C0-only crease jumps by hundreds.
    expect(worstValue).toBeLessThan(1e-3);
    expect(worstGradient).toBeLessThan(1e-3);

    // The same probe sees the linear interpolant's creases.
    const linear = sampler(g, { smoothness: 0, sharpness: 0, steep: 0 });
    let linearJump = 0;
    for (let k = 1; k < 8; k += 1) {
      const a = linear(k - eps, 3.3);
      const b = linear(k + eps, 3.3);
      linearJump = Math.max(linearJump, Math.abs(a[1] - b[1]));
    }
    expect(linearJump).toBeGreaterThan(10);
  });

  it('stays C1 with sharp peaks where the data has no extremum', () => {
    // Monotone along both axes: the sharpness never applies.
    const g = grid(6, 6, (c, r) => c * c * 13 + r * 29 + ((c * r) % 3) * 4);
    const s = sampler(g, { smoothness: 1, sharpness: 1, steep: 0 });
    const eps = 1e-7;
    for (let k = 1; k < 6; k += 1) {
      for (const along of [0.4, 2.7, 5.1]) {
        const a = s(k - eps, along);
        const b = s(k + eps, along);
        expect(Math.abs(a[1] - b[1])).toBeLessThan(1e-3);
        expect(Math.abs(a[2] - b[2])).toBeLessThan(1e-3);
      }
    }
  });

  it('has an analytic gradient equal to a fine finite difference', () => {
    const g = roughGrid(8, 8, 3);
    for (const params of [SMOOTH, { smoothness: 0.6, sharpness: 0.7, steep: 0 }]) {
      const s = sampler(g, params, 1.5);
      const rand = lcg(11);
      const h = 1e-5;
      for (let i = 0; i < 200; i += 1) {
        const x = 0.05 + rand() * 7.9;
        const y = 0.05 + rand() * 7.9;
        // Stay away from the knots, where the sharp peaks kink.
        if (Math.abs(x - Math.round(x)) < 1e-3 || Math.abs(y - Math.round(y)) < 1e-3) continue;
        const [, gx, gy] = s(x, y);
        const fx = (s(x + h, y)[0] - s(x - h, y)[0]) / (2 * h);
        const fy = (s(x, y + h)[0] - s(x, y - h)[0]) / (2 * h);
        expect(gx).toBeCloseTo(fx, 2);
        expect(gy).toBeCloseTo(fy, 2);
      }
    }
  });

  it('never leaves the range of its cell corners (no overshoot)', () => {
    const g = roughGrid(10, 10, 5);
    for (const params of [
      SMOOTH,
      { smoothness: 1, sharpness: 1, steep: 0 },
      { smoothness: 0.5, sharpness: 0.5, steep: 0 },
    ]) {
      const s = sampler(g, params);
      for (let r = 0; r < 10; r += 1) {
        for (let c = 0; c < 10; c += 1) {
          const corners = [
            g.data[r * 12 + c]!,
            g.data[r * 12 + c + 1]!,
            g.data[(r + 1) * 12 + c]!,
            g.data[(r + 1) * 12 + c + 1]!,
          ];
          const lo = Math.min(...corners) - 1e-9;
          const hi = Math.max(...corners) + 1e-9;
          for (let j = 0; j <= 6; j += 1) {
            for (let i = 0; i <= 6; i += 1) {
              const v = s(c + i / 6, r + j / 6)[0];
              expect(v).toBeGreaterThanOrEqual(lo);
              expect(v).toBeLessThanOrEqual(hi);
            }
          }
        }
      }
    }
  });

  it('keeps a single spike inside [0, h] with its maximum only at the knot', () => {
    const g = grid(8, 8, (c, r) => (c === 4 && r === 4 ? 1000 : 0));
    const s = sampler(g, { smoothness: 1, sharpness: 0.5, steep: 0 });
    for (let j = 0; j <= 64; j += 1) {
      for (let i = 0; i <= 64; i += 1) {
        const x = i / 8;
        const y = j / 8;
        const v = s(x, y)[0];
        expect(v).toBeGreaterThanOrEqual(0);
        if (x === 4 && y === 4) expect(v).toBe(1000);
        else expect(v).toBeLessThan(1000);
      }
    }
  });

  it('reproduces a tilted plane exactly, borders included', () => {
    const g = grid(6, 5, (c, r) => 100 + c * 12 - r * 7);
    const s = sampler(g, { smoothness: 1, sharpness: 1, steep: 0 }, 2);
    for (let j = 0; j <= 25; j += 1) {
      for (let i = 0; i <= 30; i += 1) {
        const x = i / 5;
        const y = j / 5;
        const [v, gx, gy] = s(x, y);
        expect(v).toBeCloseTo((100 + x * 12 - y * 7) * 2, 9);
        expect(gx).toBeCloseTo(24, 9);
        expect(gy).toBeCloseTo(-14, 9);
      }
    }
  });

  it('keeps a monotone ramp monotone', () => {
    const steps = [0, 1, 2, 40, 41, 300, 302, 303, 900];
    const g = grid(8, 2, (c) => steps[c]!);
    const s = sampler(g);
    let previous = -Infinity;
    for (let i = 0; i <= 800; i += 1) {
      const v = s(i / 100, 1)[0];
      expect(v).toBeGreaterThanOrEqual(previous - 1e-9);
      previous = v;
    }
  });

  it('is symmetric under transposition', () => {
    const g = roughGrid(7, 7, 9);
    const t = grid(7, 7, (c, r) => g.data[c * 9 + r]!);
    const params = { smoothness: 0.8, sharpness: 0.6, steep: 0 };
    const s = sampler(g, params);
    const st = sampler(t, params);
    const rand = lcg(2);
    for (let i = 0; i < 200; i += 1) {
      const x = rand() * 7;
      const y = rand() * 7;
      const a = s(x, y);
      const b = st(y, x);
      expect(b[0]).toBeCloseTo(a[0], 9);
      expect(b[1]).toBeCloseTo(a[2], 9);
      expect(b[2]).toBeCloseTo(a[1], 9);
    }
  });

  it('rounds a pyramid apex at sharpness 0 and keeps its kink at sharpness 1', () => {
    const g = grid(8, 8, (c, r) => 800 - 100 * Math.max(Math.abs(c - 4), Math.abs(r - 4)));
    const eps = 1e-6;
    const round = sampler(g, { smoothness: 1, sharpness: 0, steep: 0 });
    expect(Math.abs(round(4 - eps, 4)[1])).toBeLessThan(1e-3);
    expect(Math.abs(round(4 + eps, 4)[1])).toBeLessThan(1e-3);
    const sharp = sampler(g, { smoothness: 1, sharpness: 1, steep: 0 });
    expect(sharp(4 - eps, 4)[1]).toBeCloseTo(100, 3);
    expect(sharp(4 + eps, 4)[1]).toBeCloseTo(-100, 3);
  });

  it('limits the tangent continuously through an extremum', () => {
    // Monotone: the harmonic mean.
    expect(limitedTangent(2, 6, 1)).toBe(3);
    // A peak: the one-sided tangent of the smaller secant, scaled by s.
    expect(limitedTangent(2, -6, 0.5)).toBe(1);
    expect(limitedTangent(-6, 2, 0.5)).toBe(-1);
    // Both sides tend to 0 as one secant does.
    expect(Math.abs(limitedTangent(5, 1e-9, 1))).toBeLessThan(1e-8);
    expect(Math.abs(limitedTangent(5, -1e-9, 1))).toBeLessThan(1e-8);
  });

  it('damps the kicks on steep faces only', () => {
    expect(steepKickScale(0, 0, 1)).toBe(1);
    expect(steepKickScale(0.5, 0, 1)).toBe(1); // 26.6°
    const sixty = Math.tan(Math.PI / 3);
    expect(steepKickScale(sixty, 0, 1)).toBe(0);
    expect(steepKickScale(0, sixty, 0.5)).toBe(0.5);
    expect(steepKickScale(Math.sqrt(STEEP_SLOPE2_HIGH) * 0.9, 0, 1)).toBeGreaterThan(0);
    expect(steepKickScale(sixty, 0, 0)).toBe(1);
  });

  it('reads the setting with defaults and clamps', () => {
    const [s, k, d] = DEFAULT_SURFACE_SMOOTHNESS;
    expect(surfaceParams(null)).toEqual({ smoothness: s, sharpness: k, steep: d });
    expect(surfaceParams([2, -1, 0.25])).toEqual({ smoothness: 1, sharpness: 0, steep: 0.25 });
  });

  it('has a GLSL mirror that compiles only under SMOOTH_TERRAIN', () => {
    expect(SURFACE_GLSL.startsWith('#if SMOOTH_TERRAIN\n')).toBe(true);
    expect(SURFACE_GLSL.trimEnd().endsWith('#endif')).toBe(true);
    expect(TERRAIN_VERTEX).toContain(SURFACE_GLSL);
    // The same limiter, blend and steep-face mask as the CPU reference.
    expect(SURFACE_GLSL).toContain('if (p > 0.0) return 2.0 * p / (own + other);');
    expect(SURFACE_GLSL).toContain('uSurface.y * sign(own) * min(abs(own), abs(other))');
    expect(SURFACE_GLSL).toContain('linear + s * (cubic - linear)');
    expect(SURFACE_GLSL).toContain(
      `smoothstep(${STEEP_SLOPE2_LOW.toFixed(9)}, ${STEEP_SLOPE2_HIGH.toFixed(9)}, dot(grad, grad))`,
    );
    // Every use of the surface in the vertex stage sits behind the flag: drop
    // the SMOOTH_TERRAIN branches (keeping every other flag's branches, a
    // superset) and nothing of the surface is left.
    expect(withoutSmoothTerrain(TERRAIN_VERTEX)).not.toMatch(
      /surfaceSample|surfaceNormal|surfaceKickScale|uSurface/,
    );
    expect(withoutSmoothTerrain(TERRAIN_VERTEX)).toContain('heightSample(g)');
  });
});
