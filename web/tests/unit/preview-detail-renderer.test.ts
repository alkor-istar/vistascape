/**
 * The preview's adaptive detail mesh, end to end on a recording fake WebGL2
 * context (R4).
 *
 * What is pinned:
 *
 *  - the preview draws its coarse mesh, reports `idle`, then — after
 *    `startPreviewDetail` + sliced `stepPreviewDetail` calls — draws the
 *    uploaded fine mesh and reports `ready`, all within the preview budget;
 *  - a camera move invalidates it: the next frame is coarse again and a fresh
 *    build becomes available;
 *  - `cancelPreviewDetail` drops a running build without uploading it;
 *  - a rejected upload is the fail-safe: the coarse mesh keeps drawing, the key
 *    is not retried, and the final render's own detail buffer is untouched;
 *  - `lod: false` (the tiling tests) never uses the detail mesh.
 */
import { describe, expect, it } from 'vitest';

import { createDefaultDocument, type SceneDocument } from '@/scene/document';
import type { DerivedMaps } from '@/scene/colorMaps';
import type { TerrainGrid } from '@/scene/terrain';
import type { Vec3 } from '@/render/camera';
import { Renderer } from '@/render/renderer';
import { DEFAULT_PREVIEW_DETAIL_TRIANGLE_BUDGET } from '@/render/previewDetail';

type Call = [string, unknown[]];

/**
 * A WebGL2 stand-in that behaves like a healthy context: every allocation
 * succeeds and `getError` reports NO_ERROR, except when a test arms a
 * `bufferData` failure (the driver rejecting an oversized mesh).
 */
function fakeGl() {
  const calls: Call[] = [];
  const constants = new Map<string, number>();
  const state = { lost: false, nextId: 1, failUploads: 0, pendingError: 0 };
  const handlers: Record<string, (...args: unknown[]) => unknown> = {
    isContextLost: () => state.lost,
    getParameter: () => 4096,
    getExtension: () => null,
    getShaderParameter: () => true,
    getProgramParameter: () => true,
    getUniformLocation: (_program, name) => ({ name }),
    getAttribLocation: () => 0,
    getUniformBlockIndex: () => 0,
    checkFramebufferStatus: () => constants.get('FRAMEBUFFER_COMPLETE'),
    bufferData: () => {
      if (state.failUploads > 0) {
        state.failUploads -= 1;
        // The rejection is only visible through the error queue, like a real
        // OUT_OF_MEMORY / INVALID_VALUE from `bufferData`.
        state.pendingError = constants.get('INVALID_VALUE') ?? 0x0501;
      }
    },
    getError: () => {
      const error = state.pendingError;
      state.pendingError = 0;
      return error;
    },
  };
  const gl = new Proxy(
    {},
    {
      get(_target, prop: string) {
        if (prop === 'INVALID_INDEX') return 0xffffffff;
        if (prop === 'NO_ERROR') return 0;
        if (/^[A-Z0-9_]+$/.test(prop)) {
          if (!constants.has(prop)) constants.set(prop, constants.size + 1);
          return constants.get(prop);
        }
        return (...args: unknown[]) => {
          calls.push([prop, args]);
          if (state.lost && prop.startsWith('create')) return null;
          if (prop.startsWith('create')) return { id: state.nextId++, kind: prop };
          return handlers[prop]?.(...args);
        };
      },
    },
  ) as unknown as WebGL2RenderingContext;
  const count = (name: string) => calls.filter(([n]) => n === name).length;
  return { gl, calls, state, count };
}

function fakeCanvas(gl: WebGL2RenderingContext): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  (canvas as unknown as { getContext: () => unknown }).getContext = () => gl;
  return canvas;
}

function grid(width: number, height: number, value = (col: number, row: number) => col + row) {
  const data = new Int16Array((width + 2) * (height + 2));
  for (let row = 0; row <= height; row += 1) {
    for (let col = 0; col <= width; col += 1) data[row * (width + 2) + col] = value(col, row);
  }
  return { width, height, data };
}

