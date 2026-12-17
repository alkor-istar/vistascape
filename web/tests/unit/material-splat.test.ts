/**
 * Enhanced material splatting (`render/materialSplat.ts`, the GLSL in
 * `render/shaders/materialSplat.ts`): the CPU mirror of the weight function.
 *
 * - the weights always sum to 1 and never go negative;
 * - with the default rules, wherever the coverages are settled (outside the
 *   cliff and snow transition bands, no sediment signal) the single layer
 *   left is the slot Classic picks; with zero blend widths that holds
 *   everywhere;
 * - the height blend and the low-tier cap keep a zero weight at zero;
 * - the GLSL is the same function (structural checks here; the end-to-end
 *   suite evaluates both on a GPU, `tests/e2e/material-splat.spec.ts`).
 */
import { describe, expect, it } from 'vitest';

import {
  dominantLayer,
  MATERIAL_RULE_FIELDS,
  materialRulesOf,
  splatAuxDecode,
  splatCap,
  splatCoverage,
  splatHeightBlend,
  splatLayerCap,
  splatLayerWeights,
  splatUniforms,
  splatWeights,
  type MaterialRules,
  type SplatInputs,
} from '@/render/materialSplat';
import { MATERIAL_SPLAT_GLSL } from '@/render/shaders/materialSplat';
import { TERRAIN_COLOR_FRAGMENT } from '@/render/shaders/terrain';
import { featureDefines, resolveFeatures } from '@/render/features';
import { SCENE_DEFAULTS } from '@/scene/schema.gen';

import { preprocess } from './helpers/glslSamplers';

/** A small deterministic generator (mulberry32). */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const DEFAULTS = materialRulesOf(SCENE_DEFAULTS.material_rules);
const HARD: MaterialRules = { ...DEFAULTS, cliffBlendDeg: 0, snowBlend: 0, sedimentAmount: 0 };

/** The Classic leaf pick's layer: cliff, then snow, then the zone. */
function classicLayer(input: SplatInputs): number {
  if (input.cliffOn && Math.floor(input.slopeDeg) > input.cliffThreshold) return 1;
  if (input.snowOn && input.snowElevation > input.snowLine) return 2;
  return 0;
}

function randomInput(next: () => number, withAux: boolean): SplatInputs {
  return {
    slopeDeg: next() * 90,
    cliffThreshold: Math.floor(next() * 60) + (next() < 0.3 ? 0.5 : 0),
    cliffOn: next() < 0.85,
    snowElevation: next() * 2000,
    snowLine: 300 + next() * 1400,
    snowOn: next() < 0.85,
    aux: withAux
      ? { curvature: (next() - 0.5) * 0.02, wetness: next() * 25, deposition: next() * 2 }
      : null,
  };
}

const sum = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0);

describe('material_rules', () => {
  it('has one default per field and parses them unchanged', () => {
    expect(SCENE_DEFAULTS.material_rules).toHaveLength(MATERIAL_RULE_FIELDS.length);
    MATERIAL_RULE_FIELDS.forEach((field, index) => {
      expect(DEFAULTS[field]).toBe((SCENE_DEFAULTS.material_rules as number[])[index]);
    });
    // The default sediment slot is the first bare band.
    expect(DEFAULTS.sedimentSlot).toBe(0x26);
  });

  it('clamps out-of-range entries and repairs bad ones from the defaults', () => {
    const rules = materialRulesOf([-5, 'x', 200, 3, 0, 20, 10, 0, 90, 2, 5, 9, 300.4]);
    expect(rules.cliffBlendDeg).toBe(0);
    expect(rules.snowBlend).toBe(DEFAULTS.snowBlend);
    expect(rules.snowMaxSlopeDeg).toBe(90);
    expect(rules.sedimentAmount).toBe(1);
    expect(rules.sedimentConcavity).toBeGreaterThan(0);
    expect(rules.wetnessHigh).toBeGreaterThan(rules.wetnessLow);
    expect(rules.depositionFull).toBeGreaterThan(0);
    expect(rules.wetDarkening).toBe(1);
    expect(rules.heightBlend).toBe(1);
    expect(rules.normalStrength).toBe(4);
    expect(rules.sedimentSlot).toBe(255);
    expect(materialRulesOf(null)).toEqual(DEFAULTS);
  });

  it('packs the uniforms in field order with the tier and analysis state', () => {
    const high = splatUniforms(DEFAULTS, 'high', true);
    expect(high.rules).toHaveLength(16);
    MATERIAL_RULE_FIELDS.forEach((field, index) => {
      expect(high.rules[index]).toBeCloseTo(DEFAULTS[field], 6);
    });
    expect(high.params).toEqual([4, 1, 0, 0]);
    expect(splatUniforms(DEFAULTS, 'low', false).params).toEqual([2, 0, 1, 0]);
    expect(splatLayerCap('mid')).toBe(4);
  });
});

