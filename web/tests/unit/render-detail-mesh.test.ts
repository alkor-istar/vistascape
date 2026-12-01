/**
 * The adaptive detail mesh (docs/architecture.md rule 5).
 *
 * The renderer does not draw a fixed grid: every cell recurses while its
 * projected size exceeds FrTextureSize and the depth is below FrTextureDepth.
 * `buildDetailMesh` is VistaScape's version of that quadtree, and these tests pin
 * the three things that were wrong when it was a static 4×4-per-cell mesh:
 *
 *  - the criterion is *linear* (`diag · 10 · maxdim · focal / Σdist`, the
 *    leaf's projected width × 5), so the facet size is constant on screen and
 *    the near field reaches the depth cap;
 *  - the depth cap is honoured and the leaves are two triangles each;
 *  - a flat grid stays flat when the noise knobs are off, so the mesh is the
 *    grid and nothing else (the displacement is a separate, tested concern).
 */
import { describe, expect, it } from 'vitest';

import {
  cameraFrame,
  frustumPlanes,
  multiplyMat4,
  projectionMatrix,
  viewMatrix,
} from '@/render/camera';
import {
  DETAIL_VERTEX_BYTES,
  DETAIL_VERTEX_FLOATS,
  buildDetailMesh,
  buildDetailMeshes,
  detailMeshKey,
  packLeafWater,
  packSpecular,
  smoothVertexNormals,
  unpackLeafWater,
  unpackSpecular,
  type DetailMeshInputs,
} from '@/render/detailMesh';
import {
  averageHash2,
  averageHash4,
  cornerHash,
  cornerJitter,
  jitterDraw,
  midpointDither,
  midpointJitter,
  randS8,
  roughnessTable,
  splitKick,
} from '@/render/detail';
import type { TerrainGrid } from '@/scene/terrain';

const SPACING: [number, number] = [30, 30];
const MAXDIM = 800;
const FOCAL = 2;

/** A flat grid of `cells` × `cells` cells (heights at elevation 0). */
function flatGrid(cells: number): TerrainGrid {
  const width = cells + 1;
  return paddedGrid(width, width, () => 0);
}

/** A grid with the renderer's 1-cell border: `(w+2)·(h+2)` samples. */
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

/** The six frustum planes of a camera at `camera` looking at `target`. */
function planesFor(camera: [number, number, number], target: [number, number, number]) {
  const view = viewMatrix(camera, cameraFrame(camera, target));
  return frustumPlanes(multiplyMat4(projectionMatrix(FOCAL, MAXDIM, MAXDIM), view));
}

/**
 * A box frustum that contains the whole test grid, for the tests that count
 * leaves: the camera's real pyramid would cull the cells beside it, which is
 * the cull test's job, not the criterion's.
 */
const BOX_PLANES = (() => {
  const planes = new Float32Array(24);
  const half = 1e6;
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
    planes[i * 4 + 3] = half;
  });
  return planes;
})();

interface Options {
  cells?: number;
  camera?: [number, number, number];
  target?: [number, number, number];
  size?: number;
  depthCap?: number;
  roughness?: number[];
  horizontalDeformation?: boolean;
  dither?: number;
  irregularity?: number;
  verticalScale?: number;
  maxTriangles?: number;
  rejectOverBudget?: boolean;
  /** Default true: a box frustum, so the counts do not depend on the cull. */
  boxFrustum?: boolean;
  /** Per-sample colour slots (water slots get the wave). */
  colorMap?: Uint8Array | null;
  /** The wave height at any world position (water.md rule 2). */
  waveHeightAt?: ((x: number, y: number) => number) | null;
  /** The shade map's flag bits (self-shadow magnitudes). */
  shadeMap?: Uint16Array | null;
  /** The unit sun vector (the specular terms). */
  sun?: [number, number, number];
  /** A custom (possibly folded) grid; defaults to a flat one. */
  grid?: TerrainGrid;
  /** The scene's smooth-shading flag: emit displaced per-vertex normals. */
  smoothShading?: boolean;
}

/** The builder's inputs over the whole grid, all noise knobs off by default. */
function inputs(options: Options = {}): DetailMeshInputs {
  const cells = options.cells ?? 32;
  const camera = options.camera ?? [0, -300, 100];
  const target = options.target ?? [0, 0, 0];
  const grid = options.grid ?? flatGrid(cells);
  return {
    grid,
    colorMap: options.colorMap ?? null,
    wave: null,
    wavesOn: false,
    waveHeightAt: options.waveHeightAt ?? null,
    shadeMap: options.shadeMap ?? null,
    sun: options.sun ?? [0, 0, 1],
    dx: SPACING[0],
    dy: SPACING[1],
    verticalScale: options.verticalScale ?? 1,
    size: options.size ?? 15,
    depthCap: options.depthCap ?? 6,
    roughness: options.roughness ?? roughnessTable(100, 50),
    horizontalDeformation: options.horizontalDeformation ?? false,
    dither: options.dither ?? 0,
    irregularity: options.irregularity ?? 0,
    camera,
    factor: FOCAL,
    maxdim: MAXDIM,
    planes: options.boxFrustum === false ? planesFor(camera, target) : BOX_PLANES,
    renderRange: 0,
    bbox: [0, 0, 0, 0, 0],
    chunks: [{ col0: 0, row0: 0, col1: cells, row1: cells }],
    maxTriangles: options.maxTriangles,
    rejectOverBudget: options.rejectOverBudget,
    smoothShading: options.smoothShading,
  };
}

/** Build the mesh over the whole grid in one buffer. */
function build(options: Options = {}) {
  return buildDetailMesh(inputs(options));
}

/** The distinct `subdiv` values in a mesh (the leaf subdivision factors). */
function subdivs(mesh: ReturnType<typeof build>): Set<number> {
  const out = new Set<number>();
  for (let i = 0; i < mesh.count; i += 1) {
    out.add(mesh.vertices[i * DETAIL_VERTEX_FLOATS + 5]!);
  }
  return out;
}

