/**
 * Tiled final renders (M8 step 6): the tile projection transform, the
 * bottom-up → top-down tile copy, box downsampling, the RGBA16F → RGBA8
 * conversion and its fallback, progress/cancel, and the end-to-end check that
 * a tiled render equals the single-pass render.
 *
 * The fake WebGL2 context does not rasterise: for every pixel it solves the
 * uploaded view-projection matrix for the view-space ray through that pixel
 * and writes a smooth function of the ray. That makes the comparison a real
 * test of the tile transform — if the tile's matrix or viewport were wrong,
 * the two images would sample different rays and differ.
 */
import { describe, expect, it, vi } from 'vitest';

import type * as SkyModule from '@/render/sky';

/** The `linearOutput` argument of every `setSkyUniforms` call (HDR wiring). */
const skyLinear = vi.hoisted(() => [] as boolean[]);
vi.mock('@/render/sky', async (importOriginal) => {
  const actual = await importOriginal<typeof SkyModule>();
  return {
    ...actual,
    setSkyUniforms: (...args: Parameters<typeof actual.setSkyUniforms>) => {
      skyLinear.push(args[3] === true);
      actual.setSkyUniforms(...args);
    },
  };
});

import { createDefaultDocument, type SceneDocument } from '@/scene/document';
import type { TerrainGrid } from '@/scene/terrain';
import { PER_FRAME_OFFSETS } from '@/render/gpu/uniforms';
import {
  createRenderTarget,
  halfFloatRenderable,
  halfFloatToRgba8,
  halfToFloat,
  RenderTarget,
} from '@/render/gpu/resources';
import { resolveFeatures } from '@/render/features';
import { effectiveSupersample, Renderer } from '@/render/renderer';
import {
  copyTileIntoTopDown,
  downsampleBox,
  tileFrustumPlanes,
  tileGrid,
  tileViewProjection,
  type RenderTile,
} from '@/render/tiles';
import {
  aabbInFrustum,
  cameraFrame,
  integerFrame,
  pixelRay,
  transformPoint,
  viewProjection,
  withIntegerFrame,
  type Vec3,
} from '@/render/camera';

type Call = [string, unknown[]];

/**
 * The smooth "scene" the fake rasteriser draws, as a function of the world
 * ground position (metres). Continuous in both axes, so a wrong tile transform
 * shows up as a colour difference rather than as an unrelated constant.
 */
function groundColour(x: number, y: number): [number, number, number] {
  return [
    128 + 60 * Math.sin(x / 500),
    128 + 60 * Math.sin(y / 400),
    128 + 40 * Math.sin((x + y) / 700),
  ];
}

/**
 * A WebGL2 stand-in. `readPixels` fills the buffer by solving the
 * view-projection matrix last uploaded to the per-frame uniform block for the
 * world point where each pixel's ray crosses the `z = 0` ground plane, so the
 * output is a function of the matrix and viewport the renderer set — exactly
 * what the tile transform has to get right.
 */
