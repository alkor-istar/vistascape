/**
 * The float final path (`render/floatFrame.ts`, `render/half.ts`): half
 * conversion, the float AA reduce against the 8-bit one, NaN/Inf safety,
 * tile-seam continuity of the reduce, the bloom base and the tiled resolve,
 * and the memory budget at a 4096² output.
 */
import { describe, expect, it } from 'vitest';

import {
  BloomBaseBuilder,
  bloomBaseSize,
  bloomComposite,
  bloomFactor,
  bloomPyramid,
  bloomSampleScale,
  sampleBilinear,
  type BloomImage,
} from '@/render/bloom';
import {
  FLOAT_FRAME_BUDGET_BYTES,
  FloatFrameReducer,
  floatFrameMemory,
  frameTileHalves,
  placeDisplayTile,
} from '@/render/floatFrame';
import { HALF_MAX, floatToHalf, halfBitsToFloat, halfRadianceTable } from '@/render/half';
import { downsampleFrame, tileGrid, type AntialiasFilter } from '@/render/tiles';

/** A deterministic pseudo-random stream (no Math.random in tests). */
function stream(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

/** Feed a top-down half frame through `tileGrid` tiles (bottom-up tile rows, like readPixels). */
function feedTiles(
  reducer: FloatFrameReducer,
  frame: Uint16Array,
  width: number,
  height: number,
  limit: number,
  slots: Uint8Array | null = null,
): void {
  for (const tile of tileGrid(width, height, limit)) {
    const halves = new Uint16Array(tile.width * tile.height * 4);
    const tileSlots = slots ? new Uint8Array(tile.width * tile.height) : null;
    for (let row = 0; row < tile.height; row += 1) {
      const glRow = tile.y + row;
      if (glRow >= height) continue;
      const topDown = height - 1 - glRow;
      for (let column = 0; column < tile.width; column += 1) {
        const x = tile.x + column;
        if (x >= width) continue;
        const source = (topDown * width + x) * 4;
        halves.set(frame.subarray(source, source + 4), (row * tile.width + column) * 4);
        if (tileSlots && slots) tileSlots[row * tile.width + column] = slots[topDown * width + x]!;
      }
    }
    reducer.addTile(tile, halves, tileSlots);
  }
}

function allFiniteHalves(halves: Uint16Array): boolean {
  for (const bits of halves) if ((bits & 0x7c00) === 0x7c00) return false;
  return true;
}

describe('half conversion', () => {
  it('round-trips every finite half exactly', () => {
    for (let bits = 0; bits < 65536; bits += 1) {
      if ((bits & 0x7c00) === 0x7c00) continue;
      expect(floatToHalf(halfBitsToFloat(bits))).toBe(bits);
    }
  });

  it('encodes the edge cases', () => {
    expect(floatToHalf(0)).toBe(0);
    expect(floatToHalf(1)).toBe(0x3c00);
    expect(floatToHalf(HALF_MAX)).toBe(0x7bff);
    expect(floatToHalf(65520)).toBe(0x7c00); // rounds up to Inf
    expect(floatToHalf(Infinity)).toBe(0x7c00);
    expect(floatToHalf(Number.NaN)).toBe(0x7e00);
    expect(floatToHalf(2 ** -24)).toBe(1); // smallest subnormal
    expect(floatToHalf(2 ** -26)).toBe(0); // under half of it
    expect(floatToHalf(1 + 2 ** -11)).toBe(0x3c00); // tie → even
  });

  it('decodes NaN, Inf and negatives as safe radiance', () => {
    const table = halfRadianceTable();
    expect(table[0x7e00]).toBe(0);
    expect(table[0x7c00]).toBe(HALF_MAX);
    expect(table[0xfc00]).toBe(0);
    expect(table[floatToHalf(-3)]).toBe(0);
    expect(table[0x3c00]).toBe(1);
  });
});

describe('float reduce', () => {
  const cases: [number, AntialiasFilter][] = [
    [1, 'box'],
    [2, 'box'],
    [2, 'gaussian'],
    [4, 'box'],
  ];

  it.each(cases)(
    'matches the 8-bit reduce within 1 LSB on display-range input (×%i %s)',
    (factor, filter) => {
      const width = 13;
      const height = 9;
      const sourceWidth = width * factor;
      const sourceHeight = height * factor;
      const random = stream(factor * 31 + filter.length);
      const bytes = new Uint8Array(sourceWidth * sourceHeight * 4);
      for (let i = 0; i < bytes.length; i += 1)
        bytes[i] = i % 4 === 3 ? 255 : Math.floor(random() * 256);
      const halves = new Uint16Array(bytes.length);
      for (let i = 0; i < bytes.length; i += 1) halves[i] = floatToHalf(bytes[i]! / 255);
      const reducer = new FloatFrameReducer({ width, height, factor, filter });
      feedTiles(reducer, halves, sourceWidth, sourceHeight, 7);
      expect(reducer.complete).toBe(true);
      const expected = downsampleFrame(bytes, width, height, factor, filter);
      for (let i = 0; i < expected.length; i += 1) {
        const value = Math.round(halfBitsToFloat(reducer.output[i]!) * 255);
        expect(Math.abs(value - expected[i]!)).toBeLessThanOrEqual(1);
      }
    },
  );

  it('never writes NaN or Inf, whatever the tiles hold', () => {
    const width = 10;
    const height = 6;
    const factor = 2;
    const extremes = [0x7e00, 0x7c00, 0xfc00, 0x7bff, floatToHalf(-1), floatToHalf(1e9), 0x7fff];
    const frame = new Uint16Array(width * factor * height * factor * 4);
    for (let i = 0; i < frame.length; i += 1) frame[i] = extremes[i % extremes.length]!;
    for (const filter of ['box', 'gaussian'] as const) {
      const bloom = new BloomBaseBuilder(
        width * factor,
        height * factor,
        3,
        new Float32Array(256).fill(16),
      );
      const reducer = new FloatFrameReducer({ width, height, factor, filter, bloom });
      feedTiles(
        reducer,
        frame,
        width * factor,
        height * factor,
        5,
        new Uint8Array(width * height * 4).fill(9),
      );
      expect(allFiniteHalves(reducer.output)).toBe(true);
      const base = bloom.finish(64, 0);
      expect(base.data.every(Number.isFinite)).toBe(true);
      expect(bloomPyramid(base, 5, 1).data.every(Number.isFinite)).toBe(true);
    }
  });
});

describe('tile seams', () => {
  /** A smooth HDR frame with a few very bright points (glints), top-down halves. */
  function hdrFrame(width: number, height: number): { halves: Uint16Array; slots: Uint8Array } {
    const halves = new Uint16Array(width * height * 4);
    const slots = new Uint8Array(width * height);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const glint = (x * 7 + y * 13) % 97 === 0;
        const r = glint ? 400 : 0.2 + 0.1 * Math.sin(x / 9);
        const g = glint ? 300 : 0.3 + 0.1 * Math.cos(y / 7);
        const b = glint ? 200 : 0.5;
        halves.set(
          [floatToHalf(r), floatToHalf(g), floatToHalf(b), floatToHalf(1)],
          (y * width + x) * 4,
        );
        slots[y * width + x] = glint ? 0x36 : 1;
      }
    }
    return { halves, slots };
  }

  it('gives the same float frame and bloom base for any tile size', () => {
    const width = 61;
    const height = 47;
    const factor = 2;
    const { halves, slots } = hdrFrame(width * factor, height * factor);
    const gains = new Float32Array(256);
    gains[0x36] = 1.6;
    const run = (limit: number) => {
      const bloom = new BloomBaseBuilder(width * factor, height * factor, 4, gains);
      const reducer = new FloatFrameReducer({ width, height, factor, filter: 'gaussian', bloom });
      feedTiles(reducer, halves, width * factor, height * factor, limit, slots);
      expect(reducer.complete).toBe(true);
      return { frame: reducer.output, base: bloom.finish(1, 0) };
    };
    const whole = run(4096);
    for (const limit of [16, 33, 50]) {
      const tiled = run(limit);
      expect(tiled.frame).toEqual(whole.frame);
      // Float sums in a different order: equal to float32 rounding.
      for (let i = 0; i < whole.base.data.length; i += 1) {
        expect(tiled.base.data[i]).toBeCloseTo(whole.base.data[i]!, 4);
      }
    }
  });

  it('resolves output tiles with the bloom at their frame position: tiled equals untiled', () => {
    const width = 70;
    const height = 50;
    const supersample = 2;
    const { halves } = hdrFrame(width * supersample, height * supersample);
    const reducer = new FloatFrameReducer({
      width,
      height,
      factor: supersample,
      filter: 'box',
      bloom: new BloomBaseBuilder(
        width * supersample,
        height * supersample,
        bloomFactor(140, 100),
        null,
      ),
    });
    feedTiles(reducer, halves, width * supersample, height * supersample, 4096);
    const factor = bloomFactor(width * supersample, height * supersample);
    const bloom = bloomPyramid(reducer.bloom!.finish(1, 0), 4, 1);
    expect([bloom.width, bloom.height]).toEqual(
      Object.values(bloomBaseSize(width * supersample, height * supersample, factor)),
    );
    const scale = bloomSampleScale(bloom, supersample, factor);
    const table = halfRadianceTable();
    // The CPU mirror of the resolve's bloom arm for one output tile (GL
    // orientation): fragCoord = pixel + 0.5, plus the tile's origin.
    const resolveTile = (tile: { x: number; y: number; width: number; height: number }) => {
      const source = frameTileHalves(reducer.output, width, height, {
        ...tile,
        frameWidth: width,
        frameHeight: height,
      });
      const out = new Uint8Array(tile.width * tile.height * 4);
      const tap = new Float32Array(3);
      for (let row = 0; row < tile.height; row += 1) {
        for (let column = 0; column < tile.width; column += 1) {
          const i = (row * tile.width + column) * 4;
          sampleBilinear(
            bloom as BloomImage,
            (column + 0.5 + tile.x) * scale[0],
            (row + 0.5 + tile.y) * scale[1],
            tap,
          );
          for (let c = 0; c < 3; c += 1) {
            const v = bloomComposite(table[source[i + c]!]!, tap[c]!, 0.5);
            out[i + c] = Math.round(Math.min(1, v) * 255);
          }
          out[i + 3] = 255;
        }
      }
      return out;
    };
    const whole = new Uint8Array(width * height * 4);
    const full = { x: 0, y: 0, width, height, frameWidth: width, frameHeight: height };
    placeDisplayTile(whole, width, height, full, resolveTile(full));
    const tiled = new Uint8Array(width * height * 4);
    for (const tile of tileGrid(width, height, 16)) {
      placeDisplayTile(tiled, width, height, tile, resolveTile(tile));
    }
    expect(tiled).toEqual(whole);
  });
});