describe('adaptive detail mesh', () => {
  it('emits whole triangles with the documented vertex layout', () => {
    const mesh = build();
    expect(mesh.count).toBeGreaterThan(0);
    expect(mesh.vertices.length).toBe(mesh.count * DETAIL_VERTEX_FLOATS);
    expect(mesh.count % 3).toBe(0);
    // Two triangles per leaf, so the vertex count is a multiple of six.
    expect(mesh.count % 6).toBe(0);
  });

  it('is a linear criterion: the near field reaches the depth cap', () => {
    // 120 m from a 30 m grid: 30·10·800·2 / (4·120) = 1000, which is still 15.6
    // at depth 5, so only the cap stops the recursion.
    const mesh = build({ camera: [0, -120, 0], target: [0, 0, 0] });
    expect(subdivs(mesh).has(64)).toBe(true);
    for (const subdiv of subdivs(mesh)) expect(subdiv).toBeLessThanOrEqual(64);
  });

  it('honours the depth cap', () => {
    // The cap is inclusive (`depth > cap`, leaf-normal.md §3.5): depthCap 0
    // still splits once, so leaves sit at depth 1 (subdiv 2).
    const mesh = build({ depthCap: 0, camera: [0, -300, 0], target: [0, 0, 0] });
    expect(mesh.count).toBe(32 * 32 * 4 * 6);
    expect([...subdivs(mesh)]).toEqual([2]);
  });

  it('gets coarser with distance (constant facet size on screen)', () => {
    // The criterion divides by the distance, so the same frame from 10× as far
    // needs ~10× fewer leaves per axis: the triangle count drops sharply.
    const near = build({ camera: [0, -300, 0], target: [0, 0, 0] });
    const far = build({ camera: [0, -3000, 0], target: [0, 0, 0] });
    expect(far.count).toBeLessThan(near.count);
    // A leaf at 3 km is a whole cell (30·10·1600/(4·3000) = 40 > 15 at depth 0,
    // 20 at depth 1, 10 at depth 2), so nothing reaches the cap there.
    expect([...subdivs(far)].every((subdiv) => subdiv <= 4)).toBe(true);
  });

  it('culls cells outside the frustum', () => {
    // Looking straight up from the ground: no cell is in front of the camera.
    const mesh = build({ camera: [0, 0, 100], target: [0, 0, 2000], boxFrustum: false });
    expect(mesh.count).toBe(0);
    // The same camera and grid with the box frustum draws the whole grid.
    // depthCap 0 splits once (inclusive cap), so 4 sub-quads per cell.
    expect(build({ camera: [0, 0, 100], target: [0, 0, 2000], depthCap: 0 }).count).toBe(
      32 * 32 * 4 * 6,
    );
  });

  it('keeps a flat grid flat, at the grid positions, with the noise off', () => {
    // roughness 0 → no z kick; no horizontal deformation → no x/y jitter;
    // dither 0 → the zone elevation is the base elevation. depthCap 1 gives
    // depth-2 leaves (inclusive cap: `depth > 1` → leaf at depth 2, subdiv 4).
    const mesh = build({ roughness: roughnessTable(0, 0), depthCap: 1 });
    for (let i = 0; i < mesh.count; i += 1) {
      const o = i * DETAIL_VERTEX_FLOATS;
      expect(mesh.vertices[o + 2]).toBe(0);
      expect(mesh.vertices[o + 3]).toBe(0);
      // Every vertex sits on the 7.5 m lattice of a depth-2 leaf.
      expect(mesh.vertices[o]! / 7.5).toBeCloseTo(Math.round(mesh.vertices[o]! / 7.5), 6);
      expect(mesh.vertices[o + 1]! / 7.5).toBeCloseTo(Math.round(mesh.vertices[o + 1]! / 7.5), 6);
    }
  });

  it('applies the vertical scale to the elevation', () => {
    const grid = paddedGrid(3, 3, () => 10);
    const camera: [number, number, number] = [0, -60, 10];
    const mesh = buildDetailMesh({
      grid,
      colorMap: null,
      wave: null,
      wavesOn: false,
      sun: [0, 0, 1],
      dx: SPACING[0],
      dy: SPACING[1],
      verticalScale: 2.5,
      size: 100000,
      depthCap: 0,
      roughness: roughnessTable(0, 0),
      horizontalDeformation: false,
      dither: 0,
      irregularity: 0,
      camera,
      factor: FOCAL,
      maxdim: MAXDIM,
      planes: BOX_PLANES,
      renderRange: 0,
      bbox: [0, 0, 0, 0, 0],
      chunks: [{ col0: 0, row0: 0, col1: 2, row1: 2 }],
    });
    expect(mesh.count).toBe(2 * 2 * 6);
    for (let i = 0; i < mesh.count; i += 1) {
      expect(mesh.vertices[i * DETAIL_VERTEX_FLOATS + 2]).toBe(25);
    }
  });

  it('degrades to coarser leaves at the triangle guard instead of leaving holes', () => {
    // The guard stops the recursion, not the mesh: every cell still emits a
    // leaf, so the frame has no holes — it is just coarser.
    const guarded = build({ maxTriangles: 100, camera: [0, -120, 0], target: [0, 0, 0] });
    const full = build({ camera: [0, -120, 0], target: [0, 0, 0] });
    expect(guarded.count).toBeLessThan(full.count);
    expect(guarded.count).toBeGreaterThan(0);
    // The budget is a hard cap, but a cell's own leaf is unavoidable: with a
    // budget below the cell floor the build stops at the floor, never above.
    expect(guarded.count / 3).toBe(2 * 32 * 32);
    // The builder reports the cap it respected, which the buffer enforces.
    expect(guarded.maxBytes).toBeGreaterThanOrEqual(guarded.vertices.byteLength);
    expect(full.maxBytes).toBeGreaterThanOrEqual(full.vertices.byteLength);
    // Every cell of the grid is covered: the leaves' xy area sums to the grid.
    const area = (mesh: typeof guarded) => {
      let sum = 0;
      for (let i = 0; i < mesh.count; i += 3) {
        const o = i * DETAIL_VERTEX_FLOATS;
        const x0 = mesh.vertices[o]!;
        const y0 = mesh.vertices[o + 1]!;
        const x1 = mesh.vertices[o + DETAIL_VERTEX_FLOATS]!;
        const y1 = mesh.vertices[o + DETAIL_VERTEX_FLOATS + 1]!;
        const x2 = mesh.vertices[o + 2 * DETAIL_VERTEX_FLOATS]!;
        const y2 = mesh.vertices[o + 2 * DETAIL_VERTEX_FLOATS + 1]!;
        sum += Math.abs((x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0)) / 2;
      }
      return sum;
    };
    expect(area(guarded)).toBeCloseTo(32 * 30 * 32 * 30, -3);
  });

  it('reports an over-budget floor instead of building it when asked', () => {
    // The final render passes `rejectOverBudget` and then draws the tile in
    // chunk batches (`detailBatches`): a floor above the budget never
    // allocates the floor's buffer.
    const rejected = build({
      maxTriangles: 100,
      camera: [0, -120, 0],
      target: [0, 0, 0],
      rejectOverBudget: true,
    });
    expect(rejected.overBudget).toBe(true);
    expect(rejected.count).toBe(0);
    expect(rejected.floorTriangles).toBe(2 * 32 * 32);
    // Under the budget the flag changes nothing.
    const plain = build({ camera: [0, -120, 0], target: [0, 0, 0] });
    const flagged = build({ camera: [0, -120, 0], target: [0, 0, 0], rejectOverBudget: true });
    expect(flagged.overBudget).toBeUndefined();
    expect(
      Buffer.from(
        flagged.vertices.buffer,
        flagged.vertices.byteOffset,
        flagged.vertices.byteLength,
      ).equals(
        Buffer.from(plain.vertices.buffer, plain.vertices.byteOffset, plain.vertices.byteLength),
      ),
    ).toBe(true);
  });

  it('streams an over-budget build in exact batches instead of coarsening it', () => {
    // The final render's path: a tile whose full quadtree is larger than one
    // buffer used to stop subdividing after the budget and leave whole cells as
    // 30 m quads. The streaming build flushes *between* cells instead, so each
    // batch fits the budget and the union is the uncapped mesh.
    const camera: [number, number, number] = [0, -120, 0];
    const full = build({ camera, target: [0, 0, 0], depthCap: 4 });
    const budget = 20_000;
    expect(full.count / 3).toBeGreaterThan(budget);

    const batches: Float32Array[] = [];
    buildDetailMeshes(
      inputs({ camera, target: [0, 0, 0], depthCap: 4, maxTriangles: budget }),
      (mesh) => {
        expect(mesh.count / 3).toBeLessThanOrEqual(budget);
        batches.push(new Float32Array(mesh.vertices));
      },
    );
    expect(batches.length).toBeGreaterThan(1);
    // Concatenated, the batches are byte-identical to the one-buffer build:
    // the flush is a boundary between cells, never a coarser leaf.
    const joined = new Float32Array(full.count * DETAIL_VERTEX_FLOATS);
    let at = 0;
    for (const batch of batches) {
      joined.set(batch, at);
      at += batch.length;
    }
    expect(at).toBe(full.count * DETAIL_VERTEX_FLOATS);
    expect(
      Buffer.from(joined.buffer).equals(
        Buffer.from(full.vertices.buffer, full.vertices.byteOffset, full.vertices.byteLength),
      ),
    ).toBe(true);
  });

  it("carries each leaf triangle's own facet normal", () => {
    // The fragment shader shades a leaf flat from this normal (lighting.md
    // rule 4). A screen-space derivative is not it: with 1–3 px facets the
    // 2×2 derivative quad straddles the neighbours and shades the boundary
    // pixels from a normal that belongs to neither triangle.
    const mesh = build({ depthCap: 1, size: 1, camera: [0, -60, 40], target: [0, 0, 0] });
    for (let i = 0; i < mesh.count; i += 3) {
      const at = (k: number) => {
        const o = (i + k) * DETAIL_VERTEX_FLOATS;
        return [mesh.vertices[o]!, mesh.vertices[o + 1]!, mesh.vertices[o + 2]!] as const;
      };
      const [ax, ay, az] = at(0);
      const [bx, by, bz] = at(1);
      const [cx, cy, cz] = at(2);
      const ux = bx - ax;
      const uy = by - ay;
      const uz = bz - az;
      const vx = cx - ax;
      const vy = cy - ay;
      const vz = cz - az;
      const nx = uy * vz - uz * vy;
      const ny = uz * vx - ux * vz;
      const nz = ux * vy - uy * vx;
      const length = Math.hypot(nx, ny, nz);
      for (let k = 0; k < 3; k += 1) {
        const o = (i + k) * DETAIL_VERTEX_FLOATS;
        expect(mesh.vertices[o + 6]).toBeCloseTo(nx / length, 5);
        expect(mesh.vertices[o + 7]).toBeCloseTo(ny / length, 5);
        expect(mesh.vertices[o + 8]).toBeCloseTo(nz / length, 5);
      }
      // The emitted winding keeps the normal pointing up.
      expect(nz).toBeGreaterThanOrEqual(0);
    }
  });

  it('displaces water vertices by the wave at their own position', () => {
    // The renderer evaluates the wave at every leaf corner, not just the grid
    // samples (water.md rule 2); a per-sample field would make the water a
    // bilinear interpolation of the 30 m cells. With the kicks off (zero
    // roughness) every water vertex sits exactly on the wave.
    const cells = 4;
    const colorMap = new Uint8Array((cells + 3) * (cells + 3)).fill(0x33);
    const calls: number[] = [];
    const waveHeightAt = (x: number, y: number) => {
      calls.push(x);
      return 0.5 * Math.sin(x / 7) + 0.25 * Math.cos(y / 5);
    };
    // Roughness 0 so only the wave moves the vertices (a water midpoint also
    // keeps half the z kick, tested separately).
    const mesh = build({
      cells,
      colorMap,
      waveHeightAt,
      depthCap: 2,
      size: 1,
      roughness: roughnessTable(0, 0),
    });
    // One evaluation per corner (a corner is shared by several triangles).
    expect(calls.length).toBeGreaterThan(cells);
    for (let i = 0; i < mesh.count; i += 1) {
      const o = i * DETAIL_VERTEX_FLOATS;
      const x = mesh.vertices[o]!;
      const y = mesh.vertices[o + 1]!;
      expect(mesh.vertices[o + 2]).toBeCloseTo(0.5 * Math.sin(x / 7) + 0.25 * Math.cos(y / 5), 6);
      // Flat undisplaced water: every leaf triangle is water1 or water2.
      expect([0x33, 0x34]).toContain(unpackLeafWater(mesh.vertices[o + 9]!)[0]);
    }
    const heights = new Set<number>();
    for (let i = 0; i < mesh.count; i += 1)
      heights.add(mesh.vertices[i * DETAIL_VERTEX_FLOATS + 2]!);
    expect(heights.size).toBeGreaterThan(cells + 1);
  });

  it('keeps half the z kick on a water midpoint', () => {
    const cells = 2;
    const colorMap = new Uint8Array((cells + 3) * (cells + 3)).fill(0x33);
    const flatWave = () => 0;
    const water = build({ cells, colorMap, waveHeightAt: flatWave, depthCap: 0, size: 1 });
    const land = build({ cells, depthCap: 0, size: 1 });
    // Same depth-1 mesh: the first leaf's third vertex is the centre of cell 0.
    const o = 2 * DETAIL_VERTEX_FLOATS + 2;
    const seed = averageHash4(
      cornerHash(0, 0),
      cornerHash(1, 0),
      cornerHash(0, 1),
      cornerHash(1, 1),
    );
    const kick = splitKick(0, 30, 1, seed, roughnessTable(100, 50));
    expect(kick).not.toBe(0);
    expect(land.vertices[o]).toBeCloseTo(kick, 5);
    expect(water.vertices[o]).toBeCloseTo(kick / 2, 5);
  });

  it('is watertight with the crossed jitter on: shared edges get identical midpoints', () => {
    // Every midpoint is a function of its edge's two corners only (item 11), so
    // neighbouring quads at the same depth agree. Count undirected xy edges: an
    // interior edge belongs to two triangles, so only the perimeter may appear
    // once (the c0-c3 diagonal is shared by the leaf's own two triangles).
    const cells = 4;
    const mesh = build({ cells, horizontalDeformation: true, depthCap: 2, size: 1 });
    const key = (o: number) =>
      `${mesh.vertices[o]!.toFixed(4)},${mesh.vertices[o + 1]!.toFixed(4)}`;
    const edges = new Map<string, number>();
    for (let t = 0; t < mesh.count; t += 3) {
      const ks = [0, 1, 2].map((k) => key((t + k) * DETAIL_VERTEX_FLOATS));
      for (let k = 0; k < 3; k += 1) {
        const a = ks[k]!;
        const b = ks[(k + 1) % 3]!;
        const id = a < b ? `${a}|${b}` : `${b}|${a}`;
        edges.set(id, (edges.get(id) ?? 0) + 1);
      }
    }
    let single = 0;
    for (const n of edges.values()) if (n === 1) single += 1;
    // Leaves at depth 3 (8 per cell side): the perimeter has 4*cells*8 edges.
    expect(single).toBe(4 * cells * 8);
  });

  it('gives the centre vertex no horizontal jitter (item 7b)', () => {
    const mesh = build({ cells: 2, horizontalDeformation: true, depthCap: 0, size: 1 });
    // First leaf = (tl, mt, ml, c) of cell (0, 0); vertex 2 of triangle 1 is c.
    const corner = (col: number, row: number) => {
      const j = cornerJitter(cornerHash(col, row), 30, 30, 1);
      return [col * 30 + j.dx, row * 30 + j.dy] as const;
    };
    const quad = [corner(0, 0), corner(1, 0), corner(0, 1), corner(1, 1)];
    const o = 2 * DETAIL_VERTEX_FLOATS;
    expect(mesh.vertices[o]).toBeCloseTo(quad.reduce((s, q) => s + q[0], 0) / 4, 4);
    expect(mesh.vertices[o + 1]).toBeCloseTo(quad.reduce((s, q) => s + q[1], 0) / 4, 4);
  });
});

