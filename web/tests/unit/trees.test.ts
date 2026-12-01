/**
 * M4–M7 review fixes T3, T5, T6 and T7: the tree pass against a recording fake
 * WebGL2 context (instance-buffer sizes, the chunk cull, the cap after the
 * cull, buffer reuse while the camera holds still), and the colour-map queue's
 * tree keys (a lens change keeps the layer, `polygon_size` re-stamps).
 */
import { afterEach, describe, expect, it } from 'vitest';

import { frustumPlanes, viewProjection, cameraFrame, type Vec3 } from '@/render/camera';
import type { Program } from '@/render/gpu/program';
import {
  KIND_2D,
  KIND_3D,
  KIND_BILLBOARD,
  TEMPLATE_VARIANTS_2D,
  TEMPLATE_VARIANTS_3D,
  TREE_INSTANCE_FLOATS,
  TreeRenderer,
  capDistance,
  chunkLayer,
  crownOf,
  parseTemplates,
  quadSplitCount,
  speckleAmplitude,
  templateKeyOf,
  treeLod,
  type TreeBillboard,
  type TreeDrawParams,
} from '@/render/trees';
import {
  getColorMaps,
  resetColorMaps,
  setColorMapsKernel,
  whenColorMapsSettled,
  type ColorMapsKernel,
} from '@/scene/colorMaps';
import { createDefaultDocument } from '@/scene/document';
import { useSceneStore } from '@/scene/store';
import {
  generateTerrain,
  resetTerrainRuntime,
  setTerrainKernel,
  whenTerrainSettled,
} from '@/scene/terrainRuntime';
import type { TerrainGrid, TerrainKernel } from '@/scene/terrain';
import {
  TREE_INSTANCE_STRIDE,
  treeLayerKey,
  treeParams,
  treeTemplateKey,
  type TreeLayer,
} from '@/scene/treeLayer';

afterEach(() => {
  setTerrainKernel(null);
  setColorMapsKernel(null);
  useSceneStore.getState().replaceDocument(createDefaultDocument());
  resetTerrainRuntime();
  resetColorMaps();
});

type Call = [string, unknown[]];

/** A WebGL2 stand-in that records calls and tracks buffer sizes. */
function fakeGl() {
  const calls: Call[] = [];
  const constants = new Map<string, number>();
  let nextId = 1;
  let bound: unknown = null;
  const sizes = new Map<unknown, number>();
  const overflows: string[] = [];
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
          if (prop === 'bindBuffer' && args[0] === constants.get('ARRAY_BUFFER')) bound = args[1];
          if (prop === 'bufferData' && args[0] === constants.get('ARRAY_BUFFER')) {
            const data = args[1];
            sizes.set(
              bound,
              typeof data === 'number' ? data : (data as ArrayBufferView).byteLength,
            );
          }
          if (prop === 'bufferSubData') {
            const offset = args[1] as number;
            const data = args[2] as ArrayBufferView;
            const size = sizes.get(bound) ?? 0;
            if (offset + data.byteLength > size) {
              overflows.push(`${offset + data.byteLength} > ${size}`);
            }
          }
          return undefined;
        };
      },
    },
  ) as unknown as WebGL2RenderingContext;
  const count = (name: string) => calls.filter(([n]) => n === name).length;
  return { gl, calls, count, overflows };
}

const program = {
  key: 'trees',
  uniform: (name: string) => ({ name }),
  attribute: (name: string) =>
    ['aLocal', 'aSlot', 'aUv', 'aNormal', 'aMode', 'aPos', 'aScale', 'aJitter', 'aYaw'].indexOf(
      name,
    ),
  use: () => undefined,
} as unknown as Program;

