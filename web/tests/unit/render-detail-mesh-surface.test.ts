/**
 * The adaptive detail mesh on the smooth sub-cell surface (Enhanced
 * `smoothTerrain`): grid corners keep the grid heights, every subdivision
 * vertex lies on the surface (plus its kicks), the horizontal jitter is
 * tangential, the kicks are damped on steep faces, and smooth normals follow
 * the analytic gradient. The flag-off bytes are pinned separately
 * (`render-detail-mesh-golden.test.ts`).
 */
import { describe, expect, it } from 'vitest';

import { roughnessTable } from '@/render/detail';
import {
  DETAIL_VERTEX_FLOATS,
  buildDetailMesh,
  detailMeshKey,
  type DetailMeshInputs,
} from '@/render/detailMesh';
import { buildPreviewDetailMesh } from '@/render/previewDetail';
import { TerrainSurface, type SurfaceParams } from '@/render/terrainSurface';
import type { TerrainGrid } from '@/scene/terrain';

const SPACING = 30;
const CELLS = 8;

function grid(value: (c: number, r: number) => number): TerrainGrid {
  const width = CELLS + 1;
  const data = new Int16Array((width + 2) * (width + 2));
  for (let r = 0; r <= width; r += 1) {
    for (let c = 0; c <= width; c += 1) data[r * (width + 2) + c] = Math.round(value(c, r));
  }
  return { width, height: width, data };
}

/** A cone-like peak with a crinkle, so the surface is far from linear. */
const peak = grid(
  (c, r) => Math.max(0, 1200 - 160 * Math.hypot(c - 4.4, r - 4.1)) + ((c * r) % 3) * 9,
);

const PARAMS: SurfaceParams = { smoothness: 1, sharpness: 0.5, steep: 0 };

function boxPlanes(): Float32Array {
  const planes = new Float32Array(24);
  [
    [1, 0, 0],
    [-1, 0, 0],
    [0, 1, 0],
    [0, -1, 0],
    [0, 0, 1],
    [0, 0, -1],
  ].forEach(([a, b, c], i) => planes.set([a!, b!, c!, 1e6], i * 4));
  return planes;
}

function inputs(options: {
  grid?: TerrainGrid;
  surface?: SurfaceParams | null;
  jitter?: boolean;
  roughness?: number[];
  verticalScale?: number;
}): DetailMeshInputs {
  return {
    grid: options.grid ?? peak,
    colorMap: null,
    wave: null,
    wavesOn: false,
    sun: [0, 0, 1],
    dx: SPACING,
    dy: SPACING,
    verticalScale: options.verticalScale ?? 1,
    size: 10,
    depthCap: 4,
    roughness: options.roughness ?? roughnessTable(0, 0),
    horizontalDeformation: options.jitter ?? false,
    dither: 0,
    irregularity: 0,
    surface: options.surface === undefined ? PARAMS : options.surface,
    camera: [120, -300, 1500],
    factor: 2,
    maxdim: 400,
    planes: boxPlanes(),
    renderRange: 0,
    bbox: [0, 0, 0, 0, 0],
    chunks: [{ col0: 0, row0: 0, col1: CELLS, row1: CELLS }],
  };
}

/** The largest |z − S(x, y)| over the emitted vertices. */
function offSurface(mesh: { vertices: Float32Array; count: number }, surface: TerrainSurface) {
  const out = new Float64Array(3);
  let worst = 0;
  for (let v = 0; v < mesh.count; v += 1) {
    const at = v * DETAIL_VERTEX_FLOATS;
    surface.sample(mesh.vertices[at]! / SPACING, mesh.vertices[at + 1]! / SPACING, out);
    worst = Math.max(worst, Math.abs(mesh.vertices[at + 2]! - out[0]!));
  }
  return worst;
}

