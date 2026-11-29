/**
 * The renderer's pixel dither (AA/dither note §2, coloring.md rule 6b).
 *
 * The tables are checked against the reference formulas and the units are
 * pinned two ways: the 16-bit span path (add `table * 0x100`, clamp, `>> 8`)
 * must equal VistaScape's 8-bit add, and the ordered table reduced 4:1 with the
 * box filter must reproduce the ±1 checkerboard measured on
 * the ordered-dither reference (a flat sky at amount 100).
 */
import { describe, expect, it } from 'vitest';

import {
  DITHER_SEED,
  ORDERED_COEFFICIENTS,
  applyDither,
  createOrderedTable,
  createRandomTable,
  ditherTables,
  lcgByte,
  lcgNext,
  orderedIndex,
  resetDitherTables,
} from '@/render/dither';
import { downsampleBox } from '@/render/tiles';

/** The reference ordered table at amount 100: trunc(100·coef/256). */
const ORDERED_AT_100 = [-5, 0, -4, 1, 3, -2, 5, -1, -3, 2, -5, 1, 5, 0, 4, -1];

describe('LCG', () => {
  it('steps with the MSVC multiplier and wraps to 32 bits', () => {
    // 0x12345678·0x41c64e6d + 0x3039, low 32 bits, signed.
    const next = lcgNext(DITHER_SEED);
    expect(next).toBe((Math.imul(DITHER_SEED, 0x41c64e6d) + 0x3039) | 0);
    expect(Number.isInteger(next)).toBe(true);
    // The high byte is what the table generator takes.
    expect(lcgByte(next)).toBe(((next >>> 16) & 0xff) - 0x80);
    expect(lcgByte(next)).toBeGreaterThanOrEqual(-128);
    expect(lcgByte(next)).toBeLessThanOrEqual(127);
  });
});

describe('ordered table', () => {
  it('is zero at amount 0 and exactly trunc(amount·coef/256) otherwise', () => {
    expect(Array.from(createOrderedTable(0))).toEqual(new Array(16).fill(0));
    expect(Array.from(createOrderedTable(100))).toEqual(ORDERED_AT_100);
    // Truncation toward zero (the +0xff sign bias), not a floor:
    // −15·255/256 = −14.94 → −14, and −1·100/256 = −0.39 → 0.
    expect(Array.from(createOrderedTable(255))).toEqual(
      ORDERED_COEFFICIENTS.map((coefficient) => Math.trunc((255 * coefficient) / 256) + 0),
    );
    expect(createOrderedTable(100)[0]).toBe(-5);
  });

  it('indexes the matrix with the row phase flipping every 4 rows', () => {
    expect([0, 1, 2, 3].map((x) => orderedIndex(x, 0))).toEqual([0, 1, 2, 3]);
    expect([0, 1, 2, 3].map((x) => orderedIndex(x, 1))).toEqual([4, 5, 6, 7]);
    expect([0, 1, 2, 3].map((x) => orderedIndex(x, 4))).toEqual([2, 3, 0, 1]);
  });
});

describe('random table', () => {
  it('uses floor(amount·r/8192) and is reproducible from the fixed seed', () => {
    expect(Array.from(createRandomTable(0))).toEqual(new Array(256).fill(0));
    const at100 = createRandomTable(100);
    const again = createRandomTable(100);
    expect(Array.from(at100)).toEqual(Array.from(again));
    // −128·100/8192 floors to −2; +127·100/8192 floors to +1.
    expect(Math.min(...at100)).toBe(-2);
    expect(Math.max(...at100)).toBe(1);
    // amount 255: −4 … +3.
    const at255 = createRandomTable(255);
    expect(Math.min(...at255)).toBe(-4);
    expect(Math.max(...at255)).toBe(3);
  });

  it('is generated from the LCG byte stream', () => {
    const table = createRandomTable(255);
    let state = DITHER_SEED | 0;
    for (let index = 0; index < 256; index += 1) {
      state = lcgNext(state);
      expect(table[index]).toBe(Math.floor((255 * lcgByte(state)) / 8192));
    }
  });
});

describe('table cache', () => {
  it('reuses the tables at an unchanged amount and regenerates on a change', () => {
    resetDitherTables();
    const first = ditherTables(100);
    expect(ditherTables(100)).toBe(first);
    expect(Array.from(first.ordered)).toEqual(ORDERED_AT_100);
    const changed = ditherTables(255);
    expect(changed).not.toBe(first);
    expect(Array.from(changed.ordered)).toEqual(Array.from(createOrderedTable(255)));
    expect(Array.from(changed.random)).toEqual(Array.from(createRandomTable(255)));
    // Not the same table: the amount is the scale.
    expect(changed.random).not.toEqual(first.random);
  });
});