describe('split displacement primitives (leaf-normal.md section 2)', () => {
  it('crosses the amps: x by the y edge delta, y by the x edge delta', () => {
    const horizontal = midpointJitter(1234, 100, 200, 30, 0);
    expect(horizontal.dx).toBeCloseTo(0, 12);
    expect(horizontal.dy).toBeCloseTo(jitterDraw(1234 + 100 - 200, 30), 12);
    const vertical = midpointJitter(1234, 100, 200, 0, 30);
    expect(vertical.dy).toBeCloseTo(0, 12);
    expect(vertical.dx).toBeCloseTo(jitterDraw(1234 + 100 + 200, 30), 12);
    // Two independent draws (seeds s+x+y and s-x+y): a diagonal edge does not
    // move x and y alike.
    const diag = midpointJitter(99, 50, 80, 30, 30);
    expect(diag.dx).not.toBe(diag.dy);
  });

  it('draws as the renderer: rand_s8(ftol(seed * 0.9864213579)) * amp / 750', () => {
    expect(jitterDraw(1000, 30)).toBeCloseTo((randS8(986) * 30) / 750, 12);
  });

  it('averages hashes with int32 wrap and truncating division', () => {
    expect(averageHash2(-3, 0)).toBe(-1);
    expect(averageHash2(0x7fffffff, 0x7fffffff)).toBe(-1);
    expect(averageHash4(1, 1, 1, 2)).toBe(1);
    expect(averageHash4(-1, -1, -1, -2)).toBe(-1);
  });

  it('mixes the corner hash through two LCG steps', () => {
    const h = cornerHash(3, 5);
    expect(h).toBe(h | 0);
    expect(cornerHash(3, 5)).toBe(h);
    expect(cornerHash(5, 3)).not.toBe(h);
  });

  it('takes the zone dither from the second LCG draw', () => {
    const seed = 777;
    const s1 = (Math.imul(seed, 0x41c64e6d) + 0x3039) >>> 0;
    const s2 = (Math.imul(s1, 0x41c64e6d) + 0x3039) >>> 0;
    const r = ((s2 >>> 16) & 0xff) - 0x80;
    expect(midpointDither(seed, 100)).toBe((((r * 30) >> 6) * 100) >> 8);
  });

  it('scales the z kick by |edge|*|amp|*T[depth]/250000 and clamps the depth', () => {
    const table = roughnessTable(100, 50);
    expect(splitKick(2, -30, -1, 5, table)).toBeCloseTo((randS8(5) * table[2]! * 30) / 250000, 12);
    expect(splitKick(99, 30, 1, 5, table)).toBe(splitKick(7, 30, 1, 5, table));
    expect(splitKick(-3, 30, 1, 5, table)).toBe(splitKick(0, 30, 1, 5, table));
  });

  it('gives water midpoints half the terrain kick', () => {
    // Same grid, same seeds: land vs water differ only in the kick scale.
    const cells = 4;
    const options = { cells, depthCap: 2, size: 1 };
    const land = build({
      ...options,
      colorMap: new Uint8Array((cells + 3) * (cells + 3)).fill(0x26),
    });
    const water = build({
      ...options,
      colorMap: new Uint8Array((cells + 3) * (cells + 3)).fill(0x33),
    });
    expect(water.count).toBe(land.count);
    let ratioChecked = 0;
    for (let i = 0; i < land.count; i += 1) {
      const zl = land.vertices[i * DETAIL_VERTEX_FLOATS + 2]!;
      const zw = water.vertices[i * DETAIL_VERTEX_FLOATS + 2]!;
      if (Math.abs(zl) > 1e-3) {
        // A level-2 midpoint inherits its parents' halved kicks too, so the
        // water z is the land z scaled by exactly one half.
        expect(zw).toBeCloseTo(zl / 2, 5);
        ratioChecked += 1;
      }
      expect(unpackLeafWater(land.vertices[i * DETAIL_VERTEX_FLOATS + 9]!)[0]).toBe(0);
    }
    expect(ratioChecked).toBeGreaterThan(0);
  });
});

