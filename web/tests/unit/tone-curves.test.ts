/**
 * The HDR pipeline's tone curves, sRGB transfer functions and resolve pass
 * (`HDR_PIPELINE`).
 *
 * The CPU curves are the executable mirror of the GLSL: the shader is
 * generated from the same constant tables, and the checks below pin the
 * generated source to those tables, so a constant edited on one side only
 * fails here. The reference values were computed independently (a plain
 * double-precision implementation of the published minimal-AgX and Hill ACES
 * fits).
 */
import { describe, expect, it } from 'vitest';

import { featureDefines, resolveFeatures } from '@/render/features';
import { hdrSupported, resolveSettingsOf, withoutHdr } from '@/render/post';
import {
  decodeColour255,
  HDR_RADIANCE_MAX,
  linearToSrgb,
  OUTPUT_ENCODING_GLSL,
  SRGB_GLSL,
  srgbToLinear,
} from '@/render/shaders/outputEncoding';
import { RESOLVE_FRAGMENT } from '@/render/shaders/post';
import {
  ACES_FIT,
  ACES_INPUT,
  ACES_OUTPUT,
  AGX_INSET,
  AGX_MAX_EV,
  AGX_MIN_EV,
  AGX_OUTSET,
  AGX_SIGMOID,
  exposureScale,
  TONE_CURVE,
  TONE_CURVES_GLSL,
  TONE_MAP_KNEE,
  TONE_MAP_WHITE,
  toneCurveAces,
  toneCurveAgx,
  toneCurveOf,
  toneCurveRgb,
  toneMapChannel,
  type Mat3Rows,
} from '@/render/shaders/toneMap';

type Rgb = [number, number, number];
const CURVES = [TONE_CURVE.knee, TONE_CURVE.agx, TONE_CURVE.aces] as const;

function grey(value: number): Rgb {
  return [value, value, value];
}

describe('tone curves (CPU mirrors)', () => {
  it('map black to black, for every curve', () => {
    for (const curve of CURVES) {
      for (const channel of toneCurveRgb(grey(0), curve)) expect(channel).toBe(0);
    }
  });

  it('treat negative and non-finite radiance as black', () => {
    for (const curve of CURVES) {
      expect(toneCurveRgb([-1, Number.NaN, Number.NEGATIVE_INFINITY], curve)).toEqual([0, 0, 0]);
    }
  });

  it('are monotone along the neutral axis and per channel', () => {
    for (const curve of CURVES) {
      let previous = toneCurveRgb(grey(0), curve);
      let previousRed = toneCurveRgb([0, 0.2, 0.2], curve)[0];
      for (let x = 1e-3; x <= 64; x *= 1.02) {
        const value = toneCurveRgb(grey(x), curve);
        for (let c = 0; c < 3; c += 1)
          expect(value[c]).toBeGreaterThanOrEqual(previous[c]! - 1e-12);
        previous = value;
        const red = toneCurveRgb([x, 0.2, 0.2], curve)[0];
        expect(red, `curve ${curve} red at ${x}`).toBeGreaterThanOrEqual(previousRed - 1e-12);
        previousRed = red;
      }
    }
  });

  it('stay within 0..1 and reach white within their range', () => {
    for (const curve of CURVES) {
      for (let x = 0; x <= 1e4; x = x * 1.5 + 0.01) {
        for (const channel of toneCurveRgb(grey(x), curve)) {
          expect(channel).toBeGreaterThanOrEqual(0);
          expect(channel).toBeLessThanOrEqual(1);
        }
      }
    }
    // The knee reaches 1 at its white point, ACES saturates at a finite
    // input, and AgX's log encoding tops out at 2^4.03 ≈ 16.3.
    expect(toneCurveRgb(grey(TONE_MAP_WHITE), TONE_CURVE.knee)).toEqual(grey(1));
    expect(Math.min(...toneCurveRgb(grey(1e4), TONE_CURVE.aces))).toBe(1);
    expect(Math.min(...toneCurveRgb(grey(2 ** AGX_MAX_EV), TONE_CURVE.agx))).toBeGreaterThan(0.99);
  });

  it('match the AgX reference values', () => {
    const cases: [Rgb, Rgb][] = [
      [grey(0.18), [0.214467431, 0.214532669, 0.214536728]],
      [grey(1), [0.589976981, 0.590207155, 0.590221479]],
      [grey(4), [0.860622386, 0.861002947, 0.861026631]],
      [
        [1, 0.5, 0.1],
        [0.624149969, 0.439084012, 0.174696534],
      ],
      [
        [0.02, 0.3, 2],
        [0.187334697, 0.368591326, 0.793913917],
      ],
    ];
    for (const [input, expected] of cases) {
      const actual = toneCurveAgx(input);
      for (let c = 0; c < 3; c += 1) expect(actual[c]).toBeCloseTo(expected[c]!, 8);
    }
  });

  it('match the ACES (Hill fit) reference values', () => {
    const cases: [Rgb, Rgb][] = [
      [grey(0.18), [0.105591247, 0.105591247, 0.105590191]],
      [grey(1), [0.619115427, 0.619115427, 0.619109236]],
      [grey(4), [0.909013768, 0.909013768, 0.909004678]],
      [
        [1, 0.5, 0.1],
        [0.638870682, 0.383867046, 0.082200054],
      ],
      [
        [0.02, 0.3, 2],
        [0.046318389, 0.222835864, 0.812514595],
      ],
    ];
    for (const [input, expected] of cases) {
      const actual = toneCurveAces(input);
      for (let c = 0; c < 3; c += 1) expect(actual[c]).toBeCloseTo(expected[c]!, 8);
    }
  });

  it('keeps the knee curve as tone_curve 0, channel-wise', () => {
    expect(toneCurveRgb([0.5, 1, 1.5], TONE_CURVE.knee)).toEqual([
      toneMapChannel(0.5),
      toneMapChannel(1),
      toneMapChannel(1.5),
    ]);
  });

  it('falls back to AgX (the default) for an unknown id', () => {
    expect(toneCurveOf(7)).toBe(TONE_CURVE.agx);
    expect(toneCurveOf(TONE_CURVE.aces)).toBe(TONE_CURVE.aces);
    expect(toneCurveRgb(grey(0.5), 7)).toEqual(toneCurveAgx(grey(0.5)));
  });

  it('turns EV into a linear gain', () => {
    expect(exposureScale(0)).toBe(1);
    expect(exposureScale(1)).toBe(2);
    expect(exposureScale(-2)).toBe(0.25);
    expect(exposureScale(Number.NaN)).toBe(1);
  });
});

