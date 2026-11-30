/**
 * Renderer wiring for Enhanced continuous LOD.
 *
 * The pure geometry lives in `terrainLod.ts` (see `terrain-lod.test.ts`); this
 * file checks that the preview's chunk draw actually uses it: the geomorph band
 * is sent as `uLodMorph`, a coarse→fine boundary gets a skirt from both sides,
 * and Classic plus final renders leave the morph disabled.
 */
import { describe, expect, it } from 'vitest';

import { createDefaultDocument, type SceneDocument } from '@/scene/document';
import type { TerrainGrid } from '@/scene/terrain';
import { Renderer } from '@/render/renderer';
import { resolveFeatures } from '@/render/features';
import { LOD_MORPH_BAND } from '@/render/terrainLod';
import {
  CHUNK_EDGES,
  CHUNK_QUADS,
  buildChunkIndices,
  buildSkirtIndices,
} from '@/render/terrainMesh';
import type { Vec3 } from '@/render/camera';

type Call = [string, unknown[]];

function fakeGl() {
  const calls: Call[] = [];
  const constants = new Map<string, number>();
  const state = { lost: false, nextId: 1 };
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
          if (state.lost && prop.startsWith('create')) return null;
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
  return { width, height, data: new Int16Array((width + 2) * (height + 2)) };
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
      focal_length: 1,
      image_size: [640, 480],
      grid_spacing: [30, 30],
      render_range: 0,
      bbox: [0, 0, 0, 0, 0],
      sky: 0,
      horizon: 0,
      clouds: 0,
      stars_moon: [0, 0],
    },
  } as unknown as SceneDocument;
}

/** Enhanced with only the LOD feature on, so the draw log contains terrain only. */
const LOD_ONLY = resolveFeatures(true, {
  shadowMaps: false,
  toneMapping: false,
  blinnPhong: false,
  triplanar: false,
  continuousLod: true,
});

const FINE = buildChunkIndices(1).length;
const COARSE = buildChunkIndices(4).length;
const FINE_SKIRT = buildSkirtIndices(1, 0).length;
const COARSE_SKIRT = buildSkirtIndices(4, 0).length;

interface SkirtDraw {
  /** The main draw's index count immediately before this skirt. */
  after: number;
  indices: number;
}

function skirtDraws(calls: readonly Call[]): SkirtDraw[] {
  const out: SkirtDraw[] = [];
  let lastMain = 0;
  for (const [name, args] of calls) {
    if (name !== 'drawElements') continue;
    const indices = args[1] as number;
    if (indices === FINE || indices === COARSE) lastMain = indices;
    else if (indices === FINE_SKIRT || indices === COARSE_SKIRT)
      out.push({ after: lastMain, indices });
  }
  return out;
}

function morphCalls(calls: readonly Call[]): Array<[number, number]> {
  return calls
    .filter(([name]) => name === 'uniform2f')
    .filter(([, args]) => (args[0] as { name: string } | null)?.name === 'uLodMorph')
    .map(([, args]) => [args[1] as number, args[2] as number]);
}

function renderPreview(features?: ReturnType<typeof resolveFeatures>) {
  const fake = fakeGl();
  const renderer = Renderer.create(fakeCanvas(fake.gl))!;
  renderer.setScene(sceneLooking([-500, -500, 3000], [15360, 15360, 0]), grid(512, 512));
  renderer.render({
    width: 320,
    height: 240,
    target: 'preview',
    lod: true,
    ...(features ? { mode: 'enhanced' as const, features } : {}),
  });
  return fake;
}

describe('continuous LOD renderer wiring', () => {
  it('sends the geomorph band and skirts a refined chunk from its own side', () => {
    const { calls } = renderPreview(LOD_ONLY);
    const bands = morphCalls(calls);
    const band = bands.find(([inner, outer]) => inner > 0 && outer > inner);
    expect(band).toBeDefined();
    const [inner, outer] = band!;
    expect(outer).toBeGreaterThan(inner);

    const skirts = skirtDraws(calls);
    expect(skirts.some((skirt) => skirt.after === FINE)).toBe(true);
    expect(skirts.some((skirt) => skirt.after === COARSE)).toBe(true);
    // The band is the terrain LOD radius's outer quarter, not an arbitrary
    // pair: the renderer derives it from the same chunk-spacing formula.
    expect(outer / inner).toBeCloseTo(1 / (1 - LOD_MORPH_BAND), 5);
  });

  it('leaves the morph off in Classic and draws only the coarse-side skirts', () => {
    const { calls } = renderPreview();
    for (const [inner, outer] of morphCalls(calls)) {
      expect([inner, outer]).toEqual([0, 0]);
    }
    const skirts = skirtDraws(calls);
    expect(skirts.length).toBeGreaterThan(0);
    for (const skirt of skirts) expect(skirt.after).toBe(COARSE);
  });

  it('leaves the morph off in an Enhanced frame with the flag off', () => {
    const features = resolveFeatures(true, {
      shadowMaps: false,
      toneMapping: false,
      blinnPhong: false,
      triplanar: false,
      continuousLod: false,
    });
    const { calls } = renderPreview(features);
    for (const [inner, outer] of morphCalls(calls)) {
      expect([inner, outer]).toEqual([0, 0]);
    }
    const skirts = skirtDraws(calls);
    expect(skirts.length).toBeGreaterThan(0);
    for (const skirt of skirts) expect(skirt.after).toBe(COARSE);
  });

  it('leaves the morph off in a final render even with the flag on', () => {
    const fake = fakeGl();
    const renderer = Renderer.create(fakeCanvas(fake.gl))!;
    renderer.setScene(sceneLooking([-500, -500, 3000], [15360, 15360, 0]), grid(512, 512));
    renderer.render({
      width: 320,
      height: 240,
      target: 'final',
      mode: 'enhanced',
      features: LOD_ONLY,
    });
    for (const [inner, outer] of morphCalls(fake.calls)) {
      expect([inner, outer]).toEqual([0, 0]);
    }
  });

  it('keeps the coarse skirt indices on the cheap side of the boundary', () => {
    // Guard against accidentally drawing a step-1 skirt *instead of* the
    // coarse one: both are emitted, and the coarse one still uses its own
    // 16-quad strip.
    const { calls } = renderPreview(LOD_ONLY);
    const skirts = skirtDraws(calls);
    expect(skirts.filter((s) => s.after === COARSE).length).toBeGreaterThan(0);
    expect(CHUNK_QUADS / 4).toBe(16);
    expect(CHUNK_EDGES.length).toBe(4);
  });
});
