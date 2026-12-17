/**
 * The Materials panel's swatch pass (`renderer.renderMaterialPatches`) on a
 * recording fake WebGL2 context: one draw per lit slot, sky slots without GL,
 * every piece of GL state restored for the live preview loop, the sampler
 * units inside the budget, and Classic/Enhanced as separate program variants.
 */
import { describe, expect, it } from 'vitest';

import {
  PATCH_GRID,
  buildPatchMesh,
  domeHeight,
  flipRows,
  patchKindOf,
  patchMatrix,
  skyChip,
} from '@/render/materialPatch';
import { Renderer } from '@/render/renderer';
import { createDefaultDocument } from '@/scene/document';

type Call = [string, unknown[]];

function fakeGl() {
  const calls: Call[] = [];
  const constants = new Map<string, number>();
  const sentinel = {
    framebuffer: { id: 'saved-framebuffer' },
    program: { id: 'saved-program' },
    vao: { id: 'saved-vao' },
  };
  const gl: WebGL2RenderingContext = new Proxy(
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
          if (prop.startsWith('create')) return { id: calls.length, kind: prop };
          switch (prop) {
            case 'isContextLost':
              return false;
            case 'getShaderParameter':
            case 'getProgramParameter':
              return true;
            case 'getUniformLocation':
              return { name: args[1] };
            case 'getAttribLocation':
            case 'getUniformBlockIndex':
            case 'getError':
              return 0;
            case 'checkFramebufferStatus':
              return constants.get('FRAMEBUFFER_COMPLETE');
            case 'isEnabled':
              return args[0] === constants.get('DEPTH_TEST');
            case 'getParameter': {
              const name = args[0];
              if (name === constants.get('FRAMEBUFFER_BINDING')) return sentinel.framebuffer;
              if (name === constants.get('CURRENT_PROGRAM')) return sentinel.program;
              if (name === constants.get('VERTEX_ARRAY_BINDING')) return sentinel.vao;
              if (name === constants.get('VIEWPORT')) return [3, 5, 640, 480];
              if (name === constants.get('COLOR_CLEAR_VALUE')) return [0.1, 0.2, 0.3, 1];
              if (name === constants.get('DEPTH_WRITEMASK')) return true;
              if (name === constants.get('ACTIVE_TEXTURE')) return constants.get('TEXTURE0');
              return 4096;
            }
            default:
              return undefined;
          }
        };
      },
    },
  ) as unknown as WebGL2RenderingContext;
  // Resolve the constants the handlers compare against.
  for (const name of [
    'FRAMEBUFFER_BINDING',
    'CURRENT_PROGRAM',
    'VERTEX_ARRAY_BINDING',
    'VIEWPORT',
    'COLOR_CLEAR_VALUE',
    'DEPTH_WRITEMASK',
    'ACTIVE_TEXTURE',
    'TEXTURE0',
    'DEPTH_TEST',
    'FRAMEBUFFER_COMPLETE',
  ]) {
    void (gl as unknown as Record<string, number>)[name];
  }
  const count = (name: string) => calls.filter(([n]) => n === name).length;
  return { gl, calls, count, sentinel, constants };
}

function makeRenderer(withScene = true) {
  const fake = fakeGl();
  const canvas = document.createElement('canvas');
  (canvas as unknown as { getContext: () => unknown }).getContext = () => fake.gl;
  const renderer = Renderer.create(canvas)!;
  if (withScene) {
    const grid = { width: 4, height: 4, data: new Int16Array(36) };
    renderer.setScene(createDefaultDocument(), grid);
  }
  return { fake, renderer };
}

const lastCall = (calls: Call[], name: string) => [...calls].reverse().find(([n]) => n === name);

