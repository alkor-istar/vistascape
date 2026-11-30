// @vitest-environment node
/**
 * The cloud layer's cull and per-cell cache (M4–M7 review A1, A2): the cull
 * pyramid is the real frustum (vz · 1/F), and a view change reuses the built
 * cells but produces exactly the from-scratch mesh.
 */
import { describe, expect, it } from 'vitest';

import { cameraFrame, type CameraFrame, type Vec3 } from '@/render/camera';
import { CLOUD_PATCH, CloudLayerCache, cloudLayer, type CloudInputs } from '@/render/clouds';

const SPACING = 30;
const CELL = 16 * SPACING;

function pattern(): Uint8Array {
  const out = new Uint8Array(CLOUD_PATCH * CLOUD_PATCH);
  for (let i = 0; i < out.length; i += 1) out[i] = (Math.sin(i * 0.013) * 127 + 128) | 0;
  return out;
}

function table(): Uint8Array {
  const out = new Uint8Array(256 * 4);
  for (let i = 0; i < 256; i += 1) out.set([255, 255, 255, i], i * 4);
  return out;
}

const PATTERN = pattern();
const TABLE = table();
const CAMERA: Vec3 = [4000, 4000, 1500];

function inputs(frame: CameraFrame, factor: number, detail = 0): CloudInputs {
  return {
    camera: CAMERA,
    frame,
    factor,
    minElevation: 0,
    maxElevation: 1000,
    altitude: 4000,
    detail,
    detailScale: 11,
    polygonSize: 1,
    spacingX: SPACING,
    spacingY: SPACING,
    pattern: PATTERN,
    table: TABLE,
    hazeDensity: 30,
    hazeColour: [200, 200, 200],
    sunDir: [0, 1, 0],
    aerialPerspective: false,
    imageSize: [320, 240],
    light: { sun: [1, 1, 1], ambient: [0.2, 0.2, 0.2], gain: 1 },
    reference: 200,
  };
}

/** Looking north (up a little) with a heading of `deg` degrees east of north. */
function frameAt(deg: number, pitch = 0.2): CameraFrame {
  const r = (deg * Math.PI) / 180;
  return cameraFrame(CAMERA, [
    CAMERA[0] + Math.sin(r) * 1000,
    CAMERA[1] + Math.cos(r) * 1000,
    CAMERA[2] + pitch * 1000,
  ]);
}

/** The `(i, j)` cells of a detail-0 mesh (6 vertices per cell, first = corner (i, j)). */
function cells(mesh: { positions: Float32Array; triangles: number }): Set<number> {
  const out = new Set<number>();
  for (let v = 0; v < mesh.triangles * 3; v += 6) {
    const i = Math.round(mesh.positions[v * 3]! / CELL) + 120;
    const j = Math.round(mesh.positions[v * 3 + 1]! / CELL) + 120;
    out.add(j * CLOUD_PATCH + i);
  }
  return out;
}

/** True when all four flat corners of cell (i, j) are well inside |NDC| < 1. */
function onScreen(frame: CameraFrame, factor: number, i: number, j: number): boolean {
  for (const [ci, cj] of [
    [i, j],
    [i + 1, j],
    [i, j + 1],
    [i + 1, j + 1],
  ] as const) {
    const d: Vec3 = [
      (ci - 120) * CELL - CAMERA[0],
      (cj - 120) * CELL - CAMERA[1],
      4000 - CAMERA[2],
    ];
    const dot = (a: Vec3) => d[0] * a[0] + d[1] * a[1] + d[2] * a[2];
    const z = dot(frame.forward);
    if (z <= 1) return false;
    if (Math.abs((factor * dot(frame.right)) / z) > 0.95) return false;
    if (Math.abs((factor * dot(frame.up)) / z) > 0.95) return false;
  }
  return true;
}

describe('cloud cull (A2)', () => {
  it('keeps every on-screen cell for a wide lens (focal < 16 mm)', () => {
    const frame = frameAt(0);
    const factor = 0.5; // 8 mm: a 127° field of view
    const drawn = cells(cloudLayer(inputs(frame, factor)));
    let wide = 0;
    for (let j = 0; j < CLOUD_PATCH - 1; j += 1) {
      for (let i = 0; i < CLOUD_PATCH - 1; i += 1) {
        if (!onScreen(frame, factor, i, j)) continue;
        expect(drawn.has(j * CLOUD_PATCH + i)).toBe(true);
        // Outside the old fixed 45° pyramid but on screen.
        if (!onScreen(frame, 1, i, j)) wide += 1;
      }
    }
    expect(wide).toBeGreaterThan(100);
  });

  it('culls more for a long lens', () => {
    const frame = frameAt(0);
    const normal = cloudLayer(inputs(frame, 1)).triangles;
    expect(cloudLayer(inputs(frame, 4)).triangles).toBeLessThan(normal);
    expect(cloudLayer(inputs(frame, 0.5)).triangles).toBeGreaterThan(normal);
  });
});

describe('cloud cell cache (A1)', () => {
  it('rebuilds the cull on a heading, pitch or focal change, identical to a fresh build', () => {
    const cache = new CloudLayerCache();
    const first = cache.build(inputs(frameAt(0), 1, 4));
    expect(first.triangles).toBeGreaterThan(0);
    const built = cache.lastBuiltCells;

    for (const [frame, factor] of [
      [frameAt(30), 1],
      [frameAt(30, -0.3), 1],
      [frameAt(30, -0.3), 0.6],
      [frameAt(0), 1],
    ] as const) {
      const cached = cache.build(inputs(frame, factor, 4));
      const fresh = cloudLayer(inputs(frame, factor, 4));
      expect(cached.triangles).toBe(fresh.triangles);
      expect(cached.positions).toEqual(fresh.positions);
      expect(cached.colours).toEqual(fresh.colours);
      expect(cached.alphas).toEqual(fresh.alphas);
    }
    // Back at the first view every cell is reused.
    expect(cache.lastBuiltCells).toBe(0);
    expect(built).toBeGreaterThan(0);
  });

  it('a heading change shows the clouds of the new view', () => {
    const cache = new CloudLayerCache();
    const north = cells(cache.build(inputs(frameAt(0), 1)));
    const south = cells(cache.build(inputs(frameAt(180), 1)));
    expect(south.size).toBeGreaterThan(0);
    const shared = [...south].filter((cell) => north.has(cell)).length;
    expect(shared).toBeLessThan(south.size / 4);
  });

  it('uses the cell size of the level, not a corner record’s', () => {
    // The renderer reads the cell size from the block's fifth slot (`+0x70`),
    // which holds the *current* level's size and is halved for each child;
    // there is no per-corner size. Reading a corner's own field mixed the
    // levels and kept subdividing small cells (156k triangles at detail 6
    // here, against 46k): the leaf facets fell below a pixel and dropped out
    // of the rasteriser as 1-px holes in the layer.
    const deep = cloudLayer(inputs(frameAt(0), 1, 6));
    const shallower = cloudLayer(inputs(frameAt(0), 1, 4));
    expect(deep.triangles).toBe(shallower.triangles);
    expect(deep.triangles).toBeLessThan(60_000);
  });

  it('drops the cache when the camera moves', () => {
    const cache = new CloudLayerCache();
    cache.build(inputs(frameAt(0), 1));
    const moved = { ...inputs(frameAt(0), 1), camera: [4100, 4000, 1500] as Vec3 };
    const cached = cache.build(moved);
    expect(cache.lastBuiltCells).toBeGreaterThan(0);
    expect(cached.positions).toEqual(cloudLayer(moved).positions);
  });
});