describe('sRGB transfer functions', () => {
  it('match the IEC 61966-2-1 values and round-trip every 8-bit level', () => {
    expect(srgbToLinear(0)).toBe(0);
    expect(srgbToLinear(1)).toBeCloseTo(1, 12);
    expect(srgbToLinear(0.5)).toBeCloseTo(0.214041, 6);
    expect(linearToSrgb(0.18)).toBeCloseTo(0.461356, 6);
    expect(linearToSrgb(2)).toBeCloseTo(1, 12);
    expect(linearToSrgb(-1)).toBe(0);
    for (let level = 0; level <= 255; level += 1) {
      expect(Math.round(linearToSrgb(srgbToLinear(level / 255)) * 255)).toBe(level);
    }
  });

  it('decodes a 0..255 colour on the 0..255 scale', () => {
    const [r, g, b] = decodeColour255([255, 128, 0]);
    expect(r).toBeCloseTo(255, 9);
    expect(g).toBeCloseTo(srgbToLinear(128 / 255) * 255, 12);
    expect(b).toBe(0);
  });
});

/** Every `const vec3 NAMEi = vec3(…)` row the GLSL declares for a matrix. */
function glslMatrix(source: string, name: string): number[][] {
  return [0, 1, 2].map((row) => {
    const match = new RegExp(`const vec3 ${name}${row} = vec3\\(([^)]*)\\);`).exec(source);
    if (!match) throw new Error(`${name}${row} missing`);
    return match[1]!.split(',').map(Number);
  });
}

describe('tone curve GLSL is generated from the CPU constants', () => {
  const matrices: [string, Mat3Rows][] = [
    ['AGX_INSET', AGX_INSET],
    ['AGX_OUTSET', AGX_OUTSET],
    ['ACES_INPUT', ACES_INPUT],
    ['ACES_OUTPUT', ACES_OUTPUT],
  ];

  it('carries every matrix row exactly', () => {
    for (const [name, rows] of matrices) {
      expect(glslMatrix(TONE_CURVES_GLSL, name)).toEqual(rows.map((row) => [...row]));
    }
  });

  it('carries the AgX range, sigmoid and the ACES fit constants', () => {
    expect(TONE_CURVES_GLSL).toContain(`const float AGX_MIN_EV = ${AGX_MIN_EV};`);
    expect(TONE_CURVES_GLSL).toContain(`const float AGX_MAX_EV = ${AGX_MAX_EV};`);
    expect(TONE_CURVES_GLSL).toContain(`vec3 v = vec3(${AGX_SIGMOID[0]!.toFixed(1)});`);
    for (const coefficient of AGX_SIGMOID.slice(1)) {
      expect(TONE_CURVES_GLSL).toContain(`v = v * x + ${coefficient};`);
    }
    for (const value of Object.values(ACES_FIT)) {
      expect(TONE_CURVES_GLSL).toContain(String(value));
    }
    expect(TONE_CURVES_GLSL).toContain(`const float TONE_KNEE = ${TONE_MAP_KNEE};`);
    expect(TONE_CURVES_GLSL).toContain(`const float TONE_WHITE = ${TONE_MAP_WHITE.toFixed(1)};`);
  });

  it('dispatches on the same ids as the setting', () => {
    expect(TONE_CURVES_GLSL).toContain(`if (id == ${TONE_CURVE.knee}) return toneCurveKnee(c);`);
    expect(TONE_CURVES_GLSL).toContain(`if (id == ${TONE_CURVE.aces}) return toneCurveAces(c);`);
    expect(TONE_CURVES_GLSL).toContain('return toneCurveAgx(c);');
  });

  it('uses the same sRGB breakpoints as the CPU mirror', () => {
    expect(SRGB_GLSL).toContain('step(vec3(0.04045), c)');
    expect(SRGB_GLSL).toContain('pow((c + 0.055) / 1.055, vec3(2.4))');
    expect(SRGB_GLSL).toContain('step(vec3(0.0031308), c)');
    expect(SRGB_GLSL).toContain('1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055');
  });
});

