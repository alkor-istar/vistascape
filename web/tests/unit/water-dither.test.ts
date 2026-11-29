/**
 * The water leaf-slot dither (docs/architecture.md rule 9b, W1).
 *
 * The renderer picks a leaf triangle's water slot with a draw from the render
 * LCG (`state·0x41c64e6d + 0x3039`, byte `(state>>16)&0xff − 0x80`): a flat
 * triangle (`tilt < 11°`) draws **once** and becomes water2 when the draw is
 * `<= −0x60`, i.e. for **33 of the 256 byte values** (12.9 %). There is one draw
 * per leaf triangle — never per cell — and the stream is reseeded per
 * subdivision step, so the
 * renderer's value is a hash of the last reseed rather than a stable
 * per-sample hash.
 *
 * These tests pin the rate on both sides of the boundary:
 *  - the kernel's `water_slot` (the decoded LCG, exact count and sequence);
 *  - the detail mesh's per-leaf-triangle pick (the renderer's rule: the rate
 *    must be 12.9 % of *flat water leaf triangles*, at every subdivision
 *    depth, and the per-leaf sequence must be deterministic).
 *
 * The measured area fraction is 13.3 % (from the water recolour pair), so the
 * port's 12.9 %-of-triangles rule is the expected rate; W1's "26.6 %" was a
 * recolour *influence* count (a pixel
 * changes when any of its 2×2 supersamples is water2), not the slot's area.
 */
import { describe, expect, it } from 'vitest';

import {
  DETAIL_VERTEX_FLOATS,
  buildDetailMesh,
  unpackLeafWater,
  waterSlotByAngle,
} from '@/render/detailMesh';
import { randS8, roughnessTable } from '@/render/detail';
import { lcgNext, lcgByte } from '@/render/dither';
import type { TerrainGrid } from '@/scene/terrain';

const SPACING: [number, number] = [30, 30];
const MAXDIM = 800;
const FOCAL = 2;
const WATER2 = 0x34;

/** A box frustum that contains the whole grid (the counts must not depend on culling). */
const BOX_PLANES = (() => {
  const planes = new Float32Array(24);
  const axes: [number, number, number][] = [
    [1, 0, 0],
    [-1, 0, 0],
    [0, 1, 0],
    [0, -1, 0],
    [0, 0, 1],
    [0, 0, -1],
  ];
  axes.forEach(([a, b, c], i) => {
    planes[i * 4] = a;
    planes[i * 4 + 1] = b;
    planes[i * 4 + 2] = c;
    planes[i * 4 + 3] = 1e6;
  });
  return planes;
})();

/** A flat all-water grid (`cells` cells, `cells+1` samples), rendered by the
 * detail mesh from `camera`. */
function waterMesh(cells: number, size: number, camera: [number, number, number]) {
  const width = cells + 1;
  const data = new Int16Array((width + 2) * (width + 2));
  const colorMap = new Uint8Array((width + 2) * (width + 2)).fill(0x33);
  const grid: TerrainGrid = { width, height: width, data };
  return buildDetailMesh({
    grid,
    colorMap,
    wave: null,
    wavesOn: false,
    sun: [0, 0, 1],
    dx: SPACING[0],
    dy: SPACING[1],
    verticalScale: 1,
    size,
    depthCap: 6,
    roughness: roughnessTable(100, 50),
    horizontalDeformation: false,
    dither: 0,
    irregularity: 0,
    camera,
    factor: FOCAL,
    maxdim: MAXDIM,
    planes: BOX_PLANES,
    renderRange: 0,
    bbox: [0, 0, 0, 0, 0],
    chunks: [{ col0: 0, row0: 0, col1: cells, row1: cells }],
  });
}

/** Per-triangle water classes, in emission order. */
function classes(mesh: ReturnType<typeof waterMesh>): number[] {
  const out: number[] = [];
  for (let i = 0; i < mesh.count; i += 3) {
    out.push(unpackLeafWater(mesh.vertices[i * DETAIL_VERTEX_FLOATS + 9]!)[0]);
  }
  return out;
}

