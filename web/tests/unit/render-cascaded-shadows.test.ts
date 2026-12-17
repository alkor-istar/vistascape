/**
 * Enhanced cascaded shadows (`cascadedShadows`, plan section 5c).
 *
 *  - the split scheme (practical splits, λ = 0.7), the per-tier layout (low
 *    tier: 2 cascades, via `tierValue`) and the slice spheres;
 *  - the fit: every cascade contains its slice, shares the light basis, and is
 *    texel-snapped (a sub-texel camera move keeps the matrix or shifts it by
 *    whole texels, never by a fraction);
 *  - cascade selection and blending, the PCSS penumbra formula and the CPU
 *    mirror of the horizon-map far-field shadow;
 *  - the shader source: one `sampler2DArray` on the single map's uniform (no
 *    new sampler), the smooth caster surface, the far-field composition;
 *  - the renderer gate: a depth *array* with one layer per cascade.
 */
import { describe, expect, it } from 'vitest';

import { createDefaultDocument, type SceneDocument } from '@/scene/document';
import type { DerivedMaps } from '@/scene/colorMaps';
import type { TerrainGrid } from '@/scene/terrain';
import { cameraFrame, normalize, transformPoint, type Vec3 } from '@/render/camera';
import { resolveFeatures } from '@/render/features';
import { QUALITY_TIERS, tierValue } from '@/render/gpu/device';
import { Renderer } from '@/render/renderer';
import {
  CASCADE_BLEND_BAND,
  CASCADE_LAYOUTS,
  CASCADE_SPLIT_LAMBDA,
  MAX_CASCADES,
  SUN_ANGULAR_RADIUS_RAD,
  cascadeEdge,
  cascadeLayout,
  cascadeSplits,
  fitShadowCascades,
  frustumSliceSphere,
  horizonSunVisibility,
  penumbraWidth,
  selectCascade,
  type ShadowBounds,
} from '@/render/shadow';
import {
  HORIZON_SHADOW_GLSL,
  SHADOW_SAMPLE_GLSL,
  TERRAIN_SHADOW_VERTEX,
} from '@/render/shaders/shadow';
import { TERRAIN_COLOR_FRAGMENT, TERRAIN_VERTEX } from '@/render/shaders/terrain';
import { HORIZON_CONSUMERS, TERRAIN_AUX_CONSUMERS } from '@/scene/terrainAnalysis';

const SUN: Vec3 = normalize([0.4, 0.6, 0.7]);
/** A large landscape, so the slices are not clipped by its edges. */
const TERRAIN: ShadowBounds = { min: [-20000, -20000, -50], max: [20000, 20000, 900] };

function frame(camera: Vec3, target: Vec3) {
  return cameraFrame(camera, target, 0);
}

/** A minimal `#if A`, `#if !A`, `#if A && B` / `#else` / `#endif` preprocessor. */
function preprocess(source: string, defines: Record<string, number>): string {
  const frames: { parent: boolean; taken: boolean }[] = [];
  let active = true;
  const out: string[] = [];
  const test = (expression: string) =>
    expression.split('&&').every((part) => {
      const name = part.trim();
      return name.startsWith('!')
        ? (defines[name.slice(1).trim()] ?? 0) === 0
        : (defines[name] ?? 0) !== 0;
    });
  for (const line of source.split('\n')) {
    const match = /^\s*#\s*(if|else|endif)\b\s*(.*)$/.exec(line);
    if (!match) {
      if (active) out.push(line);
      continue;
    }
    if (match[1] === 'if') {
      const condition = test(match[2] ?? '');
      frames.push({ parent: active, taken: condition });
      active = active && condition;
    } else if (match[1] === 'else') {
      const top = frames[frames.length - 1]!;
      active = top.parent && !top.taken;
      top.taken = true;
    } else {
      active = frames.pop()!.parent;
    }
  }
  return out.join('\n');
}

