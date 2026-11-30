/**
 * Enhanced shadow maps.
 *
 * Three layers:
 *
 *  - the pure light-camera fit (`render/shadow.ts`): an orthonormal basis, a
 *    square that covers every corner of its input box, a depth range that
 *    contains them, texel-snapped stability and the degenerate-sun refusals;
 *  - the shader source (`shaders/shadow.ts` and the lit fragments): every lit
 *    fragment has an `#if SHADOW_MAPS` path that samples the comparison sampler
 *    in the direct term, and the flag-off preprocessed source has no shadow
 *    sampler at all;
 *  - the renderer gate: the pass allocates its depth texture only when the
 *    flag is on, the scene's Shadows setting is not 0 and a grid exists.
 */
import { describe, expect, it } from 'vitest';

import { createDefaultDocument, type SceneDocument } from '@/scene/document';
import type { DerivedMaps } from '@/scene/colorMaps';
import type { TerrainGrid } from '@/scene/terrain';
import {
  add,
  dot,
  length,
  normalize,
  subtract,
  transformPoint,
  type Mat4,
  type Vec3,
} from '@/render/camera';
import { resolveFeatures } from '@/render/features';
import { Renderer } from '@/render/renderer';
import {
  DEFAULT_SHADOW_RADIUS,
  MAX_SHADOW_RADIUS,
  SHADOW_MAP_FINAL,
  SHADOW_MAP_PREVIEW,
  clipShadowBounds,
  fitShadowCamera,
  lightBasis,
  shadowMapSize,
  terrainShadowBounds,
  type ShadowBounds,
} from '@/render/shadow';
import {
  HOUSE_SHADOW_VERTEX,
  SHADOW_DEPTH_FRAGMENT,
  SHADOW_SAMPLE_GLSL,
  TERRAIN_SHADOW_VERTEX,
  TREE_SHADOW_VERTEX,
} from '@/render/shaders/shadow';
import { HOUSE_FRAGMENT, HOUSE_VERTEX } from '@/render/shaders/houses';
import { TERRAIN_COLOR_FRAGMENT, TERRAIN_FRAGMENT } from '@/render/shaders/terrain';
import { TREE_FRAGMENT } from '@/render/shaders/trees';

const BOX: ShadowBounds = { min: [-40, -30, -5], max: [60, 20, 70] };
const SUN: Vec3 = normalize([0.4, 0.6, 0.7]);

function expectUnit(vector: Vec3): void {
  expect(length(vector)).toBeCloseTo(1, 6);
}

/** The eight corners of a box. */
function corners(bounds: ShadowBounds): Vec3[] {
  const out: Vec3[] = [];
  for (let index = 0; index < 8; index += 1) {
    out.push([
      index & 1 ? bounds.max[0] : bounds.min[0],
      index & 2 ? bounds.max[1] : bounds.min[1],
      index & 4 ? bounds.max[2] : bounds.min[2],
    ]);
  }
  return out;
}

/** Every corner's normalised device coordinates under `viewProj`. */
function ndc(viewProj: Mat4, point: Vec3): Vec3 {
  const [x, y, z, w] = transformPoint(viewProj, point);
  return [x / w, y / w, z / w];
}

describe('lightBasis', () => {
  it('is orthonormal and looks from the sun into the scene', () => {
    const basis = lightBasis(SUN)!;
    expect(basis).not.toBeNull();
    expectUnit(basis.forward);
    expectUnit(basis.right);
    expectUnit(basis.up);
    expect(dot(basis.right, basis.up)).toBeCloseTo(0, 6);
    expect(dot(basis.right, basis.forward)).toBeCloseTo(0, 6);
    expect(dot(basis.up, basis.forward)).toBeCloseTo(0, 6);
    // The camera looks *down* the sun ray: forward is the opposite of the
    // direction toward the sun.
    expect(dot(basis.forward, normalize(SUN))).toBeCloseTo(-1, 6);
  });

  it('handles a straight-down sun with a deterministic fallback basis', () => {
    const basis = lightBasis([0, 0, 1])!;
    expect(basis).not.toBeNull();
    expect(basis.forward[0]).toBeCloseTo(0, 6);
    expect(basis.forward[1]).toBeCloseTo(0, 6);
    expect(basis.forward[2]).toBeCloseTo(-1, 6);
    expectUnit(basis.right);
    expectUnit(basis.up);
    expect(dot(basis.right, basis.up)).toBeCloseTo(0, 6);
    // Run twice: the degenerate fallback must not be random.
    expect(Array.from(lightBasis([0, 0, 1])!.right)).toEqual(Array.from(basis.right));
  });

  it('refuses a zero direction and a sun at or below the horizon', () => {
    expect(lightBasis([0, 0, 0])).toBeNull();
    expect(lightBasis([0, 0, -0.2])).toBeNull();
    expect(lightBasis([1, 0, -1])).toBeNull();
    expect(lightBasis([Number.NaN, 0, 1])).toBeNull();
  });
});