/** The kernel maps are "ready" for this grid (the detail path needs them). */
function maps(terrain: TerrainGrid): DerivedMaps {
  return {
    grid: terrain,
    color: new Uint8Array((terrain.width + 2) * (terrain.height + 2)).fill(0x26),
    shade: new Uint16Array((terrain.width + 2) * (terrain.height + 2)).fill(128),
    strata: new Uint8Array(256).fill(128),
    trees: null,
    treeTemplates: null,
    treeTemplateKey: '',
    houses: null,
    houseTemplates: null,
    houseTemplateKey: '',
  };
}

function sceneLooking(camera: Vec3, target: Vec3): SceneDocument {
  const document = createDefaultDocument();
  return {
    ...document,
    settings: {
      ...document.settings,
      camera_position: camera,
      target_position: target,
      bank: 0,
      focal_length: 2,
      image_size: [640, 480],
      grid_spacing: [30, 30],
      render_range: 0,
      bbox: [0, 0, 0, 0, 0],
      // Only the terrain pass draws below.
      sky: 0,
      horizon: 0,
      clouds: 0,
      stars_moon: [0, 0],
      fractal_texture_size: 15,
      fractal_texture_depth: 6,
    },
  } as unknown as SceneDocument;
}

function makeRenderer() {
  const fake = fakeGl();
  const renderer = Renderer.create(fakeCanvas(fake.gl))!;
  return { fake, renderer };
}

/** Calls made by one render. */
function frameCalls(fake: ReturnType<typeof fakeGl>, render: () => unknown) {
  const start = fake.calls.length;
  const stats = render() as { triangles: number; chunks: number };
  return { stats, calls: fake.calls.slice(start) };
}

const drawnElements = (calls: Call[]) =>
  calls.filter(([name]) => name === 'drawElements').map(([, args]) => args[1] as number);
const drawnArrays = (calls: Call[]) =>
  calls.filter(([name]) => name === 'drawArrays').map(([, args]) => args[2] as number);

/** Run the sliced build to completion; returns the number of slices. */
function buildToEnd(renderer: Renderer, batch = 2_000): number {
  let slices = 0;
  for (;;) {
    const report = renderer.stepPreviewDetail(batch, 512);
    slices += 1;
    if (report.finished) {
      expect(report.state).toBe('ready');
      return slices;
    }
    expect(report.state).toBe('building');
    if (slices > 100_000) throw new Error('the preview build did not finish');
  }
}