describe('detail mesh on the smooth surface', () => {
  it('keeps the grid heights at the grid corners and puts every split on the surface', () => {
    const mesh = buildDetailMesh(inputs({ verticalScale: 1.5 }));
    expect(mesh.count).toBeGreaterThan(0);
    const surface = new TerrainSurface(peak, 1.5, PARAMS);
    let corners = 0;
    for (let v = 0; v < mesh.count; v += 1) {
      const at = v * DETAIL_VERTEX_FLOATS;
      const gx = mesh.vertices[at]! / SPACING;
      const gy = mesh.vertices[at + 1]! / SPACING;
      if (Number.isInteger(gx) && Number.isInteger(gy)) {
        corners += 1;
        expect(mesh.vertices[at + 2]).toBe(Math.fround(peak.data[gy * (CELLS + 3) + gx]! * 1.5));
      }
    }
    expect(corners).toBeGreaterThan(0);
    // f32 positions: the residual is the vertex rounding, not a linear midpoint.
    expect(offSurface(mesh, surface)).toBeLessThan(1e-3);
    // The linear midpoints of the Classic mesh are metres off the surface.
    expect(offSurface(buildDetailMesh(inputs({ surface: null })), surface)).toBeGreaterThan(1);
  });

  it('moves jittered vertices along the surface (tangential jitter)', () => {
    const surface = new TerrainSurface(peak, 1, PARAMS);
    const mesh = buildDetailMesh(inputs({ jitter: true }));
    expect(offSurface(mesh, surface)).toBeLessThan(1e-3);
    // Without the surface the jitter leaves the corners at their own height.
    const classic = buildDetailMesh(inputs({ jitter: true, surface: null }));
    expect(offSurface(classic, surface)).toBeGreaterThan(1);
  });

  it('damps the split kicks on steep faces', () => {
    // A 60° plane: every kick is fully damped at steep = 1, so the mesh stays
    // on the surface; on a flat grid the same kicks displace it.
    const tan60 = Math.tan(Math.PI / 3);
    const steepPlane = grid((c) => c * SPACING * tan60);
    const flat = grid(() => 100);
    const rough = roughnessTable(100, 50);
    const damped = { smoothness: 1, sharpness: 0, steep: 1 };
    const steepMesh = buildDetailMesh(
      inputs({ grid: steepPlane, roughness: rough, surface: damped }),
    );
    expect(offSurface(steepMesh, new TerrainSurface(steepPlane, 1, damped))).toBeLessThan(1e-2);
    const flatMesh = buildDetailMesh(inputs({ grid: flat, roughness: rough, surface: damped }));
    expect(offSurface(flatMesh, new TerrainSurface(flat, 1, damped))).toBeGreaterThan(0.1);
    // Undamped, the steep plane gets its kicks too.
    const undamped = { ...damped, steep: 0 };
    const kicked = buildDetailMesh(
      inputs({ grid: steepPlane, roughness: rough, surface: undamped }),
    );
    expect(offSurface(kicked, new TerrainSurface(steepPlane, 1, undamped))).toBeGreaterThan(0.1);
  });

  it('implies smooth normals that follow the analytic gradient', () => {
    const plane = grid((c, r) => 50 + c * 12 - r * 20);
    const mesh = buildDetailMesh(inputs({ grid: plane, jitter: true }));
    const normals = mesh.smoothNormals!;
    expect(normals).toBeDefined();
    const length = Math.hypot(12 / SPACING, 20 / SPACING, 1);
    for (let v = 0; v < mesh.count; v += 1) {
      expect(normals[v * 3]).toBeCloseTo(-12 / SPACING / length, 4);
      expect(normals[v * 3 + 1]).toBeCloseTo(20 / SPACING / length, 4);
      expect(normals[v * 3 + 2]).toBeCloseTo(1 / length, 4);
    }
    // The kicks tilt the normals away from the base plane.
    const kicked = buildDetailMesh(
      inputs({ grid: plane, jitter: true, roughness: roughnessTable(100, 50) }),
    );
    let tilted = 0;
    for (let v = 0; v < kicked.count; v += 1) {
      tilted = Math.max(tilted, Math.abs(kicked.smoothNormals![v * 3 + 2]! - 1 / length));
    }
    expect(tilted).toBeGreaterThan(1e-3);
  });

  it('builds the same mesh in the preview builder', () => {
    const a = buildDetailMesh(inputs({ jitter: true, roughness: roughnessTable(100, 50) }));
    const b = buildPreviewDetailMesh(inputs({ jitter: true, roughness: roughnessTable(100, 50) }));
    expect(b.count).toBe(a.count);
    expect(Buffer.from(b.vertices.buffer, b.vertices.byteOffset, b.vertices.byteLength)).toEqual(
      Buffer.from(a.vertices.buffer, a.vertices.byteOffset, a.vertices.byteLength),
    );
    expect(b.smoothNormals).toEqual(a.smoothNormals);
  });

  it('keys the surface parameters', () => {
    const base = inputs({});
    expect(detailMeshKey(base)).not.toBe(detailMeshKey({ ...base, surface: null }));
    expect(detailMeshKey(base)).not.toBe(
      detailMeshKey({ ...base, surface: { ...PARAMS, sharpness: 0.9 } }),
    );
  });
});