function fakeGl() {
  const calls: Call[] = [];
  // Pre-seeded so the handlers can answer with the same values the renderer
  // compares against (`NO_ERROR`, the sync status) before those constants are
  // first read through the proxy.
  const constants = new Map<string, number>([
    ['NO_ERROR', 0],
    ['SYNC_STATUS', 0x9114],
    ['SIGNALED', 0x9119],
  ]);
  const state = {
    lost: false,
    nextId: 1,
    viewport: [0, 0, 1, 1] as [number, number, number, number],
    viewProj: new Float32Array(16),
    extensions: new Set<string>(),
    /** The last PBO bound (`RenderTarget.beginReadPixels`), with its storage. */
    packBuffer: null as { storage?: Uint8Array } | null,
    /** Hold every fence unsignalled (a long rasterization). */
    syncPending: false,
  };
  const handlers = {
    isContextLost: () => state.lost,
    getParameter: () => 4096,
    getError: () => constants.get('NO_ERROR'),
    fenceSync: () => ({ id: state.nextId++, kind: 'fence' }),
    // A lost context answers null, never SIGNALED (WebGL 2 §5.14.3).
    getSyncParameter: () => (state.lost || state.syncPending ? null : constants.get('SIGNALED')),
    bindBuffer: (target: unknown, buffer: unknown) => {
      if (target === constants.get('PIXEL_PACK_BUFFER') && buffer) {
        state.packBuffer = buffer as { storage?: Uint8Array };
      }
    },
    bufferData: (target: unknown, data: unknown) => {
      if (target === constants.get('PIXEL_PACK_BUFFER') && state.packBuffer) {
        const bytes = typeof data === 'number' ? data : (data as ArrayBufferView).byteLength;
        state.packBuffer.storage = new Uint8Array(bytes);
      }
    },
    getBufferSubData: (_target: unknown, offset: number, destination: Uint8Array) => {
      const source = state.packBuffer?.storage;
      if (!source) throw new Error('getBufferSubData without a pixel-pack buffer');
      destination.set(source.subarray(offset, offset + destination.byteLength));
    },
    getExtension: (name: unknown) =>
      state.extensions.has(String(name)) ? { name: String(name) } : null,
    getShaderParameter: () => true,
    getProgramParameter: () => true,
    getUniformLocation: (_program: unknown, name: string) => ({ name }),
    getAttribLocation: () => 0,
    getUniformBlockIndex: () => 0,
    checkFramebufferStatus: () => constants.get('FRAMEBUFFER_COMPLETE'),
    viewport: (x: number, y: number, width: number, height: number) => {
      state.viewport = [x, y, width, height];
    },
    bufferSubData: (_target: unknown, _offset: unknown, data: Float32Array) => {
      state.viewProj = new Float32Array(
        data.slice(PER_FRAME_OFFSETS.uViewProj!, PER_FRAME_OFFSETS.uViewProj! + 16),
      );
    },
    readPixels: (
      _x: number,
      _y: number,
      width: number,
      height: number,
      _format: unknown,
      _type: unknown,
      out: Uint8Array | number,
    ) => {
      // Either the client-memory form (`out` is the destination) or the
      // pixel-pack form the async readback uses (`out` is byte offset 0 into
      // the bound PBO).
      const pixels =
        typeof out === 'number' ? state.packBuffer?.storage : (out as Uint8Array | undefined);
      if (!pixels) throw new Error('readPixels into a missing buffer');
      const m = state.viewProj;
      const [vx0, vy0, vw, vh] = state.viewport;
      for (let row = 0; row < height; row += 1) {
        for (let column = 0; column < width; column += 1) {
          // Clip coordinates of the pixel centre inside the bound viewport.
          // GL maps clip → window as `x = vx0 + (clipX + 1)·vw/2`.
          const clipX = (2 * (column + 0.5 - vx0)) / vw - 1;
          const clipY = (2 * (row + 0.5 - vy0)) / vh - 1;
          // The world point on the z = 0 plane whose NDC is (clipX, clipY):
          //   (m0 − clipX·m3)·x + (m4 − clipX·m7)·y = clipX·m15 − m12
          //   (m1 − clipY·m3)·x + (m5 − clipY·m7)·y = clipY·m15 − m13
          const a = m[0]! - clipX * m[3]!;
          const b = m[4]! - clipX * m[7]!;
          const c = m[1]! - clipY * m[3]!;
          const d = m[5]! - clipY * m[7]!;
          const e = clipX * m[15]! - m[12]!;
          const f = clipY * m[15]! - m[13]!;
          const determinant = a * d - b * c;
          const x = (e * d - b * f) / determinant;
          const y = (a * f - e * c) / determinant;
          const [r, g, bl] = groundColour(x, y);
          const index = (row * width + column) * 4;
          pixels[index] = Math.round(r);
          pixels[index + 1] = Math.round(g);
          pixels[index + 2] = Math.round(bl);
          pixels[index + 3] = 255;
        }
      }
    },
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
          const handler = (
            handlers as unknown as Record<string, ((...args: unknown[]) => unknown) | undefined>
          )[prop];
          return handler?.(...args);
        };
      },
    },
  ) as unknown as WebGL2RenderingContext;
  return { gl, calls, state };
}

function fakeCanvas(gl: WebGL2RenderingContext): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  (canvas as unknown as { getContext: () => unknown }).getContext = () => gl;
  return canvas;
}

function grid(width: number, height: number): TerrainGrid {
  return { width, height, data: new Int16Array((width + 2) * (height + 2)) };
}

function sceneDocument(): SceneDocument {
  const document = createDefaultDocument();
  return {
    ...document,
    settings: {
      ...document.settings,
      camera_position: [2000, -2000, 1500],
      target_position: [2000, 2000, 0],
      bank: 0,
      focal_length: 2,
      image_size: [300, 200],
      grid_spacing: [30, 30],
      render_range: 0,
      bbox: [0, 0, 0, 0, 0],
      // The geometry tests below compare 1× frames: antialiasing would render
      // at 2× (decision 9) and the pixel dither would add noise. Tests that
      // exercise either override these two.
      antialiasing: 0,
      pixel_dither: [0, 2],
      // Only the terrain: the atmosphere passes would upload their own
      // matrices and the pixel function only models the terrain frame.
      sky: 0,
      horizon: 0,
      clouds: 0,
      stars_moon: [0, 0],
    },
  } as unknown as SceneDocument;
}