describe('preview detail mesh (renderer)', () => {
  it('builds after start and draws over the coarse backdrop, within the budget', () => {
    const { fake, renderer } = makeRenderer();
    const terrain = grid(160, 160);
    const document = sceneLooking([2400, -1200, 400], [2400, 2400, 0]);
    renderer.setScene(document, terrain, maps(terrain));

    const first = frameCalls(fake, () =>
      renderer.render({ width: 320, height: 240, target: 'preview', lod: true }),
    );
    // The coarse preview: chunk draws, no detail mesh.
    expect(drawnElements(first.calls).length).toBeGreaterThan(0);
    expect(drawnArrays(first.calls)).toEqual([]);
    expect(renderer.previewDetailState()).toBe('idle');
    expect(renderer.previewDetailTriangles).toBe(0);

    expect(renderer.startPreviewDetail()).toBe(true);
    // Starting twice is idempotent (the builder is already running).
    expect(renderer.startPreviewDetail()).toBe(true);
    expect(renderer.previewDetailState()).toBe('building');
    const slices = buildToEnd(renderer);
    expect(slices).toBeGreaterThan(1);
    expect(renderer.previewDetailState()).toBe('ready');

    const triangles = renderer.previewDetailTriangles;
    expect(triangles).toBeGreaterThan(0);
    // The budget is a hard cap (minus the unavoidable one-leaf-per-cell floor).
    expect(triangles).toBeLessThanOrEqual(DEFAULT_PREVIEW_DETAIL_TRIANGLE_BUDGET);

    const second = frameCalls(fake, () =>
      renderer.render({ width: 320, height: 240, target: 'preview', lod: true }),
    );
    // The coarse chunks come first as the crack backdrop (the expected
    // painter order), then one non-indexed draw of the whole detail mesh.
    expect(drawnElements(second.calls)).toEqual(drawnElements(first.calls));
    expect(drawnArrays(second.calls)).toContain(triangles * 3);
    expect(second.stats.triangles).toBe(triangles + first.stats.triangles);
    expect(second.stats.chunks).toBeGreaterThan(0);
    // Nothing left to build for this camera.
    expect(renderer.startPreviewDetail()).toBe(false);
  });

  it('paints the coarse backdrop, clears depth, then draws the detail mesh', () => {
    const { fake, renderer } = makeRenderer();
    const terrain = grid(160, 160);
    renderer.setScene(sceneLooking([2400, -1200, 400], [2400, 2400, 0]), terrain, maps(terrain));
    renderer.render({ width: 320, height: 240, target: 'preview', lod: true });
    renderer.startPreviewDetail();
    buildToEnd(renderer);

    const frame = frameCalls(fake, () =>
      renderer.render({ width: 320, height: 240, target: 'preview', lod: true }),
    );
    const lastChunk = frame.calls.reduce((last, [n], i) => (n === 'drawElements' ? i : last), -1);
    const clear = frame.calls.findIndex(([n], i) => i > lastChunk && n === 'clear');
    const detail = frame.calls.findIndex(([n], i) => i > lastChunk && n === 'drawArrays');
    // The backdrop's depth exists only to resolve its own chunks: the depth
    // buffer is cleared so the detail mesh wins wherever it has coverage, and
    // the gaps fall back to the backdrop's colour.
    expect(lastChunk).toBeGreaterThanOrEqual(0);
    expect(clear).toBeGreaterThan(lastChunk);
    expect(detail).toBeGreaterThan(clear);
  });

  it('invalidates on a camera move and rebuilds for the new view', () => {
    const { fake, renderer } = makeRenderer();
    const terrain = grid(160, 160);
    const mapsOf = maps(terrain);
    renderer.setScene(sceneLooking([2400, -1200, 400], [2400, 2400, 0]), terrain, mapsOf);
    renderer.render({ width: 320, height: 240, target: 'preview', lod: true });
    renderer.startPreviewDetail();
    buildToEnd(renderer);
    expect(renderer.previewDetailState()).toBe('ready');

    // The camera moves: the old mesh no longer matches any key.
    renderer.setScene(sceneLooking([2600, -1400, 500], [2400, 2400, 0]), terrain, mapsOf);
    const moved = frameCalls(fake, () =>
      renderer.render({ width: 320, height: 240, target: 'preview', lod: true }),
    );
    expect(drawnElements(moved.calls).length).toBeGreaterThan(0);
    expect(renderer.previewDetailState()).toBe('idle');
    expect(renderer.previewDetailTriangles).toBe(0);

    // A fresh build is available for the new camera.
    expect(renderer.startPreviewDetail()).toBe(true);
    buildToEnd(renderer);
    expect(renderer.previewDetailState()).toBe('ready');
  });

  it('invalidates on a frame-size change (the dynamic-resolution fallback)', () => {
    const { renderer } = makeRenderer();
    const terrain = grid(160, 160);
    const mapsOf = maps(terrain);
    renderer.setScene(sceneLooking([2400, -1200, 400], [2400, 2400, 0]), terrain, mapsOf);
    renderer.render({ width: 320, height: 240, target: 'preview', lod: true });
    renderer.startPreviewDetail();
    buildToEnd(renderer);
    expect(renderer.previewDetailState()).toBe('ready');

    // 50 % resolution: the criterion's maxdim halves, so the mesh is rebuilt.
    renderer.render({ width: 160, height: 120, target: 'preview', lod: true });
    expect(renderer.previewDetailState()).toBe('idle');
    expect(renderer.startPreviewDetail()).toBe(true);
    buildToEnd(renderer);
    expect(renderer.previewDetailState()).toBe('ready');
  });

  it('restarts a build that belongs to a previous key', () => {
    const { renderer } = makeRenderer();
    const terrain = grid(160, 160);
    const mapsOf = maps(terrain);
    renderer.setScene(sceneLooking([2400, -1200, 400], [2400, 2400, 0]), terrain, mapsOf);
    renderer.render({ width: 320, height: 240, target: 'preview', lod: true });
    renderer.startPreviewDetail();
    renderer.stepPreviewDetail(2_000, 512);
    expect(renderer.previewDetailState()).toBe('building');

    // A caller that draws without cancelling leaves the builder behind for the
    // old camera; the next start must not mistake it for this key's build.
    renderer.setScene(sceneLooking([2600, -1400, 500], [2400, 2400, 0]), terrain, mapsOf);
    renderer.render({ width: 320, height: 240, target: 'preview', lod: true });
    expect(renderer.startPreviewDetail()).toBe(true);
    buildToEnd(renderer);
    expect(renderer.previewDetailState()).toBe('ready');
  });

  it('drops a cancelled build without uploading it', () => {
    const { fake, renderer } = makeRenderer();
    const terrain = grid(160, 160);
    renderer.setScene(sceneLooking([2400, -1200, 400], [2400, 2400, 0]), terrain, maps(terrain));
    renderer.render({ width: 320, height: 240, target: 'preview', lod: true });
    renderer.startPreviewDetail();
    renderer.stepPreviewDetail(2_000, 512);
    expect(renderer.previewDetailState()).toBe('building');

    renderer.cancelPreviewDetail();
    expect(renderer.previewDetailState()).toBe('idle');
    // The mesh was never uploaded: the next frame is still the coarse mesh.
    const frame = frameCalls(fake, () =>
      renderer.render({ width: 320, height: 240, target: 'preview', lod: true }),
    );
    expect(drawnElements(frame.calls).length).toBeGreaterThan(0);
    expect(renderer.previewDetailTriangles).toBe(0);
    // And a new build starts from scratch.
    expect(renderer.startPreviewDetail()).toBe(true);
    buildToEnd(renderer);
    expect(renderer.previewDetailState()).toBe('ready');
  });

  it('falls back to the coarse mesh when the upload is rejected, and never retries', () => {
    const { fake, renderer } = makeRenderer();
    const terrain = grid(160, 160);
    renderer.setScene(sceneLooking([2400, -1200, 400], [2400, 2400, 0]), terrain, maps(terrain));
    renderer.render({ width: 320, height: 240, target: 'preview', lod: true });
    renderer.startPreviewDetail();

    // The driver rejects the buffer allocation.
    fake.state.failUploads = 1;
    let report = renderer.stepPreviewDetail(10_000_000, 10_000_000);
    while (!report.finished) report = renderer.stepPreviewDetail(10_000_000, 10_000_000);
    expect(report.state).toBe('failed');
    expect(renderer.previewDetailState()).toBe('failed');

    // The coarse mesh keeps drawing, at the coarse triangle count.
    const frame = frameCalls(fake, () =>
      renderer.render({ width: 320, height: 240, target: 'preview', lod: true }),
    );
    expect(drawnElements(frame.calls).length).toBeGreaterThan(0);
    expect(renderer.previewDetailTriangles).toBe(0);
    // No rebuild loop for the same key.
    expect(renderer.startPreviewDetail()).toBe(false);
    // The final render's own detail buffer was never involved.
    const gpu = (renderer as unknown as { gpu: { detailMesh: { key: string; count: number } } })
      .gpu;
    expect(gpu.detailMesh.count).toBe(0);
    expect(gpu.detailMesh.key).toBe('');
  });

  it('keeps the coarse mesh when the preview asks for no LOD (the tiling path)', () => {
    const { fake, renderer } = makeRenderer();
    const terrain = grid(160, 160);
    renderer.setScene(sceneLooking([2400, -1200, 400], [2400, 2400, 0]), terrain, maps(terrain));
    renderer.render({ width: 320, height: 240, target: 'preview', lod: true });
    renderer.startPreviewDetail();
    buildToEnd(renderer);

    const frame = frameCalls(fake, () =>
      renderer.render({ width: 320, height: 240, target: 'preview', lod: false }),
    );
    expect(drawnElements(frame.calls).length).toBeGreaterThan(0);
    expect(drawnArrays(frame.calls)).toEqual([]);
  });

  it('needs the colour map: without it the preview never builds detail', () => {
    const { renderer } = makeRenderer();
    const terrain = grid(64, 64);
    renderer.setScene(sceneLooking([2400, -1200, 400], [2400, 2400, 0]), terrain, null);
    renderer.render({ width: 320, height: 240, target: 'preview', lod: true });
    expect(renderer.startPreviewDetail()).toBe(false);
    expect(renderer.previewDetailState()).toBe('idle');
  });
});
