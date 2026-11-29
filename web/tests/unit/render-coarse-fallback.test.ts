/**
 * RV3: the coarse fallback after a refused detail mesh must run under the
 * coarse terrain program.
 *
 * `drawCoarseChunks` caches its program, and `setupProgram` binds only when the
 * cache first fills. Between the backdrop draw and the refused-chunk fallback,
 * `drawDetailMesh` binds the `MESH` program — so without an explicit `use()` the
 * fallback's uniforms raise INVALID_OPERATION and its VAO (whose attributes
 * were bound for the coarse program) feeds nothing. The fake context here
 * rejects the detail mesh's upload (the driver-refuses-a-mesh case the
 * safeguard exists for) and records which program each chunk draw ran under.
 */
import { describe, expect, it } from 'vitest';

import type { DerivedMaps } from '@/scene/colorMaps';
import { createDefaultDocument, type SceneDocument } from '@/scene/document';
import type { TerrainGrid } from '@/scene/terrain';
import type { Vec3 } from '@/render/camera';
import { Renderer } from '@/render/renderer';

type Call = [string, unknown[]];

/**
 * A healthy recording WebGL2 context, except that a test can arm a `bufferData`
 * failure (the driver rejecting the detail mesh, reported through `getError`).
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
  return { gl, calls, state };
}

function fakeCanvas(gl: WebGL2RenderingContext): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  (canvas as unknown as { getContext: () => unknown }).getContext = () => gl;
  return canvas;
}

function grid(width: number, height: number) {
  const data = new Int16Array((width + 2) * (height + 2));
  for (let row = 0; row <= height; row += 1) {
    for (let col = 0; col <= width; col += 1) data[row * (width + 2) + col] = col + row;
  }
  return { width, height, data } as TerrainGrid;
}

/** The kernel maps are ready for this grid (the detail path needs them). */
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

/** The program current at each `drawElements` (identity comparisons only). */
function drawPrograms(calls: readonly Call[]): unknown[] {
  let active: unknown = null;
  const out: unknown[] = [];
  for (const [name, args] of calls) {
    if (name === 'useProgram') active = args[0];
    else if (name === 'drawElements') out.push(active);
  }
  return out;
}

describe('final render coarse fallback (RV3)', () => {
  it('draws the refused chunks under the coarse program, not MESH', () => {
    const fake = fakeGl();
    const renderer = Renderer.create(fakeCanvas(fake.gl))!;
    const terrain = grid(160, 160);
    renderer.setScene(sceneLooking([2400, -1200, 400], [2400, 2400, 0]), terrain, maps(terrain));
    // The fake resolves FRAMEBUFFER_COMPLETE lazily; touch it first.
    void fake.gl.FRAMEBUFFER_COMPLETE;
    // Arm exactly one upload rejection: the frame's only `bufferData` is the
    // detail mesh's, so `drawDetailMesh` reports every chunk as missed.
    fake.state.failUploads = 1;
    const start = fake.calls.length;
    renderer.renderImage(320, 240);
    const calls = fake.calls.slice(start);

    expect(fake.state.failUploads).toBe(0);
    const draws = drawPrograms(calls);
    // The backdrop pass plus the fallback pass; the fallback must rebind the
    // coarse program (`draws[0]`), not leave `drawDetailMesh`'s MESH bound.
    expect(draws.length).toBeGreaterThanOrEqual(2);
    expect(draws.at(-1)).toBe(draws[0]);

    renderer.dispose();
  });
});
