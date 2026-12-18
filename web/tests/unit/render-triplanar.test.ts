/**
 * Enhanced triplanar / slope-aware ground texturing (M11).
 *
 * Two halves, matching the feature's two sides:
 *
 *  - the GL state: `TextureArraySet.setFiltering` must switch every size-class
 *    array between the Classic nearest fetch and the Enhanced trilinear +
 *    anisotropic sample, with a clean fallback when
 *    `EXT_texture_filter_anisotropic` is unavailable;
 *  - the shader source: the `#if TRIPLANAR` branch samples three projections
 *    with `textureGrad`, while the Classic `textureLod` path and the
 *    untextured fallback stay byte-for-byte as they were.
 */
import { describe, expect, it } from 'vitest';

import type { TextureRef } from '@/scene/document';
import { createDefaultDocument } from '@/scene/document';
import type { TextureAssets } from '@/scene/textureAssets';
import type { TerrainGrid } from '@/scene/terrain';
import { resolveFeatures } from '@/render/features';
import { anisotropyLimit } from '@/render/gpu/tier';
import { Renderer } from '@/render/renderer';
import {
  ANISOTROPY_CAP,
  TEXTURE_CLASS_LIMIT,
  TextureArraySet,
  maxSupportedAnisotropy,
} from '@/render/gpu/textures';
import { TERRAIN_COLOR_FRAGMENT, TERRAIN_VERTEX } from '@/render/shaders/terrain';

type Call = [string, unknown[]];

/** `EXT_texture_filter_anisotropic`'s parameter name (not a WebGL2 constant). */
const TEXTURE_MAX_ANISOTROPY_EXT = 0x84fe;
const MAX_TEXTURE_MAX_ANISOTROPY_EXT = 0x84ff;

/**
 * A recording WebGL2 stand-in. Constants are distinct integers; `extensions`
 * controls `getExtension`, `parameter` overrides `getParameter` (only the
 * anisotropy limit matters here).
 */