/** One 2D template per species/depth/variant: a single triangle each. */
function packedTemplates(): Float32Array {
  const out: number[] = [4, 0];
  let count = 0;
  for (let species = 0; species < 4; species += 1) {
    for (let depth = 0; depth < 7; depth += 1) {
      for (let variant = 0; variant < TEMPLATE_VARIANTS_2D; variant += 1) {
        out.push(species, depth, 0, variant, 3, 3);
        // x, y, z, slot, u, v, nx, ny, nz, mode per vertex.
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

/** One billboard template per species (kind 2, depth 0, variant 0). */
function packedBillboards(): Float32Array {
  const out: number[] = [4, 0];
  let count = 0;
  for (let species = 0; species < 4; species += 1) {
    out.push(species, 0, 2, 0, 4, 6);
    // A unit quad with the four uv corners (and a zero shade vector).
    out.push(-0.5, 0, 0, 0x22 + species, 0, 1, 0, 0, 0, 0);
    out.push(0.5, 0, 0, 0x22 + species, 1, 1, 0, 0, 0, 0);
    out.push(0.5, 0, 1, 0x22 + species, 1, 0, 0, 0, 0, 0);
    out.push(-0.5, 0, 1, 0x22 + species, 0, 0, 0, 0, 0, 0);
    out.push(0, 1, 2, 0, 2, 3);
    count += 1;
  }
  out[1] = count;
  return new Float32Array(out);
}

/** `count` oaks (variant 0) on a line along +y from `start`, `step` apart. */
function layerOf(points: Array<[number, number]>): TreeLayer {
  const instances = new Float32Array(points.length * TREE_INSTANCE_STRIDE);
  points.forEach(([x, y], index) => {
    instances.set([x, y, 0, 1, 0, 0, 0, 0, 1, 0], index * TREE_INSTANCE_STRIDE);
  });
  return {
    grid: { width: 2, height: 2, data: new Int16Array(16) },
    codes: new Uint8Array(0),
    instances,
    count: points.length,
  };
}

function params(camera: Vec3, target: Vec3, extra: Partial<TreeDrawParams> = {}): TreeDrawParams {
  const frame = cameraFrame(camera, target, 0);
  const planes = frustumPlanes(viewProjection(camera, frame, 2, 640, 480));
  return {
    camera,
    forward: frame.forward,
    planes,
    // The decoded LOD pair (TR11): the lens factor (32 mm → 2) and the Image
    // size's larger dimension (the 640×480 frame here is not the image size).
    focal: 2,
    maxdim: 800,
    pixelsPerMetre: 640,
    detail: 1,
    threeD: false,
    sizes: [35, 25, 20, 60],
    billboards: [null, null, null, null],
    preview: false,
    ...extra,
  };
}

describe('tree pass', () => {
  it('sizes the instance buffers by the uploaded 8-float record (T3, TR7)', () => {
    const { gl, overflows, count } = fakeGl();
    const trees = new TreeRenderer(gl);
    trees.setTemplates(packedTemplates(), 'k');
    // 300 trees in one bucket: more than the initial 256-instance capacity,
    // and in the 228–256 range that overflowed an 8-float allocation.
    for (const n of [240, 300]) {
      const points: Array<[number, number]> = [];
      for (let i = 0; i < n; i += 1) points.push([i * 0.01, 1000]);
      const stats = trees.draw(program, layerOf(points), params([0, 0, 50], [0, 1000, 0]));
      expect(stats.instances).toBe(n);
    }
    expect(count('bufferSubData')).toBeGreaterThan(0);
    expect(overflows).toEqual([]);
  });

  it('culls by chunk and caps what survives the cull (T7)', () => {
    const { gl } = fakeGl();
    const trees = new TreeRenderer(gl);
    trees.setTemplates(packedTemplates(), 'k');
    const points: Array<[number, number]> = [];
    // 100 trees in view (north of the camera), 5000 behind it (south).
    for (let i = 0; i < 100; i += 1) points.push([(i % 10) * 3, 500 + Math.floor(i / 10) * 3]);
    for (let i = 0; i < 5000; i += 1)
      points.push([(i % 100) * 30, -3000 - Math.floor(i / 100) * 30]);
    const layer = layerOf(points);
    const view = params([0, 0, 50], [0, 1000, 0], { preview: true, cap: 50 });
    const stats = trees.draw(program, layer, view);
    // The trees behind are culled with their chunks.
    expect(stats.chunks).toBeLessThan(stats.chunkCount);
    // The cap is applied to the 100 visible trees, not the 5100 placed: the
    // nearest ~50 draw (the cutoff is sampled, so allow some slack).
    expect(stats.instances).toBeGreaterThanOrEqual(40);
    expect(stats.instances).toBeLessThanOrEqual(60);
  });

  it('gates each tree by its un-jittered cell mask (R6)', () => {
    const { gl, calls } = fakeGl();
    const trees = new TreeRenderer(gl);
    trees.setTemplates(packedTemplates(), 'k');
    // Four oaks on the 2×2 cells around the camera's column, each at its cell
    // centre; the record's last two floats are the placement cell.
    const cells: Array<[number, number]> = [
      [0, 0],
      [1, 0],
      [0, 1],
      [1, 1],
    ];
    const instances = new Float32Array(cells.length * TREE_INSTANCE_STRIDE);
    cells.forEach(([col, row], index) => {
      instances.set(
        [col * 30 + 15, row * 30 + 15, 0, 1, 0, 0, 0, 0, 1, 0, col, row],
        index * TREE_INSTANCE_STRIDE,
      );
    });
    const layer: TreeLayer = {
      grid: { width: 3, height: 3, data: new Int16Array(25) },
      codes: new Uint8Array(0),
      instances,
      count: cells.length,
    };
    // Cell (0,1) is the only one the gate keeps.
    const mask = new Uint8Array(4);
    mask[1 * 2 + 0] = 1;
    const gated = params([15, -100, 50], [15, 2000, 0], {
      cellVisible: mask,
      cellCols: 2,
      cellRows: 2,
      cellKey: 'range',
    });
    expect(trees.draw(program, layer, gated).instances).toBe(1);
    const uploaded = calls
      .filter(([name]) => name === 'bufferSubData')
      .flatMap(([, args]) => Array.from(args[2] as Float32Array));
    expect(uploaded.slice(0, TREE_INSTANCE_FLOATS)).toEqual([15, 45, 0, 1, 0, 0, 0, 0]);
    // No mask (range 0 and the box off) is the pre-R6 draw: every instance.
    const all = trees.draw(program, layer, params([15, -100, 50], [15, 2000, 0]));
    expect(all.instances).toBe(cells.length);
    // A gate that keeps nothing draws nothing.
    const none = trees.draw(
      program,
      layer,
      params([15, -100, 50], [15, 2000, 0], {
        cellVisible: new Uint8Array(4),
        cellCols: 2,
        cellRows: 2,
        cellKey: 'none',
      }),
    );
    expect(none.instances).toBe(0);
  });

  it('keeps the instance buffers while the camera holds still (T7)', () => {
    const { gl, count } = fakeGl();
    const trees = new TreeRenderer(gl);
    trees.setTemplates(packedTemplates(), 'k');
    const layer = layerOf([
      [0, 500],
      [10, 600],
    ]);
    const first = trees.draw(program, layer, params([0, 0, 50], [0, 1000, 0]));
    const uploads = count('bufferSubData');
    const draws = count('drawElementsInstanced');
    const again = trees.draw(program, layer, params([0, 0, 50], [0, 1000, 0]));
    expect(again.reused).toBe(true);
    expect(again.instances).toBe(first.instances);
    expect(count('bufferSubData')).toBe(uploads);
    expect(count('drawElementsInstanced')).toBe(draws + first.drawCalls);
    const moved = trees.draw(program, layer, params([5, 0, 50], [5, 1000, 0]));
    expect(moved.reused).toBe(false);
    expect(count('bufferSubData')).toBeGreaterThan(uploads);
  });

  it('draws each tree with its own variant template (T4)', () => {
    const { gl } = fakeGl();
    const trees = new TreeRenderer(gl);
    trees.setTemplates(packedTemplates(), 'k');
    const layer = layerOf([
      [0, 500],
      [10, 500],
    ]);
    layer.instances[TREE_INSTANCE_STRIDE + 9] = 3;
    const stats = trees.draw(program, layer, params([0, 0, 50], [0, 1000, 0]));
    const keys = Object.keys(stats.buckets).map(Number);
    expect(keys).toHaveLength(2);
    expect(keys.map((key) => key % TEMPLATE_VARIANTS_2D).sort()).toEqual([0, 3]);
  });

  it('gives every template its own key, 3D depth 8 and the billboard included', () => {
    const seen = new Set<number>();
    for (let species = 0; species < 4; species += 1) {
      for (const kind of [KIND_2D, KIND_3D, KIND_BILLBOARD]) {
        for (let depth = 0; depth <= 8; depth += 1) {
          // The 3D set has four variants, the blade fan and the billboard
          // sixteen (the key stride is the widest).
          const variants = kind === KIND_3D ? TEMPLATE_VARIANTS_3D : TEMPLATE_VARIANTS_2D;
          for (let variant = 0; variant < variants; variant += 1) {
            seen.add(templateKeyOf(species, depth, kind, variant));
          }
        }
      }
    }
    expect(seen.size).toBe(4 * 9 * (2 * TEMPLATE_VARIANTS_2D + TEMPLATE_VARIANTS_3D));
  });

  it('draws the textured billboard for a species whose texture is loaded', () => {
    const { gl, calls } = fakeGl();
    const trees = new TreeRenderer(gl);
    const packed = new Float32Array([...packedTemplates(), ...packedBillboards().subarray(2)]);
    // The two packed sets share the header; keep the blade set's count and
    // append the billboards' records.
    packed[1] = packedTemplates()[1]! + 4;
    trees.setTemplates(packed, 'k');
    const layer = layerOf([
      [0, 500],
      [10, 500],
    ]);
    // A palm (species 0) and an oak (species 1, the layer's default); only the
    // oak has a texture.
    layer.instances[8] = 0;
    const billboards: (TreeBillboard | null)[] = [null, { width: 256, height: 256 }, null, null];
    const stats = trees.draw(program, layer, params([0, 0, 50], [0, 1000, 0], { billboards }));
    const keys = Object.keys(stats.buckets).map(Number);
    expect(keys).toHaveLength(2);
    // The oak's bucket is the billboard template; the palm keeps its blades
    // (at whatever depth its LOD lands).
    expect(keys).toContain(templateKeyOf(1, 0, KIND_BILLBOARD, 0));
    const palmBlades = new Set(
      Array.from({ length: 7 }, (_, depth) => templateKeyOf(0, depth, KIND_2D, 0)),
    );
    expect(keys.some((key) => palmBlades.has(key))).toBe(true);
    // The billboard's uv attribute is bound (stride 40, offset 16).
    const pointers = calls.filter(([name]) => name === 'vertexAttribPointer');
    expect(pointers.some(([, args]) => args[1] === 2 && args[4] === 40 && args[5] === 16)).toBe(
      true,
    );
    // With the flag off (no billboard) the oak draws its blade fan again.
    const blades = trees.draw(program, layer, params([0, 0, 50], [0, 1000, 0]));
    expect(Object.keys(blades.buckets).map(Number)).not.toContain(
      templateKeyOf(1, 0, KIND_BILLBOARD, 0),
    );
  });

  it('keeps the billboard out of 3D mode and out of the preview impostor', () => {
    const { gl } = fakeGl();
    const trees = new TreeRenderer(gl);
    const packed = new Float32Array([...packedTemplates(), ...packedBillboards().subarray(2)]);
    packed[1] = packedTemplates()[1]! + 4;
    trees.setTemplates(packed, 'k');
    const layer = layerOf([[0, 500]]);
    layer.instances[8] = 1;
    const billboards: (TreeBillboard | null)[] = [null, { width: 256, height: 256 }, null, null];
    // 3D mode: the billboard does not draw (rule 6: the path is 2D-only). The
    // template set has no 3D tree here, so nothing is drawn at all.
    const three = trees.draw(
      program,
      layer,
      params([0, 0, 50], [0, 1000, 0], { threeD: true, billboards }),
    );
    expect(three.instances).toBe(0);
    // A 3D tree under the impostor height draws the procedural blade fan, not
    // the billboard: the impostor stays a blade fan.
    const impostor = trees.draw(
      program,
      layer,
      params([0, 0, 50], [0, 1000, 0], {
        threeD: true,
        preview: true,
        pixelsPerMetre: 10,
        billboards,
      }),
    );
    const keys = Object.keys(impostor.buckets).map(Number);
    expect(keys).toHaveLength(1);
    // A 2D blade template of the oak (variant 0), at whatever depth it lands.
    const bladeKeys = new Set(
      Array.from({ length: 7 }, (_, depth) => templateKeyOf(1, depth, KIND_2D, 0)),
    );
    expect(bladeKeys.has(keys[0]!)).toBe(true);
  });

  it('parses the packed vertex uv and shade vector (v4) and leaves the blades flat', () => {
    const boards = parseTemplates(packedBillboards());
    expect(boards).toHaveLength(4);
    expect(boards[1]).toMatchObject({ species: 1, kind: KIND_BILLBOARD, depth: 0, variant: 0 });
    // Ten floats per vertex: x, y, z, slot, u, v, nx, ny, nz, mode.
    expect(boards[1]!.vertices).toHaveLength(4 * 10);
    expect(Array.from(boards[1]!.vertices.slice(4, 6))).toEqual([0, 1]);
    expect(boards[1]!.indices).toHaveLength(6);
    const blades = parseTemplates(packedTemplates())[0]!;
    expect(blades.kind).toBe(KIND_2D);
    expect(Array.from(blades.vertices.slice(4, 6))).toEqual([0, 0]);
    expect(Array.from(blades.vertices.slice(9, 10))).toEqual([0]);
  });

  it('bounds a 3D crown by its foliage vertices and leaves the 2D kinds without one', () => {
    // Two bark vertices (the trunk) and three foliage vertices (the crown).
    const vertex = (x: number, y: number, z: number, slot: number) => [
      x,
      y,
      z,
      slot,
      0,
      0,
      0,
      0,
      0,
      1,
    ];
    const vertices = new Float32Array([
      ...vertex(0, 0, 0, 0x41),
      ...vertex(0, 0, 6, 0x41),
      ...vertex(-3, -2, 5, 0x23),
      ...vertex(3, 2, 11, 0x23),
      ...vertex(1, 0, 8, 0x23),
    ]);
    expect(crownOf(vertices, 5)).toEqual({ centre: [0, 0, 8], radius: [3, 2, 3] });
    // No foliage at all (leaves off): the whole mesh, with a minimum radius.
    const bare = new Float32Array([...vertex(0, 0, 0, 0x41), ...vertex(0, 0, 4, 0x41)]);
    expect(crownOf(bare, 2)).toEqual({ centre: [0, 0, 2], radius: [0.05, 0.05, 2] });
    expect(crownOf(new Float32Array(0), 0)).toBeNull();
    expect(parseTemplates(packedTemplates())[0]!.crown).toBeNull();
    expect(parseTemplates(packedBillboards())[0]!.crown).toBeNull();
  });

  it('chunks every tree exactly once', () => {
    const points: Array<[number, number]> = [];
    for (let i = 0; i < 1000; i += 1) points.push([(i * 37) % 3000, (i * 91) % 2000]);
    const chunked = chunkLayer(layerOf(points), [35, 25, 20, 60], 512);
    let total = 0;
    for (const n of chunked.count) total += n;
    expect(total).toBe(1000);
    expect(chunked.start.length).toBeGreaterThan(1);
  });

  it('keeps the bucket key in its own per-record arrays (TR7)', () => {
    const sizes = [35, 25, 20, 60] as const;
    const points: Array<[number, number]> = [
      [0, 0],
      [600, 0],
      [0, 700],
    ];
    const layer = layerOf(points);
    // species 2 (cactus), variant 3, scale 1.5 on the second tree.
    layer.instances[TREE_INSTANCE_STRIDE + 8] = 2;
    layer.instances[TREE_INSTANCE_STRIDE + 9] = 3;
    layer.instances[TREE_INSTANCE_STRIDE + 3] = 1.5;
    const chunked = chunkLayer(layer, sizes, 512);
    let total = 0;
    for (let chunk = 0; chunk < chunked.start.length; chunk += 1) {
      const first = chunked.start[chunk]!;
      const end = first + chunked.count[chunk]!;
      for (let i = first; i < end; i += 1) {
        total += 1;
        const base = i * TREE_INSTANCE_STRIDE;
        // The arrays are the record's own species/variant/size, and the radius
        // is the jittered size padded by half.
        expect(chunked.species[i]).toBe(Math.round(chunked.records[base + 8]!));
        expect(chunked.variant[i]).toBe(Math.round(chunked.records[base + 9]!));
        const size = chunked.records[base + 3]! * (sizes[chunked.species[i]!] ?? 1);
        expect(chunked.size[i]).toBeCloseTo(size, 6);
        expect(chunked.radius[i]).toBeCloseTo(size * 1.5 + 1, 6);
      }
    }
    expect(total).toBe(3);
    expect(Array.from(chunked.species)).toContain(2);
    expect(Array.from(chunked.variant)).toContain(3);
  });

  it('caps by a reused sample buffer, nearest first (TR7)', () => {
    const distances = new Float32Array([5, 1, 4, 2, 3]);
    const scratch = new Float32Array(4096);
    // A sampled rank, not an exact quantile: floor(3/5 · 5) = 3, the 4th of
    // the sorted distances (1, 2, 3, 4, 5) — the cutoff is that value.
    expect(capDistance(distances, 5, 3, scratch)).toBe(4);
    expect(capDistance(distances, 3, 3, scratch)).toBe(Number.POSITIVE_INFINITY);
    // The buffer is reused, not grown: a second call with a full sample keeps
    // only the 5 (sampled) entries sorted in place.
    expect(scratch.length).toBe(4096);
    expect(scratch[0]).toBe(1);
    expect(scratch[4]).toBe(5);
  });

  it('walks more than 2^16 chunks without aliasing their indices', () => {
    // A 300 × 300 grid of trees, one per 512 m chunk: 90 000 chunks, so the
    // ones nearest a camera at the far (+y) edge have indices ≥ 65 536.
    const side = 300;
    const points: Array<[number, number]> = [];
    for (let row = 0; row < side; row += 1) {
      for (let column = 0; column < side; column += 1) {
        points.push([column * 512 + 256, row * 512 + 256]);
      }
    }
    const layer = layerOf(points);
    const camera: Vec3 = [150 * 512 + 256, (side - 1) * 512 + 300, 50];
    const target: Vec3 = [camera[0], 0, 0];
    /** The (x, y) of every uploaded instance. */
    const uploaded = (calls: Call[]) => {
      const out: Array<[number, number]> = [];
      for (const [name, args] of calls) {
        if (name !== 'bufferSubData') continue;
        const data = args[2] as Float32Array;
        for (let i = 0; i < data.length; i += TREE_INSTANCE_FLOATS)
          out.push([data[i]!, data[i + 1]!]);
      }
      return out;
    };

    // Uncapped: every tree in front of the camera draws exactly once.
    const full = fakeGl();
    const all = new TreeRenderer(full.gl);
    all.setTemplates(packedTemplates(), 'k');
    const fullStats = all.draw(program, layer, params(camera, target, { planes: undefined }));
    expect(fullStats.chunkCount).toBe(side * side);
    const drawn = uploaded(full.calls);
    expect(drawn.length).toBe(fullStats.instances);
    expect(new Set(drawn.map(([x, y]) => `${x},${y}`)).size).toBe(drawn.length);

    // Capped (preview): the nearest-first walk reaches the right chunks.
    const capped = fakeGl();
    const near = new TreeRenderer(capped.gl);
    near.setTemplates(packedTemplates(), 'k');
    const stats = near.draw(
      program,
      layer,
      params(camera, target, { planes: undefined, preview: true, cap: 50 }),
    );
    expect(stats.instances).toBeGreaterThan(0);
    const nearest = uploaded(capped.calls);
    expect(new Set(nearest.map(([x, y]) => `${x},${y}`)).size).toBe(nearest.length);
    for (const [x, y] of nearest) {
      expect(Math.hypot(x - camera[0], y - camera[1])).toBeLessThan(8 * 512);
    }
  });

  it('re-uploads 8 floats a tree on a camera move, nothing when reused (TR7)', () => {
    const { gl } = fakeGl();
    const trees = new TreeRenderer(gl);
    trees.setTemplates(packedTemplates(), 'k');
    const points: Array<[number, number]> = [];
    for (let i = 0; i < 40; i += 1) points.push([(i % 8) * 4, 500 + Math.floor(i / 8) * 4]);
    const layer = layerOf(points);
    const first = trees.draw(program, layer, params([0, 0, 50], [0, 1000, 0]));
    expect(first.instances).toBe(40);
    expect(first.uploadBytes).toBe(40 * TREE_INSTANCE_FLOATS * 4);
    const again = trees.draw(program, layer, params([0, 0, 50], [0, 1000, 0]));
    expect(again.reused).toBe(true);
    expect(again.uploadBytes).toBe(0);
    // A new layer object rebuilds the chunking (the layer is the cache key);
    // the sizes are the other input, and a template-only change does not.
    const moved = trees.draw(program, layer, params([4, 0, 50], [4, 1000, 0]));
    expect(moved.reused).toBe(false);
    expect(moved.culled).toBeGreaterThan(0);
    const other = layerOf(points);
    const rebuilt = trees.draw(program, other, params([4, 0, 50], [4, 1000, 0]));
    expect(rebuilt.reused).toBe(false);
    expect(rebuilt.uploadBytes).toBe(rebuilt.instances * TREE_INSTANCE_FLOATS * 4);
  });
});

describe('tree layer keys', () => {
  function terrainKernel(): TerrainKernel {
    return {
      async generate(): Promise<TerrainGrid> {
        return { width: 8, height: 8, data: new Int16Array(10 * 10) };
      },
      async applyEdit(current: TerrainGrid): Promise<TerrainGrid> {
        return current;
      },
    };
  }

  function recordingKernel() {
    const calls = { placements: 0, instances: 0, shades: 0, templates: 0 };
    /** The `TreeParams` JSON of every placement call, oldest first. */
    const placementParams: string[] = [];
    /** The colouring JSON each placement call got (the pre-cliff map's inputs). */
    const placementColor: (string | undefined)[] = [];
    const kernel: ColorMapsKernel = {
      async colorMap() {
        return new Uint8Array(10 * 10).fill(0x38);
      },
      async shadeMap() {
        calls.shades += 1;
        return new Uint16Array(10 * 10);
      },
      async strataPattern() {
        return new Uint8Array(256);
      },
      async treePlacement(_grid, _color, params: string, colorParams?: string) {
        calls.placements += 1;
        placementParams.push(params);
        placementColor.push(colorParams);
        return new Uint8Array(9 * 9).fill(0x23);
      },
      async treeInstances() {
        calls.instances += 1;
        return new Float32Array(TREE_INSTANCE_STRIDE);
      },
      async treeTemplates() {
        calls.templates += 1;
        return new Float32Array([2, 0]);
      },
      async houseInstances() {
        return new Float32Array(0);
      },
      async houseTemplates() {
        return new Float32Array([1, 0]);
      },
    };
    return { kernel, calls, placementParams, placementColor };
  }

  async function ready() {
    setTerrainKernel(terrainKernel());
    const recorded = recordingKernel();
    setColorMapsKernel(recorded.kernel);
    useSceneStore.getState().update((draft) => {
      draft.settings.trees = 1;
    });
    generateTerrain();
    await whenTerrainSettled();
    await whenColorMapsSettled();
    return recorded;
  }

  it('re-places when a user tree is placed, and sends its cell (objects revision)', async () => {
    const { calls, placementParams } = await ready();
    expect(calls.placements).toBe(1);
    expect(JSON.parse(placementParams[0]!).user_trees).toEqual([]);
    useSceneStore.getState().update((draft) => {
      draft.objects.push({ type: 'oak', cell: [4, 3], rotation: 0 });
    });
    await whenColorMapsSettled();
    expect(calls.placements).toBe(2);
    expect(JSON.parse(placementParams[1]!).user_trees).toEqual([[4, 3, 0x3d]]);
    // A house is not a tree, but the objects revision still rebuilds the layer
    // (the kernel drops the non-tree code).
    useSceneStore.getState().update((draft) => {
      draft.objects.push({ type: 'house1', cell: [1, 1], rotation: 0 });
    });
    await whenColorMapsSettled();
    expect(calls.placements).toBe(3);
    expect(JSON.parse(placementParams[2]!).user_trees).toEqual([[4, 3, 0x3d]]);
    // ...and its cell blocks auto-placement (a non-zero high byte).
    expect(JSON.parse(placementParams[2]!).house_cells).toEqual([[1, 1]]);
  });

  it('places from the pre-cliff map and continues the colour pass seed', async () => {
    const { calls, placementParams, placementColor } = await ready();
    expect(calls.placements).toBe(1);
    const color = JSON.parse(placementColor[0]!);
    expect(color.random_seed).toBe(JSON.parse(placementParams[0]!).random_seed);
    useSceneStore.getState().update((draft) => {
      draft.settings.random_seed = 4242;
    });
    await whenColorMapsSettled();
    expect(calls.placements).toBe(2);
    expect(JSON.parse(placementParams[1]!).random_seed).toBe(4242);
    expect(JSON.parse(placementColor[1]!).random_seed).toBe(4242);
  });

  it('keeps the layer on a lens, 3D, detail, bend or leaves change (T5)', async () => {
    const { calls } = await ready();
    expect(calls.placements).toBe(1);
    const shades = calls.shades;
    useSceneStore.getState().update((draft) => {
      draft.settings.focal_length = 4;
      draft.settings.tree_3d = 1;
      draft.settings.tree_detail = 2;
      draft.settings.tree_bend = [10, 10, 10, 10];
      draft.settings.tree_leaves = [0, 0, 0, 0];
      draft.settings.tree_texture = 1;
    });
    await whenColorMapsSettled();
    expect(calls.placements).toBe(1);
    expect(calls.instances).toBe(1);
    expect(calls.shades).toBe(shades);
    // The templates do depend on these, so they follow.
    expect(calls.templates).toBe(2);
    expect(getColorMaps().maps?.treeTemplateKey).toContain('4');
  });

  it('keys the template set on tree_texture, not the layer (rule 6)', () => {
    const grid: TerrainGrid = { width: 8, height: 8, data: new Int16Array(10 * 10) };
    const params = treeParams(useSceneStore.getState().document, grid);
    const off = treeTemplateKey({ ...params, tree_texture: 0 });
    const on = treeTemplateKey({ ...params, tree_texture: 2 });
    // The billboard is a template, so the set is rebuilt when the flag moves...
    expect(on).not.toBe(off);
    // ...but placement and the prologue do not read it.
    expect(treeLayerKey({ ...params, tree_texture: 2 }, 0)).toBe(
      treeLayerKey({ ...params, tree_texture: 0 }, 0),
    );
  });

  it('re-places on a density or size change', async () => {
    const { calls } = await ready();
    useSceneStore.getState().update((draft) => {
      draft.settings.tree_density = [60, 60, 60, 60];
    });
    await whenColorMapsSettled();
    expect(calls.placements).toBe(2);
  });

  it('re-stamps the shade map when polygon_size changes (T6)', async () => {
    const { calls } = await ready();
    const shades = calls.shades;
    useSceneStore.getState().update((draft) => {
      draft.settings.polygon_size = 2;
    });
    await whenColorMapsSettled();
    expect(calls.shades).toBe(shades + 1);
    expect(calls.placements).toBe(1);
  });
});

describe('tree LOD pair (TR11)', () => {
  // The LOD step 5 divides by F (the lens factor) and maxdim (the Image size's
  // larger dimension) — the same pair houseDraw uses.
  // The evidence's worked example: a 29 m oak at 1174 m, static §1/§4.
  it('matches the decoded reference at 800x600 and rejects the grid pair', () => {
    expect(treeLod(1174, 29, 2, 800)).toBe(112);
    // The pre-TR11 value: focal in mm × the grid's 258 = 8256.
    expect(treeLod(1174, 29, 32, 258)).toBe(124);
    expect(treeLod(1174, 29, 2, 800)).not.toBe(treeLod(1174, 29, 32, 258));
  });

  it('changes with the Image size and with the lens', () => {
    expect(treeLod(1174, 29, 2, 1024)).toBe(115);
    expect(treeLod(1174, 29, 2, 600)).toBe(106);
    // FocalLength 64 mm → factor 4: the term halves, the lod rises.
    expect(treeLod(1174, 29, 4, 800)).toBe(120);
  });

  it('builds the kernel params from the lens factor and the Image size', () => {
    const grid: TerrainGrid = { width: 8, height: 8, data: new Int16Array(10 * 10) };
    const document = createDefaultDocument();
    const base = treeParams(document, grid);
    // The default document: FocalLength 32 mm (stored as the factor 2) and
    // the Image screen's 800×600.
    expect(base.focal).toBe(2);
    expect(base.maxdim).toBe(800);
    const big = treeParams(
      {
        ...document,
        settings: { ...document.settings, image_size: [1280, 960] as [number, number] },
      },
      grid,
    );
    expect(big.focal).toBe(2);
    expect(big.maxdim).toBe(1280);
    // The layer (placement + instances) never reads the lod; the templates'
    // bend split does, so only the template key follows the Image size.
    expect(treeLayerKey(big, 0)).toBe(treeLayerKey(base, 0));
    expect(treeTemplateKey(big)).not.toBe(treeTemplateKey(base));
    // FocalLength 64 mm → factor 4.
    const longLens = treeParams(
      { ...document, settings: { ...document.settings, focal_length: 4 } },
      grid,
    );
    expect(longLens.focal).toBe(4);
  });
});

describe('textured-quad presets A/B (textures.md rule 8)', () => {
  it('splits while the split count is at least 2', () => {
    // the algorithm specification check 6 / kernel textures::quad_split_count.
    expect(quadSplitCount(200, 200, 800, 5, 100)).toBe(80);
    expect(quadSplitCount(40, 40, 800, 5, 1000)).toBe(1);
    // A bigger preset A (finer speckle) splits more; minz is floored at 1.
    expect(quadSplitCount(200, 200, 800, 6, 100)).toBe(160);
    expect(quadSplitCount(200, 200, 800, 5, 0)).toBe(8000);
  });

  it('fades the speckle with the recursion depth', () => {
    expect(speckleAmplitude(0)).toBeCloseTo(5.3, 1);
    expect(speckleAmplitude(5)).toBeLessThan(speckleAmplitude(0));
    expect(speckleAmplitude(5)).toBeCloseTo(2.0, 1);
  });
});
