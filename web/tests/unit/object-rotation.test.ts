// @vitest-environment node
/**
 * O8 — the Enhanced-only object rotation.
 *
 * The document's `SceneObject.rotation` reaches the house pass as one angle per
 * instance (`HouseLayer.rotations`), aligned with the kernel's instance records;
 * `render/houses.ts` turns it into a per-instance `(cos, sin)` attribute and the
 * house vertex shader applies it about the footprint centre. This file covers
 * the four CPU-side pieces — the layer's rotation list, the pure transform, the
 * document round-trip and the attribute the renderer uploads — because the
 * shader itself only needs a GPU (the parity harness's job, not run here).
 */
import { describe, expect, it } from 'vitest';

import { MemoryBlobStore } from '@/io/blobStore';
import type { SceneDocument, SceneObject } from '@/scene/document';
import { createDefaultDocument } from '@/scene/document';
import { emptyHouseLayer, houseRotations, normalizeRotation } from '@/scene/houseLayer';
import { documentFromNative, documentToNative } from '@/scene/native';
import {
  HOUSE_ROTATION_FLOATS,
  HOUSE_ROTATION_IDENTITY,
  HouseRenderer,
  rotateHouseOffset,
  rotationCosSin,
} from '@/render/houses';
import { HOUSE_VERTEX } from '@/render/shaders/houses';
import type { Program } from '@/render/gpu/program';
import type { Vec3 } from '@/render/camera';

const GRID = { width: 4, height: 4, data: new Int16Array(36) };

function doc(objects: SceneObject[]): SceneDocument {
  return { objects } as unknown as SceneDocument;
}

/** Assert a rotated point against an expected one to float precision. */
function expectVec(actual: Vec3, expected: readonly number[]): void {
  expect(actual).toHaveLength(3);
  for (let index = 0; index < 3; index += 1) {
    expect(actual[index]!).toBeCloseTo(expected[index]!, 9);
  }
}

describe('the rotation field in the house layer', () => {
  it('lists the houses in kernel order and skips trees and the last row/column', () => {
    const rotations = houseRotations(
      doc([
        { type: 'house1', cell: [1, 1], rotation: 90 },
        { type: 'oak', cell: [2, 2], rotation: 30 },
        { type: 'house4', cell: [3, 3], rotation: -90 },
        { type: 'house2', cell: [4, 1], rotation: 0 }, // the kernel's last-column gate
        { type: 'house3', cell: [0, 0], rotation: 360 },
      ]),
      GRID,
    );
    expect(Array.from(rotations)).toEqual([90, 270, 0]);
  });

  it('wraps degrees into 0..359 and treats a non-finite value as 0', () => {
    expect(normalizeRotation(0)).toBe(0);
    expect(normalizeRotation(359)).toBe(359);
    expect(normalizeRotation(360)).toBe(0);
    expect(normalizeRotation(-15)).toBe(345);
    expect(normalizeRotation(725)).toBe(5);
    expect(normalizeRotation(Number.NaN)).toBe(0);
  });

  it('gives an empty layer an empty rotation list', () => {
    const layer = emptyHouseLayer(GRID);
    expect(layer.rotations.length).toBe(0);
    expect(layer.count).toBe(0);
  });
});

