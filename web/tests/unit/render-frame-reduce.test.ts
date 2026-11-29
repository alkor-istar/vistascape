import { describe, expect, it } from 'vitest';

import { applyDither, resetDitherTables, type DitherOptions } from '@/render/dither';
import { FrameReducer } from '@/render/frameReduce';
import { floatToRgba8, halfFloatToRgba8, halfToFloat } from '@/render/gpu/resources';
import { downsampleFrame, tileGrid, type AntialiasFilter, type RenderTile } from '@/render/tiles';

/** A deterministic pseudo-random frame (values span 0..255, incl. the clamps). */
function frame(width: number, height: number, seed: number): Uint8Array {
  const out = new Uint8Array(width * height * 4);
  let state = seed | 0;
  for (let i = 0; i < out.length; i += 1) {
    state = (Math.imul(state, 1103515245) + 12345) | 0;
    out[i] = (state >>> 16) & 0xff;
  }
  return out;
}

/** The pre-banding pipeline: dither the whole frame, then reduce it. */
function wholeFrame(
  source: Uint8Array,
  width: number,
  height: number,
  factor: number,
  filter: AntialiasFilter,
  dither: DitherOptions | null,
): Uint8Array {
  const samples = dither ? applyDither(source, width * factor, height * factor, dither) : source;
  return factor > 1 ? downsampleFrame(samples, width, height, factor, filter) : samples;
}

/** A tile's bottom-up pixels, as `readPixels` returns them (overhang zeroed). */
function tilePixels(source: Uint8Array, tile: RenderTile): Uint8Array {
  const out = new Uint8Array(tile.width * tile.height * 4);
  for (let row = 0; row < tile.height; row += 1) {
    const bottomUp = tile.y + row;
    if (bottomUp >= tile.frameHeight) continue;
    const topDown = tile.frameHeight - 1 - bottomUp;
    for (let x = 0; x < tile.width; x += 1) {
      if (tile.x + x >= tile.frameWidth) continue;
      const from = (topDown * tile.frameWidth + tile.x + x) * 4;
      out.set(source.subarray(from, from + 4), (row * tile.width + x) * 4);
    }
  }
  return out;
}

const DITHERS: (DitherOptions | null)[] = [
  null,
  { amount: 100, mode: 1 },
  { amount: 255, mode: 2, seed: 0 },
  { amount: 64, mode: 2, seed: 17 },
];

describe('FrameReducer (banded dither + AA reduce)', () => {
  const sizes: [number, number][] = [
    [7, 5],
    [13, 9],
    [33, 21],
  ];
  const settings: [number, AntialiasFilter][] = [
    [1, 'box'],
    [2, 'box'],
    [2, 'gaussian'],
    [3, 'box'],
    [4, 'box'],
  ];
  for (const [width, height] of sizes) {
    for (const [factor, filter] of settings) {
      it(`matches the whole-frame path at ${width}×${height}, ${factor}× ${filter}`, () => {
        const source = frame(width * factor, height * factor, width * 31 + factor);
        for (const dither of DITHERS) {
          resetDitherTables();
          const expected = wholeFrame(source, width, height, factor, filter, dither);
          for (const limit of [3, 5, 8, 11, 1000]) {
            const tiles = tileGrid(width * factor, height * factor, limit);
            const reducer = new FrameReducer({ width, height, factor, filter, dither });
            for (const tile of tiles) reducer.addTile(tile, tilePixels(source, tile));
            expect(reducer.complete).toBe(true);
            expect(Buffer.from(reducer.output).equals(Buffer.from(expected))).toBe(true);
          }
        }
      });
    }
  }

  it('accepts bands in any order and keeps only the halo rows', () => {
    const width = 19;
    const height = 14;
    for (const [factor, filter] of settings) {
      const sourceHeight = height * factor;
      const source = frame(width * factor, sourceHeight, factor);
      const dither: DitherOptions = { amount: 200, mode: 2, seed: 5 };
      const expected = wholeFrame(source, width, height, factor, filter, dither);
      // Bands of 5 source rows, fed bottom band first then shuffled.
      const bands: number[] = [];
      for (let top = 0; top < sourceHeight; top += 5) bands.push(top);
      for (const order of [
        bands.slice().reverse(),
        [...bands.filter((_, i) => i % 2), ...bands.filter((_, i) => !(i % 2))],
      ]) {
        const reducer = new FrameReducer({ width, height, factor, filter, dither });
        const stride = width * factor * 4;
        for (const top of order) {
          const count = Math.min(5, sourceHeight - top);
          // The reducer dithers in place: hand it a scratch copy.
          reducer.addRows(top, source.slice(top * stride, (top + count) * stride), count);
        }
        expect(reducer.complete).toBe(true);
        expect(Buffer.from(reducer.output).equals(Buffer.from(expected))).toBe(true);
      }
    }
  });
});

describe('RGBA16F readback', () => {
  it('decodes a FLOAT read exactly like the HALF_FLOAT read', () => {
    // Every half value is exact in a float32, so both readback paths must
    // give the same bytes for all 65,536 bit patterns.
    const half = new Uint16Array(65536);
    for (let bits = 0; bits < half.length; bits += 1) half[bits] = bits;
    const floats = new Float32Array(half.length);
    for (let index = 0; index < half.length; index += 1) floats[index] = halfToFloat(half[index]!);
    expect(Buffer.from(floatToRgba8(floats)).equals(Buffer.from(halfFloatToRgba8(half)))).toBe(
      true,
    );
  });
});
