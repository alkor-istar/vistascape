// @vitest-environment node
import { describe, expect, it } from 'vitest';

import {
  gradientAt,
  gradientWrites,
  hsvToRgb,
  linearToSrgb,
  oklchInGamut,
  oklchToRgb8,
  parseHex,
  rgbToHex,
  rgbToHsv,
  rgbToOklch,
  srgbToLinear,
} from '@/scene/colourSpace';

function rgbOf(hue: number): [number, number, number] {
  return oklchToRgb8({ l: 0.7, c: 0.12, h: hue }).rgb;
}

describe('sRGB transfer', () => {
  it('round trips and pins the ends', () => {
    expect(srgbToLinear(0)).toBe(0);
    expect(srgbToLinear(1)).toBeCloseTo(1, 10);
    for (let v = 0; v <= 255; v += 5) {
      expect(linearToSrgb(srgbToLinear(v / 255)) * 255).toBeCloseTo(v, 6);
    }
  });
});

describe('hex', () => {
  it('formats and parses', () => {
    expect(rgbToHex([1, 171, 255])).toBe('#01abff');
    expect(parseHex('#01ABff')).toEqual([1, 171, 255]);
    expect(parseHex('fa0')).toEqual([255, 170, 0]);
    expect(parseHex('#12')).toBeNull();
    expect(parseHex('zzzzzz')).toBeNull();
  });
});

describe('HSV', () => {
  it('knows the primaries', () => {
    expect(rgbToHsv([255, 0, 0])).toEqual([0, 1, 1]);
    expect(rgbToHsv([0, 255, 0])[0]).toBe(120);
    expect(rgbToHsv([0, 0, 255])[0]).toBe(240);
    expect(rgbToHsv([128, 128, 128])).toEqual([0, 0, 128 / 255]);
  });
  it('round trips a grid of colours', () => {
    for (let r = 0; r < 256; r += 17) {
      for (let g = 0; g < 256; g += 17) {
        for (let b = 0; b < 256; b += 17) {
          expect(hsvToRgb(rgbToHsv([r, g, b]))).toEqual([r, g, b]);
        }
      }
    }
  });
});

describe('OKLCH', () => {
  it('matches known values', () => {
    const white = rgbToOklch([255, 255, 255]);
    expect(white.l).toBeCloseTo(1, 3);
    expect(white.c).toBe(0);
    const red = rgbToOklch([255, 0, 0]);
    expect(red.l).toBeCloseTo(0.628, 3);
    expect(red.c).toBeCloseTo(0.2577, 3);
    expect(red.h).toBeCloseTo(29.23, 1);
    const blue = rgbToOklch([0, 0, 255]);
    expect(blue.l).toBeCloseTo(0.452, 3);
    expect(blue.h).toBeCloseTo(264.05, 1);
  });

  it('round trips stored colours on a coarse grid', () => {
    for (let r = 0; r < 256; r += 15) {
      for (let g = 0; g < 256; g += 15) {
        for (let b = 0; b < 256; b += 15) {
          expect(oklchToRgb8(rgbToOklch([r, g, b])).rgb).toEqual([r, g, b]);
        }
      }
    }
  });

  it('clips out-of-gamut chroma by reducing chroma, keeping lightness and hue', () => {
    const wild = { l: 0.7, c: 0.4, h: 150 };
    expect(oklchInGamut(wild)).toBe(false);
    const { rgb, clipped } = oklchToRgb8(wild);
    expect(clipped).toBe(true);
    const back = rgbToOklch(rgb);
    expect(back.l).toBeCloseTo(0.7, 1);
    expect(back.h).toBeCloseTo(150, 0);
    expect(back.c).toBeLessThan(0.4);
    expect(oklchToRgb8({ l: 0.5, c: 0.05, h: 20 }).clipped).toBe(false);
  });
});

describe('gradients', () => {
  const stops = [
    { t: 0, rgb: [0, 0, 0] as const },
    { t: 1, rgb: [200, 100, 50] as const },
  ];
  it('keeps the endpoints exactly in both spaces', () => {
    for (const space of ['rgb', 'oklch'] as const) {
      expect(gradientAt(stops, 0, space)).toEqual([0, 0, 0]);
      expect(gradientAt(stops, 1, space)).toEqual([200, 100, 50]);
    }
  });
  it('interpolates RGB linearly', () => {
    expect(gradientAt(stops, 0.5, 'rgb')).toEqual([100, 50, 25]);
  });
  it('writes one entry per slot, ends included', () => {
    const writes = gradientWrites([10, 11, 12, 13, 14], stops, 'rgb');
    expect(writes.map((w) => w.slot)).toEqual([10, 11, 12, 13, 14]);
    expect(writes[0]!.rgb).toEqual([0, 0, 0]);
    expect(writes[4]!.rgb).toEqual([200, 100, 50]);
    expect(writes[2]!.rgb).toEqual([100, 50, 25]);
  });
  it('takes the short way round the hue wheel', () => {
    const wrap = [
      { t: 0, rgb: rgbOf(350) },
      { t: 1, rgb: rgbOf(10) },
    ];
    const mid = rgbToOklch(gradientAt(wrap, 0.5, 'oklch'));
    expect(Math.min(Math.abs(mid.h), Math.abs(mid.h - 360))).toBeLessThan(8);
  });
  it('a grey end borrows the other end hue', () => {
    const ramp = [
      { t: 0, rgb: [128, 128, 128] as const },
      { t: 1, rgb: [200, 60, 60] as const },
    ];
    const mid = rgbToOklch(gradientAt(ramp, 0.5, 'oklch'));
    const end = rgbToOklch([200, 60, 60]);
    expect(Math.abs(mid.h - end.h)).toBeLessThan(3);
  });
});