function rendererFor(settings: Partial<SceneDocument['settings']> = {}) {
  const fake = fakeGl();
  const renderer = Renderer.create(fakeCanvas(fake.gl))!;
  const document = sceneDocument();
  renderer.setScene({ ...document, settings: { ...document.settings, ...settings } }, grid(32, 32));
  // The fake resolves FRAMEBUFFER_COMPLETE lazily; touch it first.
  void fake.gl.FRAMEBUFFER_COMPLETE;
  return { fake, renderer };
}

/** Mean and maximum absolute channel difference of two RGBA buffers. */
function imageDifference(a: Uint8Array, b: Uint8Array): { mean: number; max: number } {
  expect(a.length).toBe(b.length);
  let sum = 0;
  let max = 0;
  for (let index = 0; index < a.length; index += 1) {
    const delta = Math.abs(a[index]! - b[index]!);
    sum += delta;
    if (delta > max) max = delta;
  }
  return { mean: sum / a.length, max };
}

describe('tile grid', () => {
  it('covers the frame with uniform tiles no larger than the limit', () => {
    const tiles = tileGrid(300, 200, 128);
    expect(tiles).toHaveLength(6);
    for (const tile of tiles) {
      expect(tile.width).toBeLessThanOrEqual(128);
      expect(tile.height).toBeLessThanOrEqual(128);
      expect([tile.frameWidth, tile.frameHeight]).toEqual([300, 200]);
    }
    // Every frame pixel is covered exactly once.
    const covered = new Set<string>();
    for (const tile of tiles) {
      for (let y = tile.y; y < Math.min(tile.y + tile.height, 200); y += 1) {
        for (let x = tile.x; x < Math.min(tile.x + tile.width, 300); x += 1) {
          covered.add(`${x},${y}`);
        }
      }
    }
    expect(covered.size).toBe(300 * 200);
  });

  it('is one tile when the frame fits', () => {
    expect(tileGrid(300, 200, 4096)).toEqual([
      { frameWidth: 300, frameHeight: 200, x: 0, y: 0, width: 300, height: 200 },
    ]);
  });
});

describe('tile projection transform', () => {
  const camera: Vec3 = [100, -300, 400];
  const target: Vec3 = [120, 500, 0];
  const frame = cameraFrame(camera, target, 0);
  const factor = 1.7;

  /** Where a world point lands (bottom-up, GL rows) in a tile's viewport. */
  function tilePixel(tile: RenderTile, point: Vec3): { x: number; y: number } {
    const matrix = tileViewProjection(
      viewProjection(camera, frame, factor, tile.frameWidth, tile.frameHeight),
      tile,
    );
    const [x, y, , w] = transformPoint(matrix, point);
    return {
      x: ((x / w + 1) * tile.width) / 2,
      y: ((y / w + 1) * tile.height) / 2,
    };
  }

  it('matches the single-pass crop offset for a full-frame tile', () => {
    for (const [width, height] of [
      [640, 480],
      [300, 300],
      [401, 600],
      [400, 301],
      [401, 601],
    ] as const) {
      const tile: RenderTile = {
        frameWidth: width,
        frameHeight: height,
        x: 0,
        y: 0,
        width,
        height,
      };
      // The single-pass matrix: the integer frame (⌊M/2⌋, ⌊(M−H)/2⌋) folded in.
      const single = withIntegerFrame(
        viewProjection(camera, frame, factor, width, height),
        width,
        height,
      );
      const viewport = integerFrame(width, height).viewport;
      const matrix = tileViewProjection(single, tile);
      for (const point of [
        [150, 400, 20],
        [80, 900, -30],
      ] as Vec3[]) {
        const [sx, sy, , sw] = transformPoint(single, point);
        const glX = viewport.x + ((sx / sw + 1) * viewport.width) / 2;
        const glY = viewport.y + ((sy / sw + 1) * viewport.height) / 2;
        const [tx, ty, , tw] = transformPoint(matrix, point);
        const tileX = ((tx / tw + 1) * width) / 2;
        const tileY = ((ty / tw + 1) * height) / 2;
        expect(tileX).toBeCloseTo(glX, 3);
        // Both are bottom-up rows of the same frame.
        expect(tileY).toBeCloseTo(glY, 3);
      }
    }
  });

  it('maps a 2×2 tile grid onto the full frame pixel for pixel', () => {
    const fullWidth = 400;
    const fullHeight = 300;
    const tiles = tileGrid(fullWidth, fullHeight, 200);
    expect(tiles).toHaveLength(4);
    const points: Vec3[] = [
      [150, 400, 20],
      [90, 700, -10],
      [200, 250, 60],
    ];
    for (const tile of tiles) {
      for (const point of points) {
        // The same point through the full frame's own viewport.
        const full = viewProjection(camera, frame, factor, fullWidth, fullHeight);
        const [fx, fy, , fw] = transformPoint(full, point);
        const m = Math.max(fullWidth, fullHeight);
        const fullX = ((fx / fw + 1) * m) / 2;
        const fullY = -Math.floor((m - fullHeight) / 2) + ((fy / fw + 1) * m) / 2;
        const local = tilePixel(tile, point);
        expect(local.x).toBeCloseTo(fullX - tile.x, 3);
        expect(local.y).toBeCloseTo(fullY - tile.y, 3);
      }
    }
  });
});

