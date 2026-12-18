/**
 * The device-aware quality tier (`render/gpu/tier.ts`) and its knob table.
 *
 * Pinned: the tier never exceeds the capability tier, a desktop gets the
 * capability tier back, each refinement input lowers it, and the `high` column
 * of the knob table is today's value (desktop output is unchanged).
 */
import { describe, expect, it } from 'vitest';

import { QUALITY_TIERS, type QualityTier } from '@/render/gpu/device';
import {
  ANISOTROPY_LIMITS,
  DPR_CAP,
  FINAL_TILE_LIMITS,
  MAX_GRID_EDGES,
  PREVIEW_DETAIL_BUDGET,
  SHADOW_MAP_SIZES,
  TEXTURE_MAX_EDGE,
  TREE_INSTANCE_CAPS,
  WARMUP_SLOW_MS,
  WARMUP_VERY_SLOW_MS,
  anisotropyLimit,
  classifyRenderer,
  deviceTier,
  dprCap,
  dynamicResLadder,
  finalTileLimit,
  maxGridEdge,
  minTier,
  previewDetailBudget,
  shadowMapEdge,
  stepTierDown,
  textureArrayMaxEdge,
  treeInstanceCap,
  type DeviceTierInputs,
} from '@/render/gpu/tier';
import { ANISOTROPY_CAP } from '@/render/gpu/textures';
import { DEFAULT_PREVIEW_DETAIL_TRIANGLE_BUDGET } from '@/render/previewDetail';
import { DEFAULT_FINAL_TILE_LIMIT } from '@/render/renderer';
import { SHADOW_MAP_FINAL, SHADOW_MAP_PREVIEW } from '@/render/shadow';
import { PREVIEW_INSTANCE_CAP } from '@/render/trees';
import { REDUCED_SCALE } from '@/render/preview';

const rank = (tier: QualityTier) => QUALITY_TIERS.indexOf(tier);

describe('classifyRenderer', () => {
  it.each([
    ['Adreno (TM) 610', 'adreno', 'low'],
    ['ANGLE (Qualcomm, Adreno (TM) 650, OpenGL ES 3.2)', 'adreno', 'mid'],
    ['Adreno (TM) 740', 'adreno', 'high'],
    ['Mali-G52 MC2', 'mali', 'low'],
    ['Mali-G78', 'mali', 'mid'],
    ['ANGLE (ARM, Mali-G715-Immortalis MC11, OpenGL ES 3.2)', 'mali', 'high'],
    ['Mali-T760', 'mali', 'low'],
    ['Samsung Xclipse 920', 'xclipse', 'high'],
    ['PowerVR Rogue GE8320', 'powervr', 'low'],
    ['Apple GPU', 'apple', 'high'],
  ])('%s', (renderer, family, tier) => {
    expect(classifyRenderer(renderer)).toEqual({ family, tier });
  });

  it('leaves desktop and unknown renderers uncapped', () => {
    expect(classifyRenderer('NVIDIA GeForce RTX 3080').tier).toBeNull();
    expect(classifyRenderer('ANGLE (Intel, Mesa Intel(R) UHD Graphics 620)').tier).toBeNull();
    expect(classifyRenderer('Google SwiftShader').tier).toBeNull();
    expect(classifyRenderer(undefined).tier).toBeNull();
  });
});

