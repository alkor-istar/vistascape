/**
 * The translucent-texel blend (textures.md Open 1, R16).
 *
 * The renderer's textured span writer blends a texel with
 * `A < 255` into the polygon's untextured vertex colour when the span's vertex
 * flag is non-zero:
 *
 * ```
 * pixel = (lit(texel)·A + under·(255−A)) / 255      # A = 0 -> under
 * ```
 *
 * The shaders cannot be run here, so the checks are structural (in the style of
 * `render-road-slot.test.ts`) plus a small evaluator of the published formula
 * to pin the arithmetic the GLSL mirrors: A = 255 returns the texel untouched
 * (so every opaque pixel stays bit-exact), A = 0 is exactly the untextured
 * colour, and the intermediate values follow the integer expression.
 */
import { describe, expect, it } from 'vitest';

import { HOUSE_FRAGMENT } from '@/render/shaders/houses';
import { TERRAIN_COLOR_FRAGMENT } from '@/render/shaders/terrain';
import { TEXEL_BLEND_GLSL } from '@/render/shaders/texelBlend';

/**
 * The snippet's arithmetic in JS: `texel`/`untextured` share a scale (0..1 for
 * the terrain, 0..255 for the houses), `alpha` is the texel's A/255.
 */
function blend(
  texel: readonly [number, number, number],
  alpha: number,
  untextured: readonly [number, number, number],
  flag: boolean,
): number[] {
  const a = Math.floor(alpha * 255 + 0.5);
  const out = texel.slice();
  if (!flag || a >= 255) return out;
  for (let c = 0; c < 3; c += 1) {
    out[c] = (texel[c]! * a + untextured[c]! * (255 - a)) / 255;
  }
  return out;
}

describe('the translucent-texel snippet', () => {
  it('recovers the alpha byte and leaves an opaque texel untouched', () => {
    expect(TEXEL_BLEND_GLSL).toContain('float a = floor(alpha * 255.0 + 0.5);');
    // The guard is `< 255`, not `<= 255` with a divide: A = 255 is the texel.
    expect(TEXEL_BLEND_GLSL).toContain('(blend && a < 255.0)');
    expect(TEXEL_BLEND_GLSL).toContain(': texel;');
    const texel = [255, 255, 255] as const;
    expect(blend(texel, 255 / 255, [0, 0, 0], true)).toEqual([255, 255, 255]);
    expect(blend(texel, 254 / 255, [0, 0, 0], true)).not.toEqual([255, 255, 255]);
  });

  it('shows exactly the untextured colour at A = 0', () => {
    expect(blend([10, 20, 30], 0, [100, 110, 120], true)).toEqual([100, 110, 120]);
  });

  it('follows (texel·A + under·(255−A))/255 in between', () => {
    const [r, g, b] = blend([200, 100, 50], 128 / 255, [40, 60, 80], true);
    expect(r).toBeCloseTo((200 * 128 + 40 * 127) / 255, 10);
    expect(g).toBeCloseTo((100 * 128 + 60 * 127) / 255, 10);
    expect(b).toBeCloseTo((50 * 128 + 80 * 127) / 255, 10);
  });

  it('keeps the texel when the vertex flag is zero (A is coverage there)', () => {
    expect(blend([10, 20, 30], 0, [100, 110, 120], false)).toEqual([10, 20, 30]);
  });

  it('is embedded once in each shader, with the class sampler returning vec4', () => {
    expect(TERRAIN_COLOR_FRAGMENT.split(TEXEL_BLEND_GLSL).length).toBe(2);
    expect(HOUSE_FRAGMENT.split(TEXEL_BLEND_GLSL).length).toBe(2);
    // The alpha has to come back from the sample, which the terrain path
    // otherwise discarded (`.rgb`).
    expect(TERRAIN_COLOR_FRAGMENT).toContain(
      'vec4 sampleTextureClass(int index, vec3 uv, float lod) {',
    );
    expect(TERRAIN_COLOR_FRAGMENT).not.toContain('return textureLod(uTex0, uv, lod).rgb;');
  });
});

describe('the terrain blend (R16)', () => {
  it('mixes the texel into the untextured material before the evaluator', () => {
    const main = TERRAIN_COLOR_FRAGMENT.slice(TERRAIN_COLOR_FRAGMENT.indexOf('void main()'));
    // Terrain leaves carry the span vertex flag 0xff unconditionally
    // unconditionally, so the blend is not gated: the flag argument is `true`.
    const blendAt = main.indexOf(
      'material = blendTranslucentTexel(texel.rgb, texel.a, material, true);',
    );
    const lightsAt = main.indexOf('vec3 m = material * 255.0;');
    expect(blendAt).toBeGreaterThan(-1);
    expect(lightsAt).toBeGreaterThan(blendAt);
  });
});

describe('the house blend (R16)', () => {
  it('blends into the jittered slot colour, gated on the raw slot', () => {
    expect(HOUSE_FRAGMENT).toContain('vec3 untextured = clamp(base - vJitter, 0.0, 255.0);');
    expect(HOUSE_FRAGMENT).toContain('bool blend = any(greaterThan(base, vec3(0.0)));');
    const call = HOUSE_FRAGMENT.indexOf(
      'm = blendTranslucentTexel(texel.rgb * 255.0, texel.a, untextured, blend);',
    );
    const lightsAt = HOUSE_FRAGMENT.indexOf('vec3 ambient = LIT_FLOOR(m * uAmbient.rgb / 256.0);');
    expect(call).toBeGreaterThan(-1);
    expect(lightsAt).toBeGreaterThan(call);
  });
});
