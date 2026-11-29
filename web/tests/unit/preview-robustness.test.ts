/**
 * Renderer robustness: the preview's rAF loop survives a throwing frame
 * (reported to `onError`, rate-limited), the preview stays off the context
 * while a tiled final render is in flight, and `compileProgram` frees the
 * vertex shader when the fragment shader fails.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { compileProgram } from '@/render/gpu/program';
import { FRAME_ERROR_REPORT_MS, Preview } from '@/render/preview';

type Call = [string, unknown[]];

/** Enough of a WebGL2 context for `Renderer.create` to succeed. */
function fakeGl(overrides: Record<string, (...args: unknown[]) => unknown> = {}) {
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
    ...overrides,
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

function makePreview(onError?: (message: string) => void) {
  const fake = fakeGl();
  const canvas = document.createElement('canvas');
  (canvas as unknown as { getContext: () => unknown }).getContext = () => fake.gl;
  Object.defineProperty(canvas, 'getBoundingClientRect', {
    value: () => ({ width: 320, height: 240, top: 0, left: 0, right: 320, bottom: 240 }),
  });
  const preview = new Preview({ canvas, onError });
  expect(preview.renderer).not.toBeNull();
  return { preview, fake };
}

/** A manual rAF: `step(now)` runs the queued callback. */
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
    step(now: number): boolean {
      const callback = queued;
      queued = null;
      callback?.(now);
      return queued !== null;
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('preview loop robustness', () => {
  it('keeps the loop alive when a frame throws and rate-limits the report', () => {
    const raf = manualRaf();
    const errors: string[] = [];
    const { preview } = makePreview((message) => errors.push(message));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let throws = true;
    let frames = 0;
    (preview as unknown as { frame: (now: number) => void }).frame = () => {
      frames += 1;
      if (throws) throw new Error('cannot create a buffer');
    };
    preview.start();
    // Every throwing frame reschedules the next one.
    expect(raf.step(0)).toBe(true);
    expect(raf.step(16)).toBe(true);
    expect(raf.step(32)).toBe(true);
    // Reported once, not once per frame.
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('cannot create a buffer');
    // Reported again after the window.
    expect(raf.step(FRAME_ERROR_REPORT_MS + 1)).toBe(true);
    expect(errors).toHaveLength(2);
    // And the loop keeps drawing once the fault clears.
    throws = false;
    expect(raf.step(FRAME_ERROR_REPORT_MS + 20)).toBe(true);
    expect(frames).toBe(5);
    expect(errors).toHaveLength(2);
    preview.stop();
    expect(raf.step(FRAME_ERROR_REPORT_MS + 40)).toBe(false);
    preview.dispose();
  });

  it('neither pushes the scene nor draws while a final render is in flight', () => {
    const { preview } = makePreview();
    const renderer = preview.renderer!;
    const setScene = vi.spyOn(renderer, 'setScene');
    const render = vi.spyOn(renderer, 'render');
    const frame = (now: number) =>
      (preview as unknown as { frame: (now: number) => void }).frame(now);
    let active = true;
    Object.defineProperty(renderer, 'finalRenderActive', { get: () => active });
    frame(0);
    frame(16);
    expect(setScene).not.toHaveBeenCalled();
    expect(render).not.toHaveBeenCalled();
    // Once it finishes the preview catches up and redraws.
    active = false;
    frame(32);
    expect(setScene).toHaveBeenCalledTimes(1);
    expect(render).toHaveBeenCalledTimes(1);
    preview.dispose();
  });
});

describe('compileProgram', () => {
  it('deletes the vertex shader when the fragment shader fails to compile', () => {
    const fake = fakeGl({
      getShaderParameter: (shader) => {
        const created = shader as { args: unknown[] };
        // The fragment shader is the second one created.
        return created.args[0] !== fake.gl.FRAGMENT_SHADER;
      },
      getShaderInfoLog: () => 'ERROR: 0:1: syntax error',
    });
    expect(() => compileProgram(fake.gl, 'broken', 'void main(){}', 'void main(){')).toThrow(
      /fragment shader failed to compile/,
    );
    const created = fake.calls
      .filter(([name]) => name === 'createShader')
      .map((_call, index) => index);
    expect(created).toHaveLength(2);
    const deleted = fake.calls.filter(([name]) => name === 'deleteShader');
    // Both shaders freed: the failed fragment one and the orphaned vertex one.
    expect(deleted).toHaveLength(2);
    expect(fake.calls.some(([name]) => name === 'createProgram')).toBe(false);
  });
});