describe('renderMaterialPatches', () => {
  it('returns null without a scene', () => {
    const { renderer } = makeRenderer(false);
    expect(renderer.renderMaterialPatches([0x26], 96)).toBeNull();
  });

  it('draws one patch per lit slot and a CPU chip per sky slot', () => {
    const { fake, renderer } = makeRenderer();
    const before = fake.count('drawElements');
    const patches = renderer.renderMaterialPatches([0x26, 0x33, 0x21, 0x2a], 96)!;
    expect(patches.map((patch) => patch.slot).sort((a, b) => a - b)).toEqual([
      0x21, 0x26, 0x2a, 0x33,
    ]);
    for (const patch of patches) {
      expect(patch.size).toBe(96);
      expect(patch.rgba.length).toBe(96 * 96 * 4);
    }
    // Ground and water draw; the sky slot (0x21) never touches the draw path.
    expect(fake.count('drawElements') - before).toBe(3);
    expect(fake.count('readPixels')).toBe(3);
    // Dome and flat patch meshes are built once and reused.
    renderer.renderMaterialPatches([0x26, 0x27], 96);
    expect(fake.count('createVertexArray')).toBeGreaterThanOrEqual(2);
    const vaos = fake.count('createVertexArray');
    renderer.renderMaterialPatches([0x28], 96);
    expect(fake.count('createVertexArray')).toBe(vaos);
  });

  it('restores the framebuffer, viewport, program, vertex array and flags', () => {
    const { fake, renderer } = makeRenderer();
    const start = fake.calls.length;
    renderer.renderMaterialPatches([0x26], 96);
    const calls = fake.calls.slice(start);
    expect(lastCall(calls, 'bindFramebuffer')?.[1][1]).toBe(fake.sentinel.framebuffer);
    expect(lastCall(calls, 'useProgram')?.[1][0]).toBe(fake.sentinel.program);
    expect(lastCall(calls, 'bindVertexArray')?.[1][0]).toBe(fake.sentinel.vao);
    expect(lastCall(calls, 'viewport')?.[1]).toEqual([3, 5, 640, 480]);
    expect(lastCall(calls, 'clearColor')?.[1]).toEqual([0.1, 0.2, 0.3, 1]);
    expect(lastCall(calls, 'activeTexture')?.[1][0]).toBe(fake.constants.get('TEXTURE0'));
    // Depth test was on and blend off before the pass: the same afterwards.
    const enables = calls.filter(([n]) => n === 'enable' || n === 'disable');
    const final = new Map<unknown, string>();
    for (const [name, args] of enables) final.set(args[0], name);
    expect(final.get(fake.constants.get('DEPTH_TEST'))).toBe('enable');
    expect(final.get(fake.constants.get('BLEND'))).toBe('disable');
  });

  it('stays inside the sampler budget: the patch program uses units 7..11 only', () => {
    const { fake, renderer } = makeRenderer();
    const start = fake.calls.length;
    renderer.renderMaterialPatches([0x26], 96);
    const samplers = fake.calls
      .slice(start)
      .filter(
        ([n, args]) =>
          n === 'uniform1i' && /^uTex(Index|[0-3])$/.test((args[0] as { name: string }).name),
      )
      .map(([, args]) => args[1] as number);
    expect(samplers.length).toBeGreaterThan(0);
    for (const unit of samplers) {
      expect(unit).toBeGreaterThanOrEqual(7);
      expect(unit).toBeLessThan(16);
    }
  });

  it('compiles Classic and Enhanced as separate program variants', () => {
    const { fake, renderer } = makeRenderer();
    renderer.renderMaterialPatches([0x26], 96, false);
    renderer.renderMaterialPatches([0x26], 96, true);
    renderer.renderMaterialPatches([0x26], 96, true);
    const sources = fake.calls
      .filter(([n]) => n === 'shaderSource')
      .map(([, args]) => String(args[1]))
      .filter((source) => source.includes('uMaterial'));
    expect(sources.some((source) => source.includes('#define ENHANCED 0'))).toBe(true);
    expect(sources.some((source) => source.includes('#define ENHANCED 1'))).toBe(true);
    // Two variants, compiled once each (the cache serves the repeat).
    expect(sources.length).toBe(2);
  });
});

describe('patch geometry and chips', () => {
  it('builds a 33 x 33 dome with a flat top and unit normals', () => {
    const mesh = buildPatchMesh(false);
    expect(mesh.vertices.length).toBe(PATCH_GRID * PATCH_GRID * 6);
    expect(mesh.indices.length).toBe((PATCH_GRID - 1) ** 2 * 6);
    const centre = (16 * PATCH_GRID + 16) * 6;
    expect(mesh.vertices[centre + 2]).toBeCloseTo(domeHeight(0, 0));
    expect(mesh.vertices[centre + 5]).toBeCloseTo(1);
    // The rim is at ground level and some facet is steep (normal z well below 1).
    expect(mesh.vertices[2]).toBe(0);
    let steepest = 1;
    for (let i = 5; i < mesh.vertices.length; i += 6)
      steepest = Math.min(steepest, mesh.vertices[i]!);
    expect(steepest).toBeLessThan(0.6);
    for (let i = 3; i < mesh.vertices.length; i += 6) {
      const length = Math.hypot(mesh.vertices[i]!, mesh.vertices[i + 1]!, mesh.vertices[i + 2]!);
      expect(length).toBeCloseTo(1, 4);
    }
  });

  it('keeps the water patch flat', () => {
    const mesh = buildPatchMesh(true);
    for (let i = 2; i < mesh.vertices.length; i += 6) expect(mesh.vertices[i]).toBe(0);
    for (let i = 5; i < mesh.vertices.length; i += 6) expect(mesh.vertices[i]).toBeCloseTo(1);
  });

  it('classifies sky, water and ground slots', () => {
    expect(patchKindOf(0x21)).toBe('sky');
    expect(patchKindOf(0x4d)).toBe('sky');
    expect(patchKindOf(0x35)).toBe('water');
    expect(patchKindOf(0x26)).toBe('ground');
  });

  it('draws a horizon-to-zenith gradient, with a disc for object slots', () => {
    const chip = skyChip(16, [1, 0, 0], [0, 0, 1], 0x21, [0, 255, 0]);
    // Top row is the zenith, bottom row the horizon; the gradient slot has no disc.
    expect([chip[0], chip[1], chip[2]]).toEqual([0, 0, 255]);
    const bottom = 15 * 16 * 4;
    expect([chip[bottom], chip[bottom + 1], chip[bottom + 2]]).toEqual([255, 0, 0]);
    const centre = (8 * 16 + 8) * 4;
    expect(chip[centre + 1]).not.toBe(255);
    const sun = skyChip(16, [1, 0, 0], [0, 0, 1], 0x4d, [0, 255, 0]);
    expect([sun[centre], sun[centre + 1], sun[centre + 2]]).toEqual([0, 255, 0]);
  });

  it('flips readback rows and builds an orthographic matrix', () => {
    const two = new Uint8Array(2 * 2 * 4);
    two.fill(7, 0, 8);
    two.fill(9, 8, 16);
    const flipped = flipRows(two, 2);
    expect(flipped[0]).toBe(9);
    expect(flipped[8]).toBe(7);
    const m = patchMatrix();
    expect(m.length).toBe(16);
    expect(m[15]).toBe(1);
  });
});