describe('memory at 4096²', () => {
  it('estimates the reducer’s own peak', () => {
    const width = 512;
    const height = 384;
    const factor = 2;
    const tileLimit = 256;
    const sourceWidth = width * factor;
    const sourceHeight = height * factor;
    const fbase = bloomFactor(sourceWidth, sourceHeight);
    const base = bloomBaseSize(sourceWidth, sourceHeight, fbase);
    const bloom = new BloomBaseBuilder(sourceWidth, sourceHeight, fbase, new Float32Array(256));
    const reducer = new FloatFrameReducer({ width, height, factor, filter: 'gaussian', bloom });
    feedTiles(
      reducer,
      new Uint16Array(sourceWidth * sourceHeight * 4),
      sourceWidth,
      sourceHeight,
      tileLimit,
      new Uint8Array(sourceWidth * sourceHeight),
    );
    const estimate = floatFrameMemory({
      width,
      height,
      factor,
      tileLimit,
      baseWidth: base.width,
      baseHeight: base.height,
    });
    // The reducer holds the frame, the band and the base accumulator (24 B per
    // base pixel); the prefiltered copy is made after it is done.
    expect(estimate.bloom).toBe(base.width * base.height * 40);
    const held = estimate.frame + estimate.band + base.width * base.height * 24;
    expect(reducer.peakBytes).toBeLessThanOrEqual(held);
    // …and is not a loose bound: within 15 % of the reducer's real peak.
    expect(reducer.peakBytes).toBeGreaterThan(held * 0.85);
  });

  it('stays within the budget at a 4096² output, up to 4× supersampling', () => {
    for (const factor of [1, 2, 4]) {
      const source = 4096 * factor;
      const fbase = bloomFactor(source, source);
      const base = bloomBaseSize(source, source, fbase);
      const memory = floatFrameMemory({
        width: 4096,
        height: 4096,
        factor,
        tileLimit: 800,
        baseWidth: base.width,
        baseHeight: base.height,
      });
      expect(memory.frame).toBe(4096 * 4096 * 8); // 134 MB of halves
      expect(memory.total).toBeLessThanOrEqual(FLOAT_FRAME_BUDGET_BYTES);
    }
    // The documented figure: about 300 MB with 2× antialiasing.
    const aa = floatFrameMemory({
      width: 4096,
      height: 4096,
      factor: 2,
      tileLimit: 800,
      baseWidth: 911,
      baseHeight: 911,
    });
    expect(aa.total / 1e6).toBeGreaterThan(250);
    expect(aa.total / 1e6).toBeLessThan(320);
  });
});