describe('the splat weights', () => {
  it('sum to 1 and stay within 0..1 for any inputs, heights and cap', () => {
    const next = random(7);
    for (let i = 0; i < 800; i += 1) {
      const input = randomInput(next, next() < 0.7);
      const heights = [next(), next(), next(), next()];
      for (const rules of [DEFAULTS, HARD, { ...DEFAULTS, heightBlend: 0 }]) {
        for (const cap of [2, 4]) {
          const weights = splatLayerWeights(input, rules, heights, cap);
          expect(sum(weights)).toBeCloseTo(1, 10);
          for (const w of weights) {
            expect(w).toBeGreaterThanOrEqual(0);
            expect(w).toBeLessThanOrEqual(1 + 1e-12);
          }
          expect(weights.filter((w) => w > 0).length).toBeLessThanOrEqual(cap);
        }
      }
    }
  });

  it('reproduce the Classic slot everywhere with hard boundaries and no sediment', () => {
    const next = random(11);
    for (let i = 0; i < 800; i += 1) {
      const input = randomInput(next, true);
      const weights = splatLayerWeights(input, HARD, [next(), next(), next(), next()], 4);
      const layer = classicLayer(input);
      expect(weights[layer]).toBe(1);
      expect(dominantLayer(weights)).toBe(layer);
    }
  });

  it('reproduce the Classic slot with the default rules outside the transition bands', () => {
    const next = random(13);
    let checked = 0;
    for (let i = 0; i < 1500; i += 1) {
      const input = randomInput(next, false);
      const edge = Math.floor(input.cliffThreshold) + 1;
      if (Math.abs(input.slopeDeg - edge) < DEFAULTS.cliffBlendDeg) continue;
      if (Math.abs(input.snowElevation - input.snowLine) < DEFAULTS.snowBlend) continue;
      const weights = splatLayerWeights(input, DEFAULTS, [next(), next(), next(), next()], 4);
      expect(weights[classicLayer(input)]).toBe(1);
      checked += 1;
    }
    expect(checked).toBeGreaterThan(1000);
  });

  it('blend smoothly across the cliff angle and the snow line', () => {
    const base: SplatInputs = {
      slopeDeg: 0,
      cliffThreshold: 40,
      cliffOn: true,
      snowElevation: 0,
      snowLine: 1000,
      snowOn: true,
      aux: null,
    };
    // The cliff edge is floor(40) + 1 = 41°: half covered there.
    expect(splatCoverage({ ...base, slopeDeg: 41 }, DEFAULTS)[0]).toBeCloseTo(0.5, 12);
    expect(splatCoverage({ ...base, slopeDeg: 41 - 4 }, DEFAULTS)[0]).toBe(0);
    expect(splatCoverage({ ...base, slopeDeg: 41 + 4 }, DEFAULTS)[0]).toBe(1);
    expect(splatCoverage({ ...base, snowElevation: 1000 }, DEFAULTS)[1]).toBeCloseTo(0.5, 12);
    let previous = -1;
    for (let slope = 30; slope <= 50; slope += 0.25) {
      const c = splatCoverage({ ...base, slopeDeg: slope }, DEFAULTS)[0];
      expect(c).toBeGreaterThanOrEqual(previous);
      previous = c;
    }
    // Cliffs off: no cliff layer at any slope.
    expect(splatCoverage({ ...base, slopeDeg: 89, cliffOn: false }, DEFAULTS)[0]).toBe(0);
  });

  it('fade snow on steep slopes only when asked to', () => {
    const input: SplatInputs = {
      slopeDeg: 50,
      cliffThreshold: 80,
      cliffOn: true,
      snowElevation: 2000,
      snowLine: 1000,
      snowOn: true,
      aux: null,
    };
    expect(splatCoverage(input, DEFAULTS)[1]).toBe(1);
    expect(splatCoverage(input, { ...DEFAULTS, snowMaxSlopeDeg: 35 })[1]).toBe(0);
    expect(splatCoverage(input, { ...DEFAULTS, snowMaxSlopeDeg: 50 })[1]).toBeCloseTo(0.5, 12);
  });

  it('put sediment in concave, wet and deposited ground and keep it off slopes', () => {
    const input = (aux: SplatInputs['aux'], slopeDeg = 5): SplatInputs => ({
      slopeDeg,
      cliffThreshold: 45,
      cliffOn: true,
      snowElevation: 0,
      snowLine: 1000,
      snowOn: true,
      aux,
    });
    const dry = { curvature: 0.002, wetness: 5, deposition: 0 };
    expect(splatCoverage(input(dry), DEFAULTS)[2]).toBe(0);
    expect(splatCoverage(input(null), DEFAULTS)[2]).toBe(0);
    for (const aux of [
      { ...dry, curvature: -0.01 },
      { ...dry, wetness: 20 },
      { ...dry, deposition: 2 },
    ]) {
      expect(splatCoverage(input(aux), DEFAULTS)[2]).toBeCloseTo(DEFAULTS.sedimentAmount, 12);
      expect(splatCoverage(input(aux, 40), DEFAULTS)[2]).toBe(0);
      expect(splatCoverage(input(aux), { ...DEFAULTS, sedimentAmount: 0 })[2]).toBe(0);
    }
    const weights = splatWeights(splatCoverage(input({ ...dry, deposition: 2 }), DEFAULTS));
    expect(weights[3]).toBeCloseTo(DEFAULTS.sedimentAmount, 12);
    expect(weights[0]).toBeCloseTo(1 - DEFAULTS.sedimentAmount, 12);
  });

  it('decode the analysis bytes like render/terrainAux.ts', () => {
    expect(splatAuxDecode(128, 16, 32)).toEqual({ curvature: 0, wetness: 0, deposition: 1 });
    expect(splatAuxDecode(64, 0, 0).curvature).toBeLessThan(0);
    expect(splatAuxDecode(255, 0, 0).curvature).toBeGreaterThan(0);
  });
});

