/**
 * The Enhanced Blinn-Phong specular (the `BLINN_PHONG` define).
 *
 * Classic evaluates a per-material Phong highlight, `pow(clamp(R·V), sharp)`
 * with `R = reflect(-sun, n)`; Enhanced replaces it with the half-vector form,
 * `pow(clamp(normalise(sun + view) · n), sharp)`, in the terrain, tree and
 * house shaders. The flag stays off until the lead flips
 * `DEFAULT_ENHANCED_FEATURES`, so the Classic arm must be exactly the term it
 * was before — these checks are structural, in the style of
 * `render-shader-defines.test.ts` (the shaders cannot be run here).
 *
 * Terrain's adaptive mesh (MESH) shades each leaf triangle flat, and Classic
 * packs R·V per triangle so a 25 m facet gets one highlight. The Enhanced arm
 * must not fall back to a per-fragment view there: the vertex stage carries a
 * flat `vLeafView` for exactly that reason.
 */
import { describe, expect, it } from 'vitest';

import { HOUSE_FRAGMENT } from '@/render/shaders/houses';
import { TERRAIN_COLOR_FRAGMENT, TERRAIN_VERTEX } from '@/render/shaders/terrain';
import { TREE_FRAGMENT } from '@/render/shaders/trees';

/** The source from the `#if BLINN_PHONG` at/after `from` through its matching `#endif`. */
function blinnArm(source: string, from = 0): string {
  const start = source.indexOf('#if BLINN_PHONG', from);
  expect(start).toBeGreaterThan(-1);
  const lines = source.slice(start).split('\n');
  let depth = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!.trim();
    if (/^#\s*if\b/.test(line)) depth += 1;
    else if (/^#\s*endif\b/.test(line)) {
      depth -= 1;
      if (depth === 0) return lines.slice(0, index + 1).join('\n');
    }
  }
  throw new Error('unterminated #if BLINN_PHONG');
}

/**
 * The terrain fragment's specular block. The fragment also declares the flat
 * `vLeafView` input under `#if BLINN_PHONG` earlier, so the specular arm is
 * found from `float spec = 0.0;` onward.
 */
function terrainArm(): string {
  const spec = TERRAIN_COLOR_FRAGMENT.indexOf('float spec = 0.0;');
  expect(spec).toBeGreaterThan(-1);
  return blinnArm(TERRAIN_COLOR_FRAGMENT, spec);
}

/** The Classic reflect term's exact text (unchanged from before the feature). */
const CLASSIC_TERRAIN = [
  'vec3 view = normalize(uCameraPos.xyz - vWorld);',
  '    vec3 reflected = reflect(-sun, normal);',
  '    float specDot = clamp(dot(reflected, view), 0.001, 1.0);',
].join('\n');

const CLASSIC_HOUSE = [
  'float flare = floor(',
  '      256.0 * pow(clamp(dot(reflect(-sun, normalize(vSpecNormal)), normalize(vViewDir)), 0.0, 1.0),',
  '                  attributes.g));',
].join('\n');

