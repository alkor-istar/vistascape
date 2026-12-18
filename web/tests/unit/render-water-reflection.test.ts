/**
 * Enhanced planar water reflection.
 *
 * Four layers:
 *
 *  - the pure math (`render/waterReflection.ts`): the mirrored camera and
 *    clip matrix, the half-resolution target/viewport/uv scale, the Fresnel
 *    limits, the water-plane band and the water-slot scan;
 *  - the GL target's allocation/resize/dispose contract against a recording
 *    fake context;
 *  - the renderer gate: the pass (and its target) exists only when the flag is
 *    on, the scene has water and the camera is above the plane;
 *  - the terrain shader source: `#if WATER_REFLECTION` carries the sampler and
 *    the Fresnel composite, and the flag-off/Classic source has neither.
 */
import { describe, expect, it, vi } from 'vitest';

import { createDefaultDocument, type SceneDocument } from '@/scene/document';
import type { DerivedMaps } from '@/scene/colorMaps';
import type { TerrainGrid } from '@/scene/terrain';
import {
  cameraFrame,
  transformPoint,
  viewProjection,
  withIntegerFrame,
  type Mat4,
  type Vec3,
} from '@/render/camera';
import type { QualityTier } from '@/render/gpu/device';
import { waterReflectionScale } from '@/render/gpu/tier';
import { resolveFeatures } from '@/render/features';
import { Renderer } from '@/render/renderer';
import { TERRAIN_COLOR_FRAGMENT } from '@/render/shaders/terrain';
import {
  WATER_FRESNEL_F0,
  WATER_REFLECTION_FLOOR,
  WATER_PLANE_Z,
  WaterReflectionTarget,
  hasWaterSurface,
  isAboveWaterPlane,
  mirrorCamera,
  mirrorViewProjection,
  reflectionScaleForTier,
  reflectionTargetSize,
  reflectionUvScale,
  reflectionUvTransform,
  reflectionViewport,
  chunkHasWater,
  chunkMayShowSea,
  chunkWaterLevel,
  isBetterWaterPlane,
  selectWaterPlane,
  type ViewportRect,
  waterFresnel,
  waterReflectance,
  waterPlaneBand,
} from '@/render/waterReflection';

const CAMERA: Vec3 = [120, -260, 210];
const TARGET: Vec3 = [120, 900, -20];
const FRAME = cameraFrame(CAMERA, TARGET, 6);
const FACTOR = 2;

function viewProjFor(camera: Vec3, frame: typeof FRAME, planeZ = 0): Mat4 {
  return viewProjection(camera, frame, FACTOR, 640, 480, 1, 1e6 * (planeZ + 1));
}

function expectMatrixClose(a: Mat4, b: Mat4, digits = 4): void {
  for (let index = 0; index < 16; index += 1) {
    expect(a[index], `entry ${index}`).toBeCloseTo(b[index]!, digits);
  }
}

describe('mirrorCamera', () => {
  it('reflects the eye and every basis axis across the plane', () => {
    const mirrored = mirrorCamera(CAMERA, FRAME)!;
    expect(mirrored.position).toEqual([CAMERA[0], CAMERA[1], -CAMERA[2]]);
    expect(mirrored.frame.forward).toEqual([FRAME.forward[0], FRAME.forward[1], -FRAME.forward[2]]);
    expect(mirrored.frame.right).toEqual([FRAME.right[0], FRAME.right[1], -FRAME.right[2]]);
    expect(mirrored.frame.up).toEqual([FRAME.up[0], FRAME.up[1], -FRAME.up[2]]);
    // Lengths are preserved (a reflection is an isometry).
    for (const axis of ['forward', 'right', 'up'] as const) {
      expect(Math.hypot(...mirrored.frame[axis])).toBeCloseTo(Math.hypot(...FRAME[axis]), 9);
    }
  });

  it('uses the plane height for the eye and leaves horizontal directions alone', () => {
    const mirrored = mirrorCamera([1, 2, 3], FRAME, 5)!;
    expect(mirrored.position).toEqual([1, 2, 7]);
    expect(mirrored.frame.forward[2]).toBeCloseTo(-FRAME.forward[2], 12);
    // A straight-down view becomes a straight-up one.
    const level = cameraFrame([0, 0, 40], [0, 0, 0], 0);
    expect(mirrorCamera([0, 0, 40], level)!.frame.forward).toEqual([0, 0, 1]);
  });

  it('refuses a non-finite camera, frame or plane', () => {
    expect(mirrorCamera([Number.NaN, 0, 1], FRAME)).toBeNull();
    expect(mirrorCamera(CAMERA, FRAME, Number.POSITIVE_INFINITY)).toBeNull();
    const badFrame = { ...FRAME, up: [0, Number.NaN, 1] as Vec3 };
    expect(mirrorCamera(CAMERA, badFrame)).toBeNull();
  });
});

