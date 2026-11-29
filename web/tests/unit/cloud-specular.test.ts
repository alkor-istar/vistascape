// @vitest-environment node
/**
 * The Enhanced-only cloud specular term (A5).
 *
 * The renderer's cloud glint is always zero (docs/architecture.md rule
 * 7.4: the leaked stack address overflows `ftol`), so Classic must keep the
 * Gouraud colour verbatim. The glint lives in `CLOUD_FRAGMENT`'s `#else`
 * branch behind the `CLASSIC` define; these tests pin that the classic branch
 * contains no new maths and that the Enhanced formula behaves (zero on the
 * back face, positive at the mirror direction, finite at grazing).
 *
 * The TypeScript `glint` below is a line-for-line mirror of `cloudSpecular`
 * and uses the same exported constants the shader template interpolates.
 */
import { describe, expect, it } from 'vitest';

import { defineHeader } from '@/render/gpu/program';
import {
  CLOUD_FRAGMENT,
  CLOUD_SPECULAR_EXPONENT,
  CLOUD_SPECULAR_INTENSITY,
  CLOUD_VERTEX,
} from '@/render/shaders/atmosphere';

type Vec3 = readonly [number, number, number];

const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];

/** `normalize` as the shader guards it: null for a zero-length vector. */
function normalize(v: Vec3): Vec3 | null {
  const length = Math.hypot(v[0], v[1], v[2]);
  return length > 1e-6 ? [v[0] / length, v[1] / length, v[2] / length] : null;
}

/** The Enhanced glint factor (the scalar the shader multiplies sun colour by). */
function glint(normal: Vec3, viewDir: Vec3, sunDir: Vec3): number {
  const half = normalize(add(sunDir, viewDir));
  const nDotH = half === null ? 0 : Math.max(dot(normal, half), 0);
  const facing = dot(normal, viewDir) >= 0 ? 1 : 0;
  return CLOUD_SPECULAR_INTENSITY * Math.pow(nDotH, CLOUD_SPECULAR_EXPONENT) * facing;
}

/** Every `#if !CLASSIC … #endif` region removed (the shaders do not nest them). */
function stripEnhanced(source: string): string {
  const kept: string[] = [];
  let depth = 0;
  for (const line of source.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '#if !CLASSIC') {
      depth += 1;
      continue;
    }
    if (depth > 0) {
      if (trimmed === '#endif') depth -= 1;
      continue;
    }
    kept.push(line);
  }
  expect(depth).toBe(0);
  return kept.join('\n');
}

/** The `#if CLASSIC` arm of the fragment's classic/enhanced split. */
function classicArm(source: string): string {
  const start = source.indexOf('#if CLASSIC');
  expect(start).toBeGreaterThanOrEqual(0);
  const elseAt = source.indexOf('#else', start);
  const end = source.indexOf('#endif', elseAt);
  expect(elseAt).toBeGreaterThan(start);
  expect(end).toBeGreaterThan(elseAt);
  return source.slice(source.indexOf('\n', start) + 1, elseAt);
}

/**
 * The source with the Enhanced regions removed exactly as `CLASSIC 1` does.
 */
function classicSource(source: string): string {
  const stripped = stripEnhanced(source);
  const start = stripped.indexOf('#if CLASSIC');
  if (start < 0) return stripped;
  const elseAt = stripped.indexOf('#else', start);
  const end = stripped.indexOf('#endif', elseAt);
  expect(elseAt).toBeGreaterThan(start);
  expect(end).toBeGreaterThan(elseAt);
  return (
    stripped.slice(0, start) +
    stripped.slice(stripped.indexOf('\n', start) + 1, elseAt) +
    stripped.slice(end + '#endif'.length)
  );
}

/** The source as `CLASSIC 0` compiles it: the enhanced arm, classic removed. */
function enhancedSource(source: string): string {
  const start = source.indexOf('#if CLASSIC');
  const elseAt = source.indexOf('#else', start);
  const end = source.indexOf('#endif', elseAt);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(elseAt).toBeGreaterThan(start);
  expect(end).toBeGreaterThan(elseAt);
  return (
    source.slice(0, start) +
    source.slice(elseAt + '#else'.length, end) +
    source.slice(end + '#endif'.length)
  );
}

