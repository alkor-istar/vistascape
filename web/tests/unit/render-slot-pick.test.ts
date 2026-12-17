/**
 * Slot readback and the preview's frame capture (usability plan U0):
 * the nearest-sample slot frame of a final render (`SlotFrame`),
 * `Renderer.pickSlot` for one preview pixel, and `Preview.captureFrame`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { Preview } from '@/render/preview';
import { Renderer } from '@/render/renderer';
import { SlotFrame } from '@/render/slotFrame';
import { tileGrid, type RenderTile } from '@/render/tiles';

type Call = [string, unknown[]];

/** Enough of a WebGL2 context for `Renderer.create` to succeed. */
function fakeGl() {
  const calls: Call[] = [];
  const constants = new Map<string, number>();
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
    getError: () => 0,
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
          if (prop.startsWith('create')) return { id: calls.length, kind: prop, args };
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
  Object.defineProperty(canvas, 'getBoundingClientRect', {
    value: () => ({ width: 320, height: 240, top: 0, left: 0, right: 320, bottom: 240 }),
  });
  return canvas;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** A frame whose slot at top-down pixel (x, y) is `y * width + x`, as tiles. */
function tilesFor(frameWidth: number, frameHeight: number, limit: number) {
  const tiles = tileGrid(frameWidth, frameHeight, limit);
  return tiles.map((tile) => {
    // Bottom-up rows, one byte per pixel; overhang beyond the frame is 255.
    const bytes = new Uint8Array(tile.width * tile.height).fill(255);
    for (let row = 0; row < tile.height; row += 1) {
      for (let col = 0; col < tile.width; col += 1) {
        const x = tile.x + col;
        const yTop = frameHeight - 1 - (tile.y + row);
        if (x < frameWidth && yTop >= 0)
          bytes[row * tile.width + col] = (yTop * frameWidth + x) % 251;
      }
    }
    return { tile, bytes };
  });
}

describe('SlotFrame', () => {
  it('copies the frame when there is no supersampling, in any tile order and size', () => {
    for (const [width, height, limit] of [
      [8, 6, 8],
      [8, 6, 3],
      [7, 5, 4],
    ] as const) {
      const frame = new SlotFrame(width, height, 1);
      for (const { tile, bytes } of tilesFor(width, height, limit).reverse()) {
        frame.addTile(tile, bytes);
      }
      for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
          expect(frame.output[y * width + x]).toBe((y * width + x) % 251);
        }
      }
    }
  });

  it('takes the centre sample of each supersample block, never an average', () => {
    const outWidth = 4;
    const outHeight = 3;
    for (const factor of [2, 4]) {
      const frameWidth = outWidth * factor;
      const frameHeight = outHeight * factor;
      const frame = new SlotFrame(outWidth, outHeight, factor);
      for (const { tile, bytes } of tilesFor(frameWidth, frameHeight, 5))
        frame.addTile(tile, bytes);
      const centre = Math.floor(factor / 2);
      for (let y = 0; y < outHeight; y += 1) {
        for (let x = 0; x < outWidth; x += 1) {
          const sx = x * factor + centre;
          const sy = y * factor + centre;
          expect(frame.output[y * outWidth + x]).toBe((sy * frameWidth + sx) % 251);
        }
      }
    }
  });
});

describe('Renderer.pickSlot', () => {
  const sceneReady = (renderer: Renderer, drawTile: ReturnType<typeof vi.fn>) => {
    const internals = renderer as unknown as Record<string, unknown>;
    internals.scene = {};
    internals.drawTile = drawTile;
  };

  it('draws a 1x1 tile at the flipped pixel and returns its slot byte', () => {
    const renderer = Renderer.create(fakeCanvas(fakeGl().gl))!;
    const drawTile = vi.fn((_tile: RenderTile, ..._rest: unknown[]) => ({
      pixels: new Uint8Array(4),
      sources: new Uint8Array([42]),
    }));
    sceneReady(renderer, drawTile);
    expect(renderer.pickSlot(10.7, 3, 64, 48)).toBe(42);
    const tile = drawTile.mock.calls[0]![0];
    expect(tile).toEqual({ frameWidth: 64, frameHeight: 48, x: 10, y: 44, width: 1, height: 1 });
    // The slot attachment is always read (the `readSlots` flag).
    expect(drawTile.mock.calls[0]![5]).toBe(true);
  });

  it('returns null outside the frame, without a scene and during a final render', () => {
    const renderer = Renderer.create(fakeCanvas(fakeGl().gl))!;
    const drawTile = vi.fn(() => ({ pixels: new Uint8Array(4), sources: new Uint8Array([7]) }));
    expect(renderer.pickSlot(1, 1, 64, 48)).toBeNull();
    sceneReady(renderer, drawTile);
    expect(renderer.pickSlot(-1, 0, 64, 48)).toBeNull();
    expect(renderer.pickSlot(0, 48, 64, 48)).toBeNull();
    expect(renderer.pickSlot(64, 0, 64, 48)).toBeNull();
    (renderer as unknown as { finalRenderDepth: number }).finalRenderDepth = 1;
    expect(renderer.pickSlot(1, 1, 64, 48)).toBeNull();
    expect(drawTile).not.toHaveBeenCalled();
  });
});

describe('Preview.captureFrame', () => {
  function manualRaf() {
    let queued: FrameRequestCallback | null = null;
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      queued = callback;
      return 1;
    });
    vi.stubGlobal('cancelAnimationFrame', () => {
      queued = null;
    });
    return {
      step(now: number) {
        const callback = queued;
        queued = null;
        callback?.(now);
      },
    };
  }

  it('snapshots the canvas right after the next draw and forces that draw', async () => {
    const raf = manualRaf();
    const order: string[] = [];
    const bitmap = { width: 1, height: 1, close: () => undefined } as unknown as ImageBitmap;
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(() => {
        order.push('snapshot');
        return Promise.resolve(bitmap);
      }),
    );
    const preview = new Preview({ canvas: fakeCanvas(fakeGl().gl) });
    const renderer = preview.renderer!;
    const render = renderer.render.bind(renderer);
    vi.spyOn(renderer, 'render').mockImplementation((request) => {
      order.push('draw');
      return render(request);
    });
    preview.start();
    raf.step(0);
    // Idle now: nothing draws until the capture asks for it.
    order.length = 0;
    raf.step(16);
    expect(order).toEqual([]);

    const captured = preview.captureFrame();
    raf.step(32);
    expect(order).toEqual(['draw', 'snapshot']);
    await expect(captured).resolves.toBe(bitmap);
    preview.dispose();
  });

  it('rejects when the preview is disposed first', async () => {
    manualRaf();
    const preview = new Preview({ canvas: fakeCanvas(fakeGl().gl) });
    const captured = preview.captureFrame();
    preview.dispose();
    await expect(captured).rejects.toThrow(/disposed/);
    await expect(preview.captureFrame()).rejects.toThrow();
  });
});