describe('deviceTier', () => {
  const desktop: DeviceTierInputs = {
    renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3080, OpenGL 4.5)',
    deviceMemory: 8,
    hardwareConcurrency: 16,
    coarsePointer: false,
  };

  it.each(QUALITY_TIERS)('equals the capability tier on a desktop (%s)', (capability) => {
    expect(deviceTier(capability, desktop)).toBe(capability);
    expect(deviceTier(capability)).toBe(capability);
    expect(deviceTier(capability, { ...desktop, override: 'auto', stepDown: 0 })).toBe(capability);
  });

  it('ignores a slow warm-up on a fine pointer (software renderers are slow, not low)', () => {
    expect(deviceTier('high', { ...desktop, warmupFrameMs: 500 })).toBe('high');
  });

  it('never exceeds the capability tier, whatever the inputs', () => {
    const renderers = ['Adreno (TM) 750', 'Mali-G720', 'Xclipse 940', 'Apple GPU', 'unknown'];
    const overrides = ['auto', 'low', 'mid', 'high'] as const;
    for (const capability of QUALITY_TIERS) {
      for (const renderer of renderers) {
        for (const override of overrides) {
          for (const coarsePointer of [false, true]) {
            const tier = deviceTier(capability, {
              renderer,
              override,
              coarsePointer,
              deviceMemory: 8,
              hardwareConcurrency: 8,
            });
            expect(rank(tier)).toBeLessThanOrEqual(rank(capability));
          }
        }
      }
    }
  });

  it('caps a phone with a known low or mid GPU', () => {
    expect(deviceTier('high', { renderer: 'Adreno (TM) 610', coarsePointer: true })).toBe('low');
    expect(deviceTier('high', { renderer: 'Adreno (TM) 650', coarsePointer: true })).toBe('mid');
    expect(deviceTier('high', { renderer: 'Mali-G52', coarsePointer: true })).toBe('low');
  });

  it('treats a coarse pointer with an unknown GPU as mid at best', () => {
    expect(deviceTier('high', { renderer: 'Mystery GPU', coarsePointer: true })).toBe('mid');
  });

  it('lets a flagship phone with enough memory stay high', () => {
    const flagship = {
      renderer: 'Adreno (TM) 750',
      coarsePointer: true,
      deviceMemory: 8,
      hardwareConcurrency: 8,
    };
    expect(deviceTier('high', flagship)).toBe('high');
    expect(deviceTier('high', { ...flagship, deviceMemory: 4 })).toBe('low');
    expect(deviceTier('high', { ...flagship, deviceMemory: 6 })).toBe('mid');
  });

  it('defaults to low at 4 GB or less on a coarse pointer', () => {
    const phone = { ...desktop, coarsePointer: true };
    expect(deviceTier('high', { ...phone, deviceMemory: 4 })).toBe('low');
    expect(deviceTier('high', { ...phone, deviceMemory: 2 })).toBe('low');
  });

  it('keeps the capability tier on a fine pointer with 4 GB or a mobile GPU family', () => {
    expect(deviceTier('high', { ...desktop, deviceMemory: 4 })).toBe('high');
    expect(deviceTier('high', { ...desktop, deviceMemory: 2 })).toBe('high');
    const arm = { coarsePointer: false, deviceMemory: 4, renderer: 'Adreno X1-85' };
    expect(deviceTier('high', arm)).toBe('high');
    expect(deviceTier('high', { ...arm, renderer: 'Adreno (TM) 610' })).toBe('high');
    expect(deviceTier('mid', { ...arm, renderer: 'Mali-G52' })).toBe('mid');
  });

  it('caps a coarse pointer with four or fewer cores at low', () => {
    expect(
      deviceTier('high', {
        renderer: 'Adreno (TM) 750',
        coarsePointer: true,
        hardwareConcurrency: 4,
      }),
    ).toBe('low');
  });

  it('steps down on a slow warm-up (coarse pointer only)', () => {
    const phone = { renderer: 'Adreno (TM) 750', coarsePointer: true, deviceMemory: 8 };
    expect(deviceTier('high', { ...phone, warmupFrameMs: WARMUP_SLOW_MS - 1 })).toBe('high');
    expect(deviceTier('high', { ...phone, warmupFrameMs: WARMUP_SLOW_MS + 1 })).toBe('mid');
    expect(deviceTier('high', { ...phone, warmupFrameMs: WARMUP_VERY_SLOW_MS + 1 })).toBe('low');
  });

  it('applies the session step-down once per step, never below low', () => {
    expect(deviceTier('high', { ...desktop, stepDown: 1 })).toBe('mid');
    expect(deviceTier('high', { ...desktop, stepDown: 2 })).toBe('low');
    expect(deviceTier('high', { ...desktop, stepDown: 5 })).toBe('low');
    expect(deviceTier('low', { ...desktop, stepDown: 1 })).toBe('low');
  });

  it('lets an explicit override win over the heuristics, capped by the capability', () => {
    const weak = { renderer: 'Adreno (TM) 610', coarsePointer: true, deviceMemory: 2 };
    expect(deviceTier('high', { ...weak, override: 'high' })).toBe('high');
    expect(deviceTier('mid', { ...weak, override: 'high' })).toBe('mid');
    expect(deviceTier('high', { ...desktop, override: 'low' })).toBe('low');
    expect(deviceTier('high', { ...desktop, override: 'mid', stepDown: 1 })).toBe('mid');
  });

  it('exposes minTier and stepTierDown', () => {
    expect(minTier('high', 'mid')).toBe('mid');
    expect(minTier('low', 'high')).toBe('low');
    expect(stepTierDown('high')).toBe('mid');
    expect(stepTierDown('mid', 0)).toBe('mid');
  });
});