/**
 * The quad's self-shadow magnitude and specular terms (lighting.md rules 8–9,
 * pending row NF1).
 *
 * The renderer's leaf emitter averages **triangle 1's** three already-interpolated
 * corner magnitudes and applies the penumbra chain once per quad; the quadtree
 * subdivider builds those corner values by averaging the magnitude field with the
 * same truncating integer divisions it uses for the valley term. The shader's old
 * fragment-bilinear field was right for 1–3 px leaves and wrong for a whole-cell
 * facet, so the magnitude is now a flat attribute. The specular is likewise one
 * value per quad, taken from triangle 1's normal and the view from corner 1 (the
 * expected behaviour at those call sites); a per-fragment view put a full
 * highlight on a 25 m facet whose reflected sun was merely near.
 */
describe('the quad shadow magnitude and specular terms', () => {
  /** A grid corner's magnitude: 0, or (rand&15)+16 from its own hash. */
  const magnitude = (col: number, row: number): number => (randS8(cornerHash(col, row)) & 15) + 16;

  /** A shade map of `grid`'s size with the given points shadowed. */
  function shadeMapFor(grid: TerrainGrid, shadowed: readonly [number, number][]): Uint16Array {
    const map = new Uint16Array(grid.data.length);
    for (const [col, row] of shadowed) map[row * (grid.width + 2) + col] = 0x100;
    return map;
  }

  const attr = (mesh: ReturnType<typeof build>, vertex: number, index: number): number =>
    mesh.vertices[vertex * DETAIL_VERTEX_FLOATS + index]!;

  /** The quad's self-shadow magnitude, unpacked from the water-class attribute. */
  const shadow = (mesh: ReturnType<typeof build>, vertex: number): number =>
    unpackLeafWater(attr(mesh, vertex, 9))[1];

  /** The triangle's `[R·V, sky facing]`, unpacked from the specular attribute. */
  const specular = (mesh: ReturnType<typeof build>, vertex: number): [number, number] =>
    unpackSpecular(attr(mesh, vertex, 11));

  it('packs the flat values losslessly into the 48 B stride', () => {
    // The memory ceiling: 12 floats per vertex, not 14. The three NF1 values
    // ride in two slots, and the decode must be bit-exact in an f32 for every
    // combination the builder can emit.
    expect(DETAIL_VERTEX_BYTES).toBe(48);
    expect(DETAIL_VERTEX_FLOATS).toBe(12);
    const classes = [0, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37];
    for (const waterClass of classes) {
      for (let selfShadow = 0; selfShadow <= 31; selfShadow += 1) {
        const packed = packLeafWater(waterClass, selfShadow);
        // Exact through the f32 store and the shader's floor/subtract decode.
        expect(Math.fround(packed)).toBe(packed);
        expect(unpackLeafWater(packed)).toEqual([waterClass, selfShadow]);
      }
    }
    // The specular pack fills 24 bits: the largest value is still an exact f32,
    // and 1.0 is representable for both terms (flat water seen from above has
    // exactly f = 1).
    const largest = packSpecular(1, 1);
    expect(largest).toBe(2 ** 24 - 1);
    expect(Math.fround(largest)).toBe(largest);
    expect(unpackSpecular(largest)).toEqual([1, 1]);
    // Quantisation: half a step at each width (1/65534 and 1/1022), far below
    // the fragment's byte quantisation of the two terms.
    for (let i = 0; i <= 1000; i += 1) {
      const specDot = 0.001 + (i / 1000) * 0.999;
      const glint = Math.min(1, Math.max(0.001, 1 - (i / 1000) * 1.2));
      const [spec, facing] = unpackSpecular(packSpecular(specDot, glint));
      expect(Math.abs(spec - specDot)).toBeLessThanOrEqual(1 / 65534);
      expect(Math.abs(facing - glint)).toBeLessThanOrEqual(1 / 1022);
    }
  });

  it('averages triangle 1 corners (c0,c1,c3), not all four, at a whole cell', () => {
    // Every corner shadowed over a 3×3-cell grid; the bottom-left corner (c2)
    // is not in triangle 1, and using it changes the value on the cells whose
    // corner hashes differ — so the check is not vacuous.
    const cells = 3;
    const grid = flatGrid(cells);
    const shadowed: [number, number][] = [];
    for (let row = 0; row <= cells; row += 1) {
      for (let col = 0; col <= cells; col += 1) shadowed.push([col, row]);
    }
    const mesh = build({ cells, shadeMap: shadeMapFor(grid, shadowed), size: 100000, depthCap: 0 });
    expect(mesh.count).toBe(cells * cells * 6);
    let different = 0;
    for (let cell = 0; cell < cells * cells; cell += 1) {
      const col = cell % cells;
      const row = Math.floor(cell / cells);
      const tri1 = Math.trunc(
        (magnitude(col, row) + magnitude(col + 1, row) + magnitude(col + 1, row + 1)) / 3,
      );
      const withC2 = Math.trunc(
        (magnitude(col, row) + magnitude(col + 1, row) + magnitude(col, row + 1)) / 3,
      );
      if (tri1 !== withC2) different += 1;
      for (let k = 0; k < 6; k += 1) expect(shadow(mesh, cell * 6 + k)).toBe(tri1);
    }
    expect(different).toBeGreaterThan(0);
  });

  it('leaves an unshadowed cell at 0 and a single marked corner at a third of its mark', () => {
    const grid = flatGrid(1);
    const none = build({ cells: 1, shadeMap: shadeMapFor(grid, []), size: 100000, depthCap: 0 });
    expect(shadow(none, 0)).toBe(0);
    const one = build({
      cells: 1,
      shadeMap: shadeMapFor(grid, [[1, 0]]),
      size: 100000,
      depthCap: 0,
    });
    expect(shadow(one, 0)).toBe(Math.trunc(magnitude(1, 0) / 3));
  });

  it('interpolates the field with the subdivider’s truncating averages', () => {
    // One cell split once (cap 0 → leaves at depth 1) with all corners marked:
    // the four sub-leaves read triangle 1's corners of their own quad, whose
    // values are the midpoints' (a+b)/2 and the centre's /4.
    const grid = flatGrid(1);
    const map = shadeMapFor(grid, [
      [0, 0],
      [1, 0],
      [0, 1],
      [1, 1],
    ]);
    const mesh = build({ cells: 1, shadeMap: map, size: 1, depthCap: 0 });
    expect(mesh.count).toBe(4 * 6);
    const m00 = magnitude(0, 0);
    const m10 = magnitude(1, 0);
    const m01 = magnitude(0, 1);
    const m11 = magnitude(1, 1);
    const mt = Math.trunc((m00 + m10) / 2);
    const ml = Math.trunc((m00 + m01) / 2);
    const mr = Math.trunc((m10 + m11) / 2);
    const mb = Math.trunc((m01 + m11) / 2);
    const c = Math.trunc((m00 + m10 + m01 + m11) / 4);
    // Sub-leaf order: (tl,mt,ml,c), (mt,tr,c,mr), (ml,c,bl,mb), (c,mr,mb,br).
    const expected = [
      Math.trunc((m00 + mt + c) / 3),
      Math.trunc((mt + m10 + mr) / 3),
      Math.trunc((ml + c + mb) / 3),
      Math.trunc((c + mr + m11) / 3),
    ];
    for (let leaf = 0; leaf < 4; leaf += 1) {
      for (let k = 0; k < 6; k += 1) expect(shadow(mesh, leaf * 6 + k)).toBe(expected[leaf]!);
    }
    // And the leaves really do differ, so the check is not vacuous.
    expect(new Set(expected).size).toBeGreaterThan(1);
  });

  it('computes one specular per triangle from its normal and corner 1’s view', () => {
    const camera: [number, number, number] = [0, -120, 90];
    const sun: [number, number, number] = [0.3, -0.8, 0.52];
    const mesh = build({ cells: 1, camera, sun, size: 100000, depthCap: 0 });
    // Flat grid: triangle 1's normal is +z and corner 1 (c1 = tr) is (30, 0, 0).
    const sx = sun[0] / Math.hypot(...sun);
    const sy = sun[1] / Math.hypot(...sun);
    const sz = sun[2] / Math.hypot(...sun);
    const vx = camera[0] - 30;
    const vy = camera[1] - 0;
    const vz = camera[2] - 0;
    const vl = Math.hypot(vx, vy, vz);
    // R = 2(n·sun)n − sun with n = (0,0,1).
    const rx = -sx;
    const ry = -sy;
    const rz = 2 * sz - sz;
    const expectedSpec = Math.min(1, Math.max(0.001, (rx * vx + ry * vy + rz * vz) / vl));
    // f = 1 − max((2n(n·V) − V).z, 0) = 1 − max(V.z, 0).
    const expectedGlint = Math.min(1, Math.max(0.001, 1 - Math.max(vz / vl, 0)));
    for (let v = 0; v < 6; v += 1) {
      const [spec, glint] = specular(mesh, v);
      expect(spec).toBeCloseTo(expectedSpec, 4);
      expect(glint).toBeCloseTo(expectedGlint, 2);
    }
    // Corner 1, not another corner: the view from c3 would give a different dot.
    const v3x = camera[0] - 30;
    const v3y = camera[1] - 30;
    const v3l = Math.hypot(v3x, v3y, vz);
    const fromC3 = (rx * v3x + ry * v3y + rz * vz) / v3l;
    expect(Math.abs(fromC3 - expectedSpec)).toBeGreaterThan(1e-3);
  });

  it('clamps the terms into the shader’s [0.001, 1] range', () => {
    // A sun exactly below the reflection of a straight-down view gives R·V = −1
    // (the shader's floor), and the same view gives a glint facing of 0.
    const camera: [number, number, number] = [30, 0, 90];
    const mesh = build({ cells: 1, camera, sun: [0, 0, -1], size: 100000, depthCap: 0 });
    for (let v = 0; v < 6; v += 1) {
      const [spec, glint] = specular(mesh, v);
      expect(spec).toBeCloseTo(0.001, 4);
      expect(glint).toBeCloseTo(0.001, 2);
    }
  });

  it('keeps the mesh deterministic and independent of the map when there is none', () => {
    const a = build({ cells: 2, size: 1, depthCap: 1 });
    const b = build({ cells: 2, size: 1, depthCap: 1 });
    expect(a.vertices).toEqual(b.vertices);
    for (let v = 0; v < a.count; v += 1) expect(shadow(a, v)).toBe(0);
  });
});

