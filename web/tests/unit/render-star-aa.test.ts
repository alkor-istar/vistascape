/**
 * The decoded star-AA splat (pending row R10).
 *
 * The renderer writes a 3×3 opaque source block at
 * `trunc(2p)+{0,1,2}²` — half colour at the corners, full at the plus — and the
 * 2×2 box reduce averages it into a 2×2 *output* block at `floor(p)..floor(p)+1`
 * whose darkest corner is at `round(p)` per axis. VistaScape used to keep the
 * darkest corner at the block's top-left always; these tests pin the decoded
 * phase (`starBlockLocal`), the level of each quadrant (`starQuadrantLevel`)
 * and the shader constants against a simulation of the expected writes plus
 * the box reduce — the oracle, not VistaScape's own arithmetic.
 */
import { describe, expect, it } from 'vitest';

import { starBlockLocal, starQuadrantLevel } from '@/render/atmosphere';
import { STAR_FRAGMENT, STAR_SPLAT, STAR_VERTEX } from '@/render/shaders/atmosphere';

/** The 8-bit box reduce `(sum + 2) >> 2` of the expected values. */
const reduce = (sum: number): number => (sum + 2) >> 2;

/**
 * The renderer's output block for a star at output position `(px, py)`: the
 * 3×3 writes (`half` = `c>>1` at the four corners) reduced 4:1 over the 4×4
 * source window of the 2×2 block at `floor(p)`. Every write lands inside that
 * window (see the window check below). Untouched samples are the sky `k`.
 */
function decodedBlock(px: number, py: number, c: number[], k: number[]): number[][][] {
  const bx = Math.floor(px);
  const by = Math.floor(py);
  // The block's source window is source columns 2bx..2bx+3; the first write
  // column is trunc(2p), which is 2bx or 2bx+1.
  const ox = Math.floor(2 * px) - 2 * bx;
  const oy = Math.floor(2 * py) - 2 * by;
  expect(ox).toBeGreaterThanOrEqual(0);
  expect(oy).toBeGreaterThanOrEqual(0);

  const source: (number[] | null)[][] = Array.from({ length: 4 }, () =>
    Array.from({ length: 4 }, () => null as number[] | null),
  );
  for (let dy = 0; dy < 3; dy += 1) {
    for (let dx = 0; dx < 3; dx += 1) {
      // All nine writes are inside the block's 4×4 source window.
      expect(ox + dx).toBeLessThanOrEqual(3);
      expect(oy + dy).toBeLessThanOrEqual(3);
      const corner = (dx === 0 || dx === 2) && (dy === 0 || dy === 2);
      source[oy + dy]![ox + dx] = corner ? c.map((v) => v >> 1) : c;
    }
  }

  const out: number[][][] = [
    [
      [0, 0, 0],
      [0, 0, 0],
    ],
    [
      [0, 0, 0],
      [0, 0, 0],
    ],
  ];
  for (let j = 0; j < 2; j += 1) {
    for (let i = 0; i < 2; i += 1) {
      for (let channel = 0; channel < 3; channel += 1) {
        let sum = 0;
        for (let jj = 0; jj < 2; jj += 1) {
          for (let ii = 0; ii < 2; ii += 1) {
            const sample = source[2 * j + jj]![2 * i + ii] ?? null;
            sum += sample === null ? k[channel]! : sample[channel]!;
          }
        }
        out[j]![i]![channel] = reduce(sum);
      }
    }
  }
  return out;
}

/** What the shader emits: level → colour factor and alpha, blended over `k`. */
function portBlock(px: number, py: number, c: number[], k: number[]): number[][][] {
  const local = starBlockLocal(px, py);
  const out: number[][][] = [
    [
      [0, 0, 0],
      [0, 0, 0],
    ],
    [
      [0, 0, 0],
      [0, 0, 0],
    ],
  ];
  for (let j = 0; j < 2; j += 1) {
    for (let i = 0; i < 2; i += 1) {
      const splat = STAR_SPLAT[starQuadrantLevel(i, j, local)]!;
      for (let channel = 0; channel < 3; channel += 1) {
        // The shader's colour already carries the coverage factor and is
        // then blended at the same alpha: colour·alpha·c + (1−alpha)·k.
        out[j]![i]![channel] = Math.round(
          splat.colour * splat.alpha * c[channel]! + (1 - splat.alpha) * k[channel]!,
        );
      }
    }
  }
  return out;
}