describe('tile frustum planes', () => {
  const camera: Vec3 = [100, -300, 400];
  const target: Vec3 = [120, 500, 0];
  const frame = cameraFrame(camera, target, 0);
  const factor = 1.7;
  const fullWidth = 400;
  const fullHeight = 300;
  const m = Math.max(fullWidth, fullHeight);
  const viewProj = viewProjection(camera, frame, factor, fullWidth, fullHeight);
  const tiles = tileGrid(fullWidth, fullHeight, 200);

  /** The world point on the `z = 0` ground plane under a full-frame pixel. */
  function groundPoint(x: number, y: number): Vec3 {
    const ray = pixelRay(x, y, camera, frame, factor, fullWidth, fullHeight);
    const t = -camera[2] / ray.direction[2];
    return [camera[0] + t * ray.direction[0], camera[1] + t * ray.direction[1], 0];
  }

  /** A point at a tile's centre, given in full-frame top-down pixels. */
  function tileCentre(tile: RenderTile): Vec3 {
    return groundPoint(tile.x + tile.width / 2, fullHeight - (tile.y + tile.height / 2));
  }

  it('contains the tile centre and rejects another tile’s centre', () => {
    expect(tiles).toHaveLength(4);
    for (const tile of tiles) {
      const planes = tileFrustumPlanes(viewProj, tile);
      const centre = tileCentre(tile);
      expect(aabbInFrustum(planes, centre, centre)).toBe(true);
      // The next tile in the grid is a rough half-frame away: clearly outside.
      const other = tiles[(tiles.indexOf(tile) + 1) % tiles.length]!;
      expect(aabbInFrustum(planes, tileCentre(other), tileCentre(other))).toBe(false);
    }
  });

  it('matches the tile’s projected NDC rectangle for a known camera', () => {
    // Sample points spread over the frame, avoiding the exact tile edges.
    const samples: [number, number][] = [];
    for (let row = 0; row < 8; row += 1) {
      for (let column = 0; column < 8; column += 1) {
        samples.push([(column + 0.37) * (fullWidth / 8), (row + 0.41) * (fullHeight / 8)]);
      }
    }
    for (const tile of tiles) {
      const planes = tileFrustumPlanes(viewProj, tile);
      // The full-frame NDC rectangle the tile's viewport shows (bottom-up y).
      const x0 = (2 * tile.x) / m - 1;
      const x1 = (2 * (tile.x + tile.width)) / m - 1;
      const y0 = (2 * tile.y - fullHeight) / m;
      const y1 = (2 * (tile.y + tile.height) - fullHeight) / m;
      for (const [pixelX, pixelY] of samples) {
        const point = groundPoint(pixelX, pixelY);
        const [clipX, clipY, , w] = transformPoint(viewProj, point);
        const inside = clipX / w >= x0 && clipX / w <= x1 && clipY / w >= y0 && clipY / w <= y1;
        expect(aabbInFrustum(planes, point, point), `pixel ${pixelX}, ${pixelY}`).toBe(inside);
      }
    }
  });
});

describe('tile copy', () => {
  it('flips bottom-up tile rows into the top-down frame', () => {
    // A 4×4 frame cut into four 2×2 tiles; each pixel is its own id.
    const frame = new Uint8Array(4 * 4 * 4);
    const tiles = tileGrid(4, 4, 2);
    for (const tile of tiles) {
      const pixels = new Uint8Array(tile.width * tile.height * 4);
      for (let row = 0; row < tile.height; row += 1) {
        for (let column = 0; column < tile.width; column += 1) {
          const x = tile.x + column;
          const bottomUp = tile.y + row;
          const index = (row * tile.width + column) * 4;
          pixels[index] = x;
          pixels[index + 1] = bottomUp;
          pixels[index + 2] = 0;
          pixels[index + 3] = 255;
        }
      }
      copyTileIntoTopDown(frame, tile, pixels);
    }
    for (let row = 0; row < 4; row += 1) {
      for (let column = 0; column < 4; column += 1) {
        const index = (row * 4 + column) * 4;
        expect(frame[index]).toBe(column);
        // Top-down row 0 is bottom-up row 3.
        expect(frame[index + 1]).toBe(3 - row);
      }
    }
  });

  it('drops the overhanging columns of a partial last tile', () => {
    const frame = new Uint8Array(3 * 2 * 4);
    const tile: RenderTile = { frameWidth: 3, frameHeight: 2, x: 2, y: 0, width: 2, height: 2 };
    const pixels = new Uint8Array(2 * 2 * 4).fill(7);
    copyTileIntoTopDown(frame, tile, pixels);
    // Column 2 is written, column 3 does not exist.
    expect(frame[(1 * 3 + 2) * 4]).toBe(7);
    expect(frame[(1 * 3 + 1) * 4]).toBe(0);
  });
});

