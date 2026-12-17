/**
 * Golden hashes of the adaptive detail mesh with the Enhanced `smoothTerrain`
 * flag **off**.
 *
 * The smooth sub-cell surface (`terrainSurface.ts`) only runs when the builder
 * is given a `surface`; without one, the final render's quadtree and the
 * preview's bounded copy must emit exactly the bytes they did before the
 * surface existed. The hashes below were taken from the builder before the
 * surface was added, on a synthetic peak that exercises every displacement:
 * the split kicks, the crossed and grid-corner jitter, per-slot roughness,
 * water and beach slots with a wave, the zone table, the valley term, the
 * self-shadow magnitudes and the smooth-shading normals.
 */
import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { roughnessTable } from '@/render/detail';
import { buildDetailMesh, type DetailMeshInputs } from '@/render/detailMesh';
import { buildPreviewDetailMesh } from '@/render/previewDetail';
import type { TerrainGrid } from '@/scene/terrain';

const CELLS = 12;
const WIDTH = CELLS + 1;
const STRIDE = WIDTH + 2;

/** A crinkled peak with a lake in one corner, padded to `(w+2)·(h+2)`. */
function peakGrid(): TerrainGrid {
  const data = new Int16Array(STRIDE * (WIDTH + 2));
  for (let row = 0; row <= WIDTH; row += 1) {
    for (let col = 0; col <= WIDTH; col += 1) {
      const r = Math.hypot(col - 6.3, row - 5.7);
      const crinkle = ((col * 7919 + row * 104729) % 37) - 18;
      data[row * STRIDE + col] = Math.round(Math.max(-20, 900 - r * 140) + crinkle * 3);
    }
  }
  return { width: WIDTH, height: WIDTH, data };
}

function colourMap(grid: TerrainGrid): Uint8Array {
  const map = new Uint8Array(grid.data.length);
  for (let i = 0; i < map.length; i += 1) {
    const h = grid.data[i]!;
    // Water below 0, a beach strip, then zone slots by height.
    map[i] = h < 0 ? 0x33 : h < 40 ? 0x32 : h > 700 ? 0x2b : h > 400 ? 0x27 : 0x39;
  }
  return map;
}

function shadeMap(grid: TerrainGrid): Uint16Array {
  const map = new Uint16Array(grid.data.length);
  for (let i = 0; i < map.length; i += 1) map[i] = i % 5 === 0 ? 0x100 : 0;
  return map;
}

function inputs(horizontalDeformation: boolean, smoothShading: boolean): DetailMeshInputs {
  const grid = peakGrid();
  const slotRoughness = new Uint8Array(256).fill(100);
  slotRoughness[0x2b] = 140;
  slotRoughness[0x39] = 60;
  return {
    grid,
    colorMap: colourMap(grid),
    wave: null,
    wavesOn: false,
    waveHeightAt: (x, y) => Math.sin(x * 0.05) * 0.7 + Math.cos(y * 0.03) * 0.4,
    shadeMap: shadeMap(grid),
    sun: [0.3, -0.5, 0.812403840463596],
    dx: 30,
    dy: 30,
    verticalScale: 1.25,
    size: 12,
    depthCap: 5,
    roughness: roughnessTable(100, 50),
    horizontalDeformation,
    dither: 100,
    irregularity: 40,
    slotRoughness,
    smoothShading,
    zoneLines: { minElev: -25, maxElev: 1200, treeLine: 500, snowLine: 900 },
    valley: { effect: true, width: 3, strength: 50 },
    camera: [-60, -200, 900],
    factor: 2,
    maxdim: 400,
    planes: boxPlanes(),
    renderRange: 0,
    bbox: [0, 0, 0, 0, 0],
    chunks: [{ col0: 0, row0: 0, col1: CELLS, row1: CELLS }],
  };
}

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
  axes.forEach(([a, b, c], i) => {
    planes.set([a, b, c, 1e6], i * 4);
  });
  return planes;
}

function hash(mesh: { vertices: Float32Array; smoothNormals?: Float32Array }): string {
  const sha = createHash('sha256');
  sha.update(
    new Uint8Array(mesh.vertices.buffer, mesh.vertices.byteOffset, mesh.vertices.byteLength),
  );
  if (mesh.smoothNormals) {
    const n = mesh.smoothNormals;
    sha.update(new Uint8Array(n.buffer, n.byteOffset, n.byteLength));
  }
  return sha.digest('hex');
}

describe('detail mesh with smoothTerrain off (golden)', () => {
  it('final-render quadtree, jitter on, smooth shading on', () => {
    const mesh = buildDetailMesh(inputs(true, true));
    expect(mesh.count).toBe(GOLDEN.finalJitter.count);
    expect(hash(mesh)).toBe(GOLDEN.finalJitter.sha);
  });

  it('final-render quadtree, jitter off, flat shading', () => {
    const mesh = buildDetailMesh(inputs(false, false));
    expect(mesh.count).toBe(GOLDEN.finalPlain.count);
    expect(hash(mesh)).toBe(GOLDEN.finalPlain.sha);
  });

  it('preview quadtree, jitter on, smooth shading on', () => {
    const mesh = buildPreviewDetailMesh(inputs(true, true));
    expect(mesh.count).toBe(GOLDEN.preview.count);
    expect(hash(mesh)).toBe(GOLDEN.preview.sha);
  });
});

const GOLDEN = {
  finalJitter: {
    count: 184266,
    sha: '930da77a81c54cb2322bf928c63f2186ab071a5a18af9f8f0b989f6a6e83673c',
  },
  finalPlain: {
    count: 187938,
    sha: 'c0ed2eceab20e39e3fbfb3a338c7d9cdf85c7d6d498802ee8b34531b210df50f',
  },
  preview: {
    count: 184266,
    sha: '930da77a81c54cb2322bf928c63f2186ab071a5a18af9f8f0b989f6a6e83673c',
  },
};