describe('mirrorViewProjection', () => {
  const viewProj = viewProjFor(CAMERA, FRAME);

  it('equals the view-projection of the mirrored camera', () => {
    const mirrored = mirrorCamera(CAMERA, FRAME)!;
    const expected = viewProjFor(mirrored.position, mirrored.frame);
    expectMatrixClose(mirrorViewProjection(viewProj), expected);
  });

  it('maps every point exactly as the original matrix maps its mirror', () => {
    const mirrored = mirrorViewProjection(viewProj);
    for (const point of [
      [10, 20, 30],
      [-400, 250, 900],
      [0, 0, -50],
      [33, -12, 0],
    ] as Vec3[]) {
      const mirror: Vec3 = [point[0], point[1], -point[2]];
      const direct = transformPoint(viewProj, mirror);
      const reflected = transformPoint(mirrored, point);
      for (let index = 0; index < 4; index += 1) {
        expect(reflected[index]).toBeCloseTo(direct[index]!, 4);
      }
    }
  });

  it('leaves points on the plane untouched and is an involution', () => {
    const mirrored = mirrorViewProjection(viewProj);
    for (const point of [
      [0, 0, 0],
      [400, -200, 0],
      [-25, 75, 0],
    ] as Vec3[]) {
      const before = transformPoint(viewProj, point);
      const after = transformPoint(mirrored, point);
      for (let index = 0; index < 4; index += 1) {
        expect(after[index]).toBeCloseTo(before[index]!, 5);
      }
    }
    expectMatrixClose(mirrorViewProjection(mirrored), viewProj);
  });

  it('commutes with the integer-frame folding (odd frame sizes)', () => {
    const mirroredFirst = withIntegerFrame(mirrorViewProjection(viewProj), 321, 241);
    const foldedFirst = mirrorViewProjection(withIntegerFrame(viewProj, 321, 241));
    expectMatrixClose(mirroredFirst, foldedFirst);
  });

  it('moves the plane when the water surface is not at the origin', () => {
    const elevated = mirrorViewProjection(viewProj, 12);
    // A point at z = 12 is fixed; a point at z = 20 maps to z = 4.
    const fixed = transformPoint(elevated, [10, 20, 12]);
    const original = transformPoint(viewProj, [10, 20, 12]);
    for (let index = 0; index < 4; index += 1)
      expect(fixed[index]).toBeCloseTo(original[index]!, 3);
    const above = transformPoint(elevated, [10, 20, 20]);
    const atMirror = transformPoint(viewProj, [10, 20, 4]);
    for (let index = 0; index < 4; index += 1)
      expect(above[index]).toBeCloseTo(atMirror[index]!, 3);
  });
});

describe('water plane and camera guard', () => {
  it('accepts a camera above the plane and refuses one on or below it', () => {
    expect(isAboveWaterPlane([0, 0, 10])).toBe(true);
    expect(isAboveWaterPlane([0, 0, WATER_PLANE_Z])).toBe(false);
    expect(isAboveWaterPlane([0, 0, -1])).toBe(false);
    expect(isAboveWaterPlane([0, 0, WATER_PLANE_Z + 0.1])).toBe(false);
    expect(isAboveWaterPlane([Number.NaN, 0, 10])).toBe(false);
    expect(isAboveWaterPlane([0, 0, 5], 2)).toBe(true);
    expect(isAboveWaterPlane([0, 0, 2], 2)).toBe(false);
  });
});

describe('reflection target geometry', () => {
  it('halves the drawn target, rounding up, and never reaches zero', () => {
    expect(reflectionTargetSize(320, 240)).toEqual({ width: 160, height: 120 });
    expect(reflectionTargetSize(321, 241)).toEqual({ width: 161, height: 121 });
    expect(reflectionTargetSize(1, 1)).toEqual({ width: 1, height: 1 });
    expect(reflectionTargetSize(0, -4)).toEqual({ width: 1, height: 1 });
  });

  it('scales the frame viewport by half, keeping the negative y crop', () => {
    expect(reflectionViewport({ x: 0, y: -80, width: 640, height: 640 })).toEqual({
      x: 0,
      y: -40,
      width: 320,
      height: 320,
    });
    expect(reflectionViewport({ x: 0, y: 0, width: 321, height: 241 })).toEqual({
      x: 0,
      y: 0,
      width: 161,
      height: 121,
    });
  });

  it('turns a drawn pixel into the half-resolution texel', () => {
    expect(reflectionUvScale(160, 120)).toEqual([0.5 / 160, 0.5 / 120]);
    // Pixel 319 in the frame lands in texel 159.5 of a 160-wide target.
    expect(319 * reflectionUvScale(160, 120)[0]).toBeCloseTo(159.5 / 160, 9);
    expect(reflectionUvScale(0, 0)).toEqual([0.5, 0.5]);
  });
});