function fakeGl(options: { extensions?: string[]; parameter?: number } = {}) {
  const calls: Call[] = [];
  const constants = new Map<string, number>();
  const state = { nextId: 1 };
  const extensions = new Set(options.extensions ?? []);
  const handlers: Record<string, (...args: unknown[]) => unknown> = {
    isContextLost: () => false,
    getParameter: (pname) =>
      pname === MAX_TEXTURE_MAX_ANISOTROPY_EXT ? (options.parameter ?? 16) : 4096,
    getExtension: (name) => (extensions.has(String(name)) ? {} : null),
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
  const parameters = () =>
    calls
      .filter(([name]) => name === 'texParameteri')
      .map(([, args]) => args)
      .filter((args) => args[0] === gl.TEXTURE_2D_ARRAY)
      .map((args) => [args[1], args[2]] as const);
  return { gl, calls, parameters };
}

function assets(): TextureAssets {
  return {
    status: 'ready',
    key: 'triplanar',
    error: null,
    textures: new Map([
      [
        0x2d,
        {
          slot: 0x2d,
          width: 4,
          height: 4,
          pixels: new Uint8Array(4 * 4 * 4).fill(128),
          mips: null,
        },
      ],
      [
        0x2e,
        {
          slot: 0x2e,
          width: 8,
          height: 8,
          pixels: new Uint8Array(8 * 8 * 4).fill(200),
          mips: null,
        },
      ],
    ]),
  };
}

function refs(): TextureRef[] {
  return [
    {
      slot: 0x2d,
      name: 'Texture\\Ground\\Grass2.tga',
      blobId: null,
      width: 4,
      height: 4,
      deformation: 100,
    },
    {
      slot: 0x2e,
      name: 'Texture\\Ground\\Rock1.tga',
      blobId: null,
      width: 8,
      height: 8,
      deformation: -4,
    },
  ];
}

function uploaded(gl: WebGL2RenderingContext): TextureArraySet {
  const set = new TextureArraySet(gl);
  set.upload(assets(), refs());
  return set;
}

describe('texture-array filtering', () => {
  it('stays NEAREST / NEAREST_MIPMAP_NEAREST for Classic with no anisotropy', () => {
    const { gl, parameters } = fakeGl({ extensions: ['EXT_texture_filter_anisotropic'] });
    uploaded(gl);
    expect(parameters()).toContainEqual([gl.TEXTURE_MIN_FILTER, gl.NEAREST_MIPMAP_NEAREST]);
    expect(parameters()).toContainEqual([gl.TEXTURE_MAG_FILTER, gl.NEAREST]);
    expect(parameters().some(([name]) => name === TEXTURE_MAX_ANISOTROPY_EXT)).toBe(false);
  });

  it('resets the anisotropy to 1 when switching back to nearest', () => {
    const { gl, calls, parameters } = fakeGl({ extensions: ['EXT_texture_filter_anisotropic'] });
    const set = uploaded(gl);
    set.setFiltering('trilinear');
    calls.length = 0;
    set.setFiltering('nearest');
    expect(parameters()).toContainEqual([gl.TEXTURE_MIN_FILTER, gl.NEAREST_MIPMAP_NEAREST]);
    expect(
      parameters().filter(([name, value]) => name === TEXTURE_MAX_ANISOTROPY_EXT && value === 1),
    ).toHaveLength(set.classCount);
  });

  it("re-sends a sibling layer's kernel mip chain after generateMipmap", () => {
    const { gl, calls } = fakeGl();
    const chain = {
      widths: new Uint32Array([4, 2, 1]),
      heights: new Uint32Array([4, 2, 1]),
      pixels: new Uint8Array((16 + 4 + 1) * 4).fill(90),
    };
    const set = new TextureArraySet(gl);
    set.upload(
      {
        status: 'ready',
        key: 'mixed',
        error: null,
        textures: new Map([
          [0x2d, { slot: 0x2d, width: 4, height: 4, pixels: new Uint8Array(64), mips: chain }],
          [0x2e, { slot: 0x2e, width: 4, height: 4, pixels: new Uint8Array(64), mips: null }],
        ]),
      },
      refs().map((ref) => ({ ...ref, width: 4, height: 4 })),
    );
    const names = calls.map(([name]) => name);
    const generate = names.indexOf('generateMipmap');
    expect(generate).toBeGreaterThan(-1);
    // Layer 0 (the kernel chain) is written at every level after the generate.
    const after = calls
      .slice(generate)
      .filter(([name, args]) => name === 'texSubImage3D' && args[4] === 0);
    expect(after.map(([, args]) => args[1])).toEqual([0, 1, 2]);
  });

  it('switches every class array to LINEAR_MIPMAP_LINEAR / LINEAR with anisotropy', () => {
    const { gl, calls, parameters } = fakeGl({ extensions: ['EXT_texture_filter_anisotropic'] });
    const set = uploaded(gl);
    calls.length = 0;
    set.setFiltering('trilinear');
    // Two size classes, and the filter is applied to each array.
    expect(
      parameters().filter(
        ([name, value]) => name === gl.TEXTURE_MIN_FILTER && value === gl.LINEAR_MIPMAP_LINEAR,
      ),
    ).toHaveLength(set.classCount);
    expect(parameters()).toContainEqual([gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR]);
    expect(parameters()).toContainEqual([gl.TEXTURE_MAG_FILTER, gl.LINEAR]);
    expect(parameters()).toContainEqual([TEXTURE_MAX_ANISOTROPY_EXT, ANISOTROPY_CAP]);
    expect(set.classCount).toBe(2);
    expect(set.classCount).toBeLessThanOrEqual(TEXTURE_CLASS_LIMIT);
  });

  it('clamps the anisotropy to the driver maximum', () => {
    const { gl, calls, parameters } = fakeGl({
      extensions: ['EXT_texture_filter_anisotropic'],
      parameter: 4,
    });
    const set = uploaded(gl);
    calls.length = 0;
    set.setFiltering('trilinear');
    expect(parameters()).toContainEqual([TEXTURE_MAX_ANISOTROPY_EXT, 4]);
  });

  it('falls back to plain trilinear when the extension is absent', () => {
    const { gl, calls, parameters } = fakeGl();
    expect(maxSupportedAnisotropy(gl)).toBe(0);
    const set = uploaded(gl);
    calls.length = 0;
    expect(() => set.setFiltering('trilinear')).not.toThrow();
    expect(parameters()).toContainEqual([gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR]);
    expect(parameters()).toContainEqual([gl.TEXTURE_MAG_FILTER, gl.LINEAR]);
    expect(parameters().some(([name]) => name === TEXTURE_MAX_ANISOTROPY_EXT)).toBe(false);
  });

  it('re-applies the mode to all class arrays when the flag flips back', () => {
    const { gl, calls, parameters } = fakeGl({ extensions: ['EXT_texture_filter_anisotropic'] });
    const set = uploaded(gl);
    set.setFiltering('trilinear');
    calls.length = 0;
    set.setFiltering('nearest');
    expect(parameters()).toContainEqual([gl.TEXTURE_MIN_FILTER, gl.NEAREST_MIPMAP_NEAREST]);
    expect(parameters()).toContainEqual([gl.TEXTURE_MAG_FILTER, gl.NEAREST]);
    // Setting the same mode again is a no-op (no redundant GL calls).
    calls.length = 0;
    set.setFiltering('nearest');
    expect(parameters()).toEqual([]);
  });

  it('uploads new arrays with the currently selected mode', () => {
    const { gl, calls, parameters } = fakeGl({ extensions: ['EXT_texture_filter_anisotropic'] });
    const set = new TextureArraySet(gl);
    set.setFiltering('trilinear');
    calls.length = 0;
    set.upload(assets(), refs());
    expect(parameters()).toContainEqual([gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR]);
    expect(parameters()).toContainEqual([gl.TEXTURE_MAG_FILTER, gl.LINEAR]);
  });
});

describe('the renderer wiring', () => {
  function grid(width: number, height: number): TerrainGrid {
    return { width, height, data: new Int16Array((width + 2) * (height + 2)) };
  }

  function canvasWith(gl: WebGL2RenderingContext): HTMLCanvasElement {
    const canvas = document.createElement('canvas');
    (canvas as unknown as { getContext: () => unknown }).getContext = () => gl;
    return canvas;
  }

  function draw(
    options: { features?: ReturnType<typeof resolveFeatures>; mode?: 'classic' | 'enhanced' } = {},
  ) {
    const fake = fakeGl({ extensions: ['EXT_texture_filter_anisotropic'] });
    const renderer = Renderer.create(canvasWith(fake.gl))!;
    const document = createDefaultDocument();
    document.textures = refs();
    renderer.setScene(document, grid(16, 16), null, null, null, assets());
    fake.calls.length = 0;
    renderer.render({
      width: 64,
      height: 48,
      target: 'preview',
      mode: options.mode ?? 'classic',
      ...(options.features ? { features: options.features } : {}),
    });
    return Object.assign(fake, { tier: renderer.device.qualityTier });
  }

  it('switches the arrays to trilinear when resolveFeatures(true, { triplanar: true })', () => {
    const fake = draw({ mode: 'enhanced', features: resolveFeatures(true, { triplanar: true }) });
    const params = fake.calls
      .filter(([name]) => name === 'texParameteri')
      .map(([, args]) => args)
      .filter((args) => args[0] === fake.gl.TEXTURE_2D_ARRAY)
      .map((args) => [args[1], args[2]] as const);
    expect(params).toContainEqual([fake.gl.TEXTURE_MIN_FILTER, fake.gl.LINEAR_MIPMAP_LINEAR]);
    expect(params).toContainEqual([fake.gl.TEXTURE_MAG_FILTER, fake.gl.LINEAR]);
    // The anisotropy ceiling follows the quality tier (the fake context has no
    // float targets, so it is the low tier's 2; a high tier gets ANISOTROPY_CAP).
    expect(params).toContainEqual([TEXTURE_MAX_ANISOTROPY_EXT, anisotropyLimit(fake.tier)]);
  });

  it('leaves the Classic render on the nearest filter', () => {
    const fake = draw({ mode: 'classic' });
    const params = fake.calls
      .filter(([name]) => name === 'texParameteri')
      .map(([, args]) => args)
      .filter((args) => args[0] === fake.gl.TEXTURE_2D_ARRAY)
      .map((args) => [args[1], args[2]] as const);
    expect(params.some(([, value]) => value === fake.gl.LINEAR_MIPMAP_LINEAR)).toBe(false);
    expect(params.some(([, value]) => value === fake.gl.LINEAR)).toBe(false);
  });
});

describe('the triplanar shader path', () => {
  it('gates the slope-aware sampling with #if TRIPLANAR', () => {
    expect(TERRAIN_COLOR_FRAGMENT).toContain('#if TRIPLANAR');
    expect(TERRAIN_COLOR_FRAGMENT).toContain('sampleTerrainTexture(');
    expect(TERRAIN_COLOR_FRAGMENT).not.toContain('#ifdef TRIPLANAR');
    expect(TERRAIN_COLOR_FRAGMENT).not.toContain('#ifndef TRIPLANAR');
  });

  it('samples the three projections with explicit derivatives', () => {
    expect(TERRAIN_COLOR_FRAGMENT).toContain('vec4 sampleTextureClassGrad(');
    expect(TERRAIN_COLOR_FRAGMENT).toContain('textureGrad(uTex0, uv, ddx, ddy)');
    expect(TERRAIN_COLOR_FRAGMENT).toContain('textureGrad(uTex3, uv, ddx, ddy)');
    // X = (z, y), Y = (x, z), Z = (x, y) with the Deformation-jittered uv, all
    // scaled by the Classic level law (2^-level) with the gradients scaled too.
    expect(TERRAIN_COLOR_FRAGMENT).toContain(
      'index, vec3(world.zy * uvScale, layer), worldDx.zy * uvScale, worldDy.zy * uvScale',
    );
    expect(TERRAIN_COLOR_FRAGMENT).toContain(
      'index, vec3(world.xz * uvScale, layer), worldDx.xz * uvScale, worldDy.xz * uvScale',
    );
    expect(TERRAIN_COLOR_FRAGMENT).toContain(
      'index, vec3(topUv * uvScale, layer), worldDx.xy * uvScale, worldDy.xy * uvScale',
    );
    expect(TERRAIN_COLOR_FRAGMENT).toContain('exp2(-float(level))');
    // Weights come from the smooth heightfield normal, not the facet normal.
    expect(TERRAIN_COLOR_FRAGMENT).toContain('normalize(vNormal),\n        worldDx,');
    // Taps under 1 % of the blend are skipped.
    expect(TERRAIN_COLOR_FRAGMENT).toContain('vec3(0.01)');
    expect(TERRAIN_COLOR_FRAGMENT).toContain('if (w.x > 0.0) {');
    // The normal weights are sharpened, so flat ground stays top-down.
    expect(TERRAIN_COLOR_FRAGMENT).toContain('pow(abs(normalize(normal)), vec3(4.0))');
    // Derivatives are taken in uniform control flow, at the top of main.
    expect(TERRAIN_COLOR_FRAGMENT).toContain('vec3 worldDx = dFdx(vWorld);');
    expect(TERRAIN_COLOR_FRAGMENT).toContain('vec3 worldDy = dFdy(vWorld);');
  });

  it('leaves the Classic textureLod path and the untextured fallback unchanged', () => {
    expect(TERRAIN_COLOR_FRAGMENT).toContain(
      'vec4 sampleTextureClass(int index, vec3 uv, float lod) {',
    );
    expect(TERRAIN_COLOR_FRAGMENT).toContain(
      'vec3 uv = vec3(vTexUv / exp2(float(level)), float(entry.r));',
    );
    expect(TERRAIN_COLOR_FRAGMENT).toContain(
      'vec4 texel = sampleTextureClass(int(entry.g), uv, float(level));',
    );
    // The texture table's enable/class test is unchanged.
    expect(TERRAIN_COLOR_FRAGMENT).toContain(
      'if (entry.a != 0u && int(entry.g) < uTexClassCount) {',
    );
    // Alpha blend semantics are unchanged on both paths.
    expect(TERRAIN_COLOR_FRAGMENT).toContain(
      'material = blendTranslucentTexel(texel.rgb, texel.a, material, true);',
    );
  });

  it('keeps the Classic shading and noise varyings flat unless CONTINUOUS_LOD', () => {
    // M11: the interpolated noise is Enhanced only.
    expect(TERRAIN_COLOR_FRAGMENT).toContain('#if CONTINUOUS_LOD\nin float vNoise;');
    expect(TERRAIN_COLOR_FRAGMENT).toContain('#else\nflat in float vNoise;');
    expect(TERRAIN_VERTEX).toContain('#if CONTINUOUS_LOD\nout float vNoise;');
    expect(TERRAIN_VERTEX).toContain('#else\nflat out float vNoise;');
  });

  it('gates the smooth shade normal on the SMOOTH_SHADING define alone', () => {
    // The scene's smooth_shading flag is the one switch between the two
    // diffuse models: on, the adaptive mesh shades from its own displaced
    // per-vertex smooth normals (aSmoothNormal, detailMesh.ts) and the coarse
    // paths from the heightfield normal; off, the facet at every leaf size
    // (no screen-size blend).
    expect(TERRAIN_VERTEX).toContain('in vec3 aSmoothNormal;');
    expect(TERRAIN_COLOR_FRAGMENT).toContain(
      '#if SMOOTH_SHADING\n#if MESH\n  shadeNormal = normalize(vSmoothNormal);',
    );
    expect(TERRAIN_COLOR_FRAGMENT).toContain('#else\n  shadeNormal = normalize(vNormal);\n#endif');
    expect(TERRAIN_COLOR_FRAGMENT).not.toContain('smoothMix');
  });

  it('keeps the planar world-space uv in the vertex stage (jitter included)', () => {
    expect(TERRAIN_VERTEX).toContain('vTexUv = world.xy;');
    expect(TERRAIN_VERTEX).toContain(
      'vTexUv = k * vec2(valueNoise(tcell.x, tcell.y), valueNoise(tcell.y, tcell.x)) + world.xy;',
    );
  });
});
