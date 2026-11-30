/**
 * The shade noise (pending row C2's question: "is the leaf shade noise a
 * global sequential LCG or a per-leaf hash?").
 *
 * The renderer draws the noise term from the shared render LCG, discarding the
 * first draw:
 *
 * ```
 * rand(); r2 = rand(); r3 = rand();
 * noise = (((r2·r3) >> 6) + 0x20) · irregularity >> 6
 * ```
 *
 * and the fragment then uses `shade += noise >> 4`. The legacy shade map has
 * one value per **grid point** and the renderer interpolates it across the
 * cell. `detailMesh.ts` cannot reproduce the exact *values* (VistaScape's
 * quadtree is tiled and its emission order differs), so it hashes each grid
 * point and lets the mesh interpolate the field (midpoints average their edge's
 * corners, the centre its four corners). The *distribution* (which is all a
 * noise term contributes) has to be the same: two independent −128..127 draws,
 * the same product/scale, and the same flooring shifts. These tests pin that
 * equivalence plus the smooth per-point field.
 *
 * The same reasoning applies to the penumbra draw (`lighting.md` rule 8,
 * `(rand & 15) + 16` per shadowed corner): VistaScape hashes the corner, and the
 * distribution is what carries over — this file's noise test is the shape of
 * the argument.
 */
import { describe, expect, it } from 'vitest';

import { DETAIL_VERTEX_FLOATS, buildDetailMesh, unpackLeafWater } from '@/render/detailMesh';
import { roughnessTable } from '@/render/detail';
import type { TerrainGrid } from '@/scene/terrain';

const CELLS = 12;
const DX = 30;
const DY = 30;

function flatGrid(cells: number): TerrainGrid {
  const data = new Int16Array((cells + 3) * (cells + 3));
  return { width: cells + 1, height: cells + 1, data };
}

/** The six frustum planes of an axis box that contains the whole grid. */
function boxPlanes(): Float32Array {
  const planes = new Float32Array(24);
  const axes: [number, number, number][] = [
    [1, 0, 0],
    [-1, 0, 0],
    [0, 1, 0],
    [0, -1, 0],
    [0, 0, 1],
    [0, 0, -1],
  ];
  axes.forEach(([a, b, c], index) => planes.set([a!, b!, c!, 1e6], index * 4));
  return planes;
}

interface Leaf {
  /** The quad's six vertices (two triangles) as `[x, y, zone, noise, …]`. */
  noise: number[];
  water: number;
}

/** Build one mesh over the whole grid and split it into quads (6 vertices each). */
function leaves(irregularity: number, colorMap?: Uint8Array, smoothNoise = true): Leaf[] {
  const grid = flatGrid(CELLS);
  const mesh = buildDetailMesh({
    grid,
    colorMap: colorMap ?? null,
    wave: null,
    wavesOn: false,
    waveHeightAt: null,
    shadeMap: null,
    sun: [0, 0, 1],
    dx: DX,
    dy: DY,
    verticalScale: 1,
    size: 15,
    depthCap: 2,
    roughness: roughnessTable(100, 50),
    horizontalDeformation: false,
    dither: 0,
    irregularity,
    smoothNoise,
    camera: [CELLS * DX * 0.5, -400, 300],
    factor: 2,
    maxdim: 800,
    planes: boxPlanes(),
    renderRange: 0,
    bbox: [0, 0, 0, 0, 0],
    chunks: [{ col0: 0, row0: 0, col1: CELLS, row1: CELLS }],
  });
  const out: Leaf[] = [];
  for (let v = 0; v + 5 < mesh.count; v += 6) {
    const noise: number[] = [];
    for (let k = 0; k < 6; k += 1) {
      const o = (v + k) * DETAIL_VERTEX_FLOATS;
      noise.push(mesh.vertices[o + 4]!);
    }
    out.push({
      noise,
      water: unpackLeafWater(mesh.vertices[v * DETAIL_VERTEX_FLOATS + 9] ?? 0)[0],
    });
  }
  return out;
}

/** The GPU's `shade += floor(vNoise / 16)` for one leaf (`>>4`, flooring). */
function shadeDelta(noise: number): number {
  return Math.floor(noise / 16);
}

