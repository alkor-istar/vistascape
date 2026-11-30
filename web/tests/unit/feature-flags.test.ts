/**
 * The Enhanced feature registry (`render/features.ts`).
 *
 * The switch is one File ▸ Settings checkbox, but every feature compiles
 * behind its own numeric define. These tests pin the flag table, the all-false
 * Classic path and the stable define names the feature shaders will use.
 */
import { afterEach, describe, expect, it } from 'vitest';

import {
  DEFAULT_FEATURE_SETTINGS,
  getFeatureSettings,
  setFeatureSettings,
} from '@/app/featureSettings';
import {
  DEFAULT_ENHANCED_FEATURES,
  currentFeatures,
  currentRenderMode,
  featureDefines,
  resolveFeatures,
  type EnhancedFeatureId,
} from '@/render/features';

const IDS: EnhancedFeatureId[] = [
  'shadowMaps',
  'toneMapping',
  'blinnPhong',
  'triplanar',
  'aerialPerspective',
  'waterReflection',
  'cloudDetail',
  'continuousLod',
  'nonDestructiveStretch',
  'poissonTrees',
  'starCatalogue',
];

const DEFINE_NAMES = [
  'SHADOW_MAPS',
  'TONE_MAPPING',
  'BLINN_PHONG',
  'TRIPLANAR',
  'AERIAL_PERSPECTIVE',
  'WATER_REFLECTION',
  'CLOUD_DETAIL',
  'CONTINUOUS_LOD',
  'NONDESTRUCTIVE_STRETCH',
  'POISSON_TREES',
  'STAR_CATALOGUE',
];

afterEach(() => {
  setFeatureSettings(DEFAULT_FEATURE_SETTINGS);
});

describe('resolveFeatures', () => {
  it('starts each Enhanced feature off until its branch flips the flag', () => {
    // The four features Batch 1 has landed; the rest (including
    // aerialPerspective) stay off until their own branch flips them.
    const implemented: EnhancedFeatureId[] = [
      'shadowMaps',
      'toneMapping',
      'blinnPhong',
      'triplanar',
    ];
    expect(Object.keys(DEFAULT_ENHANCED_FEATURES).sort()).toEqual([...IDS].sort());
    for (const id of IDS) {
      expect(DEFAULT_ENHANCED_FEATURES[id], id).toBe(implemented.includes(id));
    }
    expect(resolveFeatures(true)).toEqual(DEFAULT_ENHANCED_FEATURES);
  });

  it('turns every flag off when Enhanced is off, even with overrides', () => {
    const off = resolveFeatures(false, { shadowMaps: true, triplanar: true });
    expect(Object.values(off).every((on) => on === false)).toBe(true);
  });

  it('applies per-feature overrides on top of the defaults', () => {
    const features = resolveFeatures(true, { aerialPerspective: true });
    // A Batch-1 default stays on …
    expect(features.shadowMaps).toBe(true);
    // … while the explicit override turns the still-off feature on.
    expect(features.aerialPerspective).toBe(true);
  });
});

describe('featureDefines', () => {
  it('emits every stable define as exactly 0 or 1', () => {
    const defines = featureDefines(resolveFeatures(true));
    expect(Object.keys(defines).sort()).toEqual([...DEFINE_NAMES].sort());
    expect(Object.values(defines).every((value) => value === 0 || value === 1)).toBe(true);
  });

  it('maps each flag to its shader name', () => {
    const defines = featureDefines(
      resolveFeatures(true, { shadowMaps: true, starCatalogue: true }),
    );
    expect(defines.SHADOW_MAPS).toBe(1);
    expect(defines.STAR_CATALOGUE).toBe(1);
    // Batch 1's tone mapping is on by default; an unimplemented feature stays 0.
    expect(defines.TONE_MAPPING).toBe(1);
    expect(defines.AERIAL_PERSPECTIVE).toBe(0);
  });

  it('is all zero when Enhanced is off', () => {
    const defines = featureDefines(resolveFeatures(false));
    expect(Object.values(defines).every((value) => value === 0)).toBe(true);
  });
});

describe('current render mode', () => {
  it('follows the File ▸ Settings switch', () => {
    expect(currentRenderMode()).toBe('classic');
    expect(currentFeatures()).toEqual(resolveFeatures(false));

    setFeatureSettings({ enhanced: true });
    expect(currentRenderMode()).toBe('enhanced');
    expect(currentFeatures()).toEqual(resolveFeatures(true));
    expect(getFeatureSettings().enhanced).toBe(true);
  });
});