describe('the per-triangle specular on a folded cell', () => {
  it('lights the visible triangle’s facet, not the culled one’s', () => {
    // One corner lifted 60 m: the two triangles of the quad face very
    // differently (the AN1 ground camera has such cliffs). A quad-shared
    // specular would put both triangles on triangle 1's value.
    const cells = 1;
    const grid: TerrainGrid = {
      width: 2,
      height: 2,
      data: new Int16Array(16),
    };
    grid.data[0 * 4 + 0] = 0; // tl
    grid.data[0 * 4 + 1] = 0; // tr
    grid.data[1 * 4 + 0] = 0; // bl
    grid.data[1 * 4 + 1] = 60; // br
    const camera: [number, number, number] = [0, -120, 60];
    const sun: [number, number, number] = [-0.5, -0.5, 0.7071];
    const mesh = build({ cells, grid, camera, sun, size: 100000, depthCap: 0 });
    expect(mesh.count).toBe(6);
    const normal = (a: number[], b: number[]): number[] => {
      const ax = a[0]!,
        ay = a[1]!,
        az = a[2]!;
      const bx = b[0]!,
        by = b[1]!,
        bz = b[2]!;
      const n = [ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx];
      const l = Math.hypot(n[0]!, n[1]!, n[2]!);
      return [n[0]! / l, n[1]! / l, n[2]! / l];
    };
    const spec = (n: number[]): number => {
      const l = Math.hypot(sun[0], sun[1], sun[2]);
      const L = sun.map((v) => v / l);
      const c1 = [30, 0, 0];
      const v = [camera[0] - c1[0]!, camera[1] - c1[1]!, camera[2] - c1[2]!];
      const vl = Math.hypot(v[0]!, v[1]!, v[2]!);
      const V = v.map((x) => x / vl);
      const ns = n[0]! * L[0]! + n[1]! * L[1]! + n[2]! * L[2]!;
      const r = [2 * ns * n[0]! - L[0]!, 2 * ns * n[1]! - L[1]!, 2 * ns * n[2]! - L[2]!];
      const dot = r[0]! * V[0]! + r[1]! * V[1]! + r[2]! * V[2]!;
      return Math.min(1, Math.max(0.001, dot));
    };
    // Triangle 1 = (tl,tr,br); triangle 2 = (br,bl,tl).
    const n1 = normal([30, 0, 0], [30, 30, 60]);
    const n2 = normal([0, 30, 0], [30, 30, 60]);
    const expected1 = spec(n1);
    const expected2 = spec(n2);
    expect(Math.abs(expected1 - expected2)).toBeGreaterThan(1e-3);
    const value = (v: number, i: number): number => mesh.vertices[v * DETAIL_VERTEX_FLOATS + i]!;
    for (let v = 0; v < 3; v += 1)
      expect(unpackSpecular(value(v, 11))[0]).toBeCloseTo(expected1, 4);
    for (let v = 3; v < 6; v += 1)
      expect(unpackSpecular(value(v, 11))[0]).toBeCloseTo(expected2, 4);
    // The shadow magnitude stays one value over the quad.
    for (let v = 0; v < 6; v += 1) expect(unpackLeafWater(value(v, 9))[1]).toBe(0);
  });
});

