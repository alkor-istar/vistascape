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

/** The features whose implementation has landed (their flag defaults on). */
const IMPLEMENTED: EnhancedFeatureId[] = [
  'shadowMaps',
  'toneMapping',
  'blinnPhong',
  'triplanar',
  'aerialPerspective',
  'waterReflection',
  'cloudDetail',
  'continuousLod',
];

afterEach(() => {
  setFeatureSettings(DEFAULT_FEATURE_SETTINGS);
});

describe('resolveFeatures', () => {
  it('enables exactly the landed features and leaves every pending one off', () => {
    expect(Object.keys(DEFAULT_ENHANCED_FEATURES).sort()).toEqual([...IDS].sort());
    expect(
      Object.entries(DEFAULT_ENHANCED_FEATURES)
        .filter(([, on]) => on)
        .map(([id]) => id)
        .sort(),
    ).toEqual([...IMPLEMENTED].sort());
    expect(DEFAULT_ENHANCED_FEATURES.nonDestructiveStretch).toBe(false);
    expect(DEFAULT_ENHANCED_FEATURES.poissonTrees).toBe(false);
    expect(DEFAULT_ENHANCED_FEATURES.starCatalogue).toBe(false);
    expect(resolveFeatures(true)).toEqual(DEFAULT_ENHANCED_FEATURES);
  });

  it('turns every flag off when Enhanced is off, even with overrides', () => {
    const off = resolveFeatures(false, { shadowMaps: true, triplanar: true });
    expect(Object.values(off).every((on) => on === false)).toBe(true);
  });

  it('applies per-feature overrides on top of the defaults', () => {
    const features = resolveFeatures(true, { starCatalogue: true, continuousLod: false });
    expect(features.starCatalogue).toBe(true);
    expect(features.continuousLod).toBe(false);
    // The landed defaults are not reset by an override.
    expect(features.toneMapping).toBe(true);
    expect(features.aerialPerspective).toBe(true);
    expect(features.cloudDetail).toBe(true);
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
      resolveFeatures(true, { waterReflection: true, starCatalogue: true }),
    );
    expect(defines.WATER_REFLECTION).toBe(1);
    expect(defines.STAR_CATALOGUE).toBe(1);
    // The landed features are on by default; unimplemented ones stay 0.
    expect(defines.SHADOW_MAPS).toBe(1);
    expect(defines.TONE_MAPPING).toBe(1);
    expect(defines.AERIAL_PERSPECTIVE).toBe(1);
    expect(defines.CLOUD_DETAIL).toBe(1);
    expect(defines.CONTINUOUS_LOD).toBe(1);
    expect(defines.NONDESTRUCTIVE_STRETCH).toBe(0);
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
