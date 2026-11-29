/**
 * Renderer GL-lifecycle tests against a recording fake WebGL2 context: context
 * loss/restore, height-texture reallocation, uniform-block binding, the
 * exclusive per-chunk LOD with skirts, and the odd-size viewport (R17).
 */
import { describe, expect, it } from 'vitest';

import { createDefaultDocument, type SceneDocument } from '@/scene/document';
import type { TextureAssets } from '@/scene/textureAssets';
import type { TerrainGrid } from '@/scene/terrain';
import {
  cameraFrame,
  integerFrame,
  transformPoint,
  viewProjection,
  withIntegerFrame,
  type Vec3,
} from '@/render/camera';
import { HeightTexture } from '@/render/heightTexture';
import { Renderer } from '@/render/renderer';
import { PER_FRAME_BINDING, PER_FRAME_OFFSETS } from '@/render/gpu/uniforms';
import { TERRAIN_COLOR_FRAGMENT } from '@/render/shaders/terrain';
import {
  CHUNK_EDGES,
  CHUNK_QUADS,
  CHUNK_SAMPLES,
  buildChunkIndices,
  buildChunkVertices,
  buildFineIndices,
  buildSkirtIndices,
} from '@/render/terrainMesh';

type Call = [string, unknown[]];

/** A WebGL2 stand-in: constants are distinct numbers, every call is recorded. */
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
  const count = (name: string) => calls.filter(([n]) => n === name).length;
  return { gl, calls, state, count };
}

function fakeCanvas(gl: WebGL2RenderingContext): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  (canvas as unknown as { getContext: () => unknown }).getContext = () => gl;
  return canvas;
}

function grid(width: number, height: number, value = (_c: number, _r: number) => 0): TerrainGrid {
  const data = new Int16Array((width + 2) * (height + 2));
  for (let row = 0; row <= height; row += 1) {
    for (let col = 0; col <= width; col += 1) data[row * (width + 2) + col] = value(col, row);
  }
  return { width, height, data };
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
      // The atmosphere passes are frame-level, not chunk draws; switch them
      // off so the draw-call assertions below see only the terrain.
      sky: 0,
      horizon: 0,
      clouds: 0,
      stars_moon: [0, 0],
    },
  } as unknown as SceneDocument;
}

describe('height texture', () => {
  it('reallocates when the tile shape changes at the same layer count', () => {
    const { gl, count } = fakeGl();
    const texture = new HeightTexture(gl);
    expect(texture.upload(grid(1500, 500), 64)).toBe(true);
    expect([texture.tilesX, texture.tilesY]).toEqual([2, 1]);
    expect(count('texImage3D')).toBe(1);
    expect(texture.upload(grid(500, 1500), 64)).toBe(true);
    expect([texture.tilesX, texture.tilesY]).toEqual([1, 2]);
    expect(count('texImage3D')).toBe(2);
    // Same shape again: no reallocation.
    texture.upload(grid(500, 1500), 64);
    expect(count('texImage3D')).toBe(2);
  });
});