describe('tiered reflection target', () => {
  it('waterReflectionScale is 0.5 on low and 1 elsewhere', () => {
    expect([
      waterReflectionScale('low'),
      waterReflectionScale('mid'),
      waterReflectionScale('high'),
    ]).toEqual([0.5, 1, 1]);
  });

  it('high and mid keep the half-resolution target; low halves it again', () => {
    expect(reflectionScaleForTier('high')).toBe(0.5);
    expect(reflectionScaleForTier('mid')).toBe(0.5);
    expect(reflectionScaleForTier('low')).toBe(0.25);
    const size = (tier: 'low' | 'mid' | 'high') =>
      reflectionTargetSize(320, 240, reflectionScaleForTier(tier));
    expect(size('high')).toEqual(reflectionTargetSize(320, 240));
    expect(size('high')).toEqual({ width: 160, height: 120 });
    expect(size('low')).toEqual({ width: 80, height: 60 });
  });

  it('the viewport and uv scale follow the same scale', () => {
    const frame = { x: 0, y: 0, width: 320, height: 240 };
    const scale = reflectionScaleForTier('low');
    expect(reflectionViewport(frame, scale)).toEqual({ x: 0, y: 0, width: 80, height: 60 });
    expect(reflectionViewport(frame)).toEqual(reflectionViewport(frame, 0.5));
    expect(reflectionUvScale(80, 60, scale)).toEqual([0.25 / 80, 0.25 / 60]);
  });
});

describe('reflectionUvTransform', () => {
  const centre = (_frame: ViewportRect, tx: [number, number, number, number], pixel: number) =>
    pixel * tx[0] + tx[2]; // pixel centre -> uv.x

  it('maps a pixel centre to the same fraction of the half-resolution viewport (odd sizes)', () => {
    for (const width of [640, 641, 333]) {
      const frame: ViewportRect = { x: 0, y: 0, width, height: width };
      const half = reflectionViewport(frame);
      const target = reflectionTargetSize(width, width);
      const tx = reflectionUvTransform(frame, half, target.width, target.height);
      for (const pixel of [0.5, width / 2, width - 0.5]) {
        const expected = (half.x + (pixel / width) * half.width) / target.width;
        expect(centre(frame, tx, pixel)).toBeCloseTo(expected, 6);
      }
    }
  });

  it('beats the plain half scale on an odd frame', () => {
    const frame: ViewportRect = { x: 0, y: 0, width: 641, height: 641 };
    const half = reflectionViewport(frame);
    const target = reflectionTargetSize(641, 641);
    const exact = reflectionUvTransform(frame, half, target.width, target.height);
    const plain = reflectionUvScale(target.width, target.height);
    const pixel = 640.5; // last pixel centre: must land at the viewport's far edge fraction
    const want = (pixel / 641) * (half.width / target.width);
    expect(Math.abs(pixel * exact[0] - want)).toBeLessThan(1e-9);
    expect(Math.abs(pixel * plain[0] - want)).toBeGreaterThan(1e-4);
  });

  it('keeps the integer-frame crop (negative y origin) aligned', () => {
    const frame: ViewportRect = { x: 0, y: -50, width: 800, height: 800 };
    const half = reflectionViewport(frame);
    const tx = reflectionUvTransform(frame, half, 400, 300);
    // Frame pixel row -50 + 0.5 is the viewport's first row.
    const row = -49.5;
    expect(row * tx[1] + tx[3]).toBeCloseTo((half.y + 0.5 * (half.height / frame.height)) / 300, 6);
  });
});

describe('sea chunk gate (M2)', () => {
  it('finds water slots in the cells a chunk touches, honouring the border stride', () => {
    const width = 8;
    const height = 8;
    const color = new Uint8Array((width + 2) * (height + 2)).fill(0x26);
    color[5 * (width + 2) + 6] = 0x34;
    expect(chunkHasWater(color, width, height, 4, 4, 4)).toBe(true);
    expect(chunkHasWater(color, width, height, 0, 0, 4)).toBe(false);
  });

  it('requires the chunk height range to reach the plane band', () => {
    expect(chunkMayShowSea(true, -1, 20, 0, 2)).toBe(true);
    expect(chunkMayShowSea(true, 40, 90, 0, 2)).toBe(false);
    expect(chunkMayShowSea(false, -1, 20, 0, 2)).toBe(false);
  });
});

