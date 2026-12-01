/**
 * Enhanced aerial perspective (`AERIAL_PERSPECTIVE`).
 *
 * The CPU model in `render/aerial.ts` and its GLSL mirror in
 * `render/shaders/aerial.ts` replace the Classic haze term with an
 * exponential-atmosphere optical depth. These tests pin the physical shape
 * (zero at the camera, monotonic in distance, falling with altitude, a finite
 * horizon saturating to the in-scatter colour, and a sun-ward in-scatter
 * lobe), the Classic arm's exact text, and the per-frame uniform wiring.
 */
import { describe, expect, it } from 'vitest';

import {
  AERIAL_DENSITY_EXPONENT,
  AERIAL_DENSITY_REFERENCE,
  AERIAL_EXTINCTION_SCALE,
  aerialExtinction,
  AERIAL_MAX_OPTICAL_DEPTH,
  AERIAL_PARAMS,
  AERIAL_SCALE_HEIGHT,
  AERIAL_SUN_GLOW,
  AERIAL_SUN_POWER,
  aerialInscatter,
  aerialOpticalDepth,
  aerialPerspective,
  aerialTransmittance,
  type AerialInputs,
} from '@/render/aerial';
import { evaluate, hazeH, hazeWeight } from '@/render/atmosphere';
import type { Vec3 } from '@/render/camera';
import { PER_FRAME_FIELDS, PER_FRAME_GLSL } from '@/render/gpu/uniforms';
import { DISC_FRAGMENT } from '@/render/shaders/atmosphere';
import { AERIAL_GLSL } from '@/render/shaders/aerial';
import { HOUSE_FRAGMENT } from '@/render/shaders/houses';
import { TERRAIN_COLOR_FRAGMENT, TERRAIN_FRAGMENT } from '@/render/shaders/terrain';
import { TREE_FRAGMENT } from '@/render/shaders/trees';

const CAMERA: Vec3 = [0, 0, 500];
const BASE = 0;
const DENSITY = 30;
const HAZE: [number, number, number] = [180, 190, 200];
const SUN: [number, number, number] = [237, 237, 237];
const AMBIENT: [number, number, number] = [17, 17, 17];
const LIT: [number, number, number] = [90, 110, 70];

function inputs(point: Vec3, sunDir: Vec3 = [0, 1, 0.2]): AerialInputs {
  return {
    camera: CAMERA,
    point,
    density: DENSITY,
    hazeColour: HAZE,
    sunDir,
    sun: SUN,
    ambient: AMBIENT,
    baseAltitude: BASE,
  };
}

describe('the exponential atmosphere', () => {
  it('is exactly zero at the camera and leaves the material untouched', () => {
    expect(aerialOpticalDepth(CAMERA, CAMERA, DENSITY, BASE)).toBe(0);
    expect(aerialTransmittance(0)).toBe(1);
    expect(aerialPerspective(LIT, inputs(CAMERA))).toEqual(LIT);
  });

  it('grows monotonically with distance and saturates at the horizon', () => {
    const distances = [1, 10, 100, 1000, 10_000, 100_000, 1_000_000];
    let previous = 0;
    const colours: number[] = [];
    for (const distance of distances) {
      const point: Vec3 = [0, distance, 500];
      const depth = aerialOpticalDepth(CAMERA, point, DENSITY, BASE);
      expect(Number.isFinite(depth)).toBe(true);
      expect(depth).toBeGreaterThan(previous);
      expect(depth).toBeLessThanOrEqual(AERIAL_MAX_OPTICAL_DEPTH);
      previous = depth;
      colours.push(aerialPerspective(LIT, inputs(point))[1]);
    }
    // The blended green channel approaches the in-scatter green from below.
    const inScatterGreen = aerialInscatter(inputs([0, 1e9, 500]))[1];
    for (const green of colours) expect(green).toBeLessThanOrEqual(inScatterGreen + 1e-9);

    // The horizon limit: transmittance dies and the colour is the in-scatter.
    const horizon = aerialOpticalDepth(CAMERA, [0, 1e9, 500], DENSITY, BASE);
    expect(horizon).toBe(AERIAL_MAX_OPTICAL_DEPTH);
    expect(aerialTransmittance(horizon)).toBeGreaterThan(0);
    expect(aerialTransmittance(horizon)).toBeLessThan(1e-12);
    expect(aerialPerspective(LIT, inputs([0, 1e9, 500]))).toEqual(
      aerialInscatter(inputs([0, 1e9, 500])).map((value) => expect.closeTo(value, 6)),
    );
  });

  it('falls with camera altitude and stays finite below or above the layer', () => {
    const point: Vec3 = [0, 20_000, 500];
    const depths = [0, 500, 1000, 2000, 10_000].map((z) =>
      aerialOpticalDepth([CAMERA[0], CAMERA[1], z], [point[0], point[1], z + 500], DENSITY, BASE),
    );
    for (let index = 1; index < depths.length; index += 1) {
      expect(depths[index]).toBeLessThan(depths[index - 1]!);
    }
    // Below the layer the density is higher (and still finite).
    const below = aerialOpticalDepth([0, 0, -500], [0, 20_000, 0], DENSITY, BASE);
    const atBase = aerialOpticalDepth([0, 0, 0], [0, 20_000, 500], DENSITY, BASE);
    expect(below).toBeGreaterThan(atBase);
    expect(Number.isFinite(below)).toBe(true);
    // Far above it the ray is thin but not zero, and never NaN.
    const high = aerialOpticalDepth([0, 0, 100_000], [0, 20_000, 100_500], DENSITY, BASE);
    expect(high).toBeGreaterThan(0);
    expect(Number.isFinite(high)).toBe(true);
  });

  it('keeps a level ray finite without dividing by zero', () => {
    const depth = aerialOpticalDepth([0, 0, 500], [0, 5000, 500], DENSITY, BASE);
    expect(Number.isFinite(depth)).toBe(true);
    // The level-ray limit is σ₀ · d · exp(-(z - base)/H).
    const expected =
      aerialExtinction(DENSITY) * 5000 * Math.exp(-(500 - BASE) / AERIAL_SCALE_HEIGHT);
    expect(depth).toBeCloseTo(expected, 8);
  });

  it('is exactly Classic-off at zero density', () => {
    const inputsOff = { ...inputs([0, 50_000, 500]), density: 0 };
    expect(aerialOpticalDepth(CAMERA, inputsOff.point, 0, BASE)).toBe(0);
    expect(aerialPerspective(LIT, inputsOff)).toEqual(LIT);
  });
});