describe('fitShadowCamera', () => {
  it('covers every corner of its box in light clip space', () => {
    const camera = fitShadowCamera({ sunDir: SUN, bounds: BOX, resolution: 1024 })!;
    expect(camera).not.toBeNull();
    for (const corner of corners(BOX)) {
      const [x, y, z] = ndc(camera.viewProj, corner);
      expect(x).toBeGreaterThanOrEqual(-1.0001);
      expect(x).toBeLessThanOrEqual(1.0001);
      expect(y).toBeGreaterThanOrEqual(-1.0001);
      expect(y).toBeLessThanOrEqual(1.0001);
      expect(z).toBeGreaterThanOrEqual(-1.0001);
      expect(z).toBeLessThanOrEqual(1.0001);
    }
  });

  it('returns an orthonormal basis whose forward axis is the light ray', () => {
    const camera = fitShadowCamera({ sunDir: SUN, bounds: BOX, resolution: 1024 })!;
    expectUnit(camera.right);
    expectUnit(camera.up);
    expectUnit(camera.forward);
    expect(dot(camera.right, camera.up)).toBeCloseTo(0, 6);
    expect(dot(camera.forward, normalize(SUN))).toBeCloseTo(-1, 6);
    // The centre lies inside the input box (it only shifts by a texel snap).
    for (let axis = 0; axis < 3; axis += 1) {
      expect(camera.centre[axis]).toBeGreaterThanOrEqual(BOX.min[axis]! - camera.texelSize);
      expect(camera.centre[axis]).toBeLessThanOrEqual(BOX.max[axis]! + camera.texelSize);
    }
  });

  it('fits a square map at the requested resolution and a positive depth range', () => {
    const camera = fitShadowCamera({ sunDir: SUN, bounds: BOX, resolution: 1024 })!;
    expect(camera.halfSize).toBeGreaterThan(0);
    expect(camera.near).toBeLessThan(camera.far);
    expect(camera.texelSize).toBeCloseTo((2 * camera.halfSize) / 1024, 9);
    // Every corner's view-space depth is inside [near, far].
    for (const corner of corners(BOX)) {
      const relative = subtract(corner, camera.centre);
      const z = dot(relative, camera.forward);
      expect(z).toBeGreaterThanOrEqual(camera.near - 1e-3);
      expect(z).toBeLessThanOrEqual(camera.far + 1e-3);
    }
  });

  it('snaps its centre to the texel grid, so a sub-texel shift is still', () => {
    const first = fitShadowCamera({ sunDir: SUN, bounds: BOX, resolution: 1024 })!;
    const step = first.texelSize * 0.1;
    const shifted: ShadowBounds = {
      min: add(BOX.min, [first.right[0] * step, first.right[1] * step, first.right[2] * step]),
      max: add(BOX.max, [first.right[0] * step, first.right[1] * step, first.right[2] * step]),
    };
    const second = fitShadowCamera({ sunDir: SUN, bounds: shifted, resolution: 1024 })!;
    for (let index = 0; index < 16; index += 1) {
      expect(second.viewProj[index]).toBeCloseTo(first.viewProj[index]!, 3);
    }
    // Deterministic: the same inputs fit the same matrix bit for bit.
    const again = fitShadowCamera({ sunDir: SUN, bounds: BOX, resolution: 1024 })!;
    expect(Array.from(again.viewProj)).toEqual(Array.from(first.viewProj));
  });

  it('returns null for a degenerate sun, an empty box or a bad resolution', () => {
    expect(fitShadowCamera({ sunDir: [0, 0, 0], bounds: BOX, resolution: 1024 })).toBeNull();
    expect(fitShadowCamera({ sunDir: [0, 0, -1], bounds: BOX, resolution: 1024 })).toBeNull();
    expect(
      fitShadowCamera({
        sunDir: SUN,
        bounds: { min: [0, 0, 0], max: [0, 0, 0] },
        resolution: 1024,
      }),
    ).toBeNull();
    expect(
      fitShadowCamera({
        sunDir: SUN,
        bounds: { min: [0, 0, Number.NaN], max: [1, 1, 1] },
        resolution: 1024,
      }),
    ).toBeNull();
  });
});

