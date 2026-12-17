// @vitest-environment node
/**
 * SH sky ambient (Enhanced `shAmbient`, render/skyAmbient.ts) and the terrain
 * ambient term's shader gating (`shaders/ambient.ts`, with `terrainAo`).
 */
import { beforeAll, describe, expect, it } from 'vitest';

import { featureDefines, resolveFeatures, DEFAULT_ENHANCED_FEATURES } from '@/render/features';
import type { Rgb } from '@/render/lighting';
import { AMBIENT_GLSL, AMBIENT_TERM_GLSL } from '@/render/shaders/ambient';
import { TERRAIN_COLOR_FRAGMENT } from '@/render/shaders/terrain';
import {
  evalSh,
  irradianceSh,
  projectSh,
  shBasis,
  skyAmbientSh,
  skyAmbientUniform,
  skyWithGroundSh,
  type SkyAmbientInputs,
} from '@/render/skyAmbient';
import {
  atmosphereVector,
  DEFAULT_ATMOSPHERE,
  MULTI_SCATTER_SIZE,
  skySunDirection,
  TRANSMITTANCE_HEIGHT,
  TRANSMITTANCE_WIDTH,
} from '@/render/skyModel';

import { evaluate } from './helpers/glslSamplers';
import { loadKernel } from './helpers/kernel';

const UP: [number, number, number] = [0, 0, 1];
const DOWN: [number, number, number] = [0, 0, -1];
const EAST: [number, number, number] = [1, 0, 0];

function luminance(c: Rgb): number {
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}

describe('SH projection', () => {
  it('a constant sky gives the exact irradiance π·L at every normal', () => {
    const e = irradianceSh(projectSh(() => [1, 2, 0.5]));
    for (const n of [UP, DOWN, EAST, [0.6, 0, 0.8] as [number, number, number]]) {
      const value = evalSh(e, n);
      expect(value[0]).toBeCloseTo(Math.PI, 6);
      expect(value[1]).toBeCloseTo(2 * Math.PI, 6);
      expect(value[2]).toBeCloseTo(0.5 * Math.PI, 6);
    }
  });

  it('a linear (band-limited) sky a + b·z reproduces πa + (2π/3)b·n_z', () => {
    const [a, b] = [1.5, 0.8];
    const e = irradianceSh(projectSh((_x, _y, z) => [a + b * z, a + b * z, a + b * z]));
    for (const n of [UP, DOWN, EAST, [0, 0.6, 0.8] as [number, number, number]]) {
      const want = Math.PI * a + ((2 * Math.PI) / 3) * b * n[2];
      expect(evalSh(e, n)[0]).toBeCloseTo(want, 6);
    }
  });

  it('a clamped-cosine sky gives the analytic L2 irradiance within the known L2 error', () => {
    const e = irradianceSh(projectSh((_x, _y, z) => (z > 0 ? [z, z, z] : [0, 0, 0]), 256, 64));
    // Exact radiance coefficients of max(z, 0): ∫z dω = π, ∫z² dω = 2π/3,
    // ∫z(3z² − 1) dω = π/2 over the upper hemisphere.
    const y00 = 0.5 * Math.sqrt(1 / Math.PI);
    const y10 = 0.5 * Math.sqrt(3 / Math.PI);
    const y20 = 0.25 * Math.sqrt(5 / Math.PI);
    const l00 = y00 * Math.PI;
    const l10 = (y10 * 2 * Math.PI) / 3;
    const l20 = (y20 * Math.PI) / 2;
    const l2Up =
      Math.PI * l00 * y00 + ((2 * Math.PI) / 3) * l10 * y10 + (Math.PI / 4) * l20 * (2 * y20);
    expect(evalSh(e, UP)[0]).toBeCloseTo(l2Up, 3);
    // The true irradiance on an upward normal is ∫ z·z dω = 2π/3; L2 is
    // within a few per cent of it (Ramamoorthi and Hanrahan 2001).
    const truth = (2 * Math.PI) / 3;
    expect(Math.abs(l2Up - truth) / truth).toBeLessThan(0.05);
    // Facing down, the true value is 0; the L2 ringing stays small.
    expect(Math.abs(evalSh(e, DOWN)[0])).toBeLessThan(0.1);
  });

  it('the basis is orthonormal under the quadrature', () => {
    for (let k = 0; k < 9; k += 1) {
      const coefficients = projectSh(
        (x, y, z) => {
          const v = shBasis(x, y, z)[k]!;
          return [v, v, v];
        },
        128,
        128,
      );
      for (let j = 0; j < 9; j += 1) {
        expect(coefficients[j]![0]).toBeCloseTo(j === k ? 1 : 0, 2);
      }
    }
  });

  it('adds a Lambertian ground bounce below the horizon', () => {
    const sky = (): Rgb => [1, 1, 1];
    const black = irradianceSh(skyWithGroundSh(sky, 0));
    const grey = irradianceSh(skyWithGroundSh(sky, 0.3));
    // A downward normal sees only the ground: albedo·E_up (E_up ≈ π for a
    // unit sky), up to the L2 ringing of the hemisphere step.
    expect(evalSh(grey, DOWN)[0] - evalSh(black, DOWN)[0]).toBeGreaterThan(0.2 * Math.PI);
    // Facing up, the ground barely registers (L2 ringing only).
    expect(evalSh(grey, UP)[0]).toBeCloseTo(evalSh(black, UP)[0], 1);
  });
});