describe('the BLINN_PHONG arm', () => {
  it('exists in all three specular shaders', () => {
    for (const source of [TERRAIN_COLOR_FRAGMENT, TREE_FRAGMENT, HOUSE_FRAGMENT]) {
      expect(source).toContain('#if BLINN_PHONG');
      expect(source).toContain('#endif');
    }
  });

  it('is never tested with #ifdef / #ifndef', () => {
    for (const source of [TERRAIN_COLOR_FRAGMENT, TREE_FRAGMENT, HOUSE_FRAGMENT]) {
      const lines = source.split('\n').map((line) => line.trim());
      expect(lines.some((line) => /^#\s*(ifdef|ifndef)\b.*BLINN_PHONG/.test(line))).toBe(false);
    }
  });

  it('uses the half-vector in the terrain, with the Classic floor in the degenerate case', () => {
    const arm = terrainArm();
    expect(arm).toContain('vec3 halfSum = sun + vLeafView;');
    expect(arm).toContain('vec3 halfSum = sun + view;');
    expect(arm).toContain('float halfLen2 = dot(halfSum, halfSum);');
    expect(arm).toContain('halfLen2 > 1e-8 ? halfSum * inversesqrt(halfLen2) : facet');
    expect(arm).toContain(
      'specDot = halfLen2 > 1e-8 ? clamp(dot(facet, halfDir), 0.001, 1.0) : 0.001;',
    );
    // The sharpness byte is the exponent, as Classic uses it (the shared
    // line after the arm).
    expect(TERRAIN_COLOR_FRAGMENT).toContain('spec = floor(256.0 * pow(specDot, attributes.g));');
  });

  it('uses the half-vector in the house pass', () => {
    const arm = blinnArm(HOUSE_FRAGMENT);
    expect(arm).toContain('vec3 halfSum = sun + normalize(vViewDir);');
    expect(arm).toContain('float halfLen2 = dot(halfSum, halfSum);');
    expect(arm).toContain(
      'halfLen2 > 1e-8 ? halfSum * inversesqrt(halfLen2) : normalize(vSpecNormal)',
    );
    expect(arm).toContain('float flare = floor(256.0 * pow(specDot, attributes.g));');
    expect(arm).toContain('spec = floor(attributes.r * flare);');
  });

  it('uses the half-vector in the tree pass', () => {
    const arm = blinnArm(TREE_FRAGMENT);
    expect(arm).toContain('vec3 halfSum = sun + normalize(uCameraPos.xyz - vWorld);');
    expect(arm).toContain('float halfLen2 = dot(halfSum, halfSum);');
    expect(arm).toContain('float spec = floor(256.0 * pow(specDot, attributes.g));');
    // The tree colour slot's own attributes, not the terrain's slot.
    expect(arm).toContain('texelFetch(uAttributes, ivec2(int(vSlot + 0.5), 0), 0)');
    expect(arm).toContain('v += floor(uLight.rgb * attributes.r * spec * lit / 65536.0);');
  });

  it('keeps the water glint on the Classic term', () => {
    // The half-vector arm skips the water slots; their glint below is
    // untouched, so water renders exactly as in Classic.
    expect(terrainArm()).toContain('if (slot < 0x33u || slot > 0x37u) {');
    expect(TERRAIN_COLOR_FRAGMENT).toContain(
      'float glint = floor(pow(facing, attributes.g / 20.0) * 128.0);',
    );
  });
});

describe('the Classic arm', () => {
  it('keeps the terrain reflect term byte-for-byte, outside the BLINN_PHONG block', () => {
    expect(TERRAIN_COLOR_FRAGMENT).toContain(CLASSIC_TERRAIN);
    expect(terrainArm()).not.toContain('reflect(-sun');
  });

  it('keeps the house reflect term byte-for-byte, in the #else arm', () => {
    const arm = blinnArm(HOUSE_FRAGMENT);
    expect(arm).toContain(CLASSIC_HOUSE);
    // The Classic expression is the half-vector block's #else arm.
    expect(arm.indexOf('#else')).toBeGreaterThan(-1);
    expect(arm.indexOf(CLASSIC_HOUSE)).toBeGreaterThan(arm.indexOf('#else'));
  });

  it('leaves the trees without a Classic reflect term', () => {
    // The tree evaluator has no specular in Classic; Enhanced only adds it.
    expect(TREE_FRAGMENT).not.toContain('reflect(-sun');
  });
});

describe('the MESH flat-triangle rule', () => {
  it('carries a flat per-triangle view instead of a per-fragment one', () => {
    expect(TERRAIN_VERTEX).toContain('#if BLINN_PHONG && MESH');
    expect(TERRAIN_VERTEX).toContain('flat out vec3 vLeafView;');
    expect(TERRAIN_VERTEX).toContain('vLeafView = normalize(uCameraPos.xyz - aPos);');
    expect(TERRAIN_COLOR_FRAGMENT).toContain('flat in vec3 vLeafView;');
  });

  it('shades the half-vector from the leaf facet normal on the adaptive mesh', () => {
    const arm = terrainArm();
    expect(arm).toContain('vec3 facet = normalize(vLeafNormal);');
    expect(arm).toContain('vec3 halfSum = sun + vLeafView;');
  });
});

/** One unit vector, normalised (the shader's vectors are unit by construction). */
function unit(x: number, y: number, z: number): [number, number, number] {
  const length = Math.hypot(x, y, z);
  return [x / length, y / length, z / length];
}

/**
 * The shader's half-vector dot, `clamp(normalise(sun + view) · n, 0, 1)`, with
 * the same degenerate guard: `|sun + view|²` at or below 1e-8 is the sun
 * exactly behind the view ray, where `normalise(0)` is undefined and the
 * highlight is zero.
 */
function blinnDot(
  n: [number, number, number],
  sun: [number, number, number],
  view: [number, number, number],
): number {
  const sum: [number, number, number] = [sun[0] + view[0], sun[1] + view[1], sun[2] + view[2]];
  const len2 = sum[0] ** 2 + sum[1] ** 2 + sum[2] ** 2;
  if (len2 <= 1e-8) return 0;
  const length = Math.sqrt(len2);
  const dot = (n[0] * sum[0] + n[1] * sum[1] + n[2] * sum[2]) / length;
  return Math.min(1, Math.max(0, dot));
}

/** Classic's `clamp(reflect(-sun, n) · view, 0, 1)`, for the comparison. */
function phongDot(
  n: [number, number, number],
  sun: [number, number, number],
  view: [number, number, number],
): number {
  const nSun = n[0] * sun[0] + n[1] * sun[1] + n[2] * sun[2];
  const r: [number, number, number] = [
    2 * nSun * n[0] - sun[0],
    2 * nSun * n[1] - sun[1],
    2 * nSun * n[2] - sun[2],
  ];
  const dot = r[0] * view[0] + r[1] * view[1] + r[2] * view[2];
  return Math.min(1, Math.max(0, dot));
}

describe('the half-vector form', () => {
  const normal = unit(0, 0, 1);
  const sun = unit(Math.SQRT1_2, 0, Math.SQRT1_2);
  const mirror = unit(-Math.SQRT1_2, 0, Math.SQRT1_2);

  it('peaks when the half vector is the normal', () => {
    expect(blinnDot(normal, sun, mirror)).toBeCloseTo(1, 12);
    // The reflection of the sun about the normal is the view itself.
    expect(phongDot(normal, sun, mirror)).toBeCloseTo(1, 12);
  });

  it('returns zero when the sun is exactly behind the view ray', () => {
    expect(blinnDot(normal, sun, [-sun[0], -sun[1], -sun[2]])).toBe(0);
  });

  it('is at least as broad as the Classic term at one exponent', () => {
    // Sweep the view about the mirror direction in the sun's plane: the
    // half-vector angle is half the view's, so N·H ≥ R·V for |δ| ≤ π.
    for (const degrees of [0, 5, 15, 30, 45, 60, 90, 120]) {
      const t = (degrees * Math.PI) / 180;
      const view = unit(
        mirror[0] * Math.cos(t) + mirror[2] * Math.sin(t),
        mirror[1],
        -mirror[0] * Math.sin(t) + mirror[2] * Math.cos(t),
      );
      expect(blinnDot(normal, sun, view)).toBeGreaterThanOrEqual(
        phongDot(normal, sun, view) - 1e-12,
      );
    }
  });

  it('stays finite over a full sweep', () => {
    for (let degrees = 0; degrees < 360; degrees += 15) {
      const t = (degrees * Math.PI) / 180;
      const view = unit(Math.sin(t), 0, Math.cos(t));
      const dot = blinnDot(normal, sun, view);
      expect(Number.isFinite(dot)).toBe(true);
      expect(dot).toBeGreaterThanOrEqual(0);
      expect(dot).toBeLessThanOrEqual(1);
    }
  });
});
