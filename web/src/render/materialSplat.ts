/**
 * Enhanced material splatting (`materialSplat`, define `MATERIAL_SPLAT`).
 *
 * Classic picks one colour slot per terrain fragment: a cliff slot above the
 * cliff angle, else the zone slot (a snow band above the snow line, an
 * under-tree band below the tree line, a bare band between). Under
 * `MATERIAL_SPLAT` the terrain shader blends up to four candidate layers
 * instead:
 *
 * | layer | slot | coverage |
 * | --- | --- | --- |
 * | 0 zone | the Classic non-snow zone band (the coarse mesh: the cell's own slot) | what the others leave |
 * | 1 cliff | the Classic cliff (or strata) slot | `c`: slope against the cliff angle |
 * | 2 snow | the Classic snow band | `s`: altitude against the snow line, faded on steep slopes |
 * | 3 sediment | `material_rules` sediment slot (bare band 1 by default) | `d`: concavity, wetness and deposition, faded on slopes |
 *
 * The layers stack in Classic's precedence (cliff over snow over the zone),
 * so the weights are `cliff = c`, `snow = (1−c)·s`, `sediment = (1−c)(1−s)·d`
 * and `zone = (1−c)(1−s)(1−d)`: they always sum to 1, and where every
 * coverage is 0 or 1 (outside the transition bands, with no sediment signal)
 * the single layer left is exactly the slot Classic picks.
 *
 * The weights are then sharpened by **height blending** with each layer's
 * relief height (the texture's relief layer A, 0.5 when untextured): a layer
 * whose stones stand higher wins the boundary first. A layer with weight 0
 * never comes back, so the Classic equality survives the blend.
 *
 * This module is the CPU mirror of the GLSL in `shaders/materialSplat.ts`
 * (`splatCoverage`, `splatWeights`, `splatCap`, `splatHeightBlend`): the
 * unit tests pin its properties and the end-to-end test evaluates both on a
 * real GPU and compares them.
 */
import { SCENE_DEFAULTS } from '@/scene/schema.gen';

import type { QualityTier } from './gpu/device';

/** The `material_rules` fields, in order (docs/parameters.md). */
export interface MaterialRules {
  /** Half-width of the cliff transition, degrees (0 = Classic's hard edge). */
  cliffBlendDeg: number;
  /** Half-width of the snow-line transition, elevation units (0 = hard). */
  snowBlend: number;
  /** Snow fades out over ±5° around this slope; 90 keeps snow at any slope (Classic). */
  snowMaxSlopeDeg: number;
  /** Strength of the sediment layer, 0..1 (0 = no sediment). */
  sedimentAmount: number;
  /** Mean curvature (1/m, concave) at which concavity counts fully. */
  sedimentConcavity: number;
  /** Wetness index where wetness starts to count… */
  wetnessLow: number;
  /** …and where it counts fully. */
  wetnessHigh: number;
  /** Deposition depth (m) that counts fully. */
  depositionFull: number;
  /** Sediment fades out over ±5° around this slope. */
  sedimentMaxSlopeDeg: number;
  /** Albedo darkening at full wetness, 0..1. */
  wetDarkening: number;
  /** Height-blend transition width, 0..1 (0 = plain linear weights). */
  heightBlend: number;
  /** Relief normal strength (0 = flat). */
  normalStrength: number;
  /** The colour slot the sediment layer paints. */
  sedimentSlot: number;
}

/** Fields of `material_rules`, in the setting's array order. */
export const MATERIAL_RULE_FIELDS: readonly (keyof MaterialRules)[] = [
  'cliffBlendDeg',
  'snowBlend',
  'snowMaxSlopeDeg',
  'sedimentAmount',
  'sedimentConcavity',
  'wetnessLow',
  'wetnessHigh',
  'depositionFull',
  'sedimentMaxSlopeDeg',
  'wetDarkening',
  'heightBlend',
  'normalStrength',
  'sedimentSlot',
];

/** Upper bounds of each field (lower bounds are 0). */
const RULE_MAX: Record<keyof MaterialRules, number> = {
  cliffBlendDeg: 45,
  snowBlend: 10000,
  snowMaxSlopeDeg: 90,
  sedimentAmount: 1,
  sedimentConcavity: 1,
  wetnessLow: 30,
  wetnessHigh: 30,
  depositionFull: 100,
  sedimentMaxSlopeDeg: 90,
  wetDarkening: 1,
  heightBlend: 1,
  normalStrength: 4,
  sedimentSlot: 255,
};