describe('renderer context loss', () => {
  it('waits for the restore when created on a lost context', () => {
    const fake = fakeGl();
    fake.state.lost = true;
    const canvas = fakeCanvas(fake.gl);
    const renderer = Renderer.create(canvas)!;
    expect(renderer).not.toBeNull();
    expect(renderer.available).toBe(false);
    expect(fake.count('createBuffer')).toBe(0);

    fake.state.lost = false;
    canvas.dispatchEvent(new Event('webglcontextrestored'));
    expect(renderer.available).toBe(true);
    expect(renderer.generation).toBe(1);
    expect(fake.count('createBuffer')).toBeGreaterThan(0);
  });

  it('rebuilds every GL object and re-uploads the same grid after a restore', () => {
    const fake = fakeGl();
    const canvas = fakeCanvas(fake.gl);
    const renderer = Renderer.create(canvas)!;
    const terrain = grid(128, 128);
    const document = sceneLooking([2000, -2000, 1500], [2000, 2000, 0]);
    renderer.setScene(document, terrain);
    expect(fake.count('texImage3D')).toBe(1);
    const buffers = fake.count('createBuffer');
    const textures = fake.count('createTexture');
    const vaos = fake.count('createVertexArray');

    fake.state.lost = true;
    canvas.dispatchEvent(new Event('webglcontextlost', { cancelable: true }));
    expect(renderer.available).toBe(false);
    expect(renderer.render({ width: 64, height: 48, target: 'preview' }).empty).toBe(true);

    fake.state.lost = false;
    canvas.dispatchEvent(new Event('webglcontextrestored'));
    expect(renderer.available).toBe(true);
    expect(renderer.generation).toBe(1);
    // Uniform buffer, vertex + index buffers, VAO and height texture are new.
    expect(fake.count('createBuffer')).toBe(buffers * 2);
    expect(fake.count('createTexture')).toBe(textures * 2);
    expect(fake.count('createVertexArray')).toBe(vaos * 2);

    // The same grid object is pushed again (Preview does so on a generation
    // change) and must be fully re-uploaded into the new texture.
    renderer.setScene(document, terrain);
    expect(fake.count('texImage3D')).toBe(2);
    expect(renderer.render({ width: 64, height: 48, target: 'preview' }).empty).toBe(false);
  });

  it('uploads the raw Phong attribute bytes, and again after a restore (review C1)', () => {
    const fake = fakeGl();
    const canvas = fakeCanvas(fake.gl);
    const renderer = Renderer.create(canvas)!;
    const document = sceneLooking([2000, -2000, 1500], [2000, 2000, 0]);
    const slot = document.colours.slots[40]!;
    slot.attributes = { ...slot.attributes, phong_intensity: 200, phong_sharpness: 30 };
    // The attribute table is the 256×1 texture whose slot 40 holds 200, 30.
    const attributeUploads = () =>
      fake.calls.filter(([name, args]) => {
        if (name !== 'texImage2D' || args[3] !== 256 || args[4] !== 1) return false;
        const data = args[8] as Uint8Array;
        return data[40 * 4] === 200 && data[40 * 4 + 1] === 30;
      }).length;
    renderer.setScene(document, grid(16, 16));
    expect(attributeUploads()).toBe(1);

    fake.state.lost = true;
    canvas.dispatchEvent(new Event('webglcontextlost', { cancelable: true }));
    fake.state.lost = false;
    canvas.dispatchEvent(new Event('webglcontextrestored'));
    renderer.setScene(document, grid(16, 16));
    expect(attributeUploads()).toBe(2);
  });

  it('de-normalises the attribute bytes in the terrain shader (review C1)', () => {
    // The texture is RGBA8 (sampled 0..1); lighting.md rules 2 and 9 need the
    // raw bytes as the pow exponent and the spec_i factor.
    expect(TERRAIN_COLOR_FRAGMENT).toMatch(
      /attributes = floor\(texelFetch\(uAttributes, [^;]*\) \* 255\.0 \+ 0\.5\)/,
    );
    expect(TERRAIN_COLOR_FRAGMENT).toMatch(/pow\(specDot, attributes\.g\)/);
    expect(TERRAIN_COLOR_FRAGMENT).toMatch(/intensity \* spec \/ 65536\.0/);
  });

  it('binds the per-frame uniform block explicitly', () => {
    const fake = fakeGl();
    const renderer = Renderer.create(fakeCanvas(fake.gl))!;
    const scene = sceneLooking([0, -100, 100], [0, 0, 0]);
    // The sky program is only compiled when the sky pass runs.
    renderer.setScene({ ...scene, settings: { ...scene.settings, sky: 1 } }, grid(64, 64));
    renderer.render({ width: 64, height: 48, target: 'preview' });
    const bindings = fake.calls.filter(([name]) => name === 'uniformBlockBinding');
    // One per compiled program (disc + sky dome + terrain): the discs sample
    // their slot maps through `DISC_*` (R8), not the dome's Gouraud shader.
    expect(bindings).toHaveLength(3);
    for (const [, args] of bindings) expect(args[2]).toBe(PER_FRAME_BINDING);
  });
});

