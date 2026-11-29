/**
 * Renderer wiring for the Sun/Moon texture slots (R8 / A3).
 *
 * The atmosphere pass must upload the resolved slot map (`0x4d`/`0x4f`) as the
 * disc texture, not merely pass the slot colour to the light. With no map the
 * renderer's 1×1 `0xff000000 + slot RGB` texel is uploaded instead, so the
 * untextured render is unchanged.
 */
import { afterEach, describe, expect, it } from 'vitest';

import { createDefaultDocument, type SceneDocument } from '@/scene/document';
import type { TerrainGrid } from '@/scene/terrain';
import type { TextureAssets } from '@/scene/textureAssets';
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

function skyScene(): SceneDocument {
  const base = createDefaultDocument();
  return {
    ...base,
    settings: {
      ...base.settings,
      camera_position: [3000, 3000, 1500],
      target_position: [3000, 9000, 1500],
      image_size: [320, 240],
      grid_spacing: [30, 30],
      sky: 1,
      stars_moon: [0, 1],
      sun_size: 10,
      moon_size: 10,
    },
  } as unknown as SceneDocument;
}

function textureAssets(entries: [number, number, number][]): TextureAssets {
  return {
    status: 'ready',
    key: 'test',
    textures: new Map(
      entries.map(([slot, width, height]) => [
        slot,
        {
          slot,
          width,
          height,
          pixels: new Uint8Array(width * height * 4).fill(200),
          mips: null,
        },
      ]),
    ),
    error: null,
  };
}

/** The RGBA uploads of size 1×1 (the untextured fallback). */
function solidUploads(calls: Call[]): Uint8Array[] {
  return calls
    .filter(([name, args]) => name === 'texSubImage2D' && args[4] === 1 && args[5] === 1)
    .map(([, args]) => args[8] as Uint8Array);
}

afterEach(() => {
  // No mocks are installed; the fake GL needs no cleanup.
});

describe('the disc slot textures', () => {
  it('uploads a 1×1 slot-colour texel when a slot has no map', () => {
    const fake = fakeGl();
    const renderer = Renderer.create(fakeCanvas(fake.gl))!;
    const document = skyScene();
    renderer.setScene(document, flatGrid(64));

    const sun = document.colours.slots[0x4d]!.rgb;
    const moon = document.colours.slots[0x4f]!.rgb;
    const solids = solidUploads(fake.calls).map((pixels) => Array.from(pixels));
    expect(solids).toContainEqual([sun[0], sun[1], sun[2], 255]);
    expect(solids).toContainEqual([moon[0], moon[1], moon[2], 255]);
    // Repeat is required by the texel fetch's wrap; the terrain
    // arrays also use it, so assert one of the WRAP_S settings is REPEAT.
    const wraps = fake.calls.filter(
      ([name, args]) => name === 'texParameteri' && args[1] === fake.gl['TEXTURE_WRAP_S'],
    );
    expect(wraps.some(([, args]) => args[2] === fake.gl['REPEAT'])).toBe(true);
  });

  it('uploads the resolved Sun and Moon maps at their own size', () => {
    const fake = fakeGl();
    const renderer = Renderer.create(fakeCanvas(fake.gl))!;
    const textures = textureAssets([
      [0x4d, 3, 2],
      [0x4f, 4, 1],
    ]);
    renderer.setScene(skyScene(), flatGrid(64), null, null, null, textures);

    const sizes = fake.calls
      .filter(([name]) => name === 'texSubImage2D')
      .map(([, args]) => [args[4], args[5]] as [number, number]);
    expect(sizes).toContainEqual([3, 2]);
    expect(sizes).toContainEqual([4, 1]);
    // Nothing falls back to the 1×1 texel when both slots have maps.
    expect(solidUploads(fake.calls)).toHaveLength(0);
  });

  it('rebuilds the disc geometry with the map texel size', () => {
    // The UV formula is pinned in `sky-textures.test.ts`; this checks the
    // renderer passes the resolved size through (`[1, 1]` without a map).
    const fake = fakeGl();
    const renderer = Renderer.create(fakeCanvas(fake.gl))!;
    const document = skyScene();
    // The sun disc alone: 73 columns × 19 rows × 2 hemispheres when untextured
    // at a large focal; with a 3×2 map the UVs carry u in [0, 3].
    renderer.setScene(document, flatGrid(64), null, null, null, textureAssets([[0x4d, 3, 2]]));
    const uvUploads = fake.calls.filter(
      ([name, args]) => name === 'bufferData' && args[1] instanceof Float32Array,
    );
    // The disc's uv buffer is one of them: some array reaches u = 3 (w) and
    // some coordinate pair reads (3, 1) at the far pole.
    const longs = uvUploads.flatMap(([, args]) => Array.from(args[1] as Float32Array));
    expect(longs).toContain(3);
  });
});
