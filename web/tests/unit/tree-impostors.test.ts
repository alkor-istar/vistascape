/**
 * Enhanced octahedral tree impostors (`treeImpostors`, plan section 6): the
 * hemi-octahedral encoding, the view selection, the bake plan, the shader
 * variants and the tree pass's impostor buckets against a recording fake GL.
 */
import { describe, expect, it } from 'vitest';

import { cameraFrame, frustumPlanes, viewProjection, type Vec3 } from '@/render/camera';
import type { Program } from '@/render/gpu/program';
import { TREE_IMPOSTOR_FRAGMENT, TREE_IMPOSTOR_VERTEX } from '@/render/shaders/treeImpostors';
import { TREE_FRAGMENT } from '@/render/shaders/trees';
import {
  hemiOctDecode,
  hemiOctEncode,
  impostorBasis,
  impostorKey,
  impostorLayout,
  impostorPlan,
  nearestViews,
  templateBounds,
  viewDirection,
  type ImpostorSlot,
  type TreeImpostorAtlas,
} from '@/render/treeImpostors';
import { TreeRenderer, type TreeDrawParams } from '@/render/trees';
import { TREE_INSTANCE_STRIDE, type TreeLayer } from '@/scene/treeLayer';

const dot = (a: readonly number[], b: readonly number[]) =>
  a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!;

function unit(x: number, y: number, z: number): Vec3 {
  const l = Math.hypot(x, y, z);
  return [x / l, y / l, z / l];
}

describe('hemi-octahedral encoding', () => {
  it('round-trips directions of the upper hemisphere', () => {
    for (let a = 0; a < 24; a += 1) {
      for (let e = 0; e <= 6; e += 1) {
        const azimuth = (a / 24) * 2 * Math.PI;
        const elevation = (e / 6) * (Math.PI / 2);
        const d = unit(
          Math.cos(elevation) * Math.cos(azimuth),
          Math.cos(elevation) * Math.sin(azimuth),
          Math.sin(elevation),
        );
        const [u, v] = hemiOctEncode(d);
        expect(Math.max(Math.abs(u), Math.abs(v))).toBeLessThanOrEqual(1 + 1e-12);
        const back = hemiOctDecode(u, v);
        for (let k = 0; k < 3; k += 1) expect(back[k]).toBeCloseTo(d[k]!, 10);
      }
    }
  });

  it('maps known directions to known points', () => {
    expect(hemiOctEncode([0, 0, 1])).toEqual([0, 0]);
    expect(hemiOctEncode([1, 0, 0])).toEqual([1, 1]);
    expect(hemiOctEncode([-1, 0, 0])).toEqual([-1, -1]);
    expect(hemiOctEncode([0, 1, 0])).toEqual([1, -1]);
    // Below the horizon folds onto the horizon.
    expect(hemiOctEncode([0, 1, -0.5])).toEqual([1, -1]);
  });
});

describe('view selection', () => {
  it('puts all the weight on a view seen exactly from its direction', () => {
    for (const n of [4, 8]) {
      for (const [i, j] of [
        [0, 0],
        [3, 2],
        [n - 1, n - 1],
        [1, n - 2],
      ] as const) {
        const { views, weights } = nearestViews(viewDirection(i, j, n), n);
        const index = views.findIndex(([vi, vj]) => vi === i && vj === j);
        expect(index).toBeGreaterThanOrEqual(0);
        expect(weights[index]).toBeCloseTo(1, 9);
      }
    }
  });

  it('blends three adjacent views with convex weights', () => {
    for (let s = 0; s < 200; s += 1) {
      const d = unit(Math.sin(s * 1.7), Math.cos(s * 2.3), Math.abs(Math.sin(s * 0.37)) + 0.01);
      const { views, weights } = nearestViews(d, 8);
      expect(weights.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 12);
      for (const w of weights) expect(w).toBeGreaterThanOrEqual(-1e-12);
      for (const [i, j] of views) {
        expect(i).toBeGreaterThanOrEqual(0);
        expect(j).toBeLessThanOrEqual(7);
        // Each chosen view is within one grid step of the direction.
        expect(dot(viewDirection(i, j, 8), d)).toBeGreaterThan(0.8);
      }
    }
  });

  it('looks down from the zenith and from the horizon at the right views', () => {
    // Straight down: the four centre views of an even grid share the weight.
    const top = nearestViews([0, 0, 1], 8);
    for (const [i, j] of top.views) {
      expect(i === 3 || i === 4).toBe(true);
      expect(j === 3 || j === 4).toBe(true);
    }
    // Due east on the horizon: the (N-1, N-1) corner.
    const east = nearestViews([1, 0, 0], 8);
    const strongest = east.views[east.weights.indexOf(Math.max(...east.weights))]!;
    expect(strongest).toEqual([7, 7]);
  });

  it('builds an orthonormal, upright image frame', () => {
    for (const d of [unit(1, 2, 0.5), unit(0, -1, 0), unit(0.3, 0.1, 5), unit(0, 0, 1)]) {
      const { right, up } = impostorBasis(d);
      expect(right[2]).toBe(0);
      expect(dot(right, right)).toBeCloseTo(1, 12);
      expect(dot(up, up)).toBeCloseTo(1, 12);
      expect(dot(right, d)).toBeCloseTo(0, 12);
      expect(dot(up, d)).toBeCloseTo(0, 12);
      expect(up[2]).toBeGreaterThanOrEqual(0);
    }
  });
});