describe('texture arrays', () => {
  /** One resolved 4×4 texture in slot 0x2d, as the library hands it over. */
  function assets(): TextureAssets {
    return {
      status: 'ready',
      key: 'textures',
      error: null,
      textures: new Map([
        [
          0x2d,
          {
            slot: 0x2d,
            width: 4,
            height: 4,
            pixels: new Uint8Array(4 * 4 * 4).fill(200),
            mips: null,
          },
        ],
      ]),
    };
  }

  it('uploads a size-class array and the slot index, and binds them', () => {
    const fake = fakeGl();
    const renderer = Renderer.create(fakeCanvas(fake.gl))!;
    const document = sceneLooking([2000, -2000, 1500], [2000, 2000, 0]);
    document.textures = [
      {
        slot: 0x2d,
        name: 'Texture\\Ground\\Grass2.tga',
        blobId: null,
        width: 4,
        height: 4,
        deformation: 100,
      },
    ];
    renderer.setScene(document, grid(16, 16), null, null, null, assets());

    // The 4×4 class array: three mip levels (4, 2, 1), one layer.
    const arrays = fake.calls.filter(
      ([name, args]) => name === 'texStorage3D' && args[3] === 4 && args[4] === 4,
    );
    expect(arrays).toHaveLength(1);
    // texStorage3D(target, levels, format, width, height, depth).
    expect(arrays[0]![1][1]).toBe(3);
    expect(arrays[0]![1][5]).toBe(1);
    // The index texture: 256 × 1 RGBA32UI with slot 0x2d enabled.
    // The index is the RGBA32UI 256 × 1 upload (the constructor's empty one
    // comes first, and the colour table is an RGBA8 upload of the same shape).
    const index = fake.calls
      .filter(
        ([name, args]) =>
          name === 'texImage2D' &&
          args[3] === 256 &&
          args[4] === 1 &&
          args[8] instanceof Uint32Array,
      )
      .at(-1);
    const texels = index![1][8] as Uint32Array;
    expect([...texels.slice(0x2d * 4, 0x2d * 4 + 4)]).toEqual([0, 0, 100, 1]);

    renderer.render({ width: 64, height: 48, target: 'preview' });
    const uniform = (name: string) =>
      fake.calls.filter(
        ([call, args]) => call === 'uniform1i' && (args[0] as { name: string }).name === name,
      );
    expect(uniform('uTexIndex')[0]![1][1]).toBe(11);
    expect(uniform('uTex0')[0]![1][1]).toBe(7);
    expect(uniform('uTex3')[0]![1][1]).toBe(10);
    expect(uniform('uTexClassCount')[0]![1][1]).toBe(1);
    // The per-frame block carries the Image size's maxdim (the ×5.0 of the
    // level law is the shader's literal), focal, the mean spacing ((dx+dy)/2,
    // the local spacing) and the flag.
    const block = fake.calls.filter(([name]) => name === 'bufferSubData').at(-1)!;
    const data = block[1][2] as Float32Array;
    const at = PER_FRAME_OFFSETS.uTextureParams!;
    const [maxdim, focal, spacing, on] = data.slice(at, at + 4);
    expect([focal, on]).toEqual([1, 1]);
    expect(maxdim).toBe(640);
    expect(spacing).toBeCloseTo(30, 4);
  });

  it('re-uploads only when the assets key changes', () => {
    const fake = fakeGl();
    const renderer = Renderer.create(fakeCanvas(fake.gl))!;
    const document = sceneLooking([2000, -2000, 1500], [2000, 2000, 0]);
    const first = assets();
    renderer.setScene(document, grid(16, 16), null, null, null, first);
    const uploads = fake.calls.filter(([name]) => name === 'texImage2D').length;
    renderer.setScene({ ...document }, grid(16, 16), null, null, null, first);
    expect(fake.calls.filter(([name]) => name === 'texImage2D').length).toBe(uploads);
    renderer.setScene(document, grid(16, 16), null, null, null, { ...first, key: 'other' });
    expect(fake.calls.filter(([name]) => name === 'texImage2D').length).toBeGreaterThan(uploads);
  });
});

