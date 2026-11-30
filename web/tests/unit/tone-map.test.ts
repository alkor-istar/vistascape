/**
 * The Enhanced tone-mapping output transform (`TONE_MAPPING`).
 *
 * The CPU curve is the executable mirror of the GLSL, and the shader-source
 * checks pin the two things a merge can silently break: every Enhanced output
 * path calls `toneMap` inside `#if TONE_MAPPING` (never `#ifdef`), and the
 * Classic arm (`#else`) is still the original expression.
 */
import { describe, expect, it } from 'vitest';

import {
  CLOUD_FRAGMENT,
  DISC_FRAGMENT,
  ATMOSPHERE_FRAGMENT,
  STAR_FRAGMENT,
} from '@/render/shaders/atmosphere';
import { HOUSE_FRAGMENT } from '@/render/shaders/houses';
import { IMAGE_FRAGMENT } from '@/render/shaders/image';
import { TERRAIN_COLOR_FRAGMENT, TERRAIN_FRAGMENT } from '@/render/shaders/terrain';
import { TREE_FRAGMENT } from '@/render/shaders/trees';
import {
  TONE_MAP_GLSL,
  TONE_MAP_KNEE,
  TONE_MAP_WHITE,
  toneMapChannel,
  toneMapParams,
  toneMapRgb,
} from '@/render/shaders/toneMap';

describe('toneMapChannel', () => {
  it('maps black to black and clamps negative inputs', () => {
    expect(toneMapChannel(0)).toBe(0);
    expect(toneMapChannel(-3)).toBe(0);
  });

  it('leaves everything up to the knee untouched', () => {
    for (const x of [0, 0.05, 0.25, 0.5, 0.9, TONE_MAP_KNEE]) {
      expect(toneMapChannel(x)).toBe(x);
    }
  });

  it('keeps display white essentially white (regression: it used to be 0.85)', () => {
    expect(toneMapChannel(1)).toBeGreaterThan(0.96);
    expect(toneMapChannel(1)).toBeLessThanOrEqual(1);
    // A sky/cloud/snow highlight within ~10 levels of 255 stays near-white.
    expect(Math.round(toneMapChannel(1) * 255)).toBeGreaterThanOrEqual(245);
  });

  it('is continuous at the knee and keeps the linear slope there', () => {
    expect(toneMapChannel(TONE_MAP_KNEE + 1e-9)).toBeCloseTo(TONE_MAP_KNEE, 7);
    const h = 1e-6;
    const after = (toneMapChannel(TONE_MAP_KNEE + h) - toneMapChannel(TONE_MAP_KNEE)) / h;
    expect(after).toBeCloseTo(1, 3);
  });

  it('is monotonic over the whole input range', () => {
    let previous = toneMapChannel(0);
    for (let x = 1e-3; x <= 8; x += 1e-3) {
      const value = toneMapChannel(x);
      expect(value).toBeGreaterThanOrEqual(previous);
      previous = value;
    }
  });

  it('compresses HDR overshoot smoothly up to the white point, never past 1', () => {
    expect(toneMapChannel(1.5)).toBeGreaterThan(toneMapChannel(1));
    expect(toneMapChannel(1.5)).toBeLessThan(1);
    expect(toneMapChannel(TONE_MAP_WHITE)).toBeCloseTo(1, 12);
    expect(toneMapChannel(1_000_000)).toBe(1);
  });

  it('keeps a neutral grey neutral', () => {
    const [r, g, b] = toneMapRgb([0.9, 0.9, 0.9]);
    expect(g).toBe(r);
    expect(b).toBe(r);
  });

  it('packs the uniform as (reserved gain 1, knee, white, padding)', () => {
    expect(toneMapParams()).toEqual([1, TONE_MAP_KNEE, TONE_MAP_WHITE, 0]);
  });
});