describe('comparability with the Classic haze (H11)', () => {
  /** Classic's equivalent optical depth: the mix w/(w+256) is 1 - exp(-τ). */
  function classicDepth(camera: Vec3, point: Vec3, density: number, base: number): number {
    const weight = hazeWeight(density, hazeH(camera, point, base, density));
    return Math.log((weight + 256) / 256);
  }

  it('is sub-linear in the Haze setting and exact at the reference density', () => {
    expect(aerialExtinction(AERIAL_DENSITY_REFERENCE)).toBeCloseTo(
      AERIAL_DENSITY_REFERENCE * AERIAL_EXTINCTION_SCALE,
      12,
    );
    expect(aerialExtinction(476) / aerialExtinction(100)).toBeLessThan(4.76);
    expect(aerialExtinction(476)).toBeGreaterThan(aerialExtinction(100));
    expect(aerialExtinction(0)).toBe(0);
  });

  it('stays within 2x of Classic at long range for Haze 100 and 476 scenes', () => {
    // mountain7-like (Haze 476, low camera) and mountain1/3-like (Haze 100).
    const cases: Array<[Vec3, number, number, number]> = [
      [[0, 0, -370], -897, 476, -300],
      [[0, 0, 980], 111, 100, 1200],
      [[0, 0, 500], 0, 100, 300],
    ];
    for (const [camera, base, density, z] of cases) {
      for (const distance of [10_000, 20_000]) {
        const point: Vec3 = [distance, 0, z];
        const aerial = aerialOpticalDepth(camera, point, density, base);
        const classic = classicDepth(camera, point, density, base);
        expect(aerial / classic).toBeLessThan(2);
        expect(aerial / classic).toBeGreaterThan(0.4);
      }
    }
  });

  it('keeps a near mountain mostly clear in a Haze 476 scene', () => {
    // Before the calibration 1 km of this scene was already 26% haze.
    const depth = aerialOpticalDepth([0, 0, -370], [1500, 0, -300], 476, -897);
    expect(1 - aerialTransmittance(depth)).toBeLessThan(0.2);
  });
});