describe('the frame ambient (slot sky)', () => {
  const inputs: SkyAmbientInputs = {
    ambient: [60, 70, 90],
    albedo: 0.3,
    physical: null,
    horizon: [0.8, 0.85, 0.9],
    zenith: [0.25, 0.45, 0.85],
  };

  it('keeps the Classic ambient exactly on open, upward-facing ground', () => {
    const value = evalSh(skyAmbientSh(inputs), UP);
    value.forEach((v, c) => expect(v).toBeCloseTo(inputs.ambient[c]!, 6));
  });

  it('dims downward and tints walls towards the horizon colour', () => {
    const sh = skyAmbientSh(inputs);
    expect(luminance(evalSh(sh, DOWN))).toBeLessThan(0.5 * luminance(evalSh(sh, UP)));
    const wall = evalSh(sh, EAST);
    const up = evalSh(sh, UP);
    // The horizon is warmer (less blue relative to red) than the zenith.
    expect(wall[2] / wall[0]).toBeLessThan(up[2] / up[0]);
  });

  it('memoises the uniform on its inputs', () => {
    const a = skyAmbientUniform(inputs);
    expect(a).toHaveLength(27);
    expect(skyAmbientUniform({ ...inputs })).toBe(a);
    expect(skyAmbientUniform({ ...inputs, ambient: [10, 10, 10] })).not.toBe(a);
  });
});

describe('the frame ambient (physical sky)', () => {
  let halves: Uint16Array;

  beforeAll(async () => {
    await loadKernel();
    const glue = await import('@/kernel/pkg/vistascape_kernel.js');
    halves = glue.sky_luts(
      new Float32Array(atmosphereVector(DEFAULT_ATMOSPHERE)),
      TRANSMITTANCE_WIDTH,
      TRANSMITTANCE_HEIGHT,
      MULTI_SCATTER_SIZE,
    );
  });

  const at = (elevation: number): SkyAmbientInputs => ({
    ambient: [60, 70, 90],
    albedo: 0.3,
    physical: {
      tables: halves,
      params: { ...DEFAULT_ATMOSPHERE },
      sun: skySunDirection(30, elevation),
      altitude: 0.2,
      mieTint: [1, 1, 1],
    },
    horizon: [0.8, 0.85, 0.9],
    zenith: [0.25, 0.45, 0.85],
  });

  it('gives the Classic ambient with the sun at the zenith (the reference sky)', () => {
    const value = evalSh(skyAmbientSh(at(90)), UP);
    value.forEach((v, c) => expect(v).toBeCloseTo([60, 70, 90][c]!, 3));
  });

  it('dims towards twilight and is finite everywhere', () => {
    const noon = luminance(evalSh(skyAmbientSh(at(90)), UP));
    const low = luminance(evalSh(skyAmbientSh(at(5)), UP));
    const dusk = luminance(evalSh(skyAmbientSh(at(-8)), UP));
    expect(low).toBeLessThan(noon);
    expect(dusk).toBeLessThan(0.2 * noon);
    for (const elevation of [-20, -8, 0, 5, 45, 90]) {
      for (const c of skyAmbientSh(at(elevation))) {
        for (const v of c) expect(Number.isFinite(v)).toBe(true);
      }
    }
  });

  it('is brighter on slopes facing the low sun', () => {
    const sh = skyAmbientSh(at(10));
    const sun = skySunDirection(30, 10);
    const towards: [number, number, number] = [sun[0], sun[1], 0];
    const away: [number, number, number] = [-sun[0], -sun[1], 0];
    const norm = Math.hypot(towards[0], towards[1]);
    towards[0] /= norm;
    towards[1] /= norm;
    away[0] /= norm;
    away[1] /= norm;
    expect(luminance(evalSh(sh, towards))).toBeGreaterThan(luminance(evalSh(sh, away)));
  });
});

