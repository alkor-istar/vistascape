/**
 * Enhanced continuous terrain LOD (`render/terrainLod.ts`).
 *
 * The preview's coarse chunk mesh switches a chunk from step 1 to step 4 at a
 * distance radius. These tests pin the two pure pieces of the Enhanced path:
 * the geomorph factor/band and the skirt depth derived from the exact edge
 * deviation. The CPU `coarseHeightAt` is the reference for the shader's
 * `coarseHeightSample`, including the c0–c3 two-triangle surface that makes
 * the topology swap seamless.
 */
import { describe, expect, it } from 'vitest';

import {
  LOD_COARSE_STEP,
  LOD_MORPH_BAND,
  coarseHeightAt,
  edgeHeightDeviation,
  edgeLength,
  lodMorphBand,
  lodMorphFactor,
  skirtDepthForEdge,
} from '@/render/terrainLod';
import { featureDefines, resolveFeatures } from '@/render/features';
import { TERRAIN_VERTEX } from '@/render/shaders/terrain';
import type { TerrainGrid } from '@/scene/terrain';

/** A synthetic grid; `value(col, row)` returns the raw (unscaled) height. */
function grid(
  width: number,
  height: number,
  value: (col: number, row: number) => number = () => 0,
): TerrainGrid {
  const data = new Int16Array((width + 2) * (height + 2));
  for (let row = 0; row <= height; row += 1) {
    for (let col = 0; col <= width; col += 1) data[row * (width + 2) + col] = value(col, row);
  }
  return { width, height, data };
}

describe('LOD morph band', () => {
  it('puts the band on the outer fraction of the fine radius', () => {
    expect(lodMorphBand(100)).toEqual({ inner: 100 * (1 - LOD_MORPH_BAND), outer: 100 });
    expect(lodMorphBand(100, 0.5)).toEqual({ inner: 50, outer: 100 });
    expect(lodMorphBand(100, 0.5).outer).toBe(100);
  });

  it('has no band for a degenerate radius or a zero-width band', () => {
    for (const radius of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(lodMorphBand(radius)).toEqual({ inner: 0, outer: 0 });
    }
    expect(lodMorphBand(100, 0)).toEqual({ inner: 100, outer: 100 });
    expect(lodMorphFactor(100, lodMorphBand(100, 0))).toBe(0);
  });

  it('returns 0 on the fine side, 1 on the coarse side and a smoothstep between', () => {
    const band = { inner: 80, outer: 100 };
    expect(lodMorphFactor(0, band)).toBe(0);
    expect(lodMorphFactor(80, band)).toBe(0);
    expect(lodMorphFactor(90, band)).toBe(0.5);
    expect(lodMorphFactor(100, band)).toBe(1);
    expect(lodMorphFactor(1000, band)).toBe(1);
  });

  it('is monotone across the band', () => {
    const band = { inner: 50, outer: 150 };
    let previous = -1;
    for (let d = 0; d <= 200; d += 5) {
      const value = lodMorphFactor(d, band);
      expect(value).toBeGreaterThanOrEqual(previous);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(1);
      previous = value;
    }
  });

  it('treats a NaN distance or a degenerate band as fine', () => {
    expect(lodMorphFactor(Number.NaN, { inner: 0, outer: 10 })).toBe(0);
    expect(lodMorphFactor(10, { inner: 10, outer: 10 })).toBe(0);
    expect(lodMorphFactor(10, { inner: 20, outer: 10 })).toBe(0);
    // An effectively infinite distance is fully coarse; −∞ is fine.
    expect(lodMorphFactor(Number.POSITIVE_INFINITY, { inner: 0, outer: 10 })).toBe(1);
    expect(lodMorphFactor(Number.NEGATIVE_INFINITY, { inner: 0, outer: 10 })).toBe(0);
  });
});