describe('cascade splits', () => {
  it('runs from near to far, strictly increasing, for every count', () => {
    for (const count of [1, 2, 3, 4]) {
      const splits = cascadeSplits(2, 3000, count);
      expect(splits).toHaveLength(count + 1);
      expect(splits[0]).toBe(2);
      expect(splits[count]).toBe(3000);
      for (let i = 1; i < splits.length; i += 1) {
        expect(splits[i]!).toBeGreaterThan(splits[i - 1]!);
      }
    }
  });

  it('blends the log and uniform schemes with λ', () => {
    const log = cascadeSplits(1, 10000, 4, 1);
    expect(log[1]).toBeCloseTo(10, 9);
    expect(log[2]).toBeCloseTo(100, 9);
    expect(log[3]).toBeCloseTo(1000, 8);
    const uniform = cascadeSplits(1, 10001, 4, 0);
    expect(uniform[1]).toBeCloseTo(2501, 9);
    expect(uniform[2]).toBeCloseTo(5001, 9);
    const practical = cascadeSplits(1, 10000, 4);
    expect(CASCADE_SPLIT_LAMBDA).toBe(0.7);
    // λ·log + (1 − λ)·uniform at every split.
    const uni = cascadeSplits(1, 10000, 4, 0);
    for (let i = 1; i < 4; i += 1) {
      expect(practical[i]).toBeCloseTo(0.7 * log[i]! + 0.3 * uni[i]!, 8);
    }
    // The practical first split is much closer than the uniform one.
    expect(practical[1]!).toBeLessThan(uni[1]! / 2);
  });

  it('degrades gracefully for a degenerate range', () => {
    const splits = cascadeSplits(5, 5, 2);
    expect(splits[2]!).toBeGreaterThan(splits[0]!);
    expect(splits.every(Number.isFinite)).toBe(true);
  });
});

describe('cascade layout per quality tier', () => {
  it('uses 2 cascades on the low tier, 3 on mid and 4 on high', () => {
    expect(cascadeLayout('low', 'preview')).toEqual({ count: 2, size: 1024 });
    expect(cascadeLayout('mid', 'preview')).toEqual({ count: 3, size: 2048 });
    expect(cascadeLayout('high', 'preview')).toEqual({ count: 4, size: 2048 });
    expect(cascadeLayout('high', 'final')).toEqual({ count: 4, size: 4096 });
    expect(cascadeLayout('low', 'final').count).toBe(2);
    for (const tier of QUALITY_TIERS) {
      expect(cascadeLayout(tier, 'final')).toEqual(tierValue(tier, CASCADE_LAYOUTS.final));
      expect(cascadeLayout(tier, 'preview').count).toBeLessThanOrEqual(MAX_CASCADES);
    }
  });

  it('caps the edge at the device texture size', () => {
    expect(cascadeLayout('high', 'final', 2048)).toEqual({ count: 4, size: 2048 });
    expect(cascadeLayout('mid', 'final', 0).size).toBe(4096);
  });
});

describe('frustum slice spheres', () => {
  it('contain every corner of their slice', () => {
    const camera: Vec3 = [100, 200, 300];
    const view = frame(camera, [900, 800, 0]);
    for (const factor of [0.8, 2, 6]) {
      for (const [near, far] of [
        [2, 50],
        [50, 400],
        [400, 3000],
      ] as const) {
        const sphere = frustumSliceSphere(camera, view.forward, factor, near, far);
        for (const d of [near, far]) {
          for (const sx of [-1, 1]) {
            for (const sy of [-1, 1]) {
              const h = d / factor;
              const p = [0, 1, 2].map(
                (k) =>
                  camera[k]! +
                  view.forward[k]! * d +
                  view.right[k]! * sx * h +
                  view.up[k]! * sy * h,
              );
              const r = Math.hypot(
                p[0]! - sphere.centre[0],
                p[1]! - sphere.centre[1],
                p[2]! - sphere.centre[2],
              );
              expect(r).toBeLessThanOrEqual(sphere.radius * (1 + 1e-9));
            }
          }
        }
      }
    }
  });

  it('keeps its radius while the camera turns', () => {
    const camera: Vec3 = [0, 0, 100];
    const a = frustumSliceSphere(camera, frame(camera, [500, 0, 0]).forward, 2, 30, 300);
    const b = frustumSliceSphere(camera, frame(camera, [-200, 400, -50]).forward, 2, 30, 300);
    expect(b.radius).toBe(a.radius);
  });
});