describe('classic path has no specular', () => {
  it('defines CLASSIC as a number, so the classic arm is the one compiled', () => {
    expect(defineHeader({ CLASSIC: true })).toBe('#define CLASSIC 1\n');
    expect(defineHeader({ CLASSIC: false })).toBe('#define CLASSIC 0\n');
  });

  it('writes the Gouraud colour verbatim in the classic arm', () => {
    const classic = classicArm(CLOUD_FRAGMENT);
    expect(classic).toContain('fragColor = vec4(vColour, vAlpha);');
    // Nothing from the Enhanced term may reach the classic arm.
    expect(classic).not.toMatch(/specular|uCameraPos|uSunDir|uLight|pow\(/);
  });

  it('compiles the specular, uniforms and world varying out of the classic shader', () => {
    const classicFragment = classicSource(CLOUD_FRAGMENT);
    expect(classicFragment).not.toMatch(/specular|vWorld|uCameraPos|uSunDir|uLight/);
    // The rest of the classic fragment is untouched.
    expect(classicFragment).toContain('in vec3 vColour;');
    expect(classicFragment).toContain('in float vAlpha;');
    expect(classicFragment).toContain('if (vAlpha <= 0.0) discard;');
    expect(classicFragment).toContain('fragColor = vec4(vColour, vAlpha);');

    const classicVertex = classicSource(CLOUD_VERTEX);
    expect(classicVertex).not.toContain('vWorld');
    expect(classicVertex).toContain('gl_Position = uViewProj * vec4(aPosition, 1.0);');
  });

  it('keeps the Enhanced glint out of the classic compile', () => {
    const enhanced = enhancedSource(CLOUD_FRAGMENT);
    expect(enhanced).toContain('fragColor = vec4(vColour + cloudSpecular(vWorld), vAlpha);');
    expect(enhanced).toContain('pow(nDotH, CLOUD_SPECULAR_EXPONENT)');
    // Guarded normalisations: flat facet, camera on the fragment, half vector.
    expect(enhanced).toContain('nLength > 1e-12');
    expect(enhanced).toContain('cameraDistance > 1e-6');
    expect(enhanced).toContain('halfLength > 1e-6');
    expect(enhanced).toContain('step(0.0, dot(n, viewDir))');
  });

  it('uses the documented constants', () => {
    expect(CLOUD_SPECULAR_EXPONENT).toBe(32);
    expect(CLOUD_SPECULAR_INTENSITY).toBeCloseTo(0.6, 6);
    expect(CLOUD_FRAGMENT).toContain(
      `CLOUD_SPECULAR_EXPONENT = ${CLOUD_SPECULAR_EXPONENT.toFixed(1)}`,
    );
    expect(CLOUD_FRAGMENT).toContain(
      `CLOUD_SPECULAR_INTENSITY = ${CLOUD_SPECULAR_INTENSITY.toFixed(2)}`,
    );
  });
});

describe('Enhanced glint behaviour', () => {
  it('is zero on the back face', () => {
    const normal: Vec3 = [0, 0, 1];
    const below: Vec3 = [0, 0, -1]; // camera under the layer
    const sun: Vec3 = [0, 0, 1];
    expect(glint(normal, below, sun)).toBe(0);
  });

  it('is positive at the mirror direction, peaking at the intensity', () => {
    const normal: Vec3 = [0, 0, 1];
    expect(glint(normal, normal, normal)).toBeCloseTo(CLOUD_SPECULAR_INTENSITY, 6);
    // A tilted mirror pair: h = normalize(view + sun) = the normal.
    const sun = normalize([0.6, 0, 0.8])!;
    const view = normalize([-0.6, 0, 0.8])!;
    const mirror = normalize(add(sun, view))!;
    expect(glint(mirror, view, sun)).toBeCloseTo(CLOUD_SPECULAR_INTENSITY, 6);
  });

  it('is finite and bounded at grazing angles and the half-vector singularity', () => {
    const normal: Vec3 = [0, 0, 1];
    // View exactly perpendicular to the normal (n·v = 0).
    expect(glint(normal, [1, 0, 0], [0, 0, 1])).toBeGreaterThanOrEqual(0);
    expect(glint(normal, [1, 0, 0], [0, 0, 1])).toBeLessThanOrEqual(CLOUD_SPECULAR_INTENSITY);
    // view + sun = 0: the shader's zero half vector must not produce a NaN.
    expect(glint(normal, [0, 0, 1], [0, 0, -1])).toBe(0);
    expect(Number.isFinite(glint(normal, [0, 0, 1], [0, 0, -1]))).toBe(true);

    for (let deg = 0; deg <= 180; deg += 5) {
      const r = (deg * Math.PI) / 180;
      const view: Vec3 = [Math.sin(r), 0, Math.cos(r)];
      for (let sunDeg = 0; sunDeg <= 180; sunDeg += 15) {
        const s = (sunDeg * Math.PI) / 180;
        const sun: Vec3 = [Math.sin(s), 0, Math.cos(s)];
        const value = glint(normal, view, sun);
        expect(Number.isFinite(value)).toBe(true);
        expect(value).toBeGreaterThanOrEqual(0);
        expect(value).toBeLessThanOrEqual(CLOUD_SPECULAR_INTENSITY + 1e-9);
      }
    }
  });
});
