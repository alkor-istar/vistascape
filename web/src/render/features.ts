/**
 * The Enhanced feature registry.
 *
 * File ▸ Settings ▸ Enhanced makes the Enhanced switches available; each
 * feature is then turned on from its own panel (all start off). Every feature
 * lands behind its own shader flag so a branch can be merged before the next one starts: an implemented feature flips its entry in
 * `DEFAULT_ENHANCED_FEATURES` to true, and the renderer compiles programs with
 * the whole table as numeric defines. The Classic path is therefore unchanged
 * both when the switch is off (every flag false) and while a feature is still
 * an empty stub (its flag false too).
 *
 * Shaders test a flag with `#if NAME`, never `#ifdef NAME`: `featureDefines`
 * emits every name, including the false ones, as `0` (see
 * `render/gpu/program.ts` and `tests/unit/render-shader-defines.test.ts`).
 */
import {
  getFeatureSettings,
  UI_ONLY_TOGGLES,
  type EnhancedToggleId,
  type EnhancedToggles,
} from '@/app/featureSettings';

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
  | 'starCatalogue'
  | 'hdrPipeline'
  | 'physicalSky'
  | 'smoothTerrain'
  | 'waterShading'
  | 'fftWaves'
  | 'bloom'
  | 'terrainAux'
  | 'materialSplat'
  | 'terrainAo'
  | 'shAmbient'
  | 'cascadedShadows'
  | 'progressiveRender'
  | 'ecologicalTrees'
  | 'treeWind'
  | 'treeBending'
  | 'treeImpostors'
  | 'volumetricClouds';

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
  hdrPipeline: true,
  // The physical sky also needs the scene's `sky_model` = 1 and rides on the
  // aerial-perspective hook (render/sky.ts).
  physicalSky: true,
  smoothTerrain: true,
  // Water (plan section 7): Schlick Fresnel, Beer–Lambert depth absorption
  // and shoreline foam; FFT ocean waves on top (render/waterShading.ts).
  waterShading: true,
  fftWaves: true,
  // Bloom and the emissive flare ride on the HDR resolve (render/post.ts); a
  // frame without `hdrPipeline` compiles it off (`withoutHdr`).
  bloom: true,
  // The terrain analysis layers (`uTerrainAux`, render/terrainAux.ts): computed
  // on demand (scene/terrainAnalysis.ts) and shown by the Analysis view.
  terrainAux: true,
  // Baked terrain AO (the analysis' horizon bake, uTerrainAux 0.A) on the
  // terrain's ambient term; needs `terrainAux` (plan section 5a).
  terrainAo: true,
  // The terrain's ambient term from an L2 spherical-harmonic projection of
  // the sky (render/skyAmbient.ts, plan section 5b).
  shAmbient: true,
  // Cascaded PCSS shadow maps with the horizon-map shadow past the last
  // cascade (render/shadow.ts, plan section 5c); rides on `shadowMaps`.
  cascadedShadows: true,
  // Progressive passes ride on the float final path (render/progressive.ts);
  // `progressive_samples` = 1 (the default) is the ordinary render.
  progressiveRender: true,
  // Vegetation (plan section 6). Ecological placement rides on the Poisson
  // pass (`poissonTrees`) and reads the terrain analysis' wetness
  // (scene/treeEcology.ts); wind sways every tree vertex (shaders/trees.ts);
  // impostors replace the preview's far-tree blade fans (render/treeImpostors.ts).
  ecologicalTrees: true,
  treeWind: true,
  // Visible 3D branch bending: the `tree_bend` slider's kink is enlarged and
  // short branches split too (kernel `trees::geometry::bend_split_r`).
  treeBending: true,
  treeImpostors: true,
  // Material splatting with relief normals (render/materialSplat.ts): reads
  // the analysis layers when they are ready (TERRAIN_AUX_CONSUMERS).
  materialSplat: true,
  // Volumetric clouds and their terrain shadows (plan section 8,
  // render/volumetricClouds.ts): ray-marched in their own pass before the
  // resolve; a frame without `hdrPipeline` keeps the flat layer.
  volumetricClouds: true,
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
  hdrPipeline: 'HDR_PIPELINE',
  physicalSky: 'PHYSICAL_SKY',
  smoothTerrain: 'SMOOTH_TERRAIN',
  waterShading: 'WATER_SHADING',
  fftWaves: 'FFT_WAVES',
  bloom: 'BLOOM',
  terrainAux: 'TERRAIN_AUX',
  terrainAo: 'TERRAIN_AO',
  shAmbient: 'SH_AMBIENT',
  cascadedShadows: 'CASCADED_SHADOWS',
  progressiveRender: 'PROGRESSIVE_RENDER',
  ecologicalTrees: 'ECOLOGICAL_TREES',
  treeWind: 'TREE_WIND',
  treeBending: 'TREE_BENDING',
  treeImpostors: 'TREE_IMPOSTORS',
  materialSplat: 'MATERIAL_SPLAT',
  volumetricClouds: 'VOLUMETRIC_CLOUDS',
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

/**
 * Per-flag overrides on top of the defaults, for the dev-only test bridge
 * (`?test=1`), so an end-to-end test can render Enhanced with one feature
 * forced off. Null in normal use. Enhanced off still ignores them.
 */
let testOverrides: Partial<FeatureFlags> | null = null;

/** Set (or clear, with null) the test bridge's per-flag overrides. */
export function setFeatureOverrides(overrides: Partial<FeatureFlags> | null): void {
  testOverrides = overrides ? { ...overrides } : null;
}

/** The feature flags the current File ▸ Settings switch selects. */
export function currentFeatures(): FeatureFlags {
  const { enhanced, toggles } = getFeatureSettings();
  if (!enhanced) return resolveFeatures(false);
  // Each feature runs only when its own switch is on (all start off) and its
  // implementation has landed. The test bridge's overrides win over both.
  const chosen = {} as FeatureFlags;
  for (const id of Object.keys(DEFAULT_ENHANCED_FEATURES) as EnhancedFeatureId[]) {
    chosen[id] = DEFAULT_ENHANCED_FEATURES[id] && toggles[id] === true;
  }
  return resolveFeatures(true, { ...chosen, ...testOverrides });
}

/** Every Enhanced switch on, for the dev-only test bridge and tests. */
export function allEnhancedToggles(): EnhancedToggles {
  const all: Partial<Record<EnhancedToggleId, boolean>> = {};
  for (const id of UI_ONLY_TOGGLES) all[id] = true;
  for (const id of Object.keys(DEFAULT_ENHANCED_FEATURES) as EnhancedFeatureId[]) all[id] = true;
  return all;
}