describe('the in-scatter lobe', () => {
  it('brightens toward the sun and is bounded', () => {
    const point: Vec3 = [0, 20_000, 500];
    const toward = aerialInscatter(inputs(point, [0, 1, 0]));
    const away = aerialInscatter(inputs(point, [0, -1, 0]));
    for (let channel = 0; channel < 3; channel += 1) {
      expect(toward[channel]).toBeGreaterThan(away[channel]!);
      expect(away[channel]).toBeCloseTo(HAZE[channel]!, 6);
      expect(toward[channel]).toBeLessThanOrEqual(255);
    }
    // The peak boost is the declared constant fraction of the haze colour.
    expect(toward[0]).toBeCloseTo(
      HAZE[0] * (1 + AERIAL_SUN_GLOW * (237 / 255) * (0.5 + 0.5 * (17 / 255))),
      6,
    );
  });

  it('depends on the whole sun direction, not only its sign', () => {
    const point: Vec3 = [0, 20_000, 500];
    const aligned = aerialInscatter(inputs(point, [0, 1, 0]));
    const grazing = aerialInscatter(inputs(point, [0, 1, 1]));
    expect(aligned[0]).toBeGreaterThan(grazing[0]!);
  });

  it('guards a zero sun and a zero view vector', () => {
    const zeroSun = aerialInscatter(inputs([0, 20_000, 500], [0, 0, 0]));
    expect(zeroSun.every((value) => Number.isFinite(value))).toBe(true);
    const atCamera = aerialInscatter(inputs(CAMERA));
    expect(atCamera.every((value) => Number.isFinite(value))).toBe(true);
  });

  it('uses the scene night haze colour', () => {
    const night: AerialInputs = {
      ...inputs([0, 20_000, 500]),
      hazeColour: [8, 10, 16],
      sun: [20, 20, 24],
      ambient: [4, 4, 6],
    };
    const colour = aerialInscatter(night);
    expect(colour[0]).toBeLessThan(20);
    expect(colour[2]).toBeGreaterThan(colour[0]!);
  });
});

describe('the CPU evaluator', () => {
  it('replaces, rather than stacks with, the Classic haze mix', () => {
    const aerial = inputs([0, 20_000, 500]);
    const lit: [number, number, number] = [200, 200, 200];
    const withClassicHaze = evaluate(lit, 256, 0, 0, 500, [10, 240, 10], {
      sun: SUN,
      ambient: AMBIENT,
      gain: 128,
    });
    const withAerialAndHaze = evaluate(
      lit,
      256,
      0,
      0,
      500,
      [10, 240, 10],
      { sun: SUN, ambient: AMBIENT, gain: 128 },
      aerial,
    );
    const withAerialNoHaze = evaluate(
      lit,
      256,
      0,
      0,
      0,
      [10, 240, 10],
      { sun: SUN, ambient: AMBIENT, gain: 128 },
      aerial,
    );
    expect(withAerialAndHaze).toEqual(withAerialNoHaze);
    expect(withAerialAndHaze).not.toEqual(withClassicHaze);
  });

  it('keeps the Classic arm bit-exact when no aerial inputs are passed', () => {
    // Integer evaluator: ambient (m·amb)>>8, diffuse ((m·shade)>>8)·sun/256,
    // haze (v·256 + c·w)/(w+256), then gain (v·128)/128.
    const result = evaluate([100, 100, 100], 128, 0, 0, 10, [200, 200, 200], {
      sun: [128, 128, 128],
      ambient: [32, 32, 32],
      gain: 128,
    });
    const m = 100;
    const ambient = (m * 32) >> 8;
    const diffuse = Math.trunc((((m * 128) >> 8) * 128) / 256);
    const lit = ambient + diffuse;
    const hazed = Math.trunc((lit * 256 + 200 * 10) / (10 + 256));
    expect(result).toEqual([hazed, hazed, hazed]);
  });
});

describe('the per-frame wiring', () => {
  it('declares uAerialParams after uToneParams (and before the reflection camera) in the block and in the GLSL', () => {
    expect(PER_FRAME_FIELDS[PER_FRAME_FIELDS.length - 1]!.name).toBe('uReflectPlane');
    expect(PER_FRAME_FIELDS[PER_FRAME_FIELDS.length - 2]!.name).toBe('uReflectCamera');
    expect(PER_FRAME_FIELDS[PER_FRAME_FIELDS.length - 3]!.name).toBe('uAerialParams');
    expect(PER_FRAME_FIELDS[PER_FRAME_FIELDS.length - 4]!.name).toBe('uToneParams');
    expect(PER_FRAME_GLSL).toContain('vec4 uAerialParams;');
    const declared = [...PER_FRAME_GLSL.matchAll(/vec4 (\w+);/g)].map((match) => match[1]);
    expect(declared).toEqual(PER_FRAME_FIELDS.map((field) => field.name).slice(1));
  });

  it('mirrors the CPU constants into the server-side parameter tuple', () => {
    expect(AERIAL_PARAMS).toEqual([
      AERIAL_SCALE_HEIGHT,
      AERIAL_EXTINCTION_SCALE,
      AERIAL_SUN_GLOW,
      AERIAL_SUN_POWER,
    ]);
    expect(AERIAL_GLSL).toContain(
      `const float AERIAL_DENSITY_REFERENCE = ${AERIAL_DENSITY_REFERENCE.toFixed(1)};`,
    );
    expect(AERIAL_GLSL).toContain(
      `const float AERIAL_DENSITY_EXPONENT = ${AERIAL_DENSITY_EXPONENT.toFixed(2)};`,
    );
    expect(AERIAL_GLSL).toContain('pow(density / AERIAL_DENSITY_REFERENCE');
    expect(AERIAL_GLSL).toContain(`const float AERIAL_MAX_OPTICAL_DEPTH`);
    expect(AERIAL_GLSL).toContain(`${AERIAL_MAX_OPTICAL_DEPTH.toFixed(1)};`);
  });
});