/** The scene's `material_rules`, validated and clamped; bad entries take the defaults. */
export function materialRulesOf(value: unknown): MaterialRules {
  const defaults = SCENE_DEFAULTS.material_rules as readonly number[];
  const raw = Array.isArray(value) ? value : defaults;
  const rules = {} as MaterialRules;
  MATERIAL_RULE_FIELDS.forEach((field, index) => {
    const entry = Number(raw[index]);
    const fallback = defaults[index]!;
    const v = Number.isFinite(entry) ? entry : fallback;
    rules[field] = Math.min(RULE_MAX[field], Math.max(0, v));
  });
  rules.sedimentSlot = Math.round(rules.sedimentSlot);
  // A positive minimum span keeps the wetness ramp defined.
  if (rules.wetnessHigh <= rules.wetnessLow) rules.wetnessHigh = rules.wetnessLow + 0.01;
  rules.sedimentConcavity = Math.max(rules.sedimentConcavity, 1e-6);
  rules.depositionFull = Math.max(rules.depositionFull, 1e-6);
  return rules;
}

/** Layers a tier blends: the low tier keeps the two heaviest. */
export function splatLayerCap(tier: QualityTier): 2 | 4 {
  return tier === 'low' ? 2 : 4;
}

/**
 * The `uSplatRules[4]` uniform (16 floats, the rule fields in order, zero
 * padded) and `uSplatParams` = (layer cap, analysis ready, low-tier flat
 * top-down only, unused).
 */
export function splatUniforms(
  rules: MaterialRules,
  tier: QualityTier,
  auxReady: boolean,
): { rules: Float32Array; params: [number, number, number, number] } {
  const packed = new Float32Array(16);
  MATERIAL_RULE_FIELDS.forEach((field, index) => {
    packed[index] = rules[field];
  });
  return {
    rules: packed,
    params: [splatLayerCap(tier), auxReady ? 1 : 0, tier === 'low' ? 1 : 0, 0],
  };
}

// --- the weight function (mirrors shaders/materialSplat.ts) -----------------

/** GLSL `smoothstep`. */
export function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/** The per-fragment inputs of the coverages. */
export interface SplatInputs {
  /** Surface slope, degrees (continuous). */
  slopeDeg: number;
  /** Cliff angle threshold (`uCliff.x`) and whether cliffs are on. */
  cliffThreshold: number;
  cliffOn: boolean;
  /** The snow test's elevation (`h − valley`) and the snow line. */
  snowElevation: number;
  snowLine: number;
  /** Whether the snow layer takes part (the coarse mesh leaves snow to its cell slot). */
  snowOn: boolean;
  /** Analysis values, or null when the layers are not ready. */
  aux: { curvature: number; wetness: number; deposition: number } | null;
}

/** Fade from 1 to 0 over ±5° around `maxDeg`; `maxDeg` ≥ 90 never fades. */
function slopeFade(slopeDeg: number, maxDeg: number): number {
  return maxDeg >= 90 ? 1 : 1 - smoothstep(maxDeg - 5, maxDeg + 5, slopeDeg);
}

/** The coverages `[c, s, d]` (module comment). */
export function splatCoverage(input: SplatInputs, rules: MaterialRules): [number, number, number] {
  let c = 0;
  if (input.cliffOn) {
    // Classic: floor(slope) > threshold ⇔ slope ≥ floor(threshold) + 1.
    const edge = Math.floor(input.cliffThreshold) + 1;
    const hw = rules.cliffBlendDeg;
    c =
      hw > 0
        ? smoothstep(edge - hw, edge + hw, input.slopeDeg)
        : Math.floor(input.slopeDeg) > input.cliffThreshold
          ? 1
          : 0;
  }
  let s = 0;
  if (input.snowOn) {
    const hw = rules.snowBlend;
    s =
      hw > 0
        ? smoothstep(input.snowLine - hw, input.snowLine + hw, input.snowElevation)
        : input.snowElevation > input.snowLine
          ? 1
          : 0;
    s *= slopeFade(input.slopeDeg, rules.snowMaxSlopeDeg);
  }
  let d = 0;
  if (input.aux && rules.sedimentAmount > 0) {
    const concave = Math.min(1, Math.max(0, -input.aux.curvature / rules.sedimentConcavity));
    const wet = Math.min(
      1,
      Math.max(0, (input.aux.wetness - rules.wetnessLow) / (rules.wetnessHigh - rules.wetnessLow)),
    );
    const dep = Math.min(1, Math.max(0, input.aux.deposition / rules.depositionFull));
    const signal = 1 - (1 - concave) * (1 - wet) * (1 - dep);
    d = rules.sedimentAmount * signal * slopeFade(input.slopeDeg, rules.sedimentMaxSlopeDeg);
  }
  return [c, s, d];
}