describe('coarse triangulated height', () => {
  it('reproduces a plane exactly at and between lattice samples', () => {
    const g = grid(16, 16, (col, row) => 2 * col + 3 * row);
    for (const [x, y] of [
      [0, 0],
      [1.5, 0.25],
      [3.75, 3.5],
      [7.9, 2.1],
      [12, 13],
    ] as const) {
      expect(coarseHeightAt(g, x, y)).toBeCloseTo(2 * x + 3 * y, 5);
    }
  });

  it('spans the shortened last cell when the grid edge is not a multiple of 4', () => {
    // The mesh clamps its vertices to the grid edge, so on a 6-cell grid the
    // last coarse cell is [4, 6]: a plane must stay exact there.
    const g = grid(6, 6, (col, row) => 2 * col + 3 * row);
    for (const [x, y] of [
      [5, 1],
      [4.5, 5.5],
      [6, 6],
      [5.25, 3],
      [1, 5],
    ] as const) {
      expect(coarseHeightAt(g, x, y)).toBeCloseTo(2 * x + 3 * y, 5);
    }
  });

  it('uses the same c0–c3 diagonal and two triangles as the index buffer', () => {
    // A saddle: h00 = 0, h10 (4,0) = 10, h01 (0,4) = 10, h11 (4,4) = 0.
    // The two triangles each slope by 10·(fx − fy) / 10·(fy − fx); bilinear
    // would give 10·fx + 10·fy − 20·fx·fy instead.
    const g = grid(4, 4, (col, row) => {
      if (col === 4 && row === 0) return 10;
      if (col === 0 && row === 4) return 10;
      return 0;
    });
    expect(coarseHeightAt(g, 0, 0)).toBe(0);
    expect(coarseHeightAt(g, 4, 0)).toBe(10);
    expect(coarseHeightAt(g, 0, 4)).toBe(10);
    expect(coarseHeightAt(g, 4, 4)).toBe(0);
    // c0–c3 diagonal: both triangles agree on h00 + t·(h11 − h00) = 0.
    expect(coarseHeightAt(g, 2, 2)).toBe(0);
    // fx > fy: c0,c1,c3 → 0.75·10 − 0.25·10 = 5.
    expect(coarseHeightAt(g, 3, 1)).toBeCloseTo(5, 6);
    // fx < fy: c0,c2,c3 → 0.75·10 − 0.25·10 = 5.
    expect(coarseHeightAt(g, 1, 3)).toBeCloseTo(5, 6);
    // c0,c1,c3 at (3.5, 0.5): 0.875·10 − 0.125·10 = 7.5 (bilinear: 5).
    expect(coarseHeightAt(g, 3.5, 0.5)).toBeCloseTo(7.5, 6);
    expect(coarseHeightAt(g, 0.5, 3.5)).toBeCloseTo(7.5, 6);
  });

  it('clamps to the grid bounds and survives a degenerate grid', () => {
    const g = grid(4, 4, (col, row) => 10 + col + row);
    expect(coarseHeightAt(g, -5, -5)).toBe(10);
    expect(coarseHeightAt(g, 99, 99)).toBe(18);
    expect(coarseHeightAt(g, Number.NaN, 2)).toBe(12);
    expect(
      coarseHeightAt(
        grid(0, 0, () => 7),
        0,
        0,
      ),
    ).toBe(7);
  });

  it('applies the non-destructive vertical scale', () => {
    const g = grid(8, 8, (col) => col);
    expect(coarseHeightAt(g, 2, 0, 3)).toBe(6);
    expect(coarseHeightAt(g, 3, 1, 3)).toBeCloseTo(9, 6);
  });
});