/** The live lines of a source for one define table (`#if`/`#else`/`#endif`). */
function preprocess(source: string, defines: Record<string, number>): string {
  const map = new Map(Object.entries(defines));
  const stack: { live: boolean; taken: boolean; parentLive: boolean }[] = [];
  const live = () => stack.length === 0 || stack[stack.length - 1]!.live;
  const out: string[] = [];
  for (const line of source.split('\n')) {
    const directive = /^\s*#\s*(if|elif|else|endif)\b\s*(.*)$/.exec(line);
    if (!directive) {
      if (live()) out.push(line);
      continue;
    }
    const [, kind, rest] = directive as unknown as [string, string, string];
    const expression = rest.replace(/\/\/.*$/, '').trim();
    const top = stack[stack.length - 1];
    if (kind === 'if') {
      const parentLive = live();
      const condition = parentLive && evaluate(expression, map);
      stack.push({ live: condition, taken: condition, parentLive });
    } else if (kind === 'elif') {
      const condition = top!.parentLive && !top!.taken && evaluate(expression, map);
      top!.live = condition;
      top!.taken ||= condition;
    } else if (kind === 'else') {
      top!.live = top!.parentLive && !top!.taken;
      top!.taken = true;
    } else {
      stack.pop();
    }
  }
  return out.join('\n');
}

describe('the terrain ambient term in the shader', () => {
  it('is on by default under Enhanced and off in Classic', () => {
    expect(DEFAULT_ENHANCED_FEATURES.terrainAo).toBe(true);
    expect(DEFAULT_ENHANCED_FEATURES.shAmbient).toBe(true);
    expect(resolveFeatures(false).terrainAo).toBe(false);
    expect(featureDefines(resolveFeatures(true))).toMatchObject({ TERRAIN_AO: 1, SH_AMBIENT: 1 });
  });

  it('compiles to nothing with its flags off (Classic, flag-off Enhanced)', () => {
    for (const defines of [
      featureDefines(resolveFeatures(false)),
      featureDefines(resolveFeatures(true, { terrainAo: false, shAmbient: false })),
      // AO needs the analysis layers.
      featureDefines(resolveFeatures(true, { terrainAux: false, shAmbient: false })),
    ]) {
      expect(preprocess(AMBIENT_GLSL, defines).trim()).toBe('');
      expect(preprocess(AMBIENT_TERM_GLSL, defines).trim()).toBe('');
    }
  });

  it('reads the SH and the AO only under their flags, with no new sampler', () => {
    const on = preprocess(TERRAIN_COLOR_FRAGMENT, {
      ...featureDefines(resolveFeatures(true)),
      CLASSIC: 0,
      MESH: 1,
    });
    expect(on).toMatch(/uniform vec3 uShAmbient\[9\];/);
    expect(on).toMatch(/uniform float uAoOn;/);
    expect(on).toMatch(/ambient = LIT_FLOOR\(m \* shAmbient\(shadeNormal\) \/ 256\.0\);/);
    expect(on).toMatch(/ambient = LIT_FLOOR\(ambient \* terrainAo\(g\)\);/);
    expect(AMBIENT_GLSL).not.toMatch(/sampler/);
    const off = preprocess(TERRAIN_COLOR_FRAGMENT, {
      ...featureDefines(resolveFeatures(false)),
      CLASSIC: 1,
      MESH: 0,
    });
    expect(off).not.toMatch(/uShAmbient|uAoOn|terrainAo|shAmbient/);
    expect(off).toMatch(/vec3 ambient = LIT_FLOOR\(m \* uAmbient\.rgb \/ 256\.0\);/);
  });
});