describe('fitShadowCascades', () => {
  const camera: Vec3 = [1000, -500, 400];
  const view = frame(camera, [1500, 1500, 0]);
  const fit = (cam: Vec3 = camera) =>
    fitShadowCascades({
      sunDir: SUN,
      camera: cam,
      forward: view.forward,
      factor: 2,
      terrainBounds: TERRAIN,
      count: 4,
      resolution: 2048,
      distance: 3000,
    })!;

  it('fits one cascade per split, sharing the light basis, finer near the camera', () => {
    const cascades = fit();
    expect(cascades).toHaveLength(4);
    for (const cascade of cascades) {
      expect(cascade.forward).toEqual(cascades[0]!.forward);
      expect(cascade.right).toEqual(cascades[0]!.right);
    }
    for (let i = 1; i < cascades.length; i += 1) {
      expect(cascades[i]!.texelSize).toBeGreaterThan(cascades[i - 1]!.texelSize);
      expect(cascades[i]!.split[0]).toBe(cascades[i - 1]!.split[1]);
    }
    expect(cascades[3]!.split[1]).toBe(3000);
  });

  it('contains its whole slice (inside the terrain box) in every cascade frustum', () => {
    const cascades = fit();
    for (const cascade of cascades) {
      const [near, far] = cascade.split;
      for (let s = 0; s <= 8; s += 1) {
        const d = near + ((far - near) * s) / 8;
        for (let u = -4; u <= 4; u += 1) {
          for (let v = -4; v <= 4; v += 1) {
            const h = d / 2;
            const p: Vec3 = [
              camera[0] +
                view.forward[0] * d +
                view.right[0] * (u / 4) * h +
                view.up[0] * (v / 4) * h,
              camera[1] +
                view.forward[1] * d +
                view.right[1] * (u / 4) * h +
                view.up[1] * (v / 4) * h,
              camera[2] +
                view.forward[2] * d +
                view.right[2] * (u / 4) * h +
                view.up[2] * (v / 4) * h,
            ];
            if (p[2] < TERRAIN.min[2] || p[2] > TERRAIN.max[2]) continue;
            const clip = transformPoint(cascade.viewProj, p);
            expect(Math.abs(clip[0])).toBeLessThanOrEqual(1);
            expect(Math.abs(clip[1])).toBeLessThanOrEqual(1);
            expect(Math.abs(clip[2])).toBeLessThanOrEqual(1);
          }
        }
      }
    }
  });

  it('is texel-snapped: a sub-texel camera move shifts no cascade by a fraction of a texel', () => {
    const base = fit();
    for (const step of [0.01, 0.07, 0.23, 0.31]) {
      const moved = fit([camera[0] + step, camera[1] + step * 0.5, camera[2]]);
      moved.forEach((cascade, i) => {
        const reference = base[i]!;
        // The square (and so the texel) is unchanged.
        expect(cascade.halfSize).toBe(reference.halfSize);
        expect(cascade.texelSize).toBe(reference.texelSize);
        // The centre moved by whole texels in light space (most often none).
        const delta = [0, 1, 2].map((k) => cascade.centre[k]! - reference.centre[k]!);
        const dx =
          delta[0]! * cascade.right[0] +
          delta[1]! * cascade.right[1] +
          delta[2]! * cascade.right[2];
        const dy =
          delta[0]! * cascade.up[0] + delta[1]! * cascade.up[1] + delta[2]! * cascade.up[2];
        for (const t of [dx / cascade.texelSize, dy / cascade.texelSize]) {
          expect(Math.abs(t - Math.round(t))).toBeLessThan(1e-6);
        }
      });
    }
    // The first cascade's texel is small (≈ 1 m or finer here), so a 1 cm
    // move leaves its matrix bit-identical.
    const tiny = fit([camera[0] + 0.01, camera[1], camera[2]]);
    expect(Array.from(tiny[0]!.viewProj)).toEqual(Array.from(base[0]!.viewProj));
  });

  it('refuses a sun at or below the horizon', () => {
    expect(
      fitShadowCascades({
        sunDir: [1, 0, -0.1],
        camera,
        forward: view.forward,
        factor: 2,
        terrainBounds: TERRAIN,
        count: 2,
        resolution: 1024,
        distance: 3000,
      }),
    ).toBeNull();
  });
});