describe('the height blend and the cap', () => {
  it('lets the higher relief win a 50/50 boundary and keeps zeros at zero', () => {
    const blended = splatHeightBlend([0.5, 0.5, 0, 0], [0.9, 0.1, 1, 1], 0.2);
    expect(blended[0]).toBe(1);
    expect(blended[1]).toBe(0);
    expect(blended[2]).toBe(0);
    const soft = splatHeightBlend([0.5, 0.5, 0, 0], [0.55, 0.45, 0, 0], 0.2);
    expect(soft[0]).toBeGreaterThan(0.5);
    expect(soft[1]).toBeGreaterThan(0);
    expect(sum(soft)).toBeCloseTo(1, 12);
    expect(splatHeightBlend([0.3, 0.7, 0, 0], [1, 0, 0, 0], 0)).toEqual([0.3, 0.7, 0, 0]);
    expect(splatHeightBlend([1, 0, 0, 0], [0, 1, 1, 1], 0.2)).toEqual([1, 0, 0, 0]);
  });

  it('keeps the two heaviest layers on the low tier (ties: the lower index)', () => {
    expect(splatCap([0.1, 0.4, 0.3, 0.2], 2)).toEqual([0, 0.4 / 0.7, 0.3 / 0.7, 0]);
    expect(splatCap([0.25, 0.25, 0.25, 0.25], 2)).toEqual([0.5, 0.5, 0, 0]);
    expect(splatCap([0, 0, 1, 0], 2)).toEqual([0, 0, 1, 0]);
    expect(splatCap([0.1, 0.4, 0.3, 0.2], 4)).toEqual([0.1, 0.4, 0.3, 0.2]);
  });
});