describe('terrainShadowBounds', () => {
  it('spans the grid in world metres and scales the elevation range', () => {
    const bounds = terrainShadowBounds({
      width: 8,
      height: 6,
      dx: 30,
      dy: 20,
      verticalScale: 2,
      minElevation: 5,
      maxElevation: 40,
      objectHeight: 10,
    })!;
    expect(bounds.min).toEqual([0, 0, 10]);
    expect(bounds.max).toEqual([240, 120, 90]);
  });

  it('returns null without a usable grid', () => {
    const base = {
      width: 8,
      height: 6,
      dx: 30,
      dy: 20,
      verticalScale: 1,
      minElevation: 0,
      maxElevation: 10,
    };
    expect(terrainShadowBounds({ ...base, width: 0 })).toBeNull();
    expect(terrainShadowBounds({ ...base, height: 0 })).toBeNull();
    expect(terrainShadowBounds({ ...base, dx: 0 })).toBeNull();
    expect(terrainShadowBounds({ ...base, dy: -1 })).toBeNull();
  });
});

describe('clipShadowBounds', () => {
  const landscape: ShadowBounds = { min: [0, 0, 0], max: [3000, 3000, 500] };

  it('keeps the whole landscape when it is inside the radius', () => {
    expect(clipShadowBounds(landscape, [1500, 1500], 5000)).toEqual(landscape);
  });

  it('takes a square around the camera, clipped to the landscape', () => {
    const region = clipShadowBounds(landscape, [1000, 1200], 800);
    expect(region.min).toEqual([200, 400, 0]);
    expect(region.max).toEqual([1800, 2000, 500]);
  });

  it('still returns a non-empty region for a camera outside the landscape', () => {
    const region = clipShadowBounds(landscape, [-5000, 9000], 400);
    expect(region.max[0] - region.min[0]).toBeGreaterThan(0);
    expect(region.max[1] - region.min[1]).toBeGreaterThan(0);
  });
});

describe('shadow map sizing', () => {
  it('uses a smaller map for the preview and a power-of-two map for finals', () => {
    expect(shadowMapSize('preview')).toBe(SHADOW_MAP_PREVIEW);
    expect(shadowMapSize('final')).toBe(SHADOW_MAP_FINAL);
    expect(shadowMapSize('preview')).toBeLessThan(shadowMapSize('final'));
    expect(Math.log2(SHADOW_MAP_PREVIEW) % 1).toBe(0);
    expect(Math.log2(SHADOW_MAP_FINAL) % 1).toBe(0);
    expect(MAX_SHADOW_RADIUS).toBeGreaterThan(DEFAULT_SHADOW_RADIUS);
  });
});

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

/** The lit fragment shaders the pass touches. */
const LIT_FRAGMENTS: Record<string, string> = {
  TERRAIN_FRAGMENT,
  TERRAIN_COLOR_FRAGMENT,
  TREE_FRAGMENT,
  HOUSE_FRAGMENT,
};