describe('cascade selection and blend', () => {
  const camera: Vec3 = [0, 0, 200];
  const view = frame(camera, [2000, 0, 0]);
  const cascades = fitShadowCascades({
    sunDir: SUN,
    camera,
    forward: view.forward,
    factor: 2,
    terrainBounds: TERRAIN,
    count: 3,
    resolution: 2048,
    distance: 3000,
  })!;

  it('picks the nearest cascade that holds the point', () => {
    expect(selectCascade(cascades, [20, 0, 0])).toEqual({ index: 0, blend: 0 });
    // Walking away from the camera along the view never goes back to a finer
    // cascade, every cascade is reached, and the chosen one holds the point.
    let index = 0;
    const seen = new Set<number>();
    for (let x = 0; x <= 2900; x += 10) {
      const p: Vec3 = [x, 0, 0];
      const hit = selectCascade(cascades, p)!;
      expect(hit.index).toBeGreaterThanOrEqual(index);
      expect(cascadeEdge(cascades[hit.index]!.viewProj, p)).toBeGreaterThan(0);
      for (let j = 0; j < hit.index; j += 1) {
        expect(cascadeEdge(cascades[j]!.viewProj, p)).toBeLessThanOrEqual(0);
      }
      index = hit.index;
      seen.add(index);
    }
    expect([...seen].sort()).toEqual([0, 1, 2]);
    expect(selectCascade(cascades, [1e6, 1e6, 0])).toBeNull();
  });

  it('blends toward the next cascade across the edge band only', () => {
    // March along +x through cascade 0's edge: the blend weight is 0 well
    // inside, rises monotonically inside the band and the next cascade takes
    // over past the edge.
    let previous = -1;
    let sawBlend = false;
    let index = 0;
    for (let x = 0; x < 3000 && index === 0; x += 0.5) {
      const p: Vec3 = [x, 0, 0];
      const hit = selectCascade(cascades, p)!;
      index = hit.index;
      if (index !== 0) break;
      const edge = cascadeEdge(cascades[0]!.viewProj, p);
      if (edge >= CASCADE_BLEND_BAND) expect(hit.blend).toBe(0);
      else {
        sawBlend = true;
        expect(hit.blend).toBeCloseTo(1 - edge / CASCADE_BLEND_BAND, 12);
      }
      if (previous >= 0 && x > 1) expect(hit.blend).toBeGreaterThanOrEqual(previous - 1e-12);
      previous = hit.blend;
    }
    expect(sawBlend).toBe(true);
    expect(index).toBe(1);
  });

  it('does not blend out of the last cascade (it fades instead)', () => {
    const last = cascades[cascades.length - 1]!;
    // A point just inside the last square's edge, outside the others.
    const clipToWorld = (u: number): Vec3 => {
      const half = last.halfSize;
      const offset = u * half;
      return [
        last.centre[0] + last.right[0] * offset,
        last.centre[1] + last.right[1] * offset,
        last.centre[2] + last.right[2] * offset,
      ];
    };
    const hit = selectCascade(cascades, clipToWorld(0.99));
    expect(hit?.index).toBe(cascades.length - 1);
    expect(hit?.blend).toBe(0);
  });
});

describe('PCSS penumbra and far-field horizon shadow', () => {
  it('sizes the penumbra as gap · tan(sun radius · softness)', () => {
    expect(SUN_ANGULAR_RADIUS_RAD).toBeCloseTo((0.27 * Math.PI) / 180, 15);
    expect(penumbraWidth(100, 1)).toBeCloseTo(100 * Math.tan(SUN_ANGULAR_RADIUS_RAD), 12);
    expect(penumbraWidth(100, 1)).toBeCloseTo(0.4712, 3);
    expect(penumbraWidth(200, 1)).toBeCloseTo(2 * penumbraWidth(100, 1), 12);
    expect(penumbraWidth(100, 3)).toBeCloseTo(100 * Math.tan(3 * SUN_ANGULAR_RADIUS_RAD), 12);
    expect(penumbraWidth(100, 0)).toBe(0);
    expect(penumbraWidth(-5, 1)).toBe(0);
  });

  it('shadows a sun below the baked horizon towards its azimuth', () => {
    const sines = [0.5, 0, 0, 0, 0, 0, 0, 0];
    const w = 0.01;
    const east = (elevation: number): Vec3 => [Math.cos(elevation), 0, Math.sin(elevation)];
    expect(horizonSunVisibility(sines, east(Math.asin(0.3)), w)).toBe(0);
    expect(horizonSunVisibility(sines, east(Math.asin(0.7)), w)).toBe(1);
    expect(horizonSunVisibility(sines, east(Math.asin(0.5)), w)).toBeCloseTo(0.5, 9);
    // The same low sun towards the open west is lit.
    expect(horizonSunVisibility(sines, [-Math.cos(0.3), 0, Math.sin(0.3)], w)).toBe(1);
    // Half-way between E (0.5) and NE (0): a horizon sine of 0.25.
    const ene: Vec3 = [Math.cos(Math.PI / 8), Math.sin(Math.PI / 8), 0];
    const scaled = (sz: number): Vec3 => {
      const c = Math.sqrt(1 - sz * sz);
      return [ene[0] * c, ene[1] * c, sz];
    };
    expect(horizonSunVisibility(sines, scaled(0.25), w)).toBeCloseTo(0.5, 6);
    // No bake bound (width 0) or a zenith sun: lit.
    expect(horizonSunVisibility(sines, east(0.1), 0)).toBe(1);
    expect(horizonSunVisibility([1, 1, 1, 1, 1, 1, 1, 1], [0, 0, 1], w)).toBe(1);
  });

  it('wraps the azimuth between south-east and east', () => {
    const sines = [0, 0, 0, 0, 0, 0, 0, 0.8];
    const az = -Math.PI / 8; // between SE (k = 7) and E (k = 0)
    const sun: Vec3 = [Math.cos(az) * 0.95, Math.sin(az) * 0.95, Math.sqrt(1 - 0.95 * 0.95)];
    // Interpolated horizon 0.4 > sin(e) ≈ 0.31: shadowed.
    expect(horizonSunVisibility(sines, sun, 0.01)).toBe(0);
  });

  it('registers the cascades as a horizon-bake consumer', () => {
    expect(HORIZON_CONSUMERS).toContain('cascadedShadows');
    expect(TERRAIN_AUX_CONSUMERS).toContain('cascadedShadows');
  });
});