/** Layer weights `[zone, cliff, snow, sediment]` from the coverages; they sum to 1. */
export function splatWeights([c, s, d]: readonly [number, number, number]): [
  number,
  number,
  number,
  number,
] {
  return [(1 - c) * (1 - s) * (1 - d), c, (1 - c) * s, (1 - c) * (1 - s) * d];
}

/**
 * Keep the `cap` heaviest layers (ties: the lower index) and renormalise. A
 * cap of 4 returns the weights unchanged.
 */
export function splatCap(weights: readonly number[], cap: number): number[] {
  if (cap >= 4) return weights.slice();
  // The two heaviest: the first maximum, then the first maximum of the rest.
  const first = dominantLayer(weights);
  let second = first === 0 ? 1 : 0;
  for (let i = 0; i < 4; i += 1) {
    if (i !== first && weights[i]! > weights[second]!) second = i;
  }
  const out = weights.map((w, i) => (i === first || i === second ? w : 0));
  const sum = out.reduce((x, y) => x + y, 0);
  return sum > 0 ? out.map((w) => w / sum) : weights.slice();
}

/** How far a relief height (0..1) lifts a layer in the height blend. */
export const HEIGHT_BLEND_RANGE = 0.5;

/**
 * Height blending: `v = w + 0.5·H`; layers within `heightBlend` of the
 * highest `v` share the result in proportion to the excess, the rest drop
 * out. A layer with weight 0 stays 0. `heightBlend` 0 returns the weights.
 */
export function splatHeightBlend(
  weights: readonly number[],
  heights: readonly number[],
  heightBlend: number,
): number[] {
  if (heightBlend <= 0) return weights.slice();
  let top = -Infinity;
  for (let i = 0; i < 4; i += 1) {
    if (weights[i]! > 0) top = Math.max(top, weights[i]! + HEIGHT_BLEND_RANGE * heights[i]!);
  }
  const floor = top - heightBlend;
  const out = weights.map((w, i) =>
    w > 0 ? Math.max(w + HEIGHT_BLEND_RANGE * heights[i]! - floor, 0) : 0,
  );
  const sum = out.reduce((a, b) => a + b, 0);
  return sum > 0 ? out.map((w) => w / sum) : weights.slice();
}

/** The whole chain: coverage → weights → cap → height blend. */
export function splatLayerWeights(
  input: SplatInputs,
  rules: MaterialRules,
  heights: readonly number[],
  cap: number,
): number[] {
  return splatHeightBlend(
    splatCap(splatWeights(splatCoverage(input, rules)), cap),
    heights,
    rules.heightBlend,
  );
}

/** The heaviest layer (ties: the lower index): the fragment's slot for specular and flare. */
export function dominantLayer(weights: readonly number[]): number {
  let best = 0;
  for (let i = 1; i < 4; i += 1) if (weights[i]! > weights[best]!) best = i;
  return best;
}

/** Decode the analysis bytes the sediment reads (`render/terrainAux.ts`). */
export function splatAuxDecode(
  curvatureByte: number,
  wetnessByte: number,
  depositionByte: number,
): { curvature: number; wetness: number; deposition: number } {
  const y = (curvatureByte - 128) / 127;
  return {
    curvature: (0.01 * y) / (1 - Math.min(Math.abs(y), 0.999999)),
    wetness: wetnessByte / 8 - 2,
    deposition: depositionByte / 32,
  };
}
