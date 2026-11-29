/**
 * The preview's incremental detail mesh (R4).
 *
 * Two things are pinned here:
 *
 *  - `PreviewDetailBuilder` is the **same quadtree** as `buildDetailMesh`:
 *    drained in one go with identical inputs it must produce a byte-identical
 *    vertex stream. The builder cannot import the final path's internals (they
 *    are closures), so this equivalence is what keeps the copy from drifting.
 *  - the slicing is real: `advance` yields with a bounded amount of work, the
 *    cells come out in the same order across slices, and the budget still caps
 *    the mesh.
 */
import { describe, expect, it } from 'vitest';

import {
  cameraFrame,
  frustumPlanes,
  multiplyMat4,
  projectionMatrix,
  viewMatrix,
} from '@/render/camera';
import { roughnessTable } from '@/render/detail';
import {
  DEFAULT_DETAIL_TRIANGLE_BUDGET,
  buildDetailMesh,
  type DetailMeshInputs,
} from '@/render/detailMesh';
import {
  DEFAULT_PREVIEW_DETAIL_TRIANGLE_BUDGET,
  PREVIEW_DETAIL_DEPTH_CAP,
  PREVIEW_DETAIL_SIZE_SCALE,
  PreviewDetailBuilder,
  buildPreviewDetailMesh,
  previewDetailKnobs,
} from '@/render/previewDetail';
import type { TerrainGrid } from '@/scene/terrain';

const SPACING: [number, number] = [30, 30];
const MAXDIM = 800;
const FOCAL = 2;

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

function planesFor(camera: [number, number, number], target: [number, number, number]) {
  const frame = cameraFrame(camera, target);
  return frustumPlanes(
    multiplyMat4(projectionMatrix(FOCAL, MAXDIM, MAXDIM), viewMatrix(camera, frame)),
  );
}

/** A box frustum containing the whole test grid (no cell is culled). */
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
  colorMap?: Uint8Array | null;
  size?: number;
  depthCap?: number;
  horizontalDeformation?: boolean;
  dither?: number;
  irregularity?: number;
  verticalScale?: number;
  maxTriangles?: number;
  /** Use the box frustum so the counts do not depend on the cull. */
  boxFrustum?: boolean;
}

function inputs(options: Options = {}): DetailMeshInputs {
  const cells = options.cells ?? 24;
  const camera = options.camera ?? [300, -300, 120];
  const grid = paddedGrid(cells + 1, cells + 1, (col, row) =>
    Math.round(40 * Math.sin(col / 3) + 20 * Math.cos(row / 5)),
  );
  return {
    grid,
    colorMap: options.colorMap ?? new Uint8Array((cells + 3) * (cells + 3)).fill(0x26),
    wave: null,
    wavesOn: false,
    shadeMap: null,
    sun: [0, 0, 1],
    dx: SPACING[0],
    dy: SPACING[1],
    verticalScale: options.verticalScale ?? 1,
    size: options.size ?? 15,
    depthCap: options.depthCap ?? 4,
    roughness: roughnessTable(100, 50),
    horizontalDeformation: options.horizontalDeformation ?? true,
    dither: options.dither ?? 100,
    irregularity: options.irregularity ?? 50,
    camera,
    factor: FOCAL,
    maxdim: MAXDIM,
    planes: options.boxFrustum ? BOX_PLANES : planesFor(camera, [300, 500, 0]),
    renderRange: 0,
    bbox: [0, 0, 0, 0, 0],
    chunks: [{ col0: 0, row0: 0, col1: cells, row1: cells }],
    maxTriangles: options.maxTriangles,
  };
}