describe('cascaded shadow shader source', () => {
  it('swaps the single map for a raw-depth array on the same uniform', () => {
    const on = preprocess(SHADOW_SAMPLE_GLSL, { SHADOW_MAPS: 1, CASCADED_SHADOWS: 1 });
    expect(on).toContain('uniform sampler2DArray uShadowMap;');
    expect(on).not.toContain('sampler2DShadow');
    expect(on).toContain('uniform mat4 uCascadeViewProj[4];');
    expect(on).toContain('float shadowVisibility(vec3 world, vec3 normal)');
    expect(on).toContain('float shadowCoverage(vec3 world)');
    // The blocker search and the filter both read raw depths.
    expect(on).toContain('blockerDepth += z;');
    expect(on).toContain('lit += step(depth + dot(slope, o), z);');
    // The single map is untouched with the flag off.
    const single = preprocess(SHADOW_SAMPLE_GLSL, { SHADOW_MAPS: 1, CASCADED_SHADOWS: 0 });
    expect(single).toContain('uniform sampler2DShadow uShadowMap;');
    expect(single).not.toContain('uCascade');
    const off = preprocess(SHADOW_SAMPLE_GLSL, { SHADOW_MAPS: 0, CASCADED_SHADOWS: 1 });
    expect(off).not.toContain('uShadowMap');
  });

  it('composes the far-field horizon shadow beyond the last cascade', () => {
    const defines = { SHADOW_MAPS: 1, CASCADED_SHADOWS: 1, TERRAIN_AUX: 1 };
    const terrain = preprocess(TERRAIN_COLOR_FRAGMENT, defines);
    expect(terrain).toContain('uniform vec4 uHorizonSun;');
    expect(terrain).toContain(
      'shadow = max(shadow - (1.0 - cascadeCover) * (1.0 - horizonSunVisibility(g)), 0.0);',
    );
    expect(terrain).toContain('if (uHorizonSun.w > 0.0) shadowCover = 1.0;');
    // The cloud shadow then dims the same direct term multiplicatively.
    const clouds = preprocess(TERRAIN_COLOR_FRAGMENT, { ...defines, VOLUMETRIC_CLOUDS: 1 });
    const far = clouds.indexOf('horizonSunVisibility(g)), 0.0);');
    const cloud = clouds.indexOf('shadow *= cloudSun;');
    expect(far).toBeGreaterThan(0);
    expect(cloud).toBeGreaterThan(far);
    for (const missing of [
      { ...defines, CASCADED_SHADOWS: 0 },
      { ...defines, TERRAIN_AUX: 0 },
      { ...defines, SHADOW_MAPS: 0 },
    ]) {
      const source = preprocess(TERRAIN_COLOR_FRAGMENT, missing);
      expect(source).not.toContain('horizonSunVisibility');
      expect(source).not.toContain('cascadeCover');
    }
    expect(preprocess(HORIZON_SHADOW_GLSL, defines)).toContain('2 + (k0 >> 2), k0 & 3');
  });

  it('casts and receives on the smooth surface under SMOOTH_TERRAIN', () => {
    const caster = preprocess(TERRAIN_SHADOW_VERTEX, { SMOOTH_TERRAIN: 1 });
    expect(caster).toContain(
      'float h = uSurface.w > 0.5 ? heightSample(g) * uHeightScale : surfaceSample(g).x;',
    );
    const vertex = preprocess(TERRAIN_VERTEX, { SMOOTH_TERRAIN: 1, SHADOW_MAPS: 1 });
    expect(vertex).toContain('out float vShadowZ;');
    expect(vertex).toContain('vShadowZ = zs - mix(');
    const fragment = preprocess(TERRAIN_COLOR_FRAGMENT, { SMOOTH_TERRAIN: 1, SHADOW_MAPS: 1 });
    expect(fragment).toContain('vec3 shadowPos = vec3(vWorld.xy, vShadowZ);');
    // Without the smooth surface the bilinear receiver and caster stay.
    const flat = preprocess(TERRAIN_COLOR_FRAGMENT, { SMOOTH_TERRAIN: 0, SHADOW_MAPS: 1 });
    expect(flat).not.toContain('vShadowZ');
    expect(preprocess(TERRAIN_VERTEX, { SMOOTH_TERRAIN: 0, SHADOW_MAPS: 1 })).not.toContain(
      'vShadowZ',
    );
  });
});