describe('box downsample', () => {
  it('averages each 2×2 block', () => {
    const source = new Uint8Array([0, 0, 0, 255, 100, 0, 0, 255, 200, 0, 0, 255, 255, 0, 0, 255]);
    const out = downsampleBox(source, 1, 1, 2);
    expect(out).toHaveLength(4);
    // (0 + 100 + 200 + 255) / 4 = 138.75 → 139
    expect(Array.from(out)).toEqual([139, 0, 0, 255]);
  });

  it('is the identity at factor 1', () => {
    const source = new Uint8Array([1, 2, 3, 4]);
    expect(downsampleBox(source, 1, 1, 1)).toBe(source);
  });
});

describe('RGBA16F targets', () => {
  it('converts half floats to 8-bit with clamping', () => {
    expect(halfToFloat(0x0000)).toBe(0);
    expect(halfToFloat(0x3c00)).toBe(1);
    expect(halfToFloat(0x3800)).toBe(0.5);
    expect(halfToFloat(0xbc00)).toBe(-1);
    expect(halfToFloat(0x7c00)).toBe(Number.POSITIVE_INFINITY);
    const out = halfFloatToRgba8(
      // 0, 0.5, 1.0, 2.0 (clamped), −1 (clamped), NaN, 0.25, 0.75
      new Uint16Array([0x0000, 0x3800, 0x3c00, 0x4000, 0xbc00, 0x7e00, 0x3400, 0x3a00]),
    );
    expect(Array.from(out)).toEqual([0, 128, 255, 255, 0, 0, 64, 191]);
  });

  it('needs EXT_color_buffer_half_float or EXT_color_buffer_float', () => {
    const { gl, state } = fakeGl();
    expect(halfFloatRenderable(gl)).toBe(false);
    state.extensions.add('EXT_color_buffer_float');
    expect(halfFloatRenderable(gl)).toBe(true);
  });

  it('uses RGBA16F when available and RGBA8 when the framebuffer is incomplete', () => {
    const available = fakeGl();
    available.state.extensions.add('EXT_color_buffer_half_float');
    void available.gl.FRAMEBUFFER_COMPLETE;
    expect(createRenderTarget(available.gl, 4, 4, { halfFloat: true }).format).toBe('rgba16f');

    const incomplete = fakeGl();
    incomplete.state.extensions.add('EXT_color_buffer_half_float');
    // FRAMEBUFFER_COMPLETE is a distinct constant: make the half-float
    // attempt fail once, then succeed for the RGBA8 retry.
    const complete = incomplete.gl.FRAMEBUFFER_COMPLETE;
    let attempts = 0;
    const gl = new Proxy(incomplete.gl, {
      get(target, prop: string) {
        if (prop === 'checkFramebufferStatus') {
          return () => {
            attempts += 1;
            return attempts === 1 ? 0 : complete;
          };
        }
        return (target as unknown as Record<string, unknown>)[prop];
      },
    }) as WebGL2RenderingContext;
    expect(createRenderTarget(gl, 4, 4, { halfFloat: true }).format).toBe('rgba8');

    const plain = fakeGl();
    void plain.gl.FRAMEBUFFER_COMPLETE;
    expect(createRenderTarget(plain.gl, 4, 4, { halfFloat: true }).format).toBe('rgba8');
    expect(new RenderTarget(plain.gl, 4, 4).format).toBe('rgba8');
  });
});

