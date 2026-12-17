/**
 * HDR bloom (`BLOOM`) and the emissive flare, pinned through the CPU mirror in
 * `render/bloom.ts`: the setting, the pyramid geometry, the soft threshold,
 * energy conservation, the flare's emissive gain, NaN/Inf safety, and the
 * GLSL passes agreeing with the mirror's constants.
 */
import { describe, expect, it } from 'vitest';

import {
  BLOOM_BASE_SIZE,
  BLOOM_DEFAULTS,
  BLOOM_MIPS,
  BloomBaseBuilder,
  DOWNSAMPLE_TAPS,
  TENT_TAPS,
  bloomBaseFromHalves,
  bloomBaseSize,
  bloomComposite,
  bloomFactor,
  bloomLevelSizes,
  bloomMips,
  bloomParamsOf,
  bloomPyramid,
  bloomSampleScale,
  bloomUpsampleMix,
  flareEmissiveGain,
  flareGainTable,
  prefilterColour,
  softThresholdScale,
  type BloomImage,
} from '@/render/bloom';
import { FLARE_SUN, FLARE_WATER4, FLARE_WATER5 } from '@/render/flare';
import { floatToHalf } from '@/render/half';
import {
  BLOOM_DOWNSAMPLE_FRAGMENT,
  BLOOM_PREFILTER_FRAGMENT,
  BLOOM_UPSAMPLE_FRAGMENT,
  RESOLVE_FRAGMENT,
} from '@/render/shaders/post';
import { createDefaultDocument } from '@/scene/document';

/** A GL-orientation image with one constant value (rgb) everywhere. */
function constantImage(width: number, height: number, value: number): BloomImage {
  const data = new Float32Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) data.set([value, value, value, 1], i * 4);
  return { width, height, data };
}

function sumChannel(image: BloomImage, channel = 0): number {
  let sum = 0;
  for (let i = 0; i < image.width * image.height; i += 1) sum += image.data[i * 4 + channel]!;
  return sum;
}

function allFinite(values: ArrayLike<number>): boolean {
  for (let i = 0; i < values.length; i += 1) if (!Number.isFinite(values[i]!)) return false;
  return true;
}

describe('bloom setting', () => {
  it('defaults to a subtle, threshold-free, balanced bloom', () => {
    expect(createDefaultDocument().settings.bloom).toEqual([0.04, 0, 1]);
    expect(bloomParamsOf(createDefaultDocument().settings.bloom)).toEqual(BLOOM_DEFAULTS);
  });

  it('clamps out-of-range and non-finite values', () => {
    expect(bloomParamsOf([2, -1, 99])).toEqual({ intensity: 1, threshold: 0, radius: 8 });
    expect(bloomParamsOf([Number.NaN, Infinity, null])).toEqual(BLOOM_DEFAULTS);
    expect(bloomParamsOf(undefined)).toEqual(BLOOM_DEFAULTS);
  });
});

describe('bloom pyramid geometry', () => {
  it('starts at half size or below with a base near BLOOM_BASE_SIZE', () => {
    expect(bloomFactor(640, 480)).toBe(2);
    expect(bloomFactor(1920, 1080)).toBe(2);
    expect(bloomFactor(8192, 8192)).toBe(Math.ceil(8192 / BLOOM_BASE_SIZE));
    for (const [w, h] of [
      [8192, 8192],
      [4096, 2304],
      [12000, 300],
    ] as const) {
      const base = bloomBaseSize(w, h, bloomFactor(w, h));
      expect(Math.max(base.width, base.height)).toBeLessThanOrEqual(BLOOM_BASE_SIZE);
      expect(Math.max(base.width, base.height)).toBeGreaterThan(BLOOM_BASE_SIZE / 2);
    }
  });

  it('takes its depth from the quality tier and halves each level', () => {
    expect(bloomMips('low')).toBe(4);
    expect(bloomMips('mid')).toBe(5);
    expect(bloomMips('high')).toBe(6);
    expect(BLOOM_MIPS.high).toBe(6);
    expect(bloomLevelSizes(101, 50, 4)).toEqual([
      { width: 101, height: 50 },
      { width: 51, height: 25 },
      { width: 26, height: 13 },
      { width: 13, height: 7 },
    ]);
    expect(bloomLevelSizes(2, 1, 6)).toEqual([
      { width: 2, height: 1 },
      { width: 1, height: 1 },
    ]);
  });

  it('maps an output pixel to the base the same way for any supersampling', () => {
    // 2× supersampled frame 200 wide, factor 4: base 50; output pixel centre
    // 50.5 is source 101, base 25.25, i.e. 25.25 / 50.
    const [sx] = bloomSampleScale({ width: 50, height: 50 }, 2, 4);
    expect(50.5 * sx).toBeCloseTo(25.25 / 50, 12);
  });
});