// --- the renderer gate ------------------------------------------------------

type Call = [string, unknown[]];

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

function scene(shadows = 1): SceneDocument {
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

function arrayAllocations(gl: WebGL2RenderingContext, calls: readonly Call[]): Call[] {
  return calls.filter(([name, args]) => name === 'texImage3D' && args[2] === gl.DEPTH_COMPONENT24);
}

describe('cascaded shadow pass gate', () => {
  it('draws one depth-array layer per cascade of the tier layout', () => {
    const fake = fakeGl();
    const renderer = Renderer.create(fakeCanvas(fake.gl))!;
    const tier = (renderer as unknown as { device: { qualityTier: 'low' | 'mid' | 'high' } }).device
      .qualityTier;
    const layout = cascadeLayout(tier, 'final', 4096);
    const terrain = grid(80, 80);
    renderer.setScene(scene(), terrain, maps(terrain));
    void fake.gl.FRAMEBUFFER_COMPLETE;
    const features = resolveFeatures(true);
    expect(features.cascadedShadows).toBe(true);
    let start = fake.calls.length;
    renderer.renderImage(320, 240, 'enhanced', { features });
    let window = fake.calls.slice(start);
    const allocations = arrayAllocations(fake.gl, window);
    expect(allocations).toHaveLength(1);
    expect(allocations[0]![1][3]).toBe(layout.size);
    expect(allocations[0]![1][5]).toBe(layout.count);
    // No single 2D map in the cascaded frame.
    expect(
      window.filter(
        ([name, args]) => name === 'texImage2D' && args[2] === fake.gl.DEPTH_COMPONENT24,
      ),
    ).toHaveLength(0);
    const layers = window
      .filter(([name]) => name === 'framebufferTextureLayer')
      .map(([, args]) => args[4]);
    for (let i = 0; i < layout.count; i += 1) expect(layers).toContain(i);
    expect(window.filter(([name]) => name === 'clearDepth')).toHaveLength(layout.count);
    // The cascade uniforms reach the lit programs.
    expect(
      window.some(
        ([name, args]) =>
          name === 'uniform4f' && (args[0] as { name?: string } | null)?.name === 'uCascadeParams',
      ),
    ).toBe(true);

    // An unchanged frame reuses the cached array.
    start = fake.calls.length;
    renderer.renderImage(320, 240, 'enhanced', { features });
    window = fake.calls.slice(start);
    expect(window.filter(([name]) => name === 'clearDepth')).toHaveLength(0);
    expect(arrayAllocations(fake.gl, window)).toHaveLength(0);
    renderer.dispose();
  });

  it('allocates no array in Classic, with the flag off, or with Shadows 0', () => {
    const cases: [SceneDocument, 'classic' | 'enhanced', ReturnType<typeof resolveFeatures>][] = [
      [scene(), 'classic', resolveFeatures(false)],
      [scene(), 'enhanced', resolveFeatures(true, { cascadedShadows: false })],
      [scene(0), 'enhanced', resolveFeatures(true)],
    ];
    for (const [document, mode, features] of cases) {
      const fake = fakeGl();
      const renderer = Renderer.create(fakeCanvas(fake.gl))!;
      const terrain = grid(80, 80);
      renderer.setScene(document, terrain, maps(terrain));
      void fake.gl.FRAMEBUFFER_COMPLETE;
      const start = fake.calls.length;
      renderer.renderImage(320, 240, mode, { features });
      expect(arrayAllocations(fake.gl, fake.calls.slice(start))).toHaveLength(0);
      renderer.dispose();
    }
  });
});