/** The fragment shaders that paint Enhanced output. */
const TONE_MAPPED = {
  TERRAIN_FRAGMENT,
  TERRAIN_COLOR_FRAGMENT,
  TREE_FRAGMENT,
  HOUSE_FRAGMENT,
  ATMOSPHERE_FRAGMENT,
  CLOUD_FRAGMENT,
  DISC_FRAGMENT,
  STAR_FRAGMENT,
};

/** The original Classic final write, which the `#else` arm must preserve. */
const CLASSIC_ARM: Record<keyof typeof TONE_MAPPED, string> = {
  TERRAIN_FRAGMENT: 'fragColor = vec4(clamp(colour, 0.0, 1.0), 1.0);',
  // The terrain colour shader now computes its display colour once (the water
  // reflection composites into it after the curve), so its Classic arm is the
  // same clamp assigned to `display`; the final write is checked below.
  TERRAIN_COLOR_FRAGMENT: 'vec3 display = clamp(v / 255.0, 0.0, 1.0);',
  TREE_FRAGMENT: 'fragColor = vec4(clamp(v / 255.0, 0.0, 1.0), 1.0);',
  HOUSE_FRAGMENT: 'fragColor = vec4(clamp(v / 255.0, 0.0, 1.0), 1.0);',
  ATMOSPHERE_FRAGMENT: 'fragColor = vec4(vColour, 1.0);',
  CLOUD_FRAGMENT: 'fragColor = vec4(vColour, vAlpha);',
  DISC_FRAGMENT: 'fragColor = vec4(vec3(out3) / 255.0, 1.0);',
  STAR_FRAGMENT: 'fragColor = vec4(colour, alpha);',
};

describe('tone-map shader source', () => {
  it('defines the curve behind #if TONE_MAPPING, never #ifdef', () => {
    expect(TONE_MAP_GLSL).toContain('#if TONE_MAPPING');
    expect(TONE_MAP_GLSL).not.toMatch(/#\s*ifn?def\b/);
    expect(TONE_MAP_GLSL).toContain('uToneParams.y');
    expect(TONE_MAP_GLSL).toContain('uToneParams.z');
    expect(TONE_MAP_GLSL).not.toContain('uToneParams.x');
  });

  it('calls toneMap in every Enhanced fragment path, guarded by #if TONE_MAPPING', () => {
    for (const [name, source] of Object.entries(TONE_MAPPED)) {
      // Strip the shared helper so the check is the *call site*, not the
      // definition it is inlined with.
      const body = source.replace(TONE_MAP_GLSL, '');
      expect(body, `${name}: call`).toContain('toneMap(');
      expect(body, `${name}: call gated`).toContain('#if TONE_MAPPING');
      expect(body, `${name}: numeric define`).not.toMatch(/#\s*ifn?def\s+TONE_MAPPING\b/);
    }
  });

  it('keeps the Classic arm unchanged in every shader', () => {
    for (const [name, source] of Object.entries(TONE_MAPPED)) {
      expect(source, `${name}: classic write`).toContain(
        CLASSIC_ARM[name as keyof typeof TONE_MAPPED],
      );
    }
    // The terrain colour shader's classic clamp is the whole display value.
    expect(TERRAIN_COLOR_FRAGMENT).toContain('fragColor = vec4(display, 1.0);');
  });

  it('never tone-maps overlay images (preview must match the final composite)', () => {
    expect(IMAGE_FRAGMENT).not.toContain('toneMap');
    expect(IMAGE_FRAGMENT).not.toContain('TONE_MAPPING');
    expect(IMAGE_FRAGMENT).toContain('fragColor = vec4(texel.rgb, uImageAlpha);');
  });

  it('never tone-maps alpha or coverage', () => {
    expect(STAR_FRAGMENT).toContain('vec4(toneMap(colour), alpha)');
    expect(CLOUD_FRAGMENT).toContain('fragColor.rgb = toneMap(fragColor.rgb)');
  });
});
