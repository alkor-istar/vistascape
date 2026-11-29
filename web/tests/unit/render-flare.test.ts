/**
 * The per-slot flare post-pass: the decoded integer loop, the
 * whole-frame application and the banded stream the tiled render uses.
 */
import { describe, expect, it } from 'vitest';

import {
  applyFlare,
  clampIntensity,
  clampRadius,
  flareBoost,
  flareDivisor,
  flareFalloff,
  flareTableFromSlots,
  FlareStream,
  FLARE_WATER4,
  FLARE_WATER5,
  type FlareTable,
} from '@/render/flare';

/** A 256-slot colour list with the catalogue's water4/5 attributes. */
function table(): FlareTable {
  const slots = Array.from({ length: 256 }, () => ({
    attributes: { flare_intensity: 0, flare_radius: 0 },
  }));
  slots[FLARE_WATER4] = { attributes: { flare_intensity: 80, flare_radius: 5 } };
  slots[FLARE_WATER5] = { attributes: { flare_intensity: 80, flare_radius: 10 } };
  const result = flareTableFromSlots(slots);
  if (!result) throw new Error('the fixture table must have a flare slot');
  return result;
}

/** A frame of one colour, `width·height` pixels. */
function flat(width: number, height: number, rgb: [number, number, number]): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let index = 0; index < width * height; index += 1) {
    rgba[index * 4] = rgb[0];
    rgba[index * 4 + 1] = rgb[1];
    rgba[index * 4 + 2] = rgb[2];
    rgba[index * 4 + 3] = 255;
  }
  return rgba;
}

describe('flare pass arithmetic', () => {
  it('matches the decoded boost, divisor and rand clamps', () => {
    // R' = R + (G+B)>>4, G' = G + (R'+B)>>4, B' = B + (R'+G')>>4.
    expect(flareBoost(208, 208, 208)).toEqual([234, 235, 237]);
    expect(flareBoost(100, 50, 0)).toEqual([103, 56, 9]);
    // (100 − I)·512/100, floored, never 0.
    expect(flareDivisor(80)).toBe(102);
    expect(flareDivisor(100)).toBe(1);
    expect(flareDivisor(1)).toBe(506);
    expect(clampIntensity(0)).toBe(1);
    expect(clampIntensity(300)).toBe(100);
    expect(clampRadius(0)).toBe(1);
    expect(clampRadius(300)).toBe(100);
  });

  it('builds the falloff table from dy²+dx² (the disc edge is skipped)', () => {
    // r = 2: the four cardinal neighbours are 129, the diagonals 182.
    const falloff = flareFalloff(2);
    const size = 5;
    expect(falloff[2 * size + 2]).toBe(0); // centre
    expect(falloff[2 * size + 1]).toBe(129); // (−1, 0)
    expect(falloff[2 * size + 3]).toBe(129); // (+1, 0)
    expect(falloff[1 * size + 1]).toBe(182); // (−1, −1)
    // r = 1: every neighbour is 257, i.e. outside the disc — the pass is a
    // no-op at radius 1 (the renderer skips i >= 256).
    expect(flareFalloff(1)[1 + 0]).toBe(257);
  });
});