describe('the pure rotation transform', () => {
  it('snaps the quarter turns to exact cos/sin pairs', () => {
    expect(rotationCosSin(0)).toEqual([1, 0]);
    expect(rotationCosSin(90)).toEqual([0, 1]);
    expect(rotationCosSin(180)).toEqual([-1, 0]);
    expect(rotationCosSin(270)).toEqual([0, -1]);
    expect(rotationCosSin(360)).toEqual([1, 0]);
    // 0° *is* the identity pair the shader's branch tests.
    expect([...HOUSE_ROTATION_IDENTITY]).toEqual([1, 0]);
    expect(rotationCosSin(0)).toEqual([...HOUSE_ROTATION_IDENTITY]);
  });

  it('preserves the centre and turns a footprint point in every direction', () => {
    // The rotation is about the house's footprint centre (the instance base),
    // so the centre itself never moves.
    for (const degrees of [0, 45, 90, 359]) {
      expectVec(rotateHouseOffset([0, 0, 0], rotationCosSin(degrees)), [0, 0, 0]);
    }
    // +x at 0° and 90°.
    expectVec(rotateHouseOffset([10, 0, 5], rotationCosSin(0)), [10, 0, 5]);
    expectVec(rotateHouseOffset([10, 0, 5], rotationCosSin(90)), [0, 10, 5]);
    expectVec(rotateHouseOffset([10, 0, 5], rotationCosSin(180)), [-10, 0, 5]);
    // 45°: (10, 0) → 10/√2 each way; z is untouched.
    expectVec(rotateHouseOffset([10, 0, 5], rotationCosSin(45)), [
      Math.SQRT1_2 * 10,
      Math.SQRT1_2 * 10,
      5,
    ]);
    // 359° is a full turn less one degree: y ≈ −x·sin 1°.
    const almost = rotationCosSin(359);
    expectVec(rotateHouseOffset([10, 0, 5], almost), [10 * almost[0], 10 * almost[1], 5]);
    expect(almost[1]).toBeCloseTo(-0.0174524, 6);
  });

  it('keeps the footprint centre while swapping a box’s extents at 90°', () => {
    const rotation = rotationCosSin(90);
    const corners: Vec3[] = [
      [5, 3, 0],
      [5, -3, 0],
      [-5, 3, 0],
      [-5, -3, 0],
    ];
    const turned = corners.map((corner) => rotateHouseOffset(corner, rotation));
    const xs = turned.map((corner) => corner[0]);
    const ys = turned.map((corner) => corner[1]);
    // The (a, b) = (5, 3) footprint is now 3 wide and 5 deep, still centred.
    expect(Math.min(...xs)).toBe(-3);
    expect(Math.max(...xs)).toBe(3);
    expect(Math.min(...ys)).toBe(-5);
    expect(Math.max(...ys)).toBe(5);
    const centre = rotateHouseOffset([0, 0, 0], rotation);
    expectVec(centre, [0, 0, 0]);
  });
});

describe('the document round-trip', () => {
  it('carries a non-zero rotation through .vscape unchanged', async () => {
    const blobs = new MemoryBlobStore();
    const document = createDefaultDocument();
    document.objects = [
      { type: 'house1', cell: [3, 4], rotation: 45 },
      { type: 'house4', cell: [8, 2], rotation: 359 },
      { type: 'pine', cell: [1, 1], rotation: 0 },
    ];
    const bytes = await documentToNative(document, blobs);
    const back = await documentFromNative(bytes, new MemoryBlobStore());
    expect(back.objects).toEqual(document.objects);
  });
});

