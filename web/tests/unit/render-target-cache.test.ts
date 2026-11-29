/**
 * RV11: the final render's target cache keys on the colour-format option, not
 * just the size. A `halfFloat: false` render after an RGBA16F one (or the
 * reverse) at the same size must get a target in its own format instead of
 * silently reusing the other's.
 */
import { describe, expect, it } from 'vitest';

import { Renderer } from '@/render/renderer';

type Call = [string, unknown[]];

/** A WebGL2 stand-in that advertises half-float colour and records calls. */
function fakeGl() {
  const calls: Call[] = [];
  const constants = new Map<string, number>();
  const handlers: Record<string, (...args: unknown[]) => unknown> = {
    isContextLost: () => false,
    getParameter: () => 4096,
    // `EXT_color_buffer_half_float` makes RGBA16F renderable; any truthy
    // object is enough for `halfFloatRenderable`.
    getExtension: () => ({}),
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
        if (typeof prop !== 'string') return undefined;
        if (prop === 'INVALID_INDEX') return 0xffffffff;
        if (prop === 'NO_ERROR') return 0;
        if (/^[A-Z0-9_]+$/.test(prop)) {
          if (!constants.has(prop)) constants.set(prop, constants.size + 1);
          return constants.get(prop);
        }
        return (...args: unknown[]) => {
          calls.push([prop, args]);
          if (prop.startsWith('create')) return { id: calls.length };
          return handlers[prop]?.(...args);
        };
      },
    },
  ) as unknown as WebGL2RenderingContext;
  const count = (name: string) => calls.filter(([n]) => n === name).length;
  // Resolve FRAMEBUFFER_COMPLETE before any check reads it through the handler.
  void gl.FRAMEBUFFER_COMPLETE;
  return { gl, count };
}

function fakeCanvas(gl: WebGL2RenderingContext): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  (canvas as unknown as { getContext: () => unknown }).getContext = () => gl;
  return canvas;
}

/** `ensureTarget` is private; the cache decision is what this file pins. */
interface TargetCache {
  ensureTarget(width: number, height: number, halfFloat: boolean): { format: string };
}

describe('final render target cache (RV11)', () => {
  it('recreates the target when the half-float option changes at the same size', () => {
    const fake = fakeGl();
    const renderer = Renderer.create(fakeCanvas(fake.gl))!;
    const cache = renderer as unknown as TargetCache;

    const rgb16f = cache.ensureTarget(64, 48, true);
    expect(rgb16f.format).toBe('rgba16f');
    // Same options, same size: reuse (no allocation).
    const reused = cache.ensureTarget(64, 48, true);
    expect(reused).toBe(rgb16f);
    expect(fake.count('createFramebuffer')).toBe(1);

    const rgba8 = cache.ensureTarget(64, 48, false);
    expect(rgba8).not.toBe(rgb16f);
    expect(rgba8.format).toBe('rgba8');
    expect(fake.count('createFramebuffer')).toBe(2);
    // The old target was released, not leaked.
    expect(fake.count('deleteFramebuffer')).toBe(1);

    // And back: an RGBA16F request must not reuse the RGBA8 target.
    const again = cache.ensureTarget(64, 48, true);
    expect(again).not.toBe(rgba8);
    expect(again.format).toBe('rgba16f');
    expect(fake.count('createFramebuffer')).toBe(3);

    renderer.dispose();
  });

  it('still reallocates when the size changes', () => {
    const fake = fakeGl();
    const renderer = Renderer.create(fakeCanvas(fake.gl))!;
    const cache = renderer as unknown as TargetCache;
    const first = cache.ensureTarget(64, 48, false);
    const second = cache.ensureTarget(65, 48, false);
    expect(second).not.toBe(first);
    expect(fake.count('createFramebuffer')).toBe(2);
    renderer.dispose();
  });
});