/** A minimal `#if NAME` / `#if !NAME` / `#else` / `#endif` preprocessor. */
function preprocess(source: string, defines: Record<string, number>): string {
  const frames: Array<{ parent: boolean; taken: boolean; active: boolean }> = [];
  let active = true;
  const out: string[] = [];
  for (const line of source.split('\n')) {
    const match = /^\s*#\s*(if|else|endif)\b\s*(.*)$/.exec(line);
    if (!match) {
      if (active) out.push(line);
      continue;
    }
    const kind = match[1];
    const expression = (match[2] ?? '').trim();
    if (kind === 'if') {
      const negate = expression.startsWith('!');
      const name = (negate ? expression.slice(1) : expression).trim();
      const value = (defines[name] ?? 0) !== 0;
      const condition = negate ? !value : value;
      frames.push({ parent: active, taken: condition, active: condition });
      active = active && condition;
    } else if (kind === 'else') {
      const frame = frames[frames.length - 1]!;
      const condition = !frame.taken;
      frame.taken = true;
      frame.active = condition;
      active = frame.parent && condition;
    } else {
      const frame = frames.pop()!;
      active = frame.parent;
    }
  }
  return out.join('\n');
}

/** The Classic haze block, unchanged since before the feature. */
const CLASSIC_HAZE = [
  '  float density = uAmbient.w;',
  '  if (density != 0.0) {',
  '    vec3 delta = uCameraPos.xyz - vWorld;',
  '    float d2 = dot(delta, delta);',
  '    float altitude = clamp((uCameraPos.z + vWorld.z) * 0.5 - uHazeColour.w, 0.0, 1000.0);',
  '    float h = ((1000.0 - altitude) / 1250.0 + 0.2) * d2 * 10.0',
  '            / (abs(uCameraPos.z - vWorld.z) + 2500.0);',
  '    h = min(h, 1e7);',
  '    float w = floor(density * h / 131072.0);',
  '    v = (v * 256.0 + uHazeColour.rgb * w) / (w + 256.0);',
  '  }',
].join('\n');

const LIT_FRAGMENTS: Record<string, string> = {
  TERRAIN_FRAGMENT,
  TERRAIN_COLOR_FRAGMENT,
  TREE_FRAGMENT,
  HOUSE_FRAGMENT,
  DISC_FRAGMENT,
};

describe('the AERIAL_PERSPECTIVE shader arms', () => {
  it('is a numeric #if arm everywhere, never #ifdef', () => {
    expect(AERIAL_GLSL).toContain('#if AERIAL_PERSPECTIVE');
    expect(AERIAL_GLSL).toContain('#endif');
    for (const source of Object.values(LIT_FRAGMENTS)) {
      const lines = source.split('\n').map((line) => line.trim());
      expect(lines.some((line) => /^#\s*(ifdef|ifndef)\b.*AERIAL_PERSPECTIVE/.test(line))).toBe(
        false,
      );
    }
  });

  it('calls the model in every lit fragment when the flag is on', () => {
    for (const [name, source] of Object.entries(LIT_FRAGMENTS)) {
      const on = preprocess(source, { AERIAL_PERSPECTIVE: 1, TONE_MAPPING: 0 });
      expect(on, `${name} has no aerialPerspective call`).toContain('aerialPerspective(');
      // It must not also run the Classic haze mix. TERRAIN_FRAGMENT and
      // DISC_FRAGMENT never had one; the lit passes must have dropped it.
      expect(on, `${name} double-hazes`).not.toContain(CLASSIC_HAZE);
    }
  });

  it('adds aerial perspective to the placeholder terrain path', () => {
    const on = preprocess(TERRAIN_FRAGMENT, { AERIAL_PERSPECTIVE: 1 });
    expect(on).toContain('aerialPerspective(colour * 255.0, vWorld, uHazeColour.rgb)');
  });

  it('compiles the flag-off source to exactly the Classic haze arm', () => {
    const classicHazed = ['TERRAIN_COLOR_FRAGMENT', 'TREE_FRAGMENT', 'HOUSE_FRAGMENT'];
    for (const [name, source] of Object.entries(LIT_FRAGMENTS)) {
      const off = preprocess(source, { AERIAL_PERSPECTIVE: 0 });
      expect(off, `${name} still contains the aerial model`).not.toContain('aerialPerspective');
      if (classicHazed.includes(name)) {
        // The lit passes keep the exact pre-feature haze term; the placeholder
        // terrain and the disc never had one.
        expect(off, `${name} lost the Classic haze mix`).toContain(CLASSIC_HAZE);
      }
    }
  });
});