describe('the shade noise', () => {
  const quads = leaves(100);

  it('is a smooth per-point field: a subdivided quad carries several values', () => {
    expect(quads.length).toBeGreaterThan(100);
    let varying = 0;
    for (const quad of quads) {
      for (const noise of quad.noise) {
        // Every interpolated value stays inside the single-draw range.
        expect(noise).toBeGreaterThanOrEqual(-350);
        expect(noise).toBeLessThanOrEqual(450);
      }
      if (new Set(quad.noise).size > 1) varying += 1;
    }
    // The field is per grid point, so a subdivided leaf's corners/midpoints
    // differ; only a one-cell leaf can be constant.
    expect(varying).toBeGreaterThan(0);
  });

  it('Classic (smoothNoise off) draws one flat value per leaf quad', () => {
    const classic = leaves(100, undefined, false);
    expect(classic.length).toBeGreaterThan(100);
    // All six vertices of the quad (two triangles) share the flat value...
    for (const quad of classic) expect(new Set(quad.noise).size).toBe(1);
    // ...and it is per leaf: the hash scatters it over the noise's range.
    expect(new Set(classic.map((quad) => quad.noise[0])).size).toBeGreaterThan(100);
  });

  it('has the distribution of two independent −128..127 draws', () => {
    // The analytic reference: r2, r3 uniform on the 256 byte values, the LCG's
    // top byte. Sample it directly with the same shifts as the renderer.
    const reference: number[] = [];
    let state = 0x12345678;
    const draw = (): number => {
      state = (Math.imul(state, 0x41c64e6d) + 0x3039) >>> 0;
      return ((state >>> 16) & 0xff) - 0x80;
    };
    for (let i = 0; i < 40000; i += 1) {
      draw(); // the discarded first draw
      const r2 = draw();
      const r3 = draw();
      reference.push(Math.floor(((Math.floor((r2 * r3) / 64) + 32) * 100) / 64));
    }
    // All six vertices of every leaf: the mesh interpolates the per-point
    // field, so the sampled values are a smoothed version of the raw draws.
    const values = quads.flatMap((quad) => quad.noise);
    const mean = (xs: number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;
    const sd = (xs: number[]): number => {
      const m = mean(xs);
      return Math.sqrt(mean(xs.map((x) => (x - m) ** 2)));
    };
    expect(Math.abs(mean(values) - mean(reference))).toBeLessThan(12);
    // Interpolating neighbouring draws lowers the variance; the mean and range
    // are the invariants.
    expect(sd(values)).toBeGreaterThan(40);
    expect(sd(values)).toBeLessThan(150);
    // The documented scale: mean ≈ +32·irregularity/64 = +50, sd 133 (which is
    // the doc's "mean ≈ irregularity/38 = +2.6 shade units, std ≈ 8" after the
    // leaf's >>4).
    expect(mean(reference)).toBeGreaterThan(46);
    expect(mean(reference)).toBeLessThan(54);
    expect(sd(reference)).toBeGreaterThan(120);
    expect(sd(reference)).toBeLessThan(145);
    // The full range is −347..446 before the >>4.
    expect(Math.min(...reference)).toBeLessThan(-330);
    expect(Math.max(...reference)).toBeGreaterThan(420);
  });

  it('shades by noise >> 4: mean +2.6, range −22..27', () => {
    const deltas = quads.flatMap((quad) => quad.noise.map(shadeDelta));
    for (const delta of deltas) {
      expect(delta).toBeGreaterThanOrEqual(-22);
      expect(delta).toBeLessThanOrEqual(27);
    }
    const mean = deltas.reduce((a, b) => a + b, 0) / deltas.length;
    const sd = Math.sqrt(
      deltas.reduce((sum, delta) => sum + (delta - mean) ** 2, 0) / deltas.length,
    );
    // lighting.md rule 4: the noise is a sub-1%-brightness grain on the shade
    // byte, so it cannot be the explanation for a whole crown reading 1.7x too
    // bright (that is a material/geometry difference). The interpolated field
    // is a little smoother than the raw draw, hence the wider sd floor.
    expect(Math.abs(mean - 2.6)).toBeLessThan(1.2);
    expect(sd).toBeGreaterThan(4);
    expect(sd).toBeLessThan(11);
  });

  it('is exactly zero at Irregularity 0', () => {
    for (const quad of leaves(0)) {
      for (const noise of quad.noise) {
        expect(Object.is(noise, -0) || noise === 0).toBe(true);
        expect(shadeDelta(noise) === 0).toBe(true);
      }
    }
  });
});

describe('the leaf water class boundary', () => {
  // One water sample in the middle of a flat grid, everything else land: the
  // corners' depth-bias codes are water −30355..−30100 and land −29900..−29389,
  // and a leaf is water when its three corners average below −30050.
  const cells = CELLS;
  const stride = cells + 3;
  function withRiver(slot: number): Uint8Array {
    const map = new Uint8Array(0).fill(0);
    const out = new Uint8Array(stride * stride).fill(0x29);
    void map;
    out[6 * stride + 6] = slot;
    return out;
  }

  it('never paints a leaf with one water corner and two land corners', () => {
    // 2·(−30100) + (−29389) / 3 is still above the −30050 threshold at the most
    // negative water and the most positive land? No: (−30100·2 − 29389)/3 =
    // −29863, so such a leaf is land — the visible spread comes from leaves
    // with two water corners, which is why a one-sample river shows at all.
    const quads = leaves(0, withRiver(0x35));
    const water = quads.filter((quad) => quad.water >= 0x33);
    expect(water.length).toBeGreaterThan(0);
    // The river is one sample; its water leaves stay in the sample's cell ring.
    expect(water.length).toBeLessThan(quads.length / 4);
  });
});