const C = [152, 160, 170]; // a bright star on the night sky
const K = [68, 139, 206]; // the -b2 sky behind it
const DIM_C = [48, 40, 56]; // fainter than the sky, the lower-frame case
const FRACTIONS = [0, 0.1, 0.25, 0.499, 0.5, 0.501, 0.6, 0.75, 0.9, 0.999];

describe('starBlockLocal', () => {
  it('rounds the fractional position half-up, per axis', () => {
    expect(starBlockLocal(10, 20)).toEqual([0, 0]);
    expect(starBlockLocal(10.25, 20.75)).toEqual([0, 1]);
    expect(starBlockLocal(10.499, 20.499)).toEqual([0, 0]);
    expect(starBlockLocal(10.5, 20.5)).toEqual([1, 1]);
    expect(starBlockLocal(10.999, 20.001)).toEqual([1, 0]);
  });
});

describe('starQuadrantLevel', () => {
  it('puts the darkest level at the local corner and the lightest diagonally', () => {
    for (const local of [
      [0, 0],
      [1, 0],
      [0, 1],
      [1, 1],
    ] as const) {
      expect(starQuadrantLevel(local[0], local[1], local)).toBe(0);
      expect(starQuadrantLevel(1 - local[0], 1 - local[1], local)).toBe(2);
      // the two off-diagonal quadrants are the mid level
      expect(starQuadrantLevel(1 - local[0], local[1], local)).toBe(1);
      expect(starQuadrantLevel(local[0], 1 - local[1], local)).toBe(1);
    }
  });
});

describe('the splat matches the decoded 3×3 writes + 2×2 reduce', () => {
  it('reproduces every quadrant for every sub-pixel phase', () => {
    for (const fx of FRACTIONS) {
      for (const fy of FRACTIONS) {
        const px = 320 + fx;
        const py = 210 + fy;
        for (const c of [C, DIM_C]) {
          const expected = decodedBlock(px, py, c, K);
          const actual = portBlock(px, py, c, K);
          for (let j = 0; j < 2; j += 1) {
            for (let i = 0; i < 2; i += 1) {
              for (let channel = 0; channel < 3; channel += 1) {
                expect(
                  Math.abs(actual[j]![i]![channel]! - expected[j]![i]![channel]!),
                ).toBeLessThanOrEqual(1);
              }
            }
          }
        }
      }
    }
  });

  it('keeps the three decoded levels, not four blends', () => {
    // A uniform sky: the block takes exactly three distinct (summed) values.
    const expected = decodedBlock(320.7, 210.2, C, K);
    const levelSums = expected.flat().map((pixel) => pixel.reduce((a, b) => a + b, 0));
    expect(levelSums).toHaveLength(4);
    expect(new Set(levelSums).size).toBe(3);
  });

  it('is independent of the integer part', () => {
    expect(portBlock(123.7, 45.2, C, K)).toEqual(portBlock(0.7, 0.2, C, K));
  });
});

describe('the shaders carry the phase', () => {
  it('computes the phase from the frac of the output position', () => {
    expect(STAR_VERTEX).toContain('vStarLocal');
    expect(STAR_VERTEX).toContain('step(vec2(0.5), fract(vec2(outX, outYTop)))');
    expect(STAR_FRAGMENT).toContain('in vec2 vStarLocal;');
  });

  it('emits the three decoded levels', () => {
    expect(STAR_SPLAT).toEqual([
      { colour: 0.875, alpha: 1 },
      { colour: 0.75, alpha: 0.5 },
      { colour: 0.5, alpha: 0.25 },
    ]);
    expect(STAR_FRAGMENT).toContain('0.875');
    expect(STAR_FRAGMENT).toContain('0.750');
    expect(STAR_FRAGMENT).toContain('0.500');
    expect(STAR_FRAGMENT).toContain('0.250');
  });
});