describe('atlas plan', () => {
  it('follows the tiers', () => {
    expect(impostorLayout('high')).toMatchObject({ grid: 8, viewPx: 128 });
    expect(impostorLayout('mid')).toMatchObject({ grid: 8, viewPx: 64 });
    expect(impostorLayout('low')).toMatchObject({ grid: 4, viewPx: 64 });
  });

  it('bakes what the layer uses, collapsing to one variant per species past the capacity', () => {
    const used = [impostorKey(1, 2), impostorKey(1, 0), impostorKey(3, 3), impostorKey(1, 2)];
    const fits = impostorPlan(used, 8);
    expect(fits.bake).toEqual([4, 6, 15]);
    expect(fits.drawFrom.get(6)).toBe(6);
    const tight = impostorPlan([0, 1, 2, 3, 5, 6, 12], 4);
    expect(tight.bake).toEqual([0, 5, 12]);
    expect(tight.drawFrom.get(3)).toBe(0);
    expect(tight.drawFrom.get(6)).toBe(5);
  });

  it('bounds a template by its farthest vertex', () => {
    const vertices = new Float32Array([
      0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 10, 0, 0, 0, 0, 0, 0, 0,
    ]);
    const { centre, radius } = templateBounds(vertices, 2, 10);
    expect(centre).toEqual([1, 0, 5]);
    expect(radius).toBeCloseTo(Math.hypot(1, 5) * 1.02, 6);
  });
});

describe('impostor shaders', () => {
  it('share the lit tree fragment and leave the mesh variant untouched', () => {
    expect(TREE_FRAGMENT).not.toContain('impostorResolve');
    expect(TREE_IMPOSTOR_FRAGMENT).toContain('impostorResolve();');
    // Same material/lighting tail.
    const tail = TREE_FRAGMENT.slice(TREE_FRAGMENT.indexOf('  vec3 m;'));
    expect(TREE_IMPOSTOR_FRAGMENT.endsWith(tail)).toBe(true);
    expect(TREE_IMPOSTOR_VERTEX).toContain('#if TREE_WIND');
  });
});

/** A WebGL2 stand-in that records calls. */
function fakeGl() {
  const calls: [string, unknown[]][] = [];
  const constants = new Map<string, number>();
  let nextId = 1;
  const gl = new Proxy(
    {},
    {
      get(_target, prop: string) {
        if (/^[A-Z0-9_]+$/.test(prop)) {
          if (!constants.has(prop)) constants.set(prop, constants.size + 1);
          return constants.get(prop);
        }
        return (...args: unknown[]) => {
          calls.push([prop, args]);
          if (prop.startsWith('create')) return { id: nextId++ };
          return undefined;
        };
      },
    },
  ) as unknown as WebGL2RenderingContext;
  return { gl, calls, count: (name: string) => calls.filter(([n]) => n === name).length };
}

