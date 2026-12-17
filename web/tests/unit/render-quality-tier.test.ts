// @vitest-environment node
/**
 * The GPU quality tier (`render/gpu/device.ts`): derived from the context's
 * capabilities only, re-derived after a context restore, and picked per
 * feature with `tierValue`. It never touches the scene document.
 */
import { describe, expect, it } from 'vitest';

import {
  GpuDevice,
  QUALITY_TIERS,
  qualityTierOf,
  tierValue,
  type QualityTierInputs,
} from '@/render/gpu/device';

const HIGH: QualityTierInputs = {
  maxTextureSize: 16384,
  maxTextureImageUnits: 16,
  halfFloatRenderable: true,
  colorBufferFloat: true,
  floatLinear: true,
};

describe('qualityTierOf', () => {
  it('is high with large textures, float targets and float filtering', () => {
    expect(qualityTierOf(HIGH)).toBe('high');
    expect(qualityTierOf({ ...HIGH, maxTextureSize: 8192 })).toBe('high');
  });

  it('is mid without float filtering, 32-bit float targets or 8192² textures', () => {
    expect(qualityTierOf({ ...HIGH, floatLinear: false })).toBe('mid');
    expect(qualityTierOf({ ...HIGH, colorBufferFloat: false })).toBe('mid');
    expect(qualityTierOf({ ...HIGH, maxTextureSize: 4096 })).toBe('mid');
  });

  it('is low without renderable half floats, 4096² textures or 16 units', () => {
    expect(qualityTierOf({ ...HIGH, colorBufferFloat: false, halfFloatRenderable: false })).toBe(
      'low',
    );
    expect(qualityTierOf({ ...HIGH, maxTextureSize: 2048 })).toBe('low');
    expect(qualityTierOf({ ...HIGH, maxTextureImageUnits: 8 })).toBe('low');
  });

  it('never rises when a capability drops', () => {
    const rank = (inputs: QualityTierInputs) => QUALITY_TIERS.indexOf(qualityTierOf(inputs));
    const drops: Partial<QualityTierInputs>[] = [
      { maxTextureSize: 4096 },
      { maxTextureSize: 2048 },
      { maxTextureImageUnits: 15 },
      { halfFloatRenderable: false },
      { colorBufferFloat: false },
      { floatLinear: false },
    ];
    // Lower `inputs` by `drop`: a number can only shrink, a flag only clear.
    const lower = (inputs: QualityTierInputs, drop: Partial<QualityTierInputs>) => {
      const out = { ...inputs };
      for (const [key, value] of Object.entries(drop) as [keyof QualityTierInputs, never][]) {
        out[key] = (
          typeof value === 'number' ? Math.min(out[key] as number, value) : value
        ) as never;
      }
      return out;
    };
    for (const first of drops) {
      for (const second of drops) {
        const one = lower(HIGH, first);
        expect(rank(lower(one, second))).toBeLessThanOrEqual(rank(one));
      }
    }
  });
});

describe('tierValue', () => {
  it('picks the value for the tier', () => {
    const cascades = { low: 2, mid: 3, high: 4 } as const;
    expect(QUALITY_TIERS.map((tier) => tierValue(tier, cascades))).toEqual([2, 3, 4]);
  });
});

/** A WebGL2 stand-in that answers the capability queries. */
function fakeContext(limits: Record<number, number>, extensions: Set<string>) {
  return {
    MAX_TEXTURE_SIZE: 1,
    MAX_ARRAY_TEXTURE_LAYERS: 2,
    MAX_RENDERBUFFER_SIZE: 3,
    MAX_SAMPLES: 4,
    MAX_TEXTURE_IMAGE_UNITS: 5,
    RENDERER: 6,
    getParameter: (name: number) => limits[name] ?? 'renderer',
    getExtension: (name: string) => (extensions.has(name) ? {} : null),
    isContextLost: () => false,
  };
}

function fakeCanvas(gl: unknown) {
  const listeners = new Map<string, (event: Event) => void>();
  return {
    canvas: {
      getContext: () => gl,
      addEventListener: (type: string, listener: (event: Event) => void) =>
        listeners.set(type, listener),
      removeEventListener: () => undefined,
    } as unknown as HTMLCanvasElement,
    fire: (type: string) => listeners.get(type)?.({ preventDefault: () => undefined } as Event),
  };
}

describe('GpuDevice.qualityTier', () => {
  it('derives the tier from the context and again after a restore', () => {
    const limits: Record<number, number> = { 1: 16384, 2: 2048, 3: 16384, 4: 4, 5: 16 };
    const extensions = new Set([
      'EXT_color_buffer_float',
      'OES_texture_float_linear',
      'EXT_color_buffer_half_float',
    ]);
    const { canvas, fire } = fakeCanvas(fakeContext(limits, extensions));
    const device = GpuDevice.create(canvas)!;
    expect(device.capabilities).toMatchObject({
      maxTextureSize: 16384,
      maxTextureImageUnits: 16,
      colorBufferFloat: true,
      halfFloatRenderable: true,
      floatLinear: true,
    });
    expect(device.qualityTier).toBe('high');

    // The restored context lost the float extensions: half floats only.
    extensions.delete('EXT_color_buffer_float');
    extensions.delete('OES_texture_float_linear');
    fire('webglcontextlost');
    fire('webglcontextrestored');
    expect(device.capabilities.halfFloatRenderable).toBe(true);
    expect(device.qualityTier).toBe('mid');

    extensions.clear();
    fire('webglcontextrestored');
    expect(device.qualityTier).toBe('low');
    device.dispose();
  });
});