describe('shadow shader source', () => {
  it('guards every lit fragment with #if SHADOW_MAPS', () => {
    for (const [name, source] of Object.entries(LIT_FRAGMENTS)) {
      expect(source, `${name} has no #if SHADOW_MAPS`).toContain('#if SHADOW_MAPS');
    }
  });

  it('samples the comparison sampler in the direct term when the flag is on', () => {
    for (const [name, source] of Object.entries(LIT_FRAGMENTS)) {
      const on = preprocess(source, { SHADOW_MAPS: 1 });
      expect(on, `${name} declares no shadow sampler`).toContain('sampler2DShadow uShadowMap');
      expect(on, `${name} never calls the lookup`).toContain('shadowVisibility(vWorld, ');
      expect(on).toContain('texture(uShadowMap');
    }
  });

  it('has no shadow sampler or lookup in the flag-off (Classic) source', () => {
    for (const [name, source] of Object.entries(LIT_FRAGMENTS)) {
      const off = preprocess(source, { SHADOW_MAPS: 0 });
      expect(off, `${name} still declares a shadow sampler`).not.toContain('sampler2DShadow');
      expect(off).not.toContain('uShadowMap');
      expect(off).not.toContain('uShadowTexel');
      // The direct terms still exist (they are simply unattenuated).
      expect(off).toMatch(/(vec3 diffuse|float light)/);
    }
  });

  it('attenuates the diffuse term but not the ambient floor', () => {
    const terrain = preprocess(TERRAIN_COLOR_FRAGMENT, { SHADOW_MAPS: 1 });
    const ambient = terrain.split('\n').find((line) => line.includes('vec3 ambient ='));
    expect(ambient).toBeDefined();
    expect(ambient).not.toContain('shadowVisibility');
    const diffuse = terrain.split('\n').find((line) => line.includes('vec3 diffuse ='));
    expect(terrain).toContain('float shadow = shadowVisibility(vWorld, shadeNormal);');
    expect(diffuse).toContain('* shadow');
    const tree = preprocess(TREE_FRAGMENT, { SHADOW_MAPS: 1 });
    expect(tree.split('\n').find((line) => line.includes('vec3 diffuse ='))).toContain(
      'shadowVisibility',
    );
    const house = preprocess(HOUSE_FRAGMENT, { SHADOW_MAPS: 1 });
    expect(house).toContain('float shadow = shadowVisibility(vWorld, vSpecNormal);');
    expect(house.split('\n').find((line) => line.includes('vec3 diffuse ='))).toContain('* shadow');
    expect(house.split('\n').find((line) => line.includes('vec3 specular ='))).toContain(
      '* shadow',
    );
  });

  it('compiles the lookup to a constant 1.0 when the flag is off', () => {
    const off = preprocess(SHADOW_SAMPLE_GLSL, { SHADOW_MAPS: 0 });
    expect(off).toContain('float shadowVisibility(vec3 world, vec3 normal)');
    expect(off).toContain('return 1.0;');
    expect(off).not.toContain('texture(');
  });

  it('scales the depth bias by the surface slope', () => {
    // A fixed 1.5-texel bias leaves diagonal acne on flat ground at the common
    // 45° sun: the 3x3 corner taps are sqrt2 texels away and the depth gradient
    // per texel is tan(theta). The lookup must take the geometric normal and
    // scale the base bias by (1 + tan(theta)).
    const on = preprocess(SHADOW_SAMPLE_GLSL, { SHADOW_MAPS: 1 });
    expect(on).toContain('float shadowBias(vec3 normal)');
    expect(on).toContain('uSunDir.xyz');
    expect(on).toContain('uShadowBias * (1.0 + slope)');
    expect(on).toContain('float depth = light.z * 0.5 + 0.5 - shadowBias(normal);');
    // Every lookup passes a normal, so no lit fragment falls back to the
    // unscaled constant.
    for (const [name, source] of Object.entries(LIT_FRAGMENTS)) {
      const lit = preprocess(source, { SHADOW_MAPS: 1 });
      expect(lit, `${name} still uses the flat bias`).not.toContain('shadowVisibility(vWorld)');
    }
  });
});

describe('shadow depth programs', () => {
  it('write the light view-projection and no colour output', () => {
    for (const vertex of [TERRAIN_SHADOW_VERTEX, TREE_SHADOW_VERTEX, HOUSE_SHADOW_VERTEX]) {
      expect(vertex).toContain('uniform mat4 uLightViewProj;');
      expect(vertex).toContain('gl_Position = uLightViewProj * vec4(world, 1.0);');
    }
    expect(SHADOW_DEPTH_FRAGMENT).not.toContain('out vec4');
    expect(SHADOW_DEPTH_FRAGMENT).toContain('void main() {}');
    // The lit vertex shaders are untouched variants of the same geometry.
    expect(HOUSE_VERTEX).toContain('aBase + local');
  });
});

// --- the renderer gate ------------------------------------------------------