describe('preview LOD', () => {
  const fine = buildChunkIndices(1).length;
  const coarse = buildChunkIndices(4).length;
  const skirt = buildSkirtIndices(4, 0).length;

  it('draws each chunk at exactly one LOD, with skirts only towards fine chunks', () => {
    const fake = fakeGl();
    const renderer = Renderer.create(fakeCanvas(fake.gl))!;
    // 512² at 30 m: the near corner is fine, the far corner coarse.
    renderer.setScene(sceneLooking([-500, -500, 3000], [15360, 15360, 0]), grid(512, 512));
    const stats = renderer.render({ width: 320, height: 240, target: 'preview', lod: true });

    let origins = 0;
    let drawsSinceOrigin = 0;
    let fineChunks = 0;
    let coarseChunks = 0;
    let skirts = 0;
    let lastMain = 0;
    for (const [name, args] of fake.calls) {
      if (name === 'uniform2f' && (args[0] as { name: string }).name === 'uChunkOrigin') {
        if (origins > 0) expect(drawsSinceOrigin).toBe(1);
        origins += 1;
        drawsSinceOrigin = 0;
      } else if (name === 'drawElements') {
        const indices = args[1] as number;
        if (indices === fine || indices === coarse) {
          drawsSinceOrigin += 1;
          lastMain = indices;
          if (indices === fine) fineChunks += 1;
          else coarseChunks += 1;
        } else {
          expect(indices).toBe(skirt);
          // A skirt always hangs off a coarse chunk.
          expect(lastMain).toBe(coarse);
          skirts += 1;
        }
      }
    }
    expect(drawsSinceOrigin).toBe(1);
    expect(origins).toBe(stats.chunks);
    expect(fineChunks).toBeGreaterThan(0);
    expect(coarseChunks).toBeGreaterThan(0);
    expect(skirts).toBeGreaterThan(0);
  });

  it('never uses LOD for a final-style render', () => {
    const fake = fakeGl();
    const renderer = Renderer.create(fakeCanvas(fake.gl))!;
    renderer.setScene(sceneLooking([-500, -500, 3000], [15360, 15360, 0]), grid(512, 512));
    renderer.render({ width: 320, height: 240, target: 'preview', lod: false });
    const draws = fake.calls.filter(([name]) => name === 'drawElements');
    expect(draws.length).toBeGreaterThan(0);
    for (const [, args] of draws) expect(args[1]).toBe(fine);
  });

  it('builds skirts from the edge samples down to their dropped copies', () => {
    const vertices = buildChunkVertices();
    const top = CHUNK_SAMPLES * CHUNK_SAMPLES;
    expect(vertices.length).toBe((top + CHUNK_EDGES.length * CHUNK_SAMPLES) * 3);
    for (let edge = 0; edge < CHUNK_EDGES.length; edge += 1) {
      const indices = buildSkirtIndices(4, edge);
      expect(indices.length).toBe((CHUNK_QUADS / 4) * 12);
      for (const index of indices) {
        const col = vertices[index * 3]!;
        const row = vertices[index * 3 + 1]!;
        const drop = vertices[index * 3 + 2]!;
        // Every vertex is on this edge, at a step-4 sample.
        const along = edge < 2 ? row : col;
        const across = edge < 2 ? col : row;
        expect(across).toBe(edge % 2 === 0 ? 0 : CHUNK_QUADS);
        expect(along % 4).toBe(0);
        expect(drop === 0 ? index < top : index >= top).toBe(true);
      }
    }
  });
});