describe('smooth vertex normals (smooth shading)', () => {
  /** One smooth normal per exact (x, y) position, asserting there is no seam. */
  function normalsByPosition(mesh: ReturnType<typeof build>): Map<string, string> {
    const out = new Map<string, string>();
    for (let v = 0; v < mesh.count; v += 1) {
      const at = v * DETAIL_VERTEX_FLOATS;
      const key = `${mesh.vertices[at]!},${mesh.vertices[at + 1]!}`;
      // Quantised to 1e-6: the copies of one grid point are bit-identical, so
      // any difference here is a real seam, not rounding.
      const normal = mesh
        .smoothNormals!.subarray(v * 3, v * 3 + 3)
        .map((value) => Math.round(value * 1e6))
        .join(',');
      const seen = out.get(key);
      if (seen === undefined) out.set(key, normal);
      else expect(seen).toBe(normal);
    }
    return out;
  }

  it('attaches the normals only when the flag is on, and keys on it', () => {
    expect(build().smoothNormals).toBeUndefined();
    const mesh = build({ smoothShading: true });
    expect(mesh.smoothNormals).toHaveLength(mesh.count * 3);
    // The flag is part of the mesh key, so a toggle rebuilds the mesh.
    const base = inputs();
    expect(detailMeshKey({ ...base, smoothShading: true })).not.toBe(
      detailMeshKey({ ...base, smoothShading: false }),
    );
  });

  it('smooths a flat, unsubdivided surface to the up normal', () => {
    // Detail off (level 0): whole-cell leaves, no displacement — the smooth
    // normal is the heightfield's (0, 0, 1), like the old coarse behaviour.
    const mesh = build({ smoothShading: true, size: 32000, depthCap: 0 });
    for (let v = 0; v < mesh.count; v += 1) {
      expect(mesh.smoothNormals![v * 3]!).toBeCloseTo(0, 6);
      expect(mesh.smoothNormals![v * 3 + 1]!).toBeCloseTo(0, 6);
      expect(mesh.smoothNormals![v * 3 + 2]!).toBeCloseTo(1, 6);
    }
  });

  it('follows the displaced surface, not the coarse heightfield', () => {
    // A close camera subdivides a flat grid, so the split kicks displace the
    // midpoints: the smooth normals must tilt with them (the in-shader
    // heightfield normal would stay (0, 0, 1) and the relief would shade away).
    const mesh = build({ smoothShading: true, camera: [0, -120, 0] });
    expect(subdivs(mesh).size).toBeGreaterThan(1);
    let tilted = 0;
    for (let v = 0; v < mesh.count; v += 1) {
      if (Math.abs(mesh.smoothNormals![v * 3]!) > 1e-4) tilted += 1;
      if (Math.abs(mesh.smoothNormals![v * 3 + 1]!) > 1e-4) tilted += 1;
    }
    expect(tilted).toBeGreaterThan(0);
  });

  it('gives one normal per grid point across the leaves that share it', () => {
    // A subdivided, kicked mesh: every position has a single smooth normal in
    // all of its vertex copies (adjacent leaves compute identical positions,
    // so the averaged facets meet exactly at the shared point — no seam).
    const mesh = build({ smoothShading: true, cells: 8, camera: [0, -120, 0] });
    expect(subdivs(mesh).size).toBeGreaterThan(1);
    const positions = normalsByPosition(mesh);
    expect(positions.size).toBeGreaterThan(0);
    // Each group was averaged over every incident triangle: the vertex count
    // (three per triangle) is far above the distinct grid points.
    expect(mesh.count).toBeGreaterThan(positions.size);
  });

  it('is the facet average: a plane keeps one constant normal everywhere', () => {
    // A planar slope (z = col·10) has one facet normal for every triangle, so
    // the smooth normal equals it at every vertex — the average cannot invent
    // a direction the surface does not have.
    const grid = paddedGrid(9, 9, (col) => col * 10);
    const mesh = build({ smoothShading: true, grid, size: 32000, depthCap: 0 });
    const length = Math.hypot(-10 / 30, 0, 1);
    for (let v = 0; v < mesh.count; v += 1) {
      expect(mesh.smoothNormals![v * 3]!).toBeCloseTo(-10 / 30 / length, 6);
      expect(mesh.smoothNormals![v * 3 + 1]!).toBeCloseTo(0, 6);
      expect(mesh.smoothNormals![v * 3 + 2]!).toBeCloseTo(1 / length, 6);
    }
  });

  it('works on the streaming batches and the standalone pass alike', () => {
    // buildDetailMeshes flushes batches whose vertices are a view of the reused
    // sink: the pass runs per batch and the result must not alias it.
    const batches: ReturnType<typeof build>[] = [];
    buildDetailMeshes(inputs({ smoothShading: true, cells: 16, maxTriangles: 60 }), (batch) => {
      expect(batch.smoothNormals).toHaveLength(batch.count * 3);
      batches.push(batch);
    });
    expect(batches.length).toBeGreaterThan(1);
    for (const batch of batches) {
      for (let v = 0; v < batch.count; v += 1) {
        const x = batch.vertices[v * DETAIL_VERTEX_FLOATS]!;
        const y = batch.vertices[v * DETAIL_VERTEX_FLOATS + 1]!;
        const length = Math.hypot(
          batch.smoothNormals![v * 3]!,
          batch.smoothNormals![v * 3 + 1]!,
          batch.smoothNormals![v * 3 + 2]!,
        );
        // Every normal is unit length, and the pass never wrote positions.
        expect(length).toBeCloseTo(1, 5);
        expect(Math.abs(x)).toBeLessThanOrEqual(30 * 16);
        expect(Math.abs(y)).toBeLessThanOrEqual(30 * 16);
      }
    }
    // The standalone pass over the same sink shape is pure: zeros in, up out.
    const flat = new Float32Array(6 * DETAIL_VERTEX_FLOATS);
    for (let t = 0; t < 2; t += 1) {
      for (let k = 0; k < 3; k += 1) {
        const at = (t * 3 + k) * DETAIL_VERTEX_FLOATS;
        flat[at + 2] = 0;
        flat[at + 6] = 0;
        flat[at + 7] = 0;
        flat[at + 8] = 1;
      }
    }
    const normals = smoothVertexNormals(flat, 6);
    for (let v = 0; v < 6; v += 1) {
      expect(normals[v * 3 + 2]!).toBeCloseTo(1, 6);
    }
  });
});
