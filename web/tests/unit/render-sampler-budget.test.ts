// @vitest-environment node
/**
 * The texture-unit budget: WebGL2 only guarantees 16 fragment texture units
 * (`MAX_TEXTURE_IMAGE_UNITS`) and 16 vertex ones, so no compiled program may
 * declare more active samplers than that, whatever Enhanced flags are on.
 *
 * Data-driven, so new shaders and new flags are covered without editing this
 * file:
 *  - every `*_FRAGMENT` / `*_VERTEX` export of `src/render/shaders/*.ts` is a
 *    stage source (the `*_GLSL` snippets are already inlined into them);
 *  - every identifier a conditional around a sampler tests — the Enhanced
 *    feature defines (`featureDefines`) and the pass defines (`CLASSIC`,
 *    `MESH`, …) alike — is enumerated over 0 and 1 (`worstSamplerBudget`). The
 *    reduction to "identifiers that guard a sampler" is exact: other
 *    conditionals cannot change which samplers are declared.
 *
 * Enumerating every combination over-approximates (some combinations never
 * occur at runtime, e.g. `CLASSIC` with Enhanced flags on), so a pass here is
 * a guarantee. A new feature that needs a texture shares a unit instead of
 * adding one (see the plan: one `uTerrainAux` array, one sky-LUT atlas).
 */
import { describe, expect, it } from 'vitest';

import { featureDefines, resolveFeatures } from '@/render/features';

import {
  activeSamplers,
  evaluate,
  relevantIdentifiers,
  skeleton,
  worstSamplerBudget,
} from './helpers/glslSamplers';

/** WebGL2's guaranteed minimum for both `MAX_TEXTURE_IMAGE_UNITS` and the vertex limit. */
const MIN_TEXTURE_UNITS = 16;

const modules = import.meta.glob<Record<string, unknown>>('/src/render/shaders/*.ts', {
  eager: true,
});

function stageSources(suffix: '_FRAGMENT' | '_VERTEX'): [string, string][] {
  const sources: [string, string][] = [];
  for (const [path, module] of Object.entries(modules)) {
    for (const [name, value] of Object.entries(module)) {
      if (name.endsWith(suffix) && typeof value === 'string') {
        sources.push([`${path.replace(/^.*\//, '')}:${name}`, value]);
      }
    }
  }
  return sources.sort(([a], [b]) => a.localeCompare(b));
}

const FRAGMENTS = stageSources('_FRAGMENT');
const VERTICES = stageSources('_VERTEX');

describe('sampler budget', () => {
  it('finds the shader stages', () => {
    expect(FRAGMENTS.map(([name]) => name)).toEqual(
      expect.arrayContaining(['terrain.ts:TERRAIN_COLOR_FRAGMENT', 'trees.ts:TREE_FRAGMENT']),
    );
    expect(VERTICES.map(([name]) => name)).toContain('terrain.ts:TERRAIN_VERTEX');
  });

  it.each(FRAGMENTS)('%s binds at most 16 units for every flag combination', (_name, source) => {
    const worst = worstSamplerBudget(source);
    expect(
      worst.units,
      `worst case ${JSON.stringify(worst.defines)}: ${worst.samplers.join(', ')}`,
    ).toBeLessThanOrEqual(MIN_TEXTURE_UNITS);
  });

  it.each(VERTICES)('%s binds at most 16 units for every flag combination', (_name, source) => {
    const worst = worstSamplerBudget(source);
    expect(
      worst.units,
      `worst case ${JSON.stringify(worst.defines)}: ${worst.samplers.join(', ')}`,
    ).toBeLessThanOrEqual(MIN_TEXTURE_UNITS);
  });

  it('enumerates the Enhanced flags that guard terrain samplers', () => {
    const terrain = FRAGMENTS.find(([name]) => name.endsWith(':TERRAIN_COLOR_FRAGMENT'))![1];
    const relevant = worstSamplerBudget(terrain).relevant;
    const flagNames = Object.keys(featureDefines(resolveFeatures(true)));
    // The shadow map and the water reflection are flag-gated samplers.
    expect(relevant).toEqual(expect.arrayContaining(['SHADOW_MAPS', 'WATER_REFLECTION']));
    for (const name of relevant) {
      // Every enumerated name is a feature flag or an upper-case pass define.
      expect(flagNames.includes(name) || /^[A-Z][A-Z0-9_]*$/.test(name)).toBe(true);
    }
  });
});

describe('sampler budget preprocessor model', () => {
  const source = `
uniform sampler2D uAlways;
#if FEATURE_A
uniform sampler2D uA;
#elif FEATURE_B && !CLASSIC
uniform sampler2DArray uB[3];
#else
uniform sampler2D uAlways; // a redeclaration counts once
#endif
#if UNRELATED
vec3 colour() { return vec3(1.0); }
#endif
/* uniform sampler2D uCommented; */
`;

  it('evaluates the conditional grammar the shaders use', () => {
    const defines = new Map([
      ['A', 1],
      ['B', 0],
    ]);
    expect(evaluate('A && !B', defines)).toBe(true);
    expect(evaluate('(A || B) && B', defines)).toBe(false);
    expect(evaluate('defined(A) && !defined(C)', defines)).toBe(true);
    expect(() => evaluate('A > 1', defines)).toThrow(/unsupported #if expression/);
    expect(() => evaluate('A + 1', defines)).toThrow(/unsupported #if expression/);
    expect(() => evaluate('C', defines)).toThrow(/C is not defined/);
  });

  it('keeps only the live branch', () => {
    const lines = skeleton(source);
    const at = (a: number, b: number, classic: number) =>
      Object.fromEntries(
        activeSamplers(
          lines,
          new Map([
            ['FEATURE_A', a],
            ['FEATURE_B', b],
            ['CLASSIC', classic],
            ['UNRELATED', 0],
          ]),
        ),
      );
    expect(at(1, 1, 0)).toEqual({ uAlways: 1, uA: 1 });
    expect(at(0, 1, 0)).toEqual({ uAlways: 1, uB: 3 });
    expect(at(0, 1, 1)).toEqual({ uAlways: 1 });
  });

  it('enumerates only identifiers that guard samplers and finds the worst case', () => {
    expect(relevantIdentifiers(skeleton(source))).toEqual(['CLASSIC', 'FEATURE_A', 'FEATURE_B']);
    const worst = worstSamplerBudget(source);
    expect(worst.units).toBe(4);
    expect(worst.samplers).toEqual(['uAlways', 'uB']);
    expect(worst.defines).toMatchObject({ FEATURE_A: 0, FEATURE_B: 1, CLASSIC: 0 });
  });

  it('follows a #define made inside a conditional', () => {
    const nested = `
#if FEATURE_A
#define USE_EXTRA 1
#else
#define USE_EXTRA 0
#endif
#if USE_EXTRA
uniform sampler2D uExtra;
#endif
`;
    const lines = skeleton(nested);
    expect(relevantIdentifiers(lines)).toEqual(['FEATURE_A']);
    expect(worstSamplerBudget(nested).units).toBe(1);
  });

  it('refuses #ifdef (flags are tested with #if NAME)', () => {
    expect(() => skeleton('#ifdef MESH\n#endif')).toThrow(/#if NAME/);
  });
});