describe('waterReflectance', () => {
  it('has a readable floor head-on and is a full mirror at grazing', () => {
    expect(waterReflectance(1)).toBeCloseTo(
      WATER_REFLECTION_FLOOR + (1 - WATER_REFLECTION_FLOOR) * WATER_FRESNEL_F0,
      12,
    );
    expect(waterReflectance(1)).toBeGreaterThanOrEqual(WATER_REFLECTION_FLOOR);
    expect(waterReflectance(0)).toBeCloseTo(1, 12);
  });

  it('is monotonic, bounded and NaN-safe', () => {
    let previous = waterReflectance(1);
    for (let cos = 0.95; cos >= 0; cos -= 0.05) {
      const value = waterReflectance(cos);
      expect(value).toBeGreaterThanOrEqual(previous - 1e-12);
      expect(value).toBeLessThanOrEqual(1);
      previous = value;
    }
    expect(waterReflectance(Number.NaN)).toBeCloseTo(1, 12);
    expect(waterReflectance(0.5, 0)).toBeCloseTo(waterFresnel(0.5), 12);
  });

  it('is the floor mixed to 1 by Schlick, matching the shader constant', () => {
    expect(waterReflectance(0.6)).toBeCloseTo(
      WATER_REFLECTION_FLOOR + (1 - WATER_REFLECTION_FLOOR) * waterFresnel(0.6),
      12,
    );
    const on = preprocess(TERRAIN_COLOR_FRAGMENT, { WATER_REFLECTION: 1 });
    expect(on).toContain(`const float REFLECTION_FLOOR = ${WATER_REFLECTION_FLOOR.toFixed(2)};`);
    expect(on).toContain('mix(REFLECTION_FLOOR, 1.0, waterFresnel(cosTheta))');
  });
});

describe('water plane selection', () => {
  it('averages the heights of the water cells a chunk touches and reports none as NaN', () => {
    const width = 8;
    const height = 8;
    const stride = width + 2;
    const color = new Uint8Array(stride * (height + 2)).fill(0x26);
    const heights = new Float32Array(stride * (height + 2)).fill(900);
    color[5 * stride + 6] = 0x34;
    color[5 * stride + 7] = 0x35;
    heights[5 * stride + 6] = 600;
    heights[5 * stride + 7] = 604;
    expect(chunkWaterLevel(color, heights, width, height, 4, 4, 4)).toBe(602);
    expect(chunkWaterLevel(color, heights, width, height, 0, 0, 4)).toBeNaN();
  });

  it('keeps the sea at the default plane', () => {
    expect(selectWaterPlane(300, [{ level: 0, distance: 10 }])).toBe(WATER_PLANE_Z);
  });

  it('picks the nearest water the camera is above, ignoring higher and non-finite levels', () => {
    expect(
      selectWaterPlane(900, [
        { level: 0, distance: 500 },
        { level: 600, distance: 80 },
        { level: 950, distance: 5 },
        { level: Number.NaN, distance: 1 },
        { level: 700, distance: Number.NaN },
      ]),
    ).toBe(600);
    expect(selectWaterPlane(100, [{ level: 600, distance: 80 }])).toBeNull();
    expect(selectWaterPlane(100, [])).toBeNull();
  });

  it('lets the first candidate win a distance tie', () => {
    const picked = selectWaterPlane(900, [
      { level: 600, distance: 40 },
      { level: 0, distance: 40 },
    ]);
    expect(picked).toBe(600);
    expect(isBetterWaterPlane(900, 0, 40, 40)).toBe(false);
    expect(isBetterWaterPlane(900, 0, 39, 40)).toBe(true);
  });
});

describe('waterFresnel', () => {
  it('returns the reflectance at normal incidence and total reflection at grazing', () => {
    expect(waterFresnel(1)).toBeCloseTo(WATER_FRESNEL_F0, 12);
    expect(waterFresnel(0)).toBeCloseTo(1, 12);
    expect(waterFresnel(0.5)).toBeGreaterThan(WATER_FRESNEL_F0);
    expect(waterFresnel(0.5)).toBeLessThan(1);
  });

  it('is monotonic in the view angle', () => {
    let previous = waterFresnel(1);
    for (let cos = 0.95; cos >= 0; cos -= 0.05) {
      const value = waterFresnel(cos);
      expect(value).toBeGreaterThanOrEqual(previous - 1e-12);
      previous = value;
    }
  });

  it('clamps out-of-range and non-finite inputs instead of producing NaN', () => {
    expect(waterFresnel(4)).toBeCloseTo(WATER_FRESNEL_F0, 12);
    expect(waterFresnel(-2)).toBeCloseTo(1, 12);
    expect(Number.isFinite(waterFresnel(Number.NaN))).toBe(true);
    expect(waterFresnel(Number.NaN)).toBeCloseTo(1, 12);
    expect(waterFresnel(0.3, 2)).toBeCloseTo(1, 12);
  });
});