describe('the resolve pass', () => {
  it('runs exposure, then the bloom mix, then the curve, the OETF and the dither', () => {
    const main = RESOLVE_FRAGMENT.slice(RESOLVE_FRAGMENT.indexOf('void main()'));
    const exposure = main.indexOf('* uResolve.x');
    const bloom = main.indexOf('radiance = mix(radiance, safeRadiance(bloom), uBloomParams.x)');
    const curve = main.indexOf('toneCurve(radiance');
    const oetf = main.indexOf('linearToSrgb(');
    const dither = main.indexOf('noise * uResolve.z');
    expect(exposure).toBeGreaterThan(0);
    expect(bloom).toBeGreaterThan(exposure);
    expect(curve).toBeGreaterThan(bloom);
    expect(oetf).toBeGreaterThan(0);
    expect(oetf).toBeLessThan(curve + 'toneCurve(radiance'.length);
    expect(dither).toBeGreaterThan(oetf);
  });

  it('passes the coverage alpha through', () => {
    expect(RESOLVE_FRAGMENT).toContain('fragColor = vec4(clamp(display, 0.0, 1.0), hdr.a);');
  });

  it('reads exposure and curve from the port settings, defaulting to 0 EV and AgX', () => {
    expect(resolveSettingsOf({})).toEqual({ exposure: 1, curve: TONE_CURVE.agx });
    expect(resolveSettingsOf({ exposure_ev: 1, tone_curve: 2 })).toEqual({
      exposure: 2,
      curve: TONE_CURVE.aces,
    });
    // Clamped to the setting's -6..+6 range.
    expect(resolveSettingsOf({ exposure_ev: 40, tone_curve: 0 }).exposure).toBe(64);
  });
});

describe('HDR_PIPELINE flag plumbing', () => {
  it('compiles as HDR_PIPELINE and stays off in Classic', () => {
    expect(featureDefines(resolveFeatures(false)).HDR_PIPELINE).toBe(0);
    expect(featureDefines(resolveFeatures(true, { hdrPipeline: true })).HDR_PIPELINE).toBe(1);
    expect(resolveFeatures(false, { hdrPipeline: true }).hdrPipeline).toBe(false);
  });

  it('falls back to the in-shader tone map without half-float targets', () => {
    const on = resolveFeatures(true, { hdrPipeline: true });
    expect(hdrSupported(on, true)).toBe(true);
    expect(hdrSupported(on, false)).toBe(false);
    expect(withoutHdr(on)).toEqual({ ...on, hdrPipeline: false });
    const off = resolveFeatures(false);
    expect(withoutHdr(off)).toBe(off);
  });

  it('keeps every lit-pass helper behind #if HDR_PIPELINE, and LIT_FLOOR a floor without it', () => {
    expect(OUTPUT_ENCODING_GLSL).not.toMatch(/#\s*ifn?def\b/);
    const [hdrArm, classicArm] = OUTPUT_ENCODING_GLSL.split('#else');
    expect(hdrArm).toContain('#if HDR_PIPELINE');
    expect(hdrArm).toContain('#define LIT_FLOOR(x) (x)');
    expect(hdrArm).toContain('vec3 hdrRadiance(vec3 c)');
    expect(hdrArm).toContain('vec3 decodeAlbedo(vec3 c)');
    expect(classicArm).toContain('#define LIT_FLOOR(x) floor(x)');
    expect(classicArm).not.toContain('vec3 ');
    expect(OUTPUT_ENCODING_GLSL).toContain(`HDR_RADIANCE_MAX = ${HDR_RADIANCE_MAX.toFixed(1)}`);
    expect(HDR_RADIANCE_MAX).toBeLessThan(65504);
  });
});