describe('odd image size (R17)', () => {
  it('draws the integer M×M viewport and the integer-frame matrix', () => {
    const fake = fakeGl();
    const renderer = Renderer.create(fakeCanvas(fake.gl))!;
    const document = sceneLooking([2000, -2000, 1500], [2000, 2000, 0]);
    renderer.setScene(document, grid(16, 16));
    renderer.render({ width: 801, height: 601, target: 'preview' });

    // The square frame: gl.viewport(0, −⌊(M−H)/2⌋, M, M).
    const viewport = fake.calls.filter(([name]) => name === 'viewport').at(-1)!;
    expect([...viewport[1]]).toEqual([0, -100, 801, 801]);
    expect(integerFrame(801, 601).viewport).toEqual({ x: 0, y: -100, width: 801, height: 801 });

    // The uploaded matrix is the scene matrix with the integer frame folded in
    // (the document's image size here is 640×480, the request 801×601).
    const camera = document.settings.camera_position as Vec3;
    const target = document.settings.target_position as Vec3;
    const frame = cameraFrame(camera, target, document.settings.bank);
    const expected = withIntegerFrame(
      viewProjection(camera, frame, document.settings.focal_length, 640, 480),
      801,
      601,
    );
    const data = fake.calls
      .filter(([name]) => name === 'bufferSubData')
      .at(-1)![1][2] as Float32Array;
    const at = PER_FRAME_OFFSETS.uViewProj!;
    // The clip-space x/y rows carry the correction; z/w and depth are untouched.
    for (const index of [0, 1, 4, 5, 8, 9, 12, 13]) {
      expect(data[at + index]).toBeCloseTo(expected[index]!, 5);
    }
    // A point lands where `projectPoint` says it should.
    const point: Vec3 = [2000, 2000, 0];
    const [x, y, , w] = transformPoint(expected, point);
    const glX = ((x / w + 1) * 801) / 2;
    const glY = -100 + ((y / w + 1) * 801) / 2;
    expect(glX).toBeCloseTo(400, 3);
    expect(601 - glY).toBeCloseTo(300, 3);
  });
});

