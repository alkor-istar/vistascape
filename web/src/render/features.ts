/**
 * The Enhanced feature registry.
 *
 * File ▸ Settings ▸ Enhanced is one switch for the whole Enhanced look, but
 * every feature lands behind its own shader flag so a branch can be merged
 * before the next one starts: an implemented feature flips its entry in
 * `DEFAULT_ENHANCED_FEATURES` to true, and the renderer compiles programs with
 * the whole table as numeric defines. The Classic path is therefore unchanged
 * both when the switch is off (every flag false) and while a feature is still
 * an empty stub (its flag false too).
 *
 * Shaders test a flag with `#if NAME`, never `#ifdef NAME`: `featureDefines`
 * emits every name, including the false ones, as `0` (see
 * `render/gpu/program.ts` and `tests/unit/render-shader-defines.test.ts`).
 */
import { getFeatureSettings } from '@/app/featureSettings';

import type { RenderMode } from './renderer';

/** The features the Enhanced switch unlocks, one flag each. */
export type EnhancedFeatureId =
  | 'shadowMaps'
  | 'toneMapping'
  | 'blinnPhong'
  | 'triplanar'
  | 'aerialPerspective'
  | 'waterReflection'
  | 'cloudDetail'
  | 'continuousLod'
  | 'smoothShading'
  | 'nonDestructiveStretch'
  | 'poissonTrees'
  | 'starCatalogue';

/** One boolean per Enhanced feature. */
export type FeatureFlags = Record<EnhancedFeatureId, boolean>;

/**
 * Every feature's state when Enhanced is on. A feature branch flips its own
 * entry to true once its implementation (and shader `#if`) has landed.
 */
export const DEFAULT_ENHANCED_FEATURES: Readonly<FeatureFlags> = Object.freeze({
  shadowMaps: true,
  toneMapping: true,
  blinnPhong: true,
  triplanar: true,
  aerialPerspective: true,
  waterReflection: true,
  cloudDetail: true,
  continuousLod: true,
  smoothShading: true,
  nonDestructiveStretch: true,
  poissonTrees: true,
  starCatalogue: true,
});

/** The GLSL define each flag compiles as. Stable: feature shaders use these. */
const FEATURE_DEFINE_NAMES: Record<EnhancedFeatureId, string> = {
  shadowMaps: 'SHADOW_MAPS',
  toneMapping: 'TONE_MAPPING',
  blinnPhong: 'BLINN_PHONG',
  triplanar: 'TRIPLANAR',
  aerialPerspective: 'AERIAL_PERSPECTIVE',
  waterReflection: 'WATER_REFLECTION',
  cloudDetail: 'CLOUD_DETAIL',
  continuousLod: 'CONTINUOUS_LOD',
  smoothShading: 'SMOOTH_SHADING',
  nonDestructiveStretch: 'NONDESTRUCTIVE_STRETCH',
  poissonTrees: 'POISSON_TREES',
  starCatalogue: 'STAR_CATALOGUE',
};

/**
 * The flags to compile for a frame. Enhanced off is always all-false, whatever
 * the defaults say; `overrides` lets a test (or a preview of one feature) force
 * individual flags on top of the defaults while Enhanced is on.
 */
export function resolveFeatures(
  enhanced: boolean,
  overrides: Partial<FeatureFlags> = {},
): FeatureFlags {
  const features = { ...DEFAULT_ENHANCED_FEATURES };
  if (!enhanced) {
    for (const id of Object.keys(features) as EnhancedFeatureId[]) features[id] = false;
    return features;
  }
  return { ...features, ...overrides };
}

/** The complete, numeric define table; every feature name is always present. */
export function featureDefines(features: FeatureFlags): Record<string, 0 | 1> {
  const defines: Record<string, 0 | 1> = {};
  for (const id of Object.keys(FEATURE_DEFINE_NAMES) as EnhancedFeatureId[]) {
    defines[FEATURE_DEFINE_NAMES[id]] = features[id] ? 1 : 0;
  }
  return defines;
}

/** The render mode the current File ▸ Settings switch selects. */
export function currentRenderMode(): RenderMode {
  return getFeatureSettings().enhanced ? 'enhanced' : 'classic';
}

/** The feature flags the current File ▸ Settings switch selects. */
export function currentFeatures(): FeatureFlags {
  return resolveFeatures(getFeatureSettings().enhanced);
}