describe('applyFlare', () => {
  it('scatters the boosted source into the live frame, never into itself', () => {
    const width = 5;
    const height = 5;
    const frame = flat(width, height, [100, 100, 100]);
    const sources = new Uint8Array(width * height);
    sources[2 * width + 2] = FLARE_WATER5;
    // Give the centre source the water5 material colour, as a drawn pixel
    // would be: (208,208,208).
    frame[(2 * width + 2) * 4] = 208;
    frame[(2 * width + 2) * 4 + 1] = 208;
    frame[(2 * width + 2) * 4 + 2] = 208;
    // Radius 2 so the expected integer is easy to check.
    const pass = table();
    pass.intensity[FLARE_WATER5] = 80;
    pass.radius[FLARE_WATER5] = 2;
    // The source arrives dithered and the pass reads the live frame.
    applyFlare(frame, sources, width, height, pass);

    // r=2: i5 129 at distance 1, 182 diagonally. S = (234, 235, 237), D = 102.
    // inc = trunc(trunc(S·(256−100)/102)/i5) = 2 (129), 1 (182).
    expect(frame[(1 * width + 2) * 4]! - 100).toBe(2);
    expect(frame[(3 * width + 2) * 4 + 2]! - 100).toBe(2);
    expect(frame[(1 * width + 1) * 4]! - 100).toBe(1);
    // The source pixel is not its own dst: it keeps its colour.
    expect(frame[(2 * width + 2) * 4]).toBe(208);
    expect(frame[(2 * width + 2) * 4 + 1]).toBe(208);
    expect(frame[(2 * width + 2) * 4 + 2]).toBe(208);
  });

  it('skips slots with no intensity and sources whose boost stays dark', () => {
    const width = 3;
    const height = 3;
    const frame = flat(width, height, [100, 100, 100]);
    const sources = new Uint8Array(width * height);
    // Slot 0x33 (water1) has no flare attribute in the catalogue.
    sources[4] = 0x33;
    applyFlare(frame, sources, width, height, table());
    expect(Array.from(frame)).toEqual(Array.from(flat(width, height, [100, 100, 100])));

    // A water5 pixel that is dark: max boosted <= 0x40 skips it. B=0, G=1,
    // R=1 → 1 + (1+0)>>4 = 1, all <= 64.
    frame.fill(0);
    frame[4 * 4] = 1;
    frame[4 * 4 + 1] = 1;
    frame[4 * 4 + 2] = 0;
    frame[4 * 4 + 3] = 255;
    sources[4] = FLARE_WATER5;
    applyFlare(frame, sources, width, height, table());
    expect(frame[4 * 4]).toBe(1);
    expect(frame[0]).toBe(0);
  });

  it('accumulates overlapping sources in row-major order (the live buffer)', () => {
    const width = 7;
    const height = 7;
    const frame = flat(width, height, [90, 90, 90]);
    const sources = new Uint8Array(width * height);
    for (const [x, y] of [
      [2, 3],
      [4, 3],
    ] as const) {
      sources[y * width + x] = FLARE_WATER4;
      frame[(y * width + x) * 4] = 170;
      frame[(y * width + x) * 4 + 1] = 180;
      frame[(y * width + x) * 4 + 2] = 190;
    }
    applyFlare(frame, sources, width, height, table());
    // The pixel between the two sources receives both, the left source first;
    // the second update reads the already-brightened value, so its increment is
    // smaller than the first one's.
    const between = (3 * width + 3) * 4;
    expect(frame[between]!).toBeGreaterThan(90);
    expect(frame[between]!).toBeLessThan(255);
  });
});

describe('FlareStream', () => {
  /** A deterministic noisy frame with a few glowing slots. */
  function fixture(width: number, height: number) {
    const frame = new Uint8Array(width * height * 4);
    const sources = new Uint8Array(width * height);
    let state = 0x12345678;
    const next = () => {
      state = (Math.imul(state, 0x41c64e6d) + 0x3039) | 0;
      return (state >>> 16) & 0xff;
    };
    for (let index = 0; index < width * height; index += 1) {
      frame[index * 4] = next();
      frame[index * 4 + 1] = next();
      frame[index * 4 + 2] = next();
      frame[index * 4 + 3] = 255;
      const roll = next();
      sources[index] = roll < 8 ? FLARE_WATER5 : roll < 24 ? FLARE_WATER4 : roll < 40 ? 0x33 : 0;
    }
    return { frame, sources };
  }

  it('matches the whole-frame pass when bands arrive top-down', () => {
    const width = 23;
    const height = 17;
    const { frame, sources } = fixture(width, height);
    const whole = frame.slice();
    applyFlare(whole, sources, width, height, table());

    const reduced = new Uint8Array(frame.length);
    let emitted = 0;
    const stream = new FlareStream(table(), width, height, (top, rows, count) => {
      // Rows must arrive top-down and contiguous, covering the frame.
      expect(top).toBe(emitted);
      reduced.set(rows.subarray(0, count * width * 4), top * width * 4);
      emitted += count;
    });
    const stride = width * 4;
    for (let top = 0; top < height; top += 4) {
      const count = Math.min(4, height - top);
      stream.addRows(
        top,
        frame.subarray(top * stride, (top + count) * stride),
        sources.subarray(top * width, (top + count) * width),
        count,
      );
    }
    stream.finish();
    expect(emitted).toBe(height);
    expect(Array.from(reduced)).toEqual(Array.from(whole));
  });

  it('handles a frame shorter than the glow radius', () => {
    const width = 4;
    const height = 3;
    const { frame, sources } = fixture(width, height);
    const whole = frame.slice();
    applyFlare(whole, sources, width, height, table());
    let emitted = 0;
    const reduced = new Uint8Array(frame.length);
    const stream = new FlareStream(table(), width, height, (top, rows, count) => {
      reduced.set(rows.subarray(0, count * width * 4), top * width * 4);
      emitted += count;
    });
    stream.addRows(0, frame, sources, height);
    stream.finish();
    expect(emitted).toBe(height);
    expect(Array.from(reduced)).toEqual(Array.from(whole));
  });
});