describe('LOD boundary skirts', () => {
  it('reports the number of samples on each edge', () => {
    expect(edgeLength(0, 0, 0, 64, 64)).toBe(64);
    expect(edgeLength(1, 0, 0, 64, 64)).toBe(64);
    expect(edgeLength(2, 0, 0, 64, 48)).toBe(64);
    expect(edgeLength(3, 0, 0, 64, 48)).toBe(64);
    expect(edgeLength(0, 0, 0, 64, 48)).toBe(48);
    expect(edgeLength(3, 0, 0, 0, 0)).toBe(0);
  });

  it('is zero on a flat edge and for degenerate chunks', () => {
    const flat = grid(64, 64, () => 100);
    for (let edge = 0; edge < 4; edge += 1) {
      expect(edgeHeightDeviation(flat, 0, 0, 64, 64, edge, LOD_COARSE_STEP)).toBe(0);
    }
    expect(edgeHeightDeviation(flat, 10, 10, 10, 10, 0, LOD_COARSE_STEP)).toBe(0);
    expect(edgeHeightDeviation(flat, 10, 10, 10, 10, 1, LOD_COARSE_STEP)).toBe(0);
  });

  it('measures the largest fine-vs-coarse-chord deviation on the edge', () => {
    // Along the south edge (row 0), a +10 spike two samples into the first
    // step-4 segment. The chord is flat, so the deviation is exactly 10.
    const g = grid(64, 64, (col, row) => (row === 0 && col === 2 ? 10 : 0));
    expect(edgeHeightDeviation(g, 0, 0, 64, 64, 2, 4)).toBe(10);
    // The same spike is on no other edge.
    expect(edgeHeightDeviation(g, 0, 0, 64, 64, 0, 4)).toBe(0);
    expect(edgeHeightDeviation(g, 0, 0, 64, 64, 1, 4)).toBe(0);
    expect(edgeHeightDeviation(g, 0, 0, 64, 64, 3, 4)).toBe(0);
  });

  it('scales by the vertical scale and takes an absolute value', () => {
    const g = grid(8, 8, (col) => (col === 2 ? -10 : 0));
    expect(edgeHeightDeviation(g, 0, 0, 8, 8, 2, 4, 2)).toBe(20);
    expect(edgeHeightDeviation(g, 0, 0, 8, 8, 2, 4, -2)).toBe(20);
  });

  it('handles a step longer than the edge (the line between its ends)', () => {
    const g = grid(3, 3, (col) => (col === 1 ? 8 : 0));
    // South edge 0..3, step 4: the chord is (0,0)→(3,0), so col 1 (8) deviates
    // by 8 against a chord value of 0.
    expect(edgeHeightDeviation(g, 0, 0, 3, 3, 2, 4)).toBe(8);
  });

  it('derives a drop that clears the deviation, both wave signs and a margin', () => {
    expect(skirtDepthForEdge(5, 2)).toBe(10);
    expect(skirtDepthForEdge(0, 0)).toBe(1);
    expect(skirtDepthForEdge(-5, -2)).toBe(10);
    expect(skirtDepthForEdge(Number.NaN, Number.NaN)).toBe(1);
  });
});

describe('continuous LOD shader', () => {
  it('is compiled from the CONTINUOUS_LOD feature define', () => {
    const defines = featureDefines(resolveFeatures(true, { continuousLod: true }));
    expect(defines.CONTINUOUS_LOD).toBe(1);
    expect(featureDefines(resolveFeatures(false, { continuousLod: true })).CONTINUOUS_LOD).toBe(0);
  });

  it('guards the geomorph and its uniform with #if CONTINUOUS_LOD', () => {
    expect(TERRAIN_VERTEX).toContain('#if CONTINUOUS_LOD');
    expect(TERRAIN_VERTEX).toContain('uniform vec2 uLodMorph;');
    expect(TERRAIN_VERTEX).toContain('coarseHeightSample');
    expect(TERRAIN_VERTEX).toContain('uLodMorph.y > uLodMorph.x');
    expect(TERRAIN_VERTEX).toContain('smoothstep(');
    // The helper and the use must live inside a CONTINUOUS_LOD block, never
    // in the unconditional part of the shader.
    const functionAt = TERRAIN_VERTEX.indexOf('float coarseHeightSample');
    const guardAt = TERRAIN_VERTEX.lastIndexOf('#if CONTINUOUS_LOD', functionAt);
    expect(guardAt).toBeGreaterThanOrEqual(0);
    expect(TERRAIN_VERTEX.indexOf('#endif', guardAt)).toBeGreaterThan(functionAt);
  });
});