describe('tiled final render', () => {
  it('equals the single-pass render with a forced small tile limit', () => {
    const single = rendererFor();
    const singlePass = single.renderer.renderImage(300, 200);
    expect(singlePass).not.toBeNull();
    expect([singlePass!.width, singlePass!.height]).toEqual([300, 200]);

    const tiled = rendererFor();
    const progress: number[] = [];
    const tiledPass = tiled.renderer.renderImage(300, 200, 'classic', {
      tileSize: 128,
      onProgress: (fraction) => progress.push(fraction),
    });
    expect(tiledPass).not.toBeNull();
    // One callback per tile, then the final 1.
    expect(progress).toHaveLength(7);
    expect(progress.at(-1)).toBe(1);
    // Six viewport changes, one per tile, each the tile's own size.
    const viewports = tiled.fake.calls
      .filter(([name]) => name === 'viewport')
      .map(([, args]) => args);
    expect(viewports.slice(-6)).toEqual([
      [0, 0, 100, 100],
      [0, 0, 100, 100],
      [0, 0, 100, 100],
      [0, 0, 100, 100],
      [0, 0, 100, 100],
      [0, 0, 100, 100],
    ]);

    const difference = imageDifference(singlePass!.rgba, tiledPass!.rgba);
    expect(difference.max).toBeLessThanOrEqual(2);
    expect(difference.mean).toBeLessThan(0.5);
  });

  /** R17: an odd frame's integer half-size and row shift must survive tiling. */
  it('equals the single-pass render for an odd frame', () => {
    const single = rendererFor({ image_size: [301, 201] });
    const singlePass = single.renderer.renderImage(301, 201);
    expect(singlePass).not.toBeNull();
    expect([singlePass!.width, singlePass!.height]).toEqual([301, 201]);

    const tiled = rendererFor({ image_size: [301, 201] });
    const tiledPass = tiled.renderer.renderImage(301, 201, 'classic', { tileSize: 128 });
    expect(tiledPass).not.toBeNull();

    const difference = imageDifference(singlePass!.rgba, tiledPass!.rgba);
    expect(difference.max).toBeLessThanOrEqual(2);
    expect(difference.mean).toBeLessThan(0.5);
  });

  it('supersamples at 2× and box-downsamples', () => {
    const { fake, renderer } = rendererFor();
    const result = renderer.renderImage(150, 100, 'classic', { supersample: 2 });
    expect(result).not.toBeNull();
    expect([result!.width, result!.height]).toEqual([150, 100]);
    expect(result!.rgba).toHaveLength(150 * 100 * 4);
    // The frame was drawn at 300×200 in one pass.
    const viewports = fake.calls.filter(([name]) => name === 'viewport').map(([, args]) => args);
    expect(viewports.at(-1)).toEqual([0, -50, 300, 300]);
  });

  it('reports progress and stops when cancelled', () => {
    const { renderer } = rendererFor();
    const progress: number[] = [];
    let tiles = 0;
    const result = renderer.renderImage(300, 200, 'classic', {
      tileSize: 128,
      onProgress: (fraction) => progress.push(fraction),
      isCancelled: () => {
        tiles += 1;
        return tiles > 2;
      },
    });
    expect(result).not.toBeNull();
    expect(result!.cancelled).toBe(true);
    expect(result!.rgba).toHaveLength(0);
    expect(progress).toHaveLength(2);
  });

  it('passes the requested features through the async single-pass path', async () => {
    const { renderer } = rendererFor();
    const requests: Array<{ features?: unknown }> = [];
    const target = renderer as unknown as {
      drawFrame: (request: { features?: unknown }, ...rest: unknown[]) => unknown;
    };
    const original = target.drawFrame.bind(renderer);
    target.drawFrame = (request, ...rest) => {
      requests.push(request);
      return original(request, ...rest);
    };
    // HDR off: the flags reach drawFrame as the very same object.
    const features = resolveFeatures(true, { hdrPipeline: false });
    const result = await renderer.renderImageAsync(100, 100, 'enhanced', { features });
    expect(result).not.toBeNull();
    expect(requests.at(-1)?.features).toBe(features);
    // HDR on, on a device whose target is not float (the test context): every
    // other flag passes through and the frame falls back to the in-shader curve.
    const hdr = resolveFeatures(true, { hdrPipeline: true });
    await renderer.renderImageAsync(100, 100, 'enhanced', { features: hdr });
    expect(requests.at(-1)?.features).toEqual({ ...hdr, hdrPipeline: false });
  });

  it('switches the physical sky to linear output exactly when the frame is HDR', () => {
    const { renderer } = rendererFor();
    const internals = renderer as unknown as {
      scene: unknown;
      drawFrame: (
        request: object,
        width: number,
        height: number,
        stats: object,
        scene: unknown,
      ) => void;
    };
    const stats = { width: 64, height: 64, chunks: 0, triangles: 0, trees: 0, empty: true };
    for (const hdr of [true, false, true]) {
      skyLinear.length = 0;
      internals.drawFrame(
        {
          width: 64,
          height: 64,
          target: 'final',
          mode: 'enhanced',
          features: resolveFeatures(true, { hdrPipeline: hdr }),
        },
        64,
        64,
        stats,
        internals.scene,
      );
      expect(skyLinear.length).toBeGreaterThan(0);
      expect(skyLinear.every((linear) => linear === hdr)).toBe(true);
    }
    // The preview on a device without half-float targets drops the flag, so
    // the sky stays display-encoded.
    skyLinear.length = 0;
    renderer.render({
      width: 64,
      height: 64,
      target: 'preview',
      mode: 'enhanced',
      features: resolveFeatures(true, { hdrPipeline: true }),
    });
    expect(skyLinear.length).toBeGreaterThan(0);
    expect(skyLinear.every((linear) => !linear)).toBe(true);
  });

  it('cancels the async form between tiles', async () => {
    const { renderer } = rendererFor();
    let cancelled = false;
    const result = await renderer.renderImageAsync(300, 200, 'classic', {
      tileSize: 128,
      onProgress: (fraction) => {
        if (fraction >= 0.5) cancelled = true;
      },
      isCancelled: () => cancelled,
    });
    expect(result!.cancelled).toBe(true);
  });

  it('renders the async form to the same pixels', async () => {
    const single = rendererFor();
    const singlePass = single.renderer.renderImage(300, 200);
    const tiled = rendererFor();
    const tiledPass = await tiled.renderer.renderImageAsync(300, 200, 'classic', {
      tileSize: 128,
    });
    expect(tiledPass!.cancelled).toBe(false);
    expect(imageDifference(singlePass!.rgba, tiledPass!.rgba).max).toBeLessThanOrEqual(2);
  });
});