describe('soft threshold', () => {
  it('is the identity at threshold 0', () => {
    for (const peak of [1e-4, 0.5, 1, 30]) expect(softThresholdScale(peak, 0)).toBe(1);
    expect(softThresholdScale(0, 0)).toBe(0);
  });

  it('removes light below the knee, keeps peak − threshold above it, and is monotone', () => {
    const t = 1;
    expect(softThresholdScale(0.4, t)).toBe(0); // below threshold − knee (0.5)
    expect(softThresholdScale(4, t) * 4).toBeCloseTo(3, 5);
    let previous = 0;
    for (let peak = 0.01; peak < 4; peak += 0.01) {
      const out = softThresholdScale(peak, t) * peak;
      expect(out).toBeGreaterThanOrEqual(previous - 1e-6);
      // Continuous: no jump between neighbouring samples.
      expect(out - previous).toBeLessThan(0.02);
      previous = out;
    }
  });
});

describe('bloom energy', () => {
  it('keeps a centred impulse’s energy through the whole pyramid', () => {
    const base = constantImage(256, 192, 0);
    base.data.set([1000, 500, 250, 1], (96 * 256 + 128) * 4);
    for (const radius of [0, 1, 4]) {
      const bloom = bloomPyramid(base, 6, radius);
      // Within 1 %: only the clamp-to-edge taps of the coarsest levels lose a little.
      expect(Math.abs(sumChannel(bloom, 0) - 1000) / 1000).toBeLessThan(0.01);
      expect(Math.abs(sumChannel(bloom, 1) - 500) / 500).toBeLessThan(0.01);
      // Radius 0 is the base itself; any spread moves light off the peak.
      const peak = Math.max(...bloom.data.filter((_, i) => i % 4 === 0));
      if (radius === 0) expect(peak).toBe(1000);
      else expect(peak).toBeLessThan(1000);
    }
    const tight = bloomPyramid(base, 6, 0);
    const wide = bloomPyramid(base, 6, 4);
    const peak = (image: BloomImage) => image.data[(96 * 256 + 128) * 4]!;
    expect(peak(wide)).toBeLessThan(peak(tight));
  });

  it('leaves a flat field flat, so the mix keeps the total light at threshold 0', () => {
    const flat = constantImage(40, 30, 2.5);
    const bloom = bloomPyramid(flat, 5, 1);
    for (let i = 0; i < 40 * 30; i += 1) expect(bloom.data[i * 4]!).toBeCloseTo(2.5, 5);
    expect(bloomComposite(2.5, 2.5, 0.04)).toBeCloseTo(2.5, 12);
  });

  it('thresholds before the pyramid: dim light does not bloom', () => {
    const width = 16;
    const height = 16;
    const halves = new Uint16Array(width * height * 4);
    for (let i = 0; i < width * height; i += 1) {
      const value = i === 8 * 16 + 8 ? 20 : 0.3;
      halves.set(
        [floatToHalf(value), floatToHalf(value), floatToHalf(value), floatToHalf(1)],
        i * 4,
      );
    }
    const open = bloomBaseFromHalves(halves, width, height, 2, 1, 0);
    const gated = bloomBaseFromHalves(halves, width, height, 2, 1, 1);
    // Threshold 0: the base is the box average (energy / 4 per block).
    expect(sumChannel(open)).toBeCloseTo((255 * 0.3 + 20) / 4, 1);
    // Threshold 1: only the bright block survives, minus the threshold.
    let lit = 0;
    for (let i = 0; i < 64; i += 1) if (gated.data[i * 4]! > 0) lit += 1;
    expect(lit).toBe(1);
    const block = (20 + 3 * 0.3) / 4;
    expect(sumChannel(gated)).toBeCloseTo(block - 1, 3);
  });

  it('scales the base by the exposure before the threshold', () => {
    const halves = new Uint16Array([floatToHalf(0.5), floatToHalf(0.5), floatToHalf(0.5), 0]);
    expect(bloomBaseFromHalves(halves, 1, 1, 2, 1, 1).data[0]).toBe(0);
    expect(bloomBaseFromHalves(halves, 1, 1, 2, 8, 1).data[0]).toBeCloseTo(3, 4);
  });
});