const program = {
  key: 'trees',
  uniform: (name: string) => ({ name }),
  attribute: (name: string) =>
    [
      'aLocal',
      'aSlot',
      'aUv',
      'aNormal',
      'aMode',
      'aPos',
      'aScale',
      'aJitter',
      'aYaw',
      'aCorner',
    ].indexOf(name),
  use: () => undefined,
} as unknown as Program;

/** 2D blades (depths 0..6) and 3D trees (depths 4..8), one triangle each, variant 0. */
function packedTemplates(): Float32Array {
  const out: number[] = [4, 0];
  let count = 0;
  for (let species = 0; species < 4; species += 1) {
    for (const [kind, depths] of [
      [0, [0, 1, 2, 3, 4, 5, 6]],
      [1, [4, 5, 6, 7, 8]],
    ] as const) {
      for (const depth of depths) {
        out.push(species, depth, kind, 0, 3, 3);
        out.push(-1, 0, 0, 0x22, 0, 0, 0, 0, 0, 0);
        out.push(1, 0, 0, 0x22, 0, 0, 0, 0, 0, 0);
        out.push(0, 0, 5, 0x22, 0, 0, 0, 0, 0, 0);
        out.push(0, 1, 2);
        count += 1;
      }
    }
  }
  out[1] = count;
  return new Float32Array(out);
}

function layerOf(points: Array<[number, number]>): TreeLayer {
  const instances = new Float32Array(points.length * TREE_INSTANCE_STRIDE);
  points.forEach(([x, y], index) => {
    instances.set([x, y, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0], index * TREE_INSTANCE_STRIDE);
  });
  return {
    grid: { width: 2, height: 2, data: new Int16Array(16) },
    codes: new Uint8Array(0),
    instances,
    count: points.length,
  };
}

function params(extra: Partial<TreeDrawParams> = {}): TreeDrawParams {
  const camera: Vec3 = [0, 0, 50];
  const frame = cameraFrame(camera, [0, 1000, 0], 0);
  return {
    camera,
    forward: frame.forward,
    planes: frustumPlanes(viewProjection(camera, frame, 2, 640, 480)),
    focal: 2,
    maxdim: 800,
    pixelsPerMetre: 640,
    detail: 1,
    threeD: true,
    sizes: [35, 25, 20, 60],
    billboards: [null, null, null, null],
    preview: true,
    impostorPx: 16,
    ...extra,
  };
}

function stubAtlas(): TreeImpostorAtlas {
  const slot: ImpostorSlot = {
    layer: 0,
    species: 1,
    bounds: { centre: [0, 0, 2.5], radius: 3 },
    crown: null,
  };
  return { generation: 1, slotFor: () => slot } as unknown as TreeImpostorAtlas;
}

describe('tree pass impostor buckets', () => {
  // One oak at 100 m (≈ 160 px: a mesh) and three far ones (< 16 px).
  const layer = layerOf([
    [0, 100],
    [5, 3000],
    [-5, 3500],
    [10, 4000],
  ]);

  it('draws the far preview trees as impostors and the near one as a mesh', () => {
    const { gl, count } = fakeGl();
    const trees = new TreeRenderer(gl);
    trees.setTemplates(packedTemplates(), 'k');
    const stats = trees.draw(program, layer, params({ impostors: stubAtlas() }));
    expect(stats.impostors).toBe(3);
    expect(stats.instances).toBe(4);
    trees.drawImpostors(program, [35, 25, 20, 60]);
    expect(count('drawArraysInstanced')).toBe(1);
    expect(trees.impostorKeys(layer, [35, 25, 20, 60])).toEqual([impostorKey(1, 0)]);
    expect(trees.impostorSource(1, 0)).not.toBeNull();
  });

  it('keeps the blade fans without an atlas, in 2D mode and in final renders', () => {
    for (const extra of [
      { impostors: null },
      { impostors: stubAtlas(), threeD: false },
      { impostors: stubAtlas(), preview: false },
    ]) {
      const { gl, count } = fakeGl();
      const trees = new TreeRenderer(gl);
      trees.setTemplates(packedTemplates(), 'k');
      const stats = trees.draw(program, layer, params(extra));
      expect(stats.impostors).toBe(0);
      trees.drawImpostors(program, [35, 25, 20, 60]);
      expect(count('drawArraysInstanced')).toBe(0);
    }
  });
});
