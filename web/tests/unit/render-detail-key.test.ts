/**
 * The adaptive detail mesh's cache key (`detailMeshKey`) covers every input
 * that shapes the mesh, and nothing else.
 *
 * The bug this pins: the Large/Small texture roughness settings feed the
 * quadtree's z kicks (`roughnessTable` → `splitKick`), but the renderer's
 * hand-written key left them out, so changing either kept drawing the stale
 * mesh. The key is now derived from the builder's own input record through an
 * exhaustive per-field rule table, and these tests check both the pure key and
 * the renderer's rebuild decisions (preview and final).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createDefaultDocument, type SceneDocument } from '@/scene/document';
import type { DerivedMaps } from '@/scene/colorMaps';
import type { TerrainGrid } from '@/scene/terrain';
import type { Vec3 } from '@/render/camera';
import { roughnessTable } from '@/render/detail';
import type * as DetailMeshModule from '@/render/detailMesh';
import {
  DETAIL_MESH_KEY_RULES,
  detailMeshKey,
  type DetailMeshKeyInputs,
} from '@/render/detailMesh';
import { Renderer } from '@/render/renderer';

const buildSpy = vi.hoisted(() => ({ calls: 0 }));

vi.mock('@/render/detailMesh', async (importOriginal) => {
  const actual = await importOriginal<typeof DetailMeshModule>();
  return {
    ...actual,
    buildDetailMeshes: (...args: Parameters<typeof actual.buildDetailMeshes>) => {
      buildSpy.calls += 1;
      return actual.buildDetailMeshes(...args);
    },
  };
});

beforeEach(() => {
  buildSpy.calls = 0;
});

/** A WebGL2 stand-in where every call succeeds. */
function fakeGl(): WebGL2RenderingContext {
  const constants = new Map<string, number>();
  let nextId = 1;
  const handlers: Record<string, (...args: unknown[]) => unknown> = {
    isContextLost: () => false,
    getParameter: () => 4096,
    getExtension: () => null,
    getShaderParameter: () => true,
    getProgramParameter: () => true,
    getUniformLocation: (_program, name) => ({ name }),
    getAttribLocation: () => 0,
    getUniformBlockIndex: () => 0,
    checkFramebufferStatus: () => constants.get('FRAMEBUFFER_COMPLETE'),
    getError: () => 0,
  };
  return new Proxy(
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
          if (prop.startsWith('create')) return { id: nextId++, kind: prop };
          return handlers[prop]?.(...args);
        };
      },
    },
  ) as unknown as WebGL2RenderingContext;
}

function makeRenderer(): Renderer {
  const gl = fakeGl();
  const canvas = document.createElement('canvas');
  (canvas as unknown as { getContext: () => unknown }).getContext = () => gl;
  return Renderer.create(canvas)!;
}

function grid(width: number, height: number): TerrainGrid {
  const data = new Int16Array((width + 2) * (height + 2));
  for (let row = 0; row <= height; row += 1) {
    for (let col = 0; col <= width; col += 1) data[row * (width + 2) + col] = col + row;
  }
  return { width, height, data } as TerrainGrid;
}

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

const BASE: SceneDocument = (() => {
  const document = createDefaultDocument();
  return {
    ...document,
    settings: {
      ...document.settings,
      camera_position: [2400, -1200, 400] as Vec3,
      target_position: [2400, 2400, 0] as Vec3,
      bank: 0,
      focal_length: 2,
      image_size: [320, 240],
      grid_spacing: [30, 30],
      render_range: 0,
      bbox: [0, 0, 0, 0, 0],
      sky: 0,
      horizon: 0,
      clouds: 0,
      stars_moon: [0, 0],
      antialiasing: 0,
      fractal_texture_size: 15,
      fractal_texture_depth: 6,
      texture_large_roughness: 100,
      texture_small_roughness: 50,
    },
  } as unknown as SceneDocument;
})();

function withSettings(patch: Record<string, unknown>): SceneDocument {
  return { ...BASE, settings: { ...BASE.settings, ...patch } } as SceneDocument;
}

function keyInputs(patch: Partial<DetailMeshKeyInputs> = {}): DetailMeshKeyInputs {
  const terrain = grid(8, 8);
  return {
    grid: terrain,
    colorMap: null,
    wave: null,
    wavesOn: false,
    sun: [0, 0, 1],
    dx: 30,
    dy: 30,
    verticalScale: 1,
    size: 15,
    depthCap: 6,
    roughness: roughnessTable(100, 50),
    horizontalDeformation: true,
    dither: 0,
    slotRoughness: new Uint8Array(256).fill(100),
    irregularity: 0,
    camera: [0, 0, 100],
    factor: 2,
    maxdim: 320,
    planes: new Float32Array(24),
    renderRange: 0,
    bbox: [0, 0, 0, 0, 0],
    ...patch,
  };
}