describe('preview detail builder', () => {
  it('reproduces the final builder byte for byte when drained in one go', () => {
    for (const options of [
      { cells: 10, size: 8, depthCap: 3 },
      { cells: 10, horizontalDeformation: false, dither: 0, irregularity: 0, size: 4, depthCap: 2 },
      { cells: 8, size: 1, depthCap: 5, verticalScale: 2 },
    ] satisfies Options[]) {
      const shared = inputs(options);
      const final = buildDetailMesh({ ...shared, maxTriangles: DEFAULT_DETAIL_TRIANGLE_BUDGET });
      const preview = buildPreviewDetailMesh({
        ...shared,
        maxTriangles: DEFAULT_DETAIL_TRIANGLE_BUDGET,
      });
      expect(preview.count).toBe(final.count);
      expect(preview.count).toBeGreaterThan(0);
      expect(preview.maxBytes).toBe(final.maxBytes);
      expect(preview.vertices.length).toBe(final.vertices.length);
      expect(preview.vertices).toEqual(final.vertices);
    }
  }, 30_000);

  it('emits the same mesh when advanced one leaf at a time', () => {
    const shared = inputs({ cells: 12, size: 6, depthCap: 3 });
    const once = buildPreviewDetailMesh({ ...shared, maxTriangles: 100_000 });
    const builder = new PreviewDetailBuilder({ ...shared, maxTriangles: 100_000 });

    let calls = 0;
    let progress = builder.advance(2, 1);
    while (!progress.done) {
      // A slice always leaves the counters consistent and never runs away.
      expect(progress.triangles).toBeLessThanOrEqual(once.count / 3);
      progress = builder.advance(2, 1);
      calls += 1;
      if (calls > 100_000) throw new Error('the sliced build did not finish');
    }
    expect(calls).toBeGreaterThan(10);
    expect(builder.mesh!.vertices).toEqual(once.vertices);
    expect(builder.mesh!.count).toBe(once.count);
  });

  it('counts cells first, then builds, and reports progress', () => {
    const builder = new PreviewDetailBuilder(inputs({ cells: 16 }));
    // One cell per call: the collect phase must not do any building.
    let progress = builder.advance(0, 1);
    expect(progress.collecting).toBe(true);
    expect(progress.triangles).toBe(0);
    while (progress.collecting) progress = builder.advance(0, 1);
    expect(progress.triangles).toBe(0);
    expect(progress.cells).toBeGreaterThan(0);
    // A triangle-bounded call emits at most one leaf over its quota.
    progress = builder.advance(100, 0);
    expect(progress.triangles).toBeLessThanOrEqual(102);
    expect(progress.triangles).toBeGreaterThan(0);
  });

  it('caps the mesh at the preview budget (the fail-safe)', () => {
    const shared = inputs({ cells: 8, size: 1, depthCap: 4, boxFrustum: true });
    const full = buildPreviewDetailMesh({ ...shared, maxTriangles: 1_000_000 });
    const builder = new PreviewDetailBuilder({ ...shared, maxTriangles: 100 });
    const capped = builder.finish();
    expect(capped.count).toBeLessThan(full.count);
    // The budget is a hard cap, but a cell's own leaf is unavoidable: with a
    // budget below the cell floor the build stops at the floor, never above.
    expect(builder.cells).toBeGreaterThan(0);
    expect(capped.count / 3).toBe(2 * builder.cells);
    // A budget above the floor only limits the splits.
    const mid = buildPreviewDetailMesh({ ...shared, maxTriangles: 5_000 });
    expect(mid.count).toBeLessThan(full.count);
    expect(mid.count / 3).toBeLessThanOrEqual(5_000);
    expect(mid.count / 3).toBeGreaterThan(capped.count / 3);
    // The reported cap is what the buffer enforces.
    expect(mid.maxBytes).toBeGreaterThanOrEqual(mid.vertices.byteLength);
  });

  it('stays inside the preview budget at the preview knobs', () => {
    const knobs = previewDetailKnobs({ fractal_texture_size: 10, fractal_texture_depth: 8 });
    expect(knobs).toEqual({
      size: 10 * PREVIEW_DETAIL_SIZE_SCALE,
      depthCap: PREVIEW_DETAIL_DEPTH_CAP,
    });
    const mesh = buildPreviewDetailMesh({
      ...inputs({ cells: 32, size: knobs.size, depthCap: knobs.depthCap }),
      maxTriangles: DEFAULT_PREVIEW_DETAIL_TRIANGLE_BUDGET,
    });
    expect(mesh.count / 3).toBeGreaterThan(2 * 32 * 32);
    expect(mesh.count / 3).toBeLessThanOrEqual(DEFAULT_PREVIEW_DETAIL_TRIANGLE_BUDGET);
  });

  it('keeps the preview cap at or below the scene depth, so Detail Off stays coarse', () => {
    // Level Off (depth 0) still splits once — the cap is inclusive — but the
    // preview never asks for more than the scene's own depth.
    expect(previewDetailKnobs({ fractal_texture_size: 32000, fractal_texture_depth: 0 })).toEqual({
      size: 32000 * PREVIEW_DETAIL_SIZE_SCALE,
      depthCap: 0,
    });
    expect(previewDetailKnobs({ fractal_texture_size: 7, fractal_texture_depth: 8 })).toEqual({
      size: 7 * PREVIEW_DETAIL_SIZE_SCALE,
      depthCap: PREVIEW_DETAIL_DEPTH_CAP,
    });
  });
});