describe('emissive flare', () => {
  it('turns the flare attributes into a bounded emissive gain', () => {
    expect(flareEmissiveGain(0, 50)).toBe(0);
    expect(flareEmissiveGain(80, 5)).toBeCloseTo(1.6, 10);
    expect(flareEmissiveGain(80, 10)).toBeCloseTo(3.2, 10);
    expect(flareEmissiveGain(100, 0)).toBeCloseTo(0.4, 10); // radius 0 → 1
    expect(flareEmissiveGain(255, 255)).toBe(16);
  });

  it('makes the default water and sun slots glow, and nothing else', () => {
    const gains = flareGainTable(createDefaultDocument().colours.slots);
    expect(gains).not.toBeNull();
    const glowing = [...gains!.keys()].filter((slot) => gains![slot]! > 0);
    expect(glowing).toEqual(expect.arrayContaining([FLARE_WATER4, FLARE_WATER5, FLARE_SUN]));
    const none = createDefaultDocument().colours.slots.map((slot) => ({
      ...slot,
      attributes: { ...slot.attributes, flare_intensity: 0 },
    }));
    expect(flareGainTable(none)).toBeNull();
  });

  it('adds the slot’s radiance × gain to the base, after the threshold', () => {
    const halves = new Uint16Array(4 * 4);
    for (let i = 0; i < 4; i += 1) {
      halves.set([floatToHalf(0.5), floatToHalf(0.5), floatToHalf(0.5), floatToHalf(1)], i * 4);
    }
    const slots = new Uint8Array([7, 0, 0, 0]);
    const gains = new Float32Array(256);
    gains[7] = 2;
    const base = bloomBaseFromHalves(halves, 2, 2, 2, 1, 1, slots, gains);
    // The average 0.5 is under the threshold; the emissive term (0.5·2)/4 is not.
    expect(base.data[0]).toBeCloseTo(0.25, 5);
    const without = bloomBaseFromHalves(halves, 2, 2, 2, 1, 1, slots, null);
    expect(without.data[0]).toBe(0);
  });
});

describe('float safety', () => {
  it('never lets NaN or Inf into the base or the pyramid', () => {
    const width = 24;
    const height = 20;
    const halves = new Uint16Array(width * height * 4);
    const extremes = [0x7e00, 0x7c00, 0xfc00, 0x7bff, 0x8001, floatToHalf(1e30), floatToHalf(-5)];
    for (let i = 0; i < halves.length; i += 1) halves[i] = extremes[i % extremes.length]!;
    const slots = new Uint8Array(width * height).fill(3);
    const gains = new Float32Array(256).fill(16);
    const base = bloomBaseFromHalves(halves, width, height, 3, 64, 0.5, slots, gains);
    expect(allFinite(base.data)).toBe(true);
    const bloom = bloomPyramid(base, 6, 2);
    expect(allFinite(bloom.data)).toBe(true);
    expect(Math.min(...bloom.data)).toBeGreaterThanOrEqual(0);
    expect(prefilterColour([Number.NaN, Infinity, -1], [Infinity, Number.NaN, 2], 0)).toEqual([
      65504, 65504, 2,
    ]);
  });

  it('counts only the pixels a partial edge block covers', () => {
    const builder = new BloomBaseBuilder(3, 1, 2, null);
    const row = new Uint16Array(12);
    for (let x = 0; x < 3; x += 1) row[x * 4] = floatToHalf(x === 2 ? 4 : 0);
    builder.addRow(0, row, null);
    const base = builder.finish(1, 0);
    expect(base.width).toBe(2);
    expect(base.data[4]).toBe(4); // the right block has one pixel: its value, not half
  });
});

describe('bloom shaders', () => {
  it('compile the resolve’s bloom arm only under BLOOM, on texture unit 1', () => {
    expect(RESOLVE_FRAGMENT).toMatch(/#if BLOOM\n[^#]*uniform sampler2D uBloom;/);
    expect(RESOLVE_FRAGMENT).not.toContain('#ifdef');
  });

  it('use the mirror’s filter weights', () => {
    expect(DOWNSAMPLE_TAPS.reduce((sum, [, , w]) => sum + w, 0)).toBeCloseTo(1, 12);
    expect(TENT_TAPS.reduce((sum, [, , w]) => sum + w, 0)).toBeCloseTo(1, 12);
    for (const weight of ['0.125', '0.03125', '0.0625']) {
      expect(BLOOM_DOWNSAMPLE_FRAGMENT).toContain(`* ${weight};`);
    }
    expect(BLOOM_UPSAMPLE_FRAGMENT).toContain('mix(fine, tent / 16.0, uMix)');
    expect(BLOOM_PREFILTER_FRAGMENT).toContain('4.0 * (intensity / 100.0) * radius / 10.0');
    expect(bloomUpsampleMix(1)).toBe(0.5);
    expect(bloomUpsampleMix(0)).toBe(0);
  });
});