describe('waterPlaneBand', () => {
  it('covers the wave displacement and keeps a metre of slack', () => {
    expect(waterPlaneBand(0, 0)).toBe(2);
    expect(waterPlaneBand(10, 10)).toBeCloseTo(2.5, 9);
    expect(waterPlaneBand(-10, -10)).toBeCloseTo(2.5, 9);
    expect(waterPlaneBand(40, 100)).toBeGreaterThan(waterPlaneBand(10, 10));
  });

  it('clamps a pathological wave to a band that cannot swallow a lake', () => {
    expect(waterPlaneBand(1e6, 1e6)).toBe(200);
    expect(waterPlaneBand(Number.NaN, 10)).toBeCloseTo(2, 9);
  });
});

describe('hasWaterSurface', () => {
  it('detects the five water slots and ignores beach/land', () => {
    expect(hasWaterSurface(new Uint8Array(0))).toBe(false);
    expect(hasWaterSurface(Uint8Array.from([0x26, 0x2a, 0x32]))).toBe(false);
    for (const slot of [0x33, 0x34, 0x35, 0x36, 0x37]) {
      expect(hasWaterSurface(Uint8Array.from([0x26, slot, 0x26]))).toBe(true);
    }
    expect(hasWaterSurface(Uint8Array.from([0x38]))).toBe(false);
    expect(hasWaterSurface([0x26, 0x5b, 0x37])).toBe(true);
  });
});

// --- the GL target ----------------------------------------------------------

type Call = [string, unknown[]];

function fakeGl() {
  const calls: Call[] = [];
  const constants = new Map<string, number>();
  const state = { nextId: 1, status: null as number | null };
  const handlers: Record<string, (...args: unknown[]) => unknown> = {
    isContextLost: () => false,
    getParameter: () => 4096,
    getExtension: () => null,
    getShaderParameter: () => true,
    getProgramParameter: () => true,
    getUniformLocation: (_program, name) => ({ name }),
    getAttribLocation: () => 0,
    getUniformBlockIndex: () => 0,
    checkFramebufferStatus: () => state.status ?? constants.get('FRAMEBUFFER_COMPLETE'),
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
          if (prop.startsWith('create')) return { id: state.nextId++, kind: prop };
          return handlers[prop]?.(...args);
        };
      },
    },
  ) as unknown as WebGL2RenderingContext;
  // The status handler reads the constant lazily; touch it so the first call
  // already has a value (a real context's constants exist from the start).
  void gl.FRAMEBUFFER_COMPLETE;
  const count = (name: string) => calls.filter(([n]) => n === name).length;
  return { gl, calls, constants, state, count };
}

describe('WaterReflectionTarget', () => {
  it('allocates an RGBA8 colour texture and a depth buffer at the asked size', () => {
    const fake = fakeGl();
    const target = new WaterReflectionTarget(fake.gl);
    expect(target.ensure(160, 120)).toBe(true);
    expect([target.width, target.height]).toEqual([160, 120]);
    const colour = fake.calls.filter(
      ([name, args]) => name === 'texImage2D' && args[2] === fake.gl.RGBA8,
    );
    expect(colour).toHaveLength(1);
    expect(colour[0]![1][3]).toBe(160);
    expect(colour[0]![1][4]).toBe(120);
    const depth = fake.calls.filter(
      ([name, args]) => name === 'renderbufferStorage' && args[1] === fake.gl.DEPTH_COMPONENT24,
    );
    expect(depth).toHaveLength(1);
    expect(depth[0]![1][2]).toBe(160);
    expect(depth[0]![1][3]).toBe(120);
    target.dispose();
  });

  it('is a no-op for the same size and reallocates when it changes', () => {
    const fake = fakeGl();
    const target = new WaterReflectionTarget(fake.gl);
    expect(target.ensure(160, 120)).toBe(true);
    const afterFirst = fake.calls.length;
    expect(target.ensure(160, 120)).toBe(true);
    expect(fake.calls.length).toBe(afterFirst);
    expect(target.ensure(80, 60)).toBe(true);
    expect([target.width, target.height]).toEqual([80, 60]);
    const colour = fake.calls.filter(
      ([name, args]) => name === 'texImage2D' && args[2] === fake.gl.RGBA8,
    );
    expect(colour).toHaveLength(2);
    target.dispose();
  });

  it('reports failure for an incomplete framebuffer', () => {
    const fake = fakeGl();
    const target = new WaterReflectionTarget(fake.gl);
    fake.state.status = 0xdead;
    expect(target.ensure(64, 64)).toBe(false);
    expect(target.width).toBe(0);
    fake.state.status = null;
    expect(target.ensure(64, 64)).toBe(true);
    target.dispose();
  });

  it('does not leak a framebuffer per refused attempt', () => {
    const fake = fakeGl();
    const target = new WaterReflectionTarget(fake.gl);
    fake.state.status = 0xdead;
    for (let frame = 0; frame < 5; frame += 1) expect(target.ensure(64, 64)).toBe(false);
    expect(fake.count('createFramebuffer')).toBe(1);
    // Success later reuses it, and dispose deletes it.
    fake.state.status = null;
    expect(target.ensure(64, 64)).toBe(true);
    expect(fake.count('createFramebuffer')).toBe(1);
    target.dispose();
    expect(fake.count('deleteFramebuffer')).toBe(1);
  });

  it('deletes its three objects on dispose', () => {
    const fake = fakeGl();
    const target = new WaterReflectionTarget(fake.gl);
    target.ensure(64, 48);
    target.dispose();
    expect(fake.count('deleteFramebuffer')).toBe(1);
    expect(fake.count('deleteRenderbuffer')).toBe(1);
    expect(fake.count('deleteTexture')).toBe(1);
  });
});