describe('detail subdivision (M8)', () => {
  /** Per chunk: the `uSubdiv` in effect and the index count it drew. */
  function chunkDraws(fake: ReturnType<typeof fakeGl>) {
    const out: { subdiv: number; indices: number }[] = [];
    let subdiv = 0;
    for (const [name, args] of fake.calls) {
      if (name === 'uniform1f' && (args[0] as { name: string }).name === 'uSubdiv') {
        subdiv = args[1] as number;
      } else if (name === 'drawElements') {
        out.push({ subdiv, indices: args[1] as number });
      }
    }
    return out;
  }

  it('draws the fine mesh at the level factor for a final render', () => {
    const fake = fakeGl();
    const renderer = Renderer.create(fakeCanvas(fake.gl))!;
    const document = sceneLooking([2000, -2000, 1500], [2000, 2000, 0]);
    document.settings = {
      ...document.settings,
      fractal_texture_size: 15,
      fractal_texture_depth: 6,
      focal_length: 2,
    };
    renderer.setScene(document, grid(512, 512));
    // The fake GL resolves FRAMEBUFFER_COMPLETE lazily; touch it first.
    void fake.gl.FRAMEBUFFER_COMPLETE;
    renderer.renderImage(320, 240);
    const draws = chunkDraws(fake);
    expect(draws.length).toBeGreaterThan(0);
    const counts = new Map<number, number>([
      [1, buildChunkIndices(1).length],
      [2, buildFineIndices(2).length],
      [4, buildFineIndices(4).length],
    ]);
    for (const draw of draws) expect(draw.indices).toBe(counts.get(draw.subdiv));
    // Medium subdivides the near chunks and leaves the far ones coarse.
    expect(draws.some((draw) => draw.subdiv > 1)).toBe(true);
    expect(draws.some((draw) => draw.subdiv === 1)).toBe(true);
  });

  it('keeps every chunk coarse at Level Off (the earlier sweeps)', () => {
    const fake = fakeGl();
    const renderer = Renderer.create(fakeCanvas(fake.gl))!;
    const document = sceneLooking([2000, -2000, 1500], [2000, 2000, 0]);
    document.settings = {
      ...document.settings,
      fractal_texture_size: 32000,
      fractal_texture_depth: 0,
    };
    renderer.setScene(document, grid(512, 512));
    void fake.gl.FRAMEBUFFER_COMPLETE;
    renderer.renderImage(320, 240);
    const draws = chunkDraws(fake);
    expect(draws.length).toBeGreaterThan(0);
    for (const draw of draws) {
      expect(draw.subdiv).toBe(1);
      expect(draw.indices).toBe(buildChunkIndices(1).length);
    }
  });

  it('packs Blend, Gouraud, HorizontalDeformation and the roughness gains', () => {
    const fake = fakeGl();
    const renderer = Renderer.create(fakeCanvas(fake.gl))!;
    const document = sceneLooking([2000, -2000, 1500], [2000, 2000, 0]);
    document.settings = {
      ...document.settings,
      gouraud: 1,
      blend: 0,
      horizontal_deformation: 0,
      fractal_texture_depth: 6,
      texture_large_roughness: 100,
      texture_small_roughness: 50,
    };
    renderer.setScene(document, grid(16, 16));
    renderer.render({ width: 64, height: 48, target: 'preview' });
    const block = () => {
      const data = fake.calls
        .filter(([name]) => name === 'bufferSubData')
        .at(-1)![1][2] as Float32Array;
      return {
        quality: [...data.slice(PER_FRAME_OFFSETS.uQuality!, PER_FRAME_OFFSETS.uQuality! + 4)],
        detail: [...data.slice(PER_FRAME_OFFSETS.uDetail!, PER_FRAME_OFFSETS.uDetail! + 4)],
      };
    };
    expect(block().quality).toEqual([1, 0, 0, 1]);
    expect(block().detail).toEqual([100, 93, 86, 0]);

    document.settings = {
      ...document.settings,
      gouraud: 0,
      blend: 1,
      horizontal_deformation: 1,
      fractal_texture_depth: 0,
    };
    renderer.setScene(document, grid(16, 16));
    renderer.render({ width: 64, height: 48, target: 'preview' });
    expect(block().quality).toEqual([0, 1, 1, 0]);
  });

  it('packs the working-area elevation range for the leaf zone picker', () => {
    const fake = fakeGl();
    const renderer = Renderer.create(fakeCanvas(fake.gl))!;
    const document = sceneLooking([2000, -2000, 1500], [2000, 2000, 0]);
    // A ramp: the working area (cols/rows 0..=16) spans 0..176; the minimum
    // skips the 0 sample like the expected post-scan (generation.md rule 12).
    renderer.setScene(
      document,
      grid(16, 16, (col, row) => col * 10 + row),
    );
    renderer.render({ width: 64, height: 48, target: 'preview' });
    const data = fake.calls
      .filter(([name]) => name === 'bufferSubData')
      .at(-1)![1][2] as Float32Array;
    const at = PER_FRAME_OFFSETS.uZoneParams!;
    expect([...data.slice(at, at + 4)]).toEqual([1, 176, 0, 0]);
  });

  /**
   * T4 / terrain.md rule 8: Enlarge halves the cells, Shrink doubles them, and
   * the renderer must place the grid with that derived spacing. The document's
   * `grid_spacing` stays the base — writing the derived value back would apply
   * the resize a second time when a saved scene re-derives its grid on load.
   */
  it('places the grid with the edit-derived spacing, not the document base', () => {
    const fake = fakeGl();
    const renderer = Renderer.create(fakeCanvas(fake.gl))!;
    const base = sceneLooking([2000, -2000, 1500], [2000, 2000, 0]);
    const uniforms = () => {
      const data = fake.calls
        .filter(([name]) => name === 'bufferSubData')
        .at(-1)![1][2] as Float32Array;
      const at = PER_FRAME_OFFSETS.uGridParams!;
      return [...data.slice(at, at + 2)];
    };

    const enlarged: SceneDocument = {
      ...base,
      terrain: {
        ...base.terrain,
        edits: [{ kind: 'enlargeAll', interpolate: false }],
      },
    };
    expect(enlarged.settings.grid_spacing.slice(0, 2)).toEqual([30, 30]);
    renderer.setScene(enlarged, grid(64, 64));
    renderer.render({ width: 64, height: 48, target: 'preview' });
    expect(uniforms()).toEqual([15, 15]);

    // A non-square base keeps its ratio: Shrink doubles each axis.
    const shrunk: SceneDocument = {
      ...base,
      settings: { ...base.settings, grid_spacing: [20, 40, 1] },
      terrain: { ...base.terrain, edits: [{ kind: 'shrink', autoSize: false }] },
    };
    renderer.setScene(shrunk, grid(64, 64));
    renderer.render({ width: 64, height: 48, target: 'preview' });
    expect(uniforms()).toEqual([40, 80]);
  });
});