describe('the GLSL', () => {
  it('declares no sampler (the terrain fragment has no unit to spare)', () => {
    expect(MATERIAL_SPLAT_GLSL).not.toMatch(/uniform\s+\w*sampler/);
    expect(TERRAIN_COLOR_FRAGMENT).toContain(MATERIAL_SPLAT_GLSL);
  });

  it('mirrors the CPU function step by step', () => {
    const glsl = MATERIAL_SPLAT_GLSL;
    // The cliff edge and its hard fallback.
    expect(glsl).toContain('float edge = floor(cliffThreshold) + 1.0;');
    expect(glsl).toContain('(floor(slopeDeg) > cliffThreshold ? 1.0 : 0.0)');
    expect(glsl).toContain('(snowElevation > snowLine ? 1.0 : 0.0)');
    expect(glsl).toContain(
      'maxDeg >= 90.0 ? 1.0 : 1.0 - smoothstep(maxDeg - 5.0, maxDeg + 5.0, slopeDeg)',
    );
    expect(glsl).toContain('float signal = 1.0 - (1.0 - concave) * (1.0 - wet) * (1.0 - dep);');
    // Weights in the precedence order.
    expect(glsl).toContain(
      'return vec4((1.0 - k.x) * (1.0 - k.y) * (1.0 - k.z), k.x,\n              (1.0 - k.x) * k.y, (1.0 - k.x) * (1.0 - k.y) * k.z);',
    );
    // Height blending with the same range.
    expect(glsl).toContain('vec4 v = w + 0.5 * h;');
    expect(glsl).toContain('w[i] > 0.0 ? max(v[i] - (top - width), 0.0) : 0.0');
    // The rule indices the shader reads match the field order.
    const index = (field: keyof MaterialRules): number => MATERIAL_RULE_FIELDS.indexOf(field);
    expect(glsl).toContain(`float hw = splatRule(${index('cliffBlendDeg')});`);
    expect(glsl).toContain(`float hw = splatRule(${index('snowBlend')});`);
    expect(glsl).toContain(`splatSlopeFade(slopeDeg, splatRule(${index('snowMaxSlopeDeg')}))`);
    expect(glsl).toContain(`splatSlopeFade(slopeDeg, splatRule(${index('sedimentMaxSlopeDeg')}))`);
    expect(glsl).toContain(`splatHeightBlend(w, heights, splatRule(${index('heightBlend')}))`);
    expect(glsl).toContain(`float strength = splatRule(${index('normalStrength')});`);
    expect(glsl).toContain(`1.0 - splatRule(${index('wetDarkening')}) * wetness`);
    expect(TERRAIN_COLOR_FRAGMENT).toContain(`uint(splatRule(${index('sedimentSlot')}))`);
  });

  it('leaves the Classic texture path in place when the flag is off', () => {
    expect(TERRAIN_COLOR_FRAGMENT).toContain(
      '#if MATERIAL_SPLAT\n  if (splatOn) material = splat.material;\n  if (!splatOn && uTextureParams.w > 0.5) {\n#else\n  if (uTextureParams.w > 0.5) {\n#endif',
    );
  });

  it('compiles nothing of the feature with the flag off or in Classic', () => {
    for (const defines of [
      { ...featureDefines(resolveFeatures(true, { materialSplat: false })), CLASSIC: 0, MESH: 1 },
      { ...featureDefines(resolveFeatures(true, { materialSplat: false })), CLASSIC: 0, MESH: 0 },
      { ...featureDefines(resolveFeatures(false)), CLASSIC: 1, MESH: 0 },
      { ...featureDefines(resolveFeatures(false)), CLASSIC: 1, MESH: 1 },
    ]) {
      const live = preprocess(TERRAIN_COLOR_FRAGMENT, defines);
      expect(live).not.toMatch(/splat/i);
      expect(live).toContain('  if (uTextureParams.w > 0.5) {');
    }
    const on = preprocess(TERRAIN_COLOR_FRAGMENT, {
      ...featureDefines(resolveFeatures(true)),
      CLASSIC: 0,
      MESH: 1,
    });
    expect(on).toContain('uniform vec4 uSplatRules[4];');
    expect(on).not.toContain('  if (uTextureParams.w > 0.5) {');
  });
});