describe('detailMeshKey', () => {
  it('changes with each texture roughness gain', () => {
    const base = keyInputs();
    const key = detailMeshKey(base);
    expect(detailMeshKey({ ...base, roughness: roughnessTable(120, 50) })).not.toBe(key);
    expect(detailMeshKey({ ...base, roughness: roughnessTable(100, 70) })).not.toBe(key);
    // Equal values, fresh arrays: the same key.
    expect(detailMeshKey({ ...base, roughness: roughnessTable(100, 50) })).toBe(key);
    expect(detailMeshKey(keyInputs({ grid: base.grid }))).toBe(key);
  });

  it('keys the per-slot roughness attributes by value', () => {
    const base = keyInputs();
    const slots = new Uint8Array(256).fill(100);
    expect(detailMeshKey({ ...base, slotRoughness: slots })).toBe(detailMeshKey(base));
    slots[40] = 150;
    expect(detailMeshKey({ ...base, slotRoughness: slots })).not.toBe(detailMeshKey(base));
  });

  it('classifies every builder input', () => {
    // The mapped type makes this a compile-time guarantee; this pins the
    // geometry inputs the review found missing or easy to drop.
    for (const field of [
      'roughness',
      'slotRoughness',
      'size',
      'depthCap',
      'horizontalDeformation',
      'verticalScale',
      'dither',
      'irregularity',
    ] as const) {
      expect(DETAIL_MESH_KEY_RULES[field]).toBe('value');
    }
  });
});

describe('detail mesh rebuilds (renderer)', () => {
  function buildPreview(renderer: Renderer): void {
    renderer.render({ width: 320, height: 240, target: 'preview', lod: true });
    for (let i = 0; ; i += 1) {
      const report = renderer.stepPreviewDetail(50_000, 4096);
      if (report.finished) {
        expect(report.state).toBe('ready');
        return;
      }
      if (i > 100_000) throw new Error('the preview build did not finish');
    }
  }

  // One maps object per terrain: a fresh colour map is a new mesh input.
  function previewAfter(
    renderer: Renderer,
    terrain: TerrainGrid,
    derived: DerivedMaps,
    document: SceneDocument,
  ) {
    renderer.setScene(document, terrain, derived);
    renderer.render({ width: 320, height: 240, target: 'preview', lod: true });
    return renderer.startPreviewDetail();
  }

  it('rebuilds the preview mesh for each roughness value, not for exposure', () => {
    const renderer = makeRenderer();
    const terrain = grid(160, 160);
    const derived = maps(terrain);
    renderer.setScene(BASE, terrain, derived);
    renderer.render({ width: 320, height: 240, target: 'preview', lod: true });
    expect(renderer.startPreviewDetail()).toBe(true);
    buildPreview(renderer);
    expect(renderer.previewDetailState()).toBe('ready');

    // An unrelated parameter keeps the uploaded mesh.
    expect(previewAfter(renderer, terrain, derived, withSettings({ exposure: 200 }))).toBe(false);
    expect(renderer.previewDetailState()).toBe('ready');

    // Large roughness: stale until rebuilt.
    expect(
      previewAfter(renderer, terrain, derived, withSettings({ texture_large_roughness: 180 })),
    ).toBe(true);
    buildPreview(renderer);

    // Small roughness, on top of that.
    expect(
      previewAfter(
        renderer,
        terrain,
        derived,
        withSettings({ texture_large_roughness: 180, texture_small_roughness: 90 }),
      ),
    ).toBe(true);
  });

  it('rebuilds the final mesh for each roughness value, not for exposure', () => {
    const renderer = makeRenderer();
    const terrain = grid(160, 160);
    const derived = maps(terrain);
    const final = (document: SceneDocument) => {
      renderer.setScene(document, terrain, derived);
      renderer.render({ width: 320, height: 240, target: 'final' });
      return buildSpy.calls;
    };
    const first = final(BASE);
    expect(first).toBeGreaterThan(0);
    // Same scene: the cached single-batch mesh is reused.
    expect(final(BASE)).toBe(first);
    expect(final(withSettings({ exposure: 200 }))).toBe(first);
    expect(final(withSettings({ texture_large_roughness: 180 }))).toBe(first + 1);
    expect(final(withSettings({ texture_large_roughness: 180, texture_small_roughness: 90 }))).toBe(
      first + 2,
    );
  });
});