describe('water leaf-slot dither', () => {
  it('bumps exactly 33 of the 256 draw values (draw <= -0x60)', () => {
    // The policy half: `waterSlotByAngle` takes the decoded signed byte, and
    // exactly the 33 low byte values are water2.
    let bumps = 0;
    for (let byte = 0; byte < 256; byte += 1) {
      const draw = byte - 0x80;
      if (waterSlotByAngle(0, draw) === WATER2) bumps += 1;
    }
    expect(bumps).toBe(33);
    // ...and the boundary is inclusive at -0x60.
    expect(waterSlotByAngle(0, -0x60)).toBe(WATER2);
    expect(waterSlotByAngle(0, -0x5f)).toBe(0x33);
    // Non-flat triangles never draw (`angle >= 11`), whatever the draw says.
    for (const draw of [-128, 0, 127]) {
      expect(waterSlotByAngle(11, draw)).toBe(0x35);
      expect(waterSlotByAngle(26, draw)).toBe(0x36);
      expect(waterSlotByAngle(46, draw)).toBe(0x37);
    }
  });

  it('draws the decoded LCG sequence from the render seed', () => {
    // The renderer seeds the render RNG with 0x143542 at the start of a frame;
    // the first twelve draws from that state are pinned here, together with
    // the slot policy, so a change to the LCG or the threshold shows up.
    let state = 0x143542;
    const draws: number[] = [];
    const slots: number[] = [];
    for (let i = 0; i < 12; i += 1) {
      const draw = lcgByte((state = lcgNext(state) >>> 0));
      draws.push(draw);
      slots.push(waterSlotByAngle(0, draw));
    }
    expect(draws).toEqual([96, 115, 36, 52, 119, 24, -128, -105, 116, -15, 96, 45]);
    expect(slots).toEqual([0x33, 0x33, 0x33, 0x33, 0x33, 0x33, 0x34, 0x34, 0x33, 0x33, 0x33, 0x33]);
    // The draw is the same function the subdivision dithers use.
    expect(randS8(0)).toBe(lcgByte(lcgNext(0)));
  });

  it('applies the rate per leaf triangle, at every subdivision depth', () => {
    // A flat all-water grid: every triangle is in the `tilt < 11°` branch, so
    // the water2 share of triangles is the draw's 33/256.
    const mesh = waterMesh(32, 15, [0, -300, 100]);
    const cls = classes(mesh);
    const water2 = cls.filter((c) => c === WATER2).length;
    expect(cls.every((c) => c === 0x33 || c === WATER2 || c === 0x35)).toBe(true);
    expect(water2 / cls.length).toBeGreaterThan(0.12);
    expect(water2 / cls.length).toBeLessThan(0.138);
    // Not per cell: a cell has two triangles and both may differ.
    expect(cls.length % 2).toBe(0);
    // The rate does not depend on the leaf's level (the expected draw is
    // independent of depth; a depth-salted seed would bias the near field).
    const byLevel = new Map<number, [number, number]>();
    for (let i = 0; i < mesh.count; i += 3) {
      const level = mesh.vertices[i * DETAIL_VERTEX_FLOATS + 5]!;
      const entry = byLevel.get(level) ?? [0, 0];
      entry[0] += 1;
      if (unpackLeafWater(mesh.vertices[i * DETAIL_VERTEX_FLOATS + 9]!)[0] === WATER2)
        entry[1] += 1;
      byLevel.set(level, entry);
    }
    expect(byLevel.size).toBeGreaterThan(1);
    for (const [, [total, water2AtLevel]] of byLevel) {
      expect(water2AtLevel / total).toBeGreaterThan(0.1);
      expect(water2AtLevel / total).toBeLessThan(0.16);
    }
  });

  it('is deterministic: the same grid and camera give the same sequence', () => {
    const first = classes(waterMesh(8, 15, [0, -200, 100]));
    const second = classes(waterMesh(8, 15, [0, -200, 100]));
    expect(second).toEqual(first);
    // The first twenty leaf triangles of the pinned case (two triangles per
    // leaf, so the first ten leaves).
    expect(first.slice(0, 20)).toEqual([
      0x33, 0x33, 0x33, 0x33, 0x33, 0x33, 0x33, 0x33, 0x33, 0x33, 0x33, 0x33, 0x34, 0x33, 0x33,
      0x33, 0x33, 0x34, 0x33, 0x33,
    ]);
  });
});
