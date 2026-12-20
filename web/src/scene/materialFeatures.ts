/**
 * The feature map: which shader features read a colour slot, and whether they
 * are active right now. The Materials inspector shows the result as chips, so
 * "why does this slot look the same in Classic" has an answer on screen.
 *
 * Pure: the caller passes the resolved feature flags and the few settings the
 * rows depend on. `FEATURE_MAP` covers every `EnhancedFeatureId`, so adding a
 * flag without deciding its slot mapping is a type error (and a unit test).
 */
import type { EnhancedFeatureId, FeatureFlags } from '@/render/features';

import { roleOf, type RoleId } from './materialRoles';
import type { AttributeKey } from './schema.gen';

export type MaterialFeatureId =
  | 'phong'
  | 'flare'
  | 'roughness'
  | 'triplanar'
  | 'waterReflection'
  | 'aerialPerspective'
  | 'cloudDetail'
  | 'toneMapping'
  | 'shadowMaps';

export interface MaterialFeature {
  id: MaterialFeatureId;
  label: string;
  /** The attribute bytes this feature reads. */
  reads: readonly AttributeKey[];
  /** True when the feature is on for this slot under the current settings. */
  active: boolean;
  /** True when it only runs in Enhanced mode (greyed in Classic). */
  needsEnhanced: boolean;
}

/** What the rows depend on besides the feature flags. */
export interface FeatureContext {
  /** File ▸ Settings ▸ Enhanced is on. */
  enhanced: boolean;
  /** The scene's `flare` switch is on. */
  flare: boolean;
  /** The slot has a texture reference. */
  textured: boolean;
}

/**
 * The decision for every Enhanced flag: the chip it drives, or null with the
 * reason it has none (it is global, or it does not read colour slots).
 */
export const FEATURE_MAP: Record<EnhancedFeatureId, MaterialFeatureId | null> = {
  shadowMaps: 'shadowMaps',
  toneMapping: 'toneMapping',
  blinnPhong: 'phong',
  triplanar: 'triplanar',
  aerialPerspective: 'aerialPerspective',
  waterReflection: 'waterReflection',
  cloudDetail: 'cloudDetail',
  // Geometry, sampling and pipeline switches: they change where or how pixels
  // are produced, not how a slot's colour or attributes are read.
  continuousLod: null,
  smoothShading: null,
  nonDestructiveStretch: null,
  poissonTrees: null,
  starCatalogue: null,
  hdrPipeline: null,
  physicalSky: null,
  smoothTerrain: null,
  waterShading: null,
  fftWaves: null,
  bloom: null,
  terrainAux: null,
  terrainAo: null,
  shAmbient: null,
  cascadedShadows: null,
  progressiveRender: null,
  ecologicalTrees: null,
  treeWind: null,
  treeBending: null,
  treeImpostors: null,
  materialSplat: null,
  volumetricClouds: null,
};

const SURFACE_ROLES: ReadonlySet<RoleId> = new Set([
  'terrain',
  'cliffs',
  'water',
  'roads',
  'houses',
]);
const TERRAIN_ROLES: ReadonlySet<RoleId> = new Set(['terrain', 'cliffs']);
/** Sky haze, haze, horizon and sky: the aerial-perspective inputs. */
const HAZE_SLOTS: ReadonlySet<number> = new Set([0x19, 0x1a, 0x20, 0x21]);
const CLOUD_SLOT = 0x4c;

/** The shader features that read `slot`, in display order. */
export function featuresForSlot(
  slot: number,
  flags: Readonly<FeatureFlags>,
  context: FeatureContext,
): MaterialFeature[] {
  const role = roleOf(slot);
  const rows: MaterialFeature[] = [];
  if (SURFACE_ROLES.has(role)) {
    rows.push({
      id: 'phong',
      // Classic uses the plain Phong term; Enhanced swaps in Blinn-Phong.
      label: flags.blinnPhong ? 'Blinn-Phong highlight' : 'Phong highlight',
      reads: ['phong_intensity', 'phong_sharpness'],
      active: true,
      needsEnhanced: false,
    });
  }
  rows.push({
    id: 'flare',
    label: 'Flare',
    reads: ['flare_intensity', 'flare_radius'],
    active: context.flare,
    needsEnhanced: false,
  });
  if (TERRAIN_ROLES.has(role)) {
    rows.push({
      id: 'roughness',
      label: 'Surface detail roughness',
      reads: ['roughness'],
      active: true,
      needsEnhanced: false,
    });
  }
  if (TERRAIN_ROLES.has(role) && context.textured) {
    rows.push({
      id: 'triplanar',
      label: 'Triplanar',
      reads: [],
      active: flags.triplanar,
      needsEnhanced: true,
    });
  }
  if (role === 'water') {
    rows.push({
      id: 'waterReflection',
      label: 'Water reflection',
      reads: [],
      active: flags.waterReflection,
      needsEnhanced: true,
    });
  }
  if (HAZE_SLOTS.has(slot)) {
    rows.push({
      id: 'aerialPerspective',
      label: 'Aerial perspective',
      reads: [],
      active: flags.aerialPerspective,
      needsEnhanced: true,
    });
  }
  if (slot === CLOUD_SLOT) {
    rows.push({
      id: 'cloudDetail',
      label: 'Cloud detail',
      reads: [],
      active: flags.cloudDetail,
      needsEnhanced: true,
    });
  }
  rows.push({
    id: 'toneMapping',
    label: 'Tone mapping',
    reads: [],
    active: flags.toneMapping,
    needsEnhanced: true,
  });
  rows.push({
    id: 'shadowMaps',
    label: 'Shadow maps',
    reads: [],
    active: flags.shadowMaps,
    needsEnhanced: true,
  });
  return rows;
}