type Call = [string, unknown[]];

/**
 * A healthy recording WebGL2 context. It only needs to answer the calls the
 * renderer makes during one small final render; the interesting calls are the
 * depth-texture allocations the gate decides.
 */
function fakeGl() {
  const calls: Call[] = [];
  const constants = new Map<string, number>();
  const state = { nextId: 1 };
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
  return { gl, calls };
}

function fakeCanvas(gl: WebGL2RenderingContext): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  (canvas as unknown as { getContext: () => unknown }).getContext = () => gl;
  return canvas;
}

function grid(width: number, height: number): TerrainGrid {
  const data = new Int16Array((width + 2) * (height + 2));
  for (let row = 0; row <= height; row += 1) {
    for (let col = 0; col <= width; col += 1) data[row * (width + 2) + col] = col + row;
  }
  return { width, height, data };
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

function sceneWith(shadows: number): SceneDocument {
  const document = createDefaultDocument();
  return {
    ...document,
    settings: {
      ...document.settings,
      camera_position: [1200, -600, 300],
      target_position: [1200, 1200, 0],
      bank: 0,
      focal_length: 2,
      image_size: [640, 480],
      grid_spacing: [30, 30],
      render_range: 0,
      bbox: [0, 0, 0, 0, 0],
      shadows,
      sky: 0,
      horizon: 0,
      clouds: 0,
      stars_moon: [0, 0],
      fractal_texture_size: 15,
      fractal_texture_depth: 6,
    },
  } as unknown as SceneDocument;
}

/** The depth-texture allocations in a call window. */
function depthAllocations(gl: WebGL2RenderingContext, calls: readonly Call[]): Call[] {
  return calls.filter(([name, args]) => name === 'texImage2D' && args[2] === gl.DEPTH_COMPONENT24);
}

describe('shadow pass gate', () => {
  it('allocates the depth map when the flag is on and Shadows is not 0', () => {
    const fake = fakeGl();
    const renderer = Renderer.create(fakeCanvas(fake.gl))!;
    const terrain = grid(80, 80);
    renderer.setScene(sceneWith(1), terrain, maps(terrain));
    void fake.gl.FRAMEBUFFER_COMPLETE;
    const start = fake.calls.length;
    renderer.renderImage(320, 240, 'enhanced', {
      features: resolveFeatures(true, { shadowMaps: true }),
    });
    const allocations = depthAllocations(fake.gl, fake.calls.slice(start));
    expect(allocations).toHaveLength(1);
    // The map is square at the final-render size.
    expect(allocations[0]![1][3]).toBe(SHADOW_MAP_FINAL);
    expect(allocations[0]![1][4]).toBe(SHADOW_MAP_FINAL);
    renderer.dispose();
  });

  it('skips the pass when Shadows is 0', () => {
    const fake = fakeGl();
    const renderer = Renderer.create(fakeCanvas(fake.gl))!;
    const terrain = grid(80, 80);
    renderer.setScene(sceneWith(0), terrain, maps(terrain));
    void fake.gl.FRAMEBUFFER_COMPLETE;
    const start = fake.calls.length;
    renderer.renderImage(320, 240, 'enhanced', {
      features: resolveFeatures(true, { shadowMaps: true }),
    });
    expect(depthAllocations(fake.gl, fake.calls.slice(start))).toHaveLength(0);
    renderer.dispose();
  });

  it('skips the pass in Classic and with the flag off', () => {
    for (const mode of ['classic', 'enhanced'] as const) {
      // Batch 1 turns shadowMaps on by default, so force it off for the
      // Enhanced "flag off" arm.
      const features =
        mode === 'enhanced' ? resolveFeatures(true, { shadowMaps: false }) : resolveFeatures(false);
      const fake = fakeGl();
      const renderer = Renderer.create(fakeCanvas(fake.gl))!;
      const terrain = grid(80, 80);
      renderer.setScene(sceneWith(1), terrain, maps(terrain));
      void fake.gl.FRAMEBUFFER_COMPLETE;
      const start = fake.calls.length;
      renderer.renderImage(320, 240, mode, { features });
      expect(depthAllocations(fake.gl, fake.calls.slice(start))).toHaveLength(0);
      renderer.dispose();
    }
  });
});

// --- the renderer gate ------------------------------------------------------
