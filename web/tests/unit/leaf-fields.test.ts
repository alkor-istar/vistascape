/**
 * The leaf re-pick's material code `[0xd]` (`detailMesh.ts` `depthBiasCode`)
 * and valley term `[0xe]` (`render/leafFields.ts`), the ranges they produce and
 * the one-sample river they make visible (a mountain landscape).
 */
import { describe, expect, it } from 'vitest';

import {
  buildDetailMesh,
  DETAIL_VERTEX_FLOATS,
  depthBiasCode,
  unpackLeafWater,
} from '@/render/detailMesh';
import { cornerHash, roughnessTable } from '@/render/detail';
import { valleyTerm } from '@/render/leafFields';

/** The code of a grid corner, from its position hash. */
const materialCode = (slot: number, col: number, row: number): number =>
  depthBiasCode(slot, cornerHash(col, row));
import type { TerrainGrid } from '@/scene/terrain';

function paddedGrid(
  width: number,
  height: number,
  value: (col: number, row: number) => number,
): TerrainGrid {
  const data = new Int16Array((width + 2) * (height + 2));
  for (let row = 0; row <= height; row += 1) {
    for (let col = 0; col <= width; col += 1) data[row * (width + 2) + col] = value(col, row);
  }
  return { width, height, data };
}

describe('material code [0xd]', () => {
  it('puts water below beach below land, in the expected ranges', () => {
    for (let row = 0; row < 40; row += 1) {
      for (let col = 0; col < 40; col += 1) {
        const water = materialCode(0x35, col, row);
        const beach = materialCode(0x32, col, row);
        const land = materialCode(0x29, col, row);
        expect(water).toBeGreaterThanOrEqual(-30355);
        expect(water).toBeLessThanOrEqual(-30100);
        expect(beach).toBeGreaterThanOrEqual(-30035);
        expect(beach).toBeLessThanOrEqual(-30020);
        expect(land).toBeGreaterThanOrEqual(-29900);
        expect(land).toBeLessThanOrEqual(-29389);
      }
    }
  });
});

describe('valley term [0xe]', () => {
  const valley = { effect: true, width: 200, strength: 100 };

  it('is positive on a peak, negative in a pit and zero when off', () => {
    // A cone: 300 m at (20, 20), falling 10 m per cell.
    const cone = paddedGrid(40, 40, (c, r) =>
      Math.max(0, 300 - 10 * Math.max(Math.abs(c - 20), Math.abs(r - 20))),
    );
    const at = (grid: TerrainGrid) => (index: number) => grid.data[index] ?? 0;
    const peak = valleyTerm(cone, at(cone), 20, 20, 30, 30, 300, valley);
    // rx = ftol(200/30) = 6: all eight window points are 60 m lower, so
    // s = ftol(480·60/200) = 144, t = trunc(144·300/128) = 337,
    // d = (337·100) >> 11 = 16.
    expect(peak).toBe(16);
    const pit = paddedGrid(40, 40, (c, r) => 10 * Math.max(Math.abs(c - 20), Math.abs(r - 20)));
    expect(valleyTerm(pit, at(pit), 20, 20, 30, 30, 300, valley)).toBe(-17);
    expect(valleyTerm(cone, at(cone), 20, 20, 30, 30, 300, { ...valley, effect: false })).toBe(0);
  });
});

describe('a one-sample river', () => {
  it('is water around its sample although every grid triangle has land corners', () => {
    const cells = 8;
    const grid = paddedGrid(cells + 1, cells + 1, () => 0);
    const colorMap = new Uint8Array(grid.data.length).fill(0x29);
    // One water sample in the middle, like a Create-river mark.
    colorMap[4 * (cells + 3) + 4] = 0x35;
    const mesh = buildDetailMesh({
      grid,
      colorMap,
      wave: null,
      wavesOn: false,
      waveHeightAt: null,
      sun: [0, 0, 1],
      dx: 30,
      dy: 30,
      verticalScale: 1,
      size: 15,
      depthCap: 4,
      roughness: roughnessTable(100, 50),
      horizontalDeformation: false,
      dither: 0,
      irregularity: 0,
      camera: [120, -200, 200],
      factor: 2,
      maxdim: 800,
      planes: (() => {
        const planes = new Float32Array(24);
        const axes = [
          [1, 0, 0],
          [-1, 0, 0],
          [0, 1, 0],
          [0, -1, 0],
          [0, 0, 1],
          [0, 0, -1],
        ];
        axes.forEach(([a, b, c], i) => planes.set([a!, b!, c!, 1e6], i * 4));
        return planes;
      })(),
      renderRange: 0,
      bbox: [0, 0, 0, 0, 0],
      chunks: [{ col0: 0, row0: 0, col1: cells, row1: cells }],
    });
    let water = 0;
    let far = 0;
    for (let v = 0; v < mesh.count; v += 3) {
      const o = v * DETAIL_VERTEX_FLOATS;
      // The leaf triangle's water class: 0x33..0x37 when its averaged code is
      // below -0x7562.
      const waterClass = unpackLeafWater(mesh.vertices[o + 9]!)[0];
      if (waterClass < 0x33) continue;
      water += 1;
      // Every water triangle touches the river sample's neighbourhood.
      const x = mesh.vertices[o]! / 30;
      const y = mesh.vertices[o + 1]! / 30;
      if (Math.abs(x - 4) > 1 || Math.abs(y - 4) > 1) far += 1;
    }
    expect(water).toBeGreaterThan(0);
    expect(far).toBe(0);
  });
});