describe('async final render isolation', () => {
  it('defers setScene until the render finishes, so every tile sees one scene', async () => {
    const reference = rendererFor();
    const expected = reference.renderer.renderImage(300, 200);
    const { renderer } = rendererFor();
    const moved = sceneDocument();
    const other = {
      ...moved,
      settings: { ...moved.settings, camera_position: [9000, -9000, 4000] },
    } as SceneDocument;
    let pushed = false;
    const pending = renderer.renderImageAsync(300, 200, 'classic', {
      tileSize: 128,
      onProgress: (fraction) => {
        // The preview pushes a new scene between tiles (an asset arriving).
        if (fraction < 1 && !pushed) {
          pushed = true;
          expect(renderer.finalRenderActive).toBe(true);
          renderer.setScene(other, grid(32, 32));
        }
      },
    });
    const result = await pending;
    expect(pushed).toBe(true);
    expect(result!.cancelled).toBe(false);
    // No seam: the frame equals the one rendered from the starting scene.
    expect(imageDifference(expected!.rgba, result!.rgba).max).toBeLessThanOrEqual(2);
    expect(renderer.finalRenderActive).toBe(false);
    // The deferred scene was applied afterwards: a fresh render shows it.
    const after = renderer.renderImage(300, 200);
    expect(imageDifference(expected!.rgba, after!.rgba).max).toBeGreaterThan(2);
  });

  it('fails instead of reporting success when the context is lost mid-render', async () => {
    const { renderer, fake } = rendererFor();
    const result = await renderer.renderImageAsync(300, 200, 'classic', {
      tileSize: 128,
      onProgress: (fraction) => {
        if (fraction < 1) fake.state.lost = true;
      },
    });
    expect(result).toBeNull();
    expect(renderer.finalRenderActive).toBe(false);
  });

  it('fails without allocating a new target when disposed between tiles', async () => {
    const { renderer, fake } = rendererFor();
    let framebuffersAtDispose = -1;
    const result = await renderer.renderImageAsync(300, 200, 'classic', {
      tileSize: 128,
      onProgress: (fraction) => {
        if (fraction < 1 && framebuffersAtDispose < 0) {
          renderer.dispose();
          framebuffersAtDispose = fake.calls.filter(([n]) => n === 'createFramebuffer').length;
        }
      },
    });
    expect(result).toBeNull();
    expect(fake.calls.filter(([n]) => n === 'createFramebuffer').length).toBe(
      framebuffersAtDispose,
    );
  });
});

describe('async readback abort', () => {
  /** Resolve after `turns` macrotasks (the readback polls once per task). */
  const turns = async (count: number) => {
    for (let index = 0; index < count; index += 1) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  };

  for (const tileSize of [undefined, 128]) {
    const form = tileSize ? 'tiled' : 'one-tile';
    it(`fails a ${form} render whose readback never signals once the context is lost`, async () => {
      const { renderer, fake } = rendererFor();
      fake.state.syncPending = true;
      const pending = renderer.renderImageAsync(300, 200, 'classic', { tileSize });
      await turns(3);
      expect(renderer.readbackPending).toBe(true);
      fake.state.lost = true;
      const result = await pending;
      expect(result).toBeNull();
      expect(renderer.finalRenderActive).toBe(false);
      expect(renderer.readbackPending).toBe(false);
    });
  }

  it('fails a pending readback across a restore and applies the deferred scene', async () => {
    const { renderer, fake } = rendererFor();
    fake.state.syncPending = true;
    const pending = renderer.renderImageAsync(300, 200);
    await turns(3);
    expect(renderer.readbackPending).toBe(true);
    // A scene push during the render is deferred.
    renderer.setScene(sceneDocument(), grid(32, 32));
    // Lost and restored between two polls: the fence is from the dead context.
    (renderer as unknown as { handleLost(): void; handleRestored(): void }).handleLost();
    (renderer as unknown as { handleRestored(): void }).handleRestored();
    const result = await pending;
    expect(result).toBeNull();
    expect(renderer.finalRenderActive).toBe(false);
    // The deferred scene was applied, so the restored renderer draws again.
    fake.state.syncPending = false;
    const after = await renderer.renderImageAsync(300, 200);
    expect(after).not.toBeNull();
    expect(after!.cancelled).toBe(false);
  });

  it('fails a pending readback when the renderer is disposed', async () => {
    const { renderer, fake } = rendererFor();
    fake.state.syncPending = true;
    const pending = renderer.renderImageAsync(300, 200);
    await turns(3);
    renderer.dispose();
    expect(await pending).toBeNull();
    expect(renderer.finalRenderActive).toBe(false);
  });
});