// --- the renderer gate ------------------------------------------------------

function grid(width: number, height: number): TerrainGrid {
  const data = new Int16Array((width + 2) * (height + 2));
  for (let row = 0; row <= height; row += 1) {
    for (let col = 0; col <= width; col += 1) data[row * (width + 2) + col] = col + row;
  }
  return { width, height, data };
}

function maps(terrain: TerrainGrid, slot: number): DerivedMaps {
  return {
    grid: terrain,
    color: new Uint8Array((terrain.width + 2) * (terrain.height + 2)).fill(slot),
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

function sceneWith(cameraZ: number): SceneDocument {
  const document = createDefaultDocument();
  return {
    ...document,
    settings: {
      ...document.settings,
      camera_position: [1200, -600, cameraZ],
      target_position: [1200, 1200, 0],
      bank: 0,
      focal_length: 2,
      image_size: [320, 240],
      grid_spacing: [30, 30],
      render_range: 0,
      bbox: [0, 0, 0, 0, 0],
      shadows: 0,
      sky: 0,
      horizon: 0,
      clouds: 0,
      stars_moon: [0, 0],
      antialiasing: 0,
      fractal_texture_size: 15,
      fractal_texture_depth: 6,
    },
  } as unknown as SceneDocument;
}

function fakeCanvas(gl: WebGL2RenderingContext): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  (canvas as unknown as { getContext: () => unknown }).getContext = () => gl;
  return canvas;
}

/** The half-resolution (160×120 for a 320×240 frame) RGBA8 allocations. */
/** The reflection target's allocations: 160x120 of a 320x240 frame, scaled by the device's tier. */
function reflectionAllocations(
  gl: WebGL2RenderingContext,
  calls: readonly Call[],
  renderer: Renderer,
): Call[] {
  const tier = (renderer as unknown as { device: { qualityTier: QualityTier } }).device.qualityTier;
  const size = reflectionTargetSize(320, 240, reflectionScaleForTier(tier));
  return calls.filter(
    ([name, args]) =>
      name === 'texImage2D' &&
      args[2] === gl.RGBA8 &&
      args[3] === size.width &&
      args[4] === size.height,
  );
}

function renderGate(water: boolean, zone: number, features: ReturnType<typeof resolveFeatures>) {
  const fake = fakeGl();
  const renderer = Renderer.create(fakeCanvas(fake.gl))!;
  const terrain = grid(80, 80);
  renderer.setScene(sceneWith(zone), terrain, maps(terrain, water ? 0x33 : 0x26));
  void fake.gl.FRAMEBUFFER_COMPLETE;
  const start = fake.calls.length;
  renderer.renderImage(320, 240, 'enhanced', { features });
  const allocations = reflectionAllocations(fake.gl, fake.calls.slice(start), renderer);
  renderer.dispose();
  return allocations;
}

/**
 * The meshes `drawAtmosphereMesh` is asked to draw, in call order, for one
 * Enhanced frame with the sky and horizon on. The renderer's own method is
 * spied on (rather than trying to tell the two vertex-coloured meshes apart in
 * the fake GL call stream), so the assertion pins the *layer set* each pass
 * asks for: the main pass must still draw the horizon, the reflection pass must
 * not.
 */
function atmosphereDrawOrder(horizon: 0 | 1): {
  meshes: unknown[];
  dome: unknown;
  horizon: unknown;
} {
  const fake = fakeGl();
  const renderer = Renderer.create(fakeCanvas(fake.gl))!;
  const terrain = grid(80, 80);
  const document = sceneWith(300);
  renderer.setScene(
    {
      ...document,
      settings: { ...document.settings, sky: 1, horizon },
    } as SceneDocument,
    terrain,
    maps(terrain, 0x33),
  );
  const internal = renderer as unknown as {
    gpu: { dome: unknown; horizon: unknown };
    drawAtmosphereMesh: (...args: unknown[]) => void;
  };
  const spy = vi.spyOn(internal, 'drawAtmosphereMesh');
  renderer.renderImage(320, 240, 'enhanced', {
    features: resolveFeatures(true, { waterReflection: true }),
  });
  const meshes = spy.mock.calls.map((call) => call[1]);
  spy.mockRestore();
  const dome = internal.gpu.dome;
  const horizonMesh = internal.gpu.horizon;
  renderer.dispose();
  return { meshes, dome, horizon: horizonMesh };
}

describe('water reflection pass gate', () => {
  it('allocates the half-resolution target when the flag is on, water exists and the camera is above the plane', () => {
    const allocations = renderGate(true, 300, resolveFeatures(true, { waterReflection: true }));
    expect(allocations).toHaveLength(1);
  });

  it('skips the pass when no sea-level water chunk is in the frustum (M2)', () => {
    const features = resolveFeatures(true, { waterReflection: true });
    const run = (lift: number, facingAway: boolean): number => {
      const fake = fakeGl();
      const renderer = Renderer.create(fakeCanvas(fake.gl))!;
      const terrain = grid(80, 80);
      // A lake high above the plane keeps the Classic glint: lift the heights.
      for (let index = 0; index < terrain.data.length; index += 1) terrain.data[index]! += lift;
      const base = sceneWith(300);
      const document = facingAway
        ? ({
            ...base,
            settings: { ...base.settings, target_position: [1200, -4000, 0] },
          } as unknown as SceneDocument)
        : base;
      renderer.setScene(document, terrain, maps(terrain, 0x33));
      void fake.gl.FRAMEBUFFER_COMPLETE;
      const start = fake.calls.length;
      renderer.renderImage(320, 240, 'enhanced', { features });
      const count = reflectionAllocations(fake.gl, fake.calls.slice(start), renderer).length;
      renderer.dispose();
      return count;
    };
    expect(run(0, false)).toBe(1);
    // A lake below the camera reflects across its own plane; one above it
    // (the camera is at 300) cannot.
    expect(run(100, false)).toBe(1);
    expect(run(4000, false)).toBe(0);
    expect(run(0, true)).toBe(0);
  });

  it('skips the pass for a landscape with no water', () => {
    expect(renderGate(false, 300, resolveFeatures(true, { waterReflection: true }))).toHaveLength(
      0,
    );
  });

  it('skips the pass for a camera below the water plane', () => {
    expect(renderGate(true, -50, resolveFeatures(true, { waterReflection: true }))).toHaveLength(0);
  });

  it('skips the pass when the flag is off, even in Enhanced', () => {
    expect(renderGate(true, 300, resolveFeatures(true, { waterReflection: false }))).toHaveLength(
      0,
    );
  });

  it('skips the pass in Classic', () => {
    expect(renderGate(true, 300, resolveFeatures(false))).toHaveLength(0);
  });

  it('does not draw the horizon plane in the reflection pass, but keeps it in the main pass', () => {
    const { meshes, dome, horizon } = atmosphereDrawOrder(1);
    // Label the meshes instead of comparing the objects: a failed expectation
    // then prints two readable sequences rather than deep-inspecting the
    // meshes' GL handles.
    const layers = meshes.map((mesh) =>
      mesh === dome ? 'dome' : mesh === horizon ? 'horizon' : 'other',
    );
    // Main pass: dome, then horizon. Reflection pass: dome only. A horizon
    // draw in the reflected frame would put the disc's green between the
    // mirrored eye and the sky (its underside), tinting the water green.
    expect(layers).toEqual(['dome', 'horizon', 'dome']);
  });
});

// --- the shader source ------------------------------------------------------

/** A minimal `#if NAME` / `#if !NAME` / `#else` / `#endif` preprocessor. */
function preprocess(source: string, defines: Record<string, number>): string {
  const frames: Array<{ parent: boolean; taken: boolean; active: boolean }> = [];
  let active = true;
  const out: string[] = [];
  for (const line of source.split('\n')) {
    const match = /^\s*#\s*(if|else|endif)\b\s*(.*)$/.exec(line);
    if (!match) {
      if (active) out.push(line);
      continue;
    }
    const kind = match[1];
    const expression = (match[2] ?? '').trim();
    if (kind === 'if') {
      const negate = expression.startsWith('!');
      const name = (negate ? expression.slice(1) : expression).trim();
      const value = (defines[name] ?? 0) !== 0;
      const condition = negate ? !value : value;
      frames.push({ parent: active, taken: condition, active: condition });
      active = active && condition;
    } else if (kind === 'else') {
      const frame = frames[frames.length - 1]!;
      const condition = !frame.taken;
      frame.taken = true;
      frame.active = condition;
      active = frame.parent && condition;
    } else {
      const frame = frames.pop()!;
      active = frame.parent;
    }
  }
  return out.join('\n');
}

describe('terrain shader water reflection', () => {
  it('guards the enhancement with #if WATER_REFLECTION', () => {
    expect(TERRAIN_COLOR_FRAGMENT).toContain('#if WATER_REFLECTION');
  });

  it('samples the reflected image with the Fresnel and wave-perturbed uv when on', () => {
    const on = preprocess(TERRAIN_COLOR_FRAGMENT, { WATER_REFLECTION: 1 });
    expect(on).toContain('sampler2D uWaterReflection');
    expect(on).toContain('uniform vec4 uWaterReflectionScale');
    expect(on).toContain('uniform vec4 uWaterReflectionParams');
    expect(on).toContain('uniform float uReflectionPass');
    expect(on).toContain('float waterFresnel(float cosTheta)');
    expect(on).toContain('0.02 + 0.98 * c2 * c2 * c');
    expect(on).toContain('texture(uWaterReflection');
    expect(on).toContain('gl_FragCoord.xy * uWaterReflectionScale');
    // The ripple is a world offset projected through the view-projection (not a
    // raw world-XY add to the screen uv), weighted by the reflection's coverage.
    expect(on).toContain('normal.xy * uWaterReflectionParams.z');
    expect(on).toContain('uViewProj * vec4(vWorld + vec3(normal.xy');
    expect(on).not.toContain('+ normal.xy * uWaterReflectionParams.z;');
    expect(on).toContain('weight = reflectance * reflected.a');
    expect(on).toContain('reflected.rgb * reflectance');
    // The sampler is inert unless the pass actually ran this frame.
    expect(on).toContain('uWaterReflectionParams.w > 0.5');
    // The clip plane and the water-surface exclusion are fragment discards.
    expect(on).toContain('if (vWorld.z < uWaterReflectionParams.x) discard;');
    expect(on).toContain(
      'if (water && vWorld.z <= uWaterReflectionParams.x + uWaterReflectionParams.y) discard;',
    );
    // The composite lands after the tone-mapping branch, not in the lit terms.
    expect(on.indexOf('reflected.rgb * reflectance')).toBeGreaterThan(
      on.indexOf('toneMap(v / 255.0)'),
    );
  });

  it('adds the sun glint after the Fresnel mix (M3)', () => {
    const on = preprocess(TERRAIN_COLOR_FRAGMENT, { WATER_REFLECTION: 1 });
    expect(on).toContain('vec3 glint = specular');
    expect(on.indexOf('clamp(glint, 0.0, 1.0) * weight')).toBeGreaterThan(
      on.indexOf('display * (1.0 - weight)'),
    );
  });

  it('masks shoreline cells by coverage instead of drawing them opaque (M14)', () => {
    const on = preprocess(TERRAIN_COLOR_FRAGMENT, { WATER_REFLECTION: 1 });
    expect(on).toContain('bool shoreCell = water || anyWater || isBeachSlot(cornerA)');
    expect(on).toContain('fragColor = vec4(display * reflectionCover, reflectionCover);');
    // Classic / flag-off has none of it.
    const off = preprocess(TERRAIN_COLOR_FRAGMENT, { WATER_REFLECTION: 0 });
    expect(off).not.toContain('reflectionCover');
    expect(off).not.toContain('shoreCell');
  });

  it('takes haze and RenderRange from the real camera in the reflection pass (M1)', () => {
    const on = preprocess(TERRAIN_COLOR_FRAGMENT, { WATER_REFLECTION: 1, AERIAL_PERSPECTIVE: 1 });
    expect(on).toContain('uReflectCamera.w > 0.5 ? uReflectCamera.xyz : uCameraPos.xyz');
    expect(on).toContain(
      'aerialSegmentPath(realCamera, crossing) + aerialSegmentPath(crossing, world)',
    );
    const classicHaze = preprocess(TERRAIN_COLOR_FRAGMENT, { WATER_REFLECTION: 1 });
    expect(classicHaze).toContain('hazeCameraZ = uReflectCamera.z');
    const off = preprocess(TERRAIN_COLOR_FRAGMENT, { WATER_REFLECTION: 0 });
    expect(off).not.toMatch(/uReflectCamera\./);
  });

  it('leaves no reflection sampler in the flag-off (Classic) source', () => {
    const off = preprocess(TERRAIN_COLOR_FRAGMENT, { WATER_REFLECTION: 0 });
    expect(off).not.toContain('uWaterReflection');
    expect(off).not.toContain('waterFresnel');
    expect(off).not.toContain('uReflectionPass');
    expect(off).not.toContain('gl_FragCoord');
    // The display path is unchanged: the clamp still writes fragColor.
    expect(off).toContain('vec3 display = clamp(v / 255.0, 0.0, 1.0);');
    expect(off).toContain('fragColor = vec4(display, 1.0);');
  });
});