describe('the knob table', () => {
  it("has today's values in the high column (desktop unchanged)", () => {
    expect(dprCap('high')).toBe(3);
    expect([...dynamicResLadder('high')]).toEqual([1, REDUCED_SCALE]);
    expect(shadowMapEdge('preview', 'high')).toBe(SHADOW_MAP_PREVIEW);
    expect(shadowMapEdge('final', 'high')).toBe(SHADOW_MAP_FINAL);
    expect(previewDetailBudget('high')).toBe(DEFAULT_PREVIEW_DETAIL_TRIANGLE_BUDGET);
    expect(treeInstanceCap('high')).toBe(PREVIEW_INSTANCE_CAP);
    expect(textureArrayMaxEdge('high')).toBe(Number.POSITIVE_INFINITY);
    expect(anisotropyLimit('high')).toBe(ANISOTROPY_CAP);
    expect(finalTileLimit('high')).toBe(DEFAULT_FINAL_TILE_LIMIT);
    expect(maxGridEdge('high')).toBe(4096);
  });

  it('matches the plan for low and mid', () => {
    expect([...dynamicResLadder('low')]).toEqual([0.75, 0.5, 0.35]);
    expect([...dynamicResLadder('mid')]).toEqual([1, 0.75, 0.5]);
    expect([dprCap('low'), dprCap('mid')]).toEqual([1.5, 2]);
    expect([shadowMapEdge('preview', 'low'), shadowMapEdge('final', 'low')]).toEqual([512, 1024]);
    expect([previewDetailBudget('low'), previewDetailBudget('mid')]).toEqual([100_000, 200_000]);
    expect([treeInstanceCap('low'), treeInstanceCap('mid')]).toEqual([50_000, 100_000]);
    expect([textureArrayMaxEdge('low'), textureArrayMaxEdge('mid')]).toEqual([256, 512]);
    expect([anisotropyLimit('low'), anisotropyLimit('mid')]).toEqual([2, 4]);
    expect([finalTileLimit('low'), finalTileLimit('mid')]).toEqual([512, 800]);
    expect([maxGridEdge('low'), maxGridEdge('mid')]).toEqual([1024, 2048]);
  });

  it('never gets more generous as the tier drops', () => {
    const increasing = (values: Record<QualityTier, number>) => {
      expect(values.low).toBeLessThanOrEqual(values.mid);
      expect(values.mid).toBeLessThanOrEqual(values.high);
    };
    for (const table of [
      DPR_CAP,
      PREVIEW_DETAIL_BUDGET,
      TREE_INSTANCE_CAPS,
      TEXTURE_MAX_EDGE,
      ANISOTROPY_LIMITS,
      FINAL_TILE_LIMITS,
      MAX_GRID_EDGES,
      SHADOW_MAP_SIZES.preview,
      SHADOW_MAP_SIZES.final,
    ]) {
      increasing(table);
    }
    for (const tier of QUALITY_TIERS) {
      const ladder = dynamicResLadder(tier);
      expect(ladder.length).toBeGreaterThanOrEqual(2);
      expect([...ladder].sort((a, b) => b - a)).toEqual([...ladder]);
    }
  });
});