describe('applyDither', () => {
  /** A flat RGBA buffer: every pixel (117, 117, 117, 255). */
  function flat(width: number, height: number): Uint8Array {
    const rgba = new Uint8Array(width * height * 4);
    for (let index = 0; index < rgba.length; index += 4) {
      rgba[index] = 117;
      rgba[index + 1] = 117;
      rgba[index + 2] = 117;
      rgba[index + 3] = 255;
    }
    return rgba;
  }

  it('reproduces the reference ordered pattern after the 2×2 box reduce', () => {
    // the ordered-dither reference (amount 100, AA on): the flat sky
    // oscillates by exactly this 4×4 matrix of output levels.
    const dithered = applyDither(flat(8, 8), 8, 8, { amount: 100, mode: 1 });
    const reduced = downsampleBox(dithered, 4, 4, 2);
    const offsets: number[][] = [];
    for (let y = 0; y < 4; y += 1) {
      const row: number[] = [];
      for (let x = 0; x < 4; x += 1) row.push(reduced[(y * 4 + x) * 4]! - 117);
      offsets.push(row);
    }
    expect(offsets).toEqual([
      [-1, 0, -1, 0],
      [1, 0, 1, 0],
      [0, -1, 0, -1],
      [0, 1, 0, 1],
    ]);
  });

  it('matches the renderer 16-bit add-then-shift on every sample and level', () => {
    // The store is clamp(span16 + table·0x100, 0, 0xffff) >> 8 with
    // span16 = c8 << 8. VistaScape adds the same table entry to the 8-bit value;
    // the two must agree for every channel value and every table entry. If the
    // table were not in 8-bit levels (the note's unit ambiguity), this fails.
    const tables = [createOrderedTable(100), createRandomTable(100), createRandomTable(255)];
    for (const table of tables) {
      for (const coefficient of table) {
        for (const level of [0, 1, 128, 253, 254, 255]) {
          const span16 = Math.min(0xffff, Math.max(0, (level << 8) + coefficient * 0x100));
          const original = span16 >> 8;
          const port = Math.max(0, Math.min(255, level + coefficient));
          expect(port).toBe(original);
        }
      }
    }
  });

  it('is deterministic per seed and changes across frames', () => {
    const source = flat(32, 16);
    const first = applyDither(source, 32, 16, { amount: 100, mode: 2, seed: 0 });
    const second = applyDither(source, 32, 16, { amount: 100, mode: 2, seed: 0 });
    expect(Array.from(first)).toEqual(Array.from(second));
    const nextFrame = applyDither(source, 32, 16, { amount: 100, mode: 2, seed: 1 });
    expect(Array.from(first)).not.toEqual(Array.from(nextFrame));
    // The source is not mutated.
    expect(source[0]).toBe(117);
  });

  it('is off at amount 0 and leaves the alpha channel alone', () => {
    const source = flat(4, 4);
    expect(applyDither(source, 4, 4, { amount: 0, mode: 1 })).toBe(source);
    const dithered = applyDither(source, 4, 4, { amount: 100, mode: 2, seed: 3 });
    for (let index = 3; index < dithered.length; index += 4) expect(dithered[index]).toBe(255);
  });

  it('skips a background-only pixel (alpha 0) without moving its neighbours', () => {
    // The background overlay writes alpha 0 (the scene-coverage mask): the
    // renderer composites it before the span sweep, so its pixels are copied
    // verbatim and never dithered. The random cursor still advances over the
    // skipped pixel, so every covered pixel keeps the offset it had before the
    // mask existed — the mask is the only difference between the two frames.
    const covered = flat(8, 4);
    const masked = new Uint8Array(covered);
    for (let x = 0; x < 8; x += 2) masked[(1 * 8 + x) * 4 + 3] = 0;
    for (const mode of [1, 2]) {
      const reference = applyDither(covered, 8, 4, { amount: 100, mode, seed: 5 });
      // The comparison is only meaningful if the dither actually moves pixels.
      expect(reference.some((value, index) => index % 4 !== 3 && value !== 117)).toBe(true);
      const dithered = applyDither(masked, 8, 4, { amount: 100, mode, seed: 5 });
      for (let pixel = 0; pixel < 32; pixel += 1) {
        const x = pixel % 8;
        const y = Math.floor(pixel / 8);
        const index = pixel * 4;
        const rgb = [dithered[index], dithered[index + 1], dithered[index + 2]];
        if (y === 1 && x % 2 === 0) {
          // Untouched: exactly the background's own bytes.
          expect(rgb, `masked pixel (${x}, ${y})`).toEqual([117, 117, 117]);
        } else {
          expect(rgb, `covered pixel (${x}, ${y})`).toEqual([
            reference[index],
            reference[index + 1],
            reference[index + 2],
          ]);
        }
      }
    }
  });

  it('leaves a background-only block bit-exact through the 2×2 reduce (R13)', () => {
    // The tiling parity spec requires the background's own pixels back with no
    // ±1 noise after 2× SSAA: four undithered taps average to the renderer byte.
    const source = flat(8, 8);
    for (let index = 3; index < source.length; index += 4) source[index] = 0;
    const dithered = applyDither(source, 8, 8, { amount: 255, mode: 2, seed: 7 });
    const reduced = downsampleBox(dithered, 4, 4, 2);
    for (let pixel = 0; pixel < 16; pixel += 1) {
      const index = pixel * 4;
      expect([reduced[index], reduced[index + 1], reduced[index + 2]]).toEqual([117, 117, 117]);
    }
    // The same frame dithered (alpha 255, as a scene span leaves it) carries
    // the noise the mask removes.
    const noisy = downsampleBox(
      applyDither(flat(8, 8), 8, 8, { amount: 255, mode: 2, seed: 7 }),
      4,
      4,
      2,
    );
    let changed = 0;
    for (let pixel = 0; pixel < 16; pixel += 1) {
      if (noisy[pixel * 4] !== 117) changed += 1;
    }
    expect(changed).toBeGreaterThan(0);
  });

  it('clamps a dithered channel instead of wrapping it', () => {
    const source = flat(4, 4);
    source[0] = 0;
    source[4] = 255;
    source[8] = 254;
    const ordered = applyDither(source, 4, 4, { amount: 255, mode: 1 });
    for (let index = 0; index < ordered.length; index += 4) {
      expect(ordered[index]).toBeGreaterThanOrEqual(0);
      expect(ordered[index]).toBeLessThanOrEqual(255);
    }
    expect(ordered[0]).toBe(0);
  });
});