describe('the house pass uploads the rotation attribute', () => {
  /** The smallest recording WebGL2 stand-in the house pass touches. */
  function fakeGl() {
    const calls: [string, unknown[]][] = [];
    const constants = new Map<string, number>();
    let nextId = 1;
    let boundArray: unknown = null;
    const uploads = new Map<unknown, number[]>();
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
            if (prop.startsWith('create')) return { id: nextId++, kind: prop };
            if (prop === 'bindBuffer' && args[0] === constants.get('ARRAY_BUFFER')) {
              boundArray = args[1];
              return undefined;
            }
            if (prop === 'bufferSubData') {
              uploads.set(boundArray, Array.from(args[2] as Float32Array));
              return undefined;
            }
            return undefined;
          };
        },
      },
    ) as unknown as WebGL2RenderingContext;
    return { gl, calls, uploads };
  }

  /** One code's template packed the way `objects::pack_templates` writes it. */
  function packTemplate(): Float32Array {
    const vertices = [
      0, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 1, 0, 0, 2, 0, 0,
    ];
    return Float32Array.from([1, 1, 0x48, 1, 3, 3, ...vertices, 0, 1, 2]);
  }

  function program(): Program {
    return {
      key: 'houses-test',
      use: () => undefined,
      attribute: () => 0,
      uniform: () => ({ name: 'uniform' }),
    } as unknown as Program;
  }

  function layer(rotation: number) {
    return {
      grid: GRID,
      instances: Float32Array.from([15, 15, 5, 5, 5, 10, 0x48, 128, 128, 128]),
      rotations: Float32Array.from([rotation]),
      count: 1,
    };
  }

  function draw(renderer: HouseRenderer, rotation: number): void {
    const stats = renderer.draw(program(), layer(rotation), {
      camera: [15, 15, 100],
      forward: [0, 0, -1],
      focal: 2,
      maxdim: 800,
      renderRange: 0,
    });
    expect(stats.instances).toBe(1);
    expect(stats.reused).toBe(false);
  }

  /** The last upload whose length is one rotation pair per instance. */
  function lastRotationUpload(uploads: Map<unknown, number[]>): number[] | undefined {
    for (const upload of [...uploads.values()].reverse()) {
      if (upload.length === HOUSE_ROTATION_FLOATS) return upload;
    }
    return undefined;
  }

  it('uploading (1, 0) for an unrotated house is the classic path', () => {
    const { gl, uploads } = fakeGl();
    const renderer = new HouseRenderer(gl);
    renderer.setTemplates(packTemplate(), 'houses-1');
    draw(renderer, 0);
    expect(lastRotationUpload(uploads)).toEqual([1, 0]);
  });

  it('uploads the (cos, sin) pair of the instance angle', () => {
    const { gl, uploads } = fakeGl();
    const renderer = new HouseRenderer(gl);
    renderer.setTemplates(packTemplate(), 'houses-1');
    draw(renderer, 90);
    expect(lastRotationUpload(uploads)).toEqual([0, 1]);

    draw(renderer, 180);
    expect(lastRotationUpload(uploads)).toEqual([-1, 0]);
  });

  it('reuses the uploaded buffers while the camera and layer hold', () => {
    const { gl, uploads } = fakeGl();
    const renderer = new HouseRenderer(gl);
    renderer.setTemplates(packTemplate(), 'houses-1');
    const once = layer(45);
    const params = {
      camera: [15, 15, 100] as Vec3,
      forward: [0, 0, -1] as Vec3,
      focal: 2,
      maxdim: 800,
      renderRange: 0,
    };
    expect(renderer.draw(program(), once, params).reused).toBe(false);
    const before = lastRotationUpload(uploads);
    expect(before![0]).toBeCloseTo(Math.SQRT1_2, 6);
    // The same layer object and params take the reuse path: no new upload, so
    // the attribute pair is still the 45° one.
    expect(renderer.draw(program(), once, params).reused).toBe(true);
    expect(lastRotationUpload(uploads)).toEqual(before);
  });

  it('draws unrotated rather than mis-rotate when the lists disagree', () => {
    const { gl, uploads } = fakeGl();
    const renderer = new HouseRenderer(gl);
    renderer.setTemplates(packTemplate(), 'houses-1');
    const stats = renderer.draw(
      program(),
      {
        grid: GRID,
        instances: Float32Array.from([15, 15, 5, 5, 5, 10, 0x48, 128, 128, 128]),
        rotations: new Float32Array(0),
        count: 1,
      },
      {
        camera: [15, 15, 100],
        forward: [0, 0, -1],
        focal: 2,
        maxdim: 800,
        renderRange: 0,
      },
    );
    expect(stats.instances).toBe(1);
    expect(lastRotationUpload(uploads)).toEqual([1, 0]);
  });

  it('gates the rotation behind the identity pair in the vertex shader', () => {
    // The unrotated branch is the pre-O8 code, so a Classic scene (every
    // rotation 0) runs it verbatim; the rotated one only turns the local
    // offset and normal about the base (the footprint centre).
    expect(HOUSE_VERTEX).toContain('if (aRot.x != 1.0 || aRot.y != 0.0) {');
    expect(HOUSE_VERTEX).toContain('vec3 world = aBase + local;');
    expect(HOUSE_VERTEX).toContain('vec3 normal = nScaled;');
    expect(HOUSE_VERTEX).toContain('world = aBase + vec3(');
    expect(HOUSE_VERTEX).toContain('local.x * aRot.x - local.y * aRot.y,');
  });

  it('takes the rotation as a vec2 (cos, sin) instance attribute', () => {
    expect(HOUSE_ROTATION_FLOATS).toBe(2);
    expect(HOUSE_VERTEX).toContain('in vec2 aRot;');
  });

  it('culls a house by its cell against the bounding box (R6)', () => {
    const { gl } = fakeGl();
    const renderer = new HouseRenderer(gl);
    renderer.setTemplates(packTemplate(), 'houses-1');
    // Two houses at the centres of cells (0,0) and (1,0) of a 30 m grid.
    const houses = {
      grid: GRID,
      instances: Float32Array.from([
        15, 15, 5, 5, 5, 10, 0x48, 128, 128, 128, 45, 15, 5, 5, 5, 10, 0x48, 128, 128, 128,
      ]),
      rotations: new Float32Array(2),
      count: 2,
    };
    const base = {
      camera: [30, 15, 100] as Vec3,
      forward: [0, 0, -1] as Vec3,
      focal: 2,
      maxdim: 800,
      renderRange: 0,
      gridDx: 30,
      gridDy: 30,
    };
    // The box holds column 1 only: the cell-0 house is out, the cell-1 one in.
    expect(renderer.draw(program(), houses, { ...base, bbox: [1, 1, 0, 2, 1] }).instances).toBe(1);
    // The box off keeps both (the pre-R6 draw); the range stays off too.
    expect(renderer.draw(program(), houses, { ...base, bbox: [0, 0, 0, 0, 0] }).instances).toBe(2);
  });
});