describe('antialiasing and pixel dither (decision 9)', () => {
  const lastViewport = (fake: ReturnType<typeof fakeGl>) => {
    const viewports = fake.calls.filter(([name]) => name === 'viewport').map(([, args]) => args);
    return viewports.at(-1);
  };

  it('takes the max of the 2× antialiasing factor and supersampling, never the product', () => {
    // AA on: 2× unless supersampling raises it.
    expect(effectiveSupersample(true, 1)).toBe(2);
    expect(effectiveSupersample(true, 2)).toBe(2);
    expect(effectiveSupersample(true, 4)).toBe(4);
    // AA off: supersampling alone decides (the `wet-aa-off` path stays sharp).
    expect(effectiveSupersample(false, 1)).toBe(1);
    expect(effectiveSupersample(false, 2)).toBe(2);
    expect(effectiveSupersample(false, 4)).toBe(4);
    expect(effectiveSupersample(false, 99)).toBe(4);
    expect(effectiveSupersample(false, Number.NaN)).toBe(1);
  });

  it('renders the final image at 2× when antialiasing is on and 1× when it is off', () => {
    const antialiased = rendererFor({ antialiasing: 1 });
    // The fake context is the low tier, whose default tile limit is 512; this
    // test is about the 2× frame, so pin the classic 800 px limit.
    antialiased.renderer.tileLimit = 800;
    const image = antialiased.renderer.renderImage(300, 200);
    expect([image!.width, image!.height]).toEqual([300, 200]);
    expect(lastViewport(antialiased.fake)).toEqual([0, -100, 600, 600]);

    // wet-aa-off: antialiasing 0 keeps the old 1× frame (and its sharp look).
    const sharp = rendererFor({ antialiasing: 0 });
    sharp.renderer.tileLimit = 800;
    sharp.renderer.renderImage(300, 200);
    expect(lastViewport(sharp.fake)).toEqual([0, -50, 300, 300]);

    // Supersampling 4 with AA off is 4×, not 8×. A 4096 px tile keeps the
    // 1200×800 frame in one pass, so the viewport is the single-pass one (the
    // default 800 px tile limit would split it; `tileSize` is the test seam).
    const wide = rendererFor({ antialiasing: 0 });
    wide.renderer.renderImage(300, 200, 'classic', { supersample: 4, tileSize: 4096 });
    expect(lastViewport(wide.fake)).toEqual([0, -200, 1200, 1200]);
  });

  it('applies the dither before the reduce, deterministically per seed', () => {
    const settings = { pixel_dither: [100, 2] as [number, number] };
    const { renderer } = rendererFor(settings);
    const first = renderer.renderImage(60, 40)!;
    const second = renderer.renderImage(60, 40)!;
    expect(imageDifference(first.rgba, second.rgba)).toEqual({ mean: 0, max: 0 });
    // A new frame seed changes the noise (the animation path).
    const nextFrame = renderer.renderImage(60, 40, 'classic', { ditherSeed: 7 })!;
    expect(imageDifference(first.rgba, nextFrame.rgba).max).toBeGreaterThan(0);
    // Amount 0 is the undithered frame, and differs from the dithered one.
    const undithered = rendererFor({ pixel_dither: [0, 2] }).renderer.renderImage(60, 40)!;
    expect(imageDifference(undithered.rgba, first.rgba).max).toBeGreaterThan(0);
  });

  it('keeps a tiled 2× frame the same size and applies the dither after assembly', () => {
    const settings = { antialiasing: 1, pixel_dither: [100, 2] as [number, number] };
    const single = rendererFor(settings).renderer.renderImage(200, 120)!;
    const tiled = rendererFor(settings).renderer.renderImage(200, 120, 'classic', {
      tileSize: 96,
    })!;
    expect([tiled.width, tiled.height]).toEqual([200, 120]);
    expect(tiled.rgba).toHaveLength(200 * 120 * 4);
    // The dither is a pure function of the assembled frame's pixel position,
    // so tiling only leaves the existing rasterisation tolerance.
    expect(imageDifference(single.rgba, tiled.rgba).max).toBeLessThanOrEqual(2);
  });
});
