/**
 * The renderer's atmosphere geometry cache (M4–M7 review A1): a heading,
 * pitch or focal change must rebuild and re-upload the cloud mesh (its cull
 * depends on the view), and a focal change the sun/moon discs too, while an
 * unchanged scene re-uploads nothing.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createDefaultDocument, type SceneDocument } from '@/scene/document';
import type { AtmosphereAssets } from '@/scene/atmosphereAssets';
import type { TerrainGrid } from '@/scene/terrain';
import type { Vec3 } from '@/render/camera';
import { CloudLayerCache, type CloudInputs } from '@/render/clouds';
import type { AlphaMesh } from '@/render/atmosphereMesh';
import { Renderer } from '@/render/renderer';

type Call = [string, unknown[]];

/** A WebGL2 stand-in: constants are distinct numbers, every call is recorded. */
function fakeGl() {
  const calls: Call[] = [];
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
  };
  const gl = new Proxy(
    {},
    {
      get(_target, prop: string) {
        if (prop === 'INVALID_INDEX') return 0xffffffff;
        if (/^[A-Z0-9_]+$/.test(prop)) {
          if (!constants.has(prop)) constants.set(prop, constants.size + 1);
          return constants.get(prop);
        }
        return (...args: unknown[]) => {
          calls.push([prop, args]);
          if (prop.startsWith('create')) return { id: nextId++, kind: prop };
          return handlers[prop]?.(...args);
        };
      },
    },
  ) as unknown as WebGL2RenderingContext;
  return { gl, calls };
}

function fakeCanvas(gl: WebGL2RenderingContext): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  (canvas as unknown as { getContext: () => unknown }).getContext = () => gl;
  return canvas;
}

function flatGrid(size: number): TerrainGrid {
  return { width: size, height: size, data: new Int16Array((size + 2) * (size + 2)).fill(100) };
}

function cloudyScene(target: Vec3, focal = 2): SceneDocument {
  const base = createDefaultDocument();
  return {
    ...base,
    settings: {
      ...base.settings,
      camera_position: [3000, 3000, 1500],
      target_position: target,
      bank: 0,
      focal_length: focal,
      image_size: [320, 240],
      grid_spacing: [30, 30],
      sky: 1,
      clouds: 1,
      cloud_altitude: 4000,
      cloud_detail: [0, 11],
      sun_size: 10,
    },
  } as unknown as SceneDocument;
}

const assets: AtmosphereAssets = {
  stars: new Uint8Array(10_000 * 10),
  cloudTable: new Uint8Array(1024).map((_, i) => (i % 4 === 3 ? i >> 2 : 255)),
  cloudPattern: new Uint8Array(256 * 256).fill(200),
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('atmosphere geometry cache', () => {
  it('re-culls and re-uploads the clouds when only the view direction changes', () => {
    const fake = fakeGl();
    const renderer = Renderer.create(fakeCanvas(fake.gl))!;
    const builds: { inputs: CloudInputs; mesh: AlphaMesh }[] = [];
    const original = CloudLayerCache.prototype.build;
    vi.spyOn(CloudLayerCache.prototype, 'build').mockImplementation(function (
      this: CloudLayerCache,
      inputs: CloudInputs,
    ) {
      const mesh = original.call(this, inputs);
      builds.push({ inputs, mesh });
      return mesh;
    });
    const uploaded = (array: Float32Array) =>
      fake.calls.some(([name, args]) => name === 'bufferData' && args[1] === array);

    // The Classic layer is built on demand by the Classic cloud draw, so an
    // Enhanced frame that takes the tiled path never pays for it: `setScene`
    // alone builds nothing, and `ensure` stands in for the draw.
    const internals = renderer as unknown as {
      gpu: unknown;
      ensureClassicClouds(gpu: unknown): void;
    };
    const ensure = (): void => internals.ensureClassicClouds(internals.gpu);

    const grid = flatGrid(64);
    renderer.setScene(cloudyScene([3000, 9000, 1500]), grid, null, assets);
    expect(builds).toHaveLength(0);
    ensure();
    expect(builds).toHaveLength(1);
    const north = builds[0]!;
    expect(north.mesh.triangles).toBeGreaterThan(0);
    expect(uploaded(north.mesh.positions)).toBe(true);

    // Same scene again: nothing is rebuilt.
    renderer.setScene(cloudyScene([3000, 9000, 1500]), grid, null, assets);
    ensure();
    expect(builds).toHaveLength(1);

    // Heading change only (same position): the clouds follow the view.
    const callsBefore = fake.calls.length;
    renderer.setScene(cloudyScene([3000, -3000, 1500]), grid, null, assets);
    expect(builds).toHaveLength(1);
    ensure();
    expect(builds).toHaveLength(2);
    const south = builds[1]!;
    expect(south.inputs.frame.forward[1]).toBeLessThan(0);
    expect(south.mesh.positions).not.toEqual(north.mesh.positions);
    expect(
      fake.calls
        .slice(callsBefore)
        .some(([name, args]) => name === 'bufferData' && args[1] === south.mesh.positions),
    ).toBe(true);

    // Focal change only: the cull and the discs are rebuilt.
    renderer.setScene(cloudyScene([3000, -3000, 1500], 0.5), grid, null, assets);
    ensure();
    expect(builds).toHaveLength(3);
    expect(builds[2]!.inputs.factor).toBe(0.5);
    expect(builds[2]!.mesh.triangles).toBeGreaterThan(south.mesh.triangles);
  });
});
