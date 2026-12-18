/**
 * Device-aware refinement of the GPU quality tier, and the per-tier knobs.
 *
 * `qualityTierOf` (device.ts) derives a tier from capabilities alone. A phone
 * can pass those checks and still be a poor place for 4 cascades, a 400 k
 * triangle preview and 4096² grids, so {@link deviceTier} lowers the
 * capability tier from what the device says about itself: the renderer family,
 * `navigator.deviceMemory`, `hardwareConcurrency`, a coarse pointer, a measured
 * warm-up frame time, a session step-down after context losses and the user's
 * Settings override.
 *
 * Two invariants, both unit-tested:
 *
 * - the result is never higher than the capability tier;
 * - on a fine pointer (desktop, laptop, whatever its memory or GPU family) with
 *   no override and no step-down it equals the capability tier. The renderer,
 *   memory, core-count and warm-up rules apply to coarse pointers only.
 *
 * Everything here is pure: the browser reads (`navigator`, `matchMedia`,
 * localStorage) happen in `tierRuntime.ts`.
 */
import { QUALITY_TIERS, tierValue, type PerTier, type QualityTier } from './device';

/** The user's Settings choice: derive the tier (`auto`) or force one. */
export type TierOverride = 'auto' | QualityTier;

/** Every override choice, in Settings order. */
export const TIER_OVERRIDES: readonly TierOverride[] = ['auto', 'low', 'mid', 'high'];

/** What {@link deviceTier} reads besides the capability tier. */
export interface DeviceTierInputs {
  /** The unmasked renderer string (`GpuCapabilities.renderer`). */
  renderer?: string;
  /** `navigator.deviceMemory` in GB (Chrome only; rounded to a power of two, max 8). */
  deviceMemory?: number;
  /** `navigator.hardwareConcurrency`. */
  hardwareConcurrency?: number;
  /** `matchMedia('(pointer: coarse)')`: a phone or tablet. */
  coarsePointer?: boolean;
  /**
   * The mean interval of the first drawn frames in milliseconds (the preview's
   * warm-up). Only a coarse pointer reads it: a desktop software renderer is
   * slow but is not a reason to lower a desktop's quality.
   */
  warmupFrameMs?: number;
  /** The Settings choice; absent means `auto`. */
  override?: TierOverride;
  /** How many tiers to drop after repeated context losses (session state). */
  stepDown?: number;
}

/** Rank of a tier (0 low, 1 mid, 2 high). */
export function tierRank(tier: QualityTier): number {
  return QUALITY_TIERS.indexOf(tier);
}

/** The tier at `rank`, clamped to the valid range. */
export function tierAtRank(rank: number): QualityTier {
  return QUALITY_TIERS[Math.max(0, Math.min(QUALITY_TIERS.length - 1, Math.round(rank)))]!;
}

/** The lower of two tiers. */
export function minTier(a: QualityTier, b: QualityTier): QualityTier {
  return tierRank(a) <= tierRank(b) ? a : b;
}

/** `tier` lowered by `steps` (never below `low`). */
export function stepTierDown(tier: QualityTier, steps = 1): QualityTier {
  return tierAtRank(tierRank(tier) - Math.max(0, Math.floor(steps)));
}

/** A GPU family recognised in the renderer string, and how much it can carry. */
export interface RendererClass {
  family: 'adreno' | 'mali' | 'xclipse' | 'powervr' | 'apple' | 'other';
  /** The highest tier this GPU is trusted with; `null` for an unknown GPU. */
  tier: QualityTier | null;
}

/**
 * Classify a renderer string (ANGLE-style strings included):
 *
 * - Adreno: below 620 low, 620-729 mid, 730 and up high;
 * - Mali-G: G31, G51, G52, G71 and G72 low, up to G78 mid, G710 and up high;
 *   Mali-T and the older Mali-4xx are low;
 * - Xclipse: high; Apple GPUs: high; PowerVR: low;
 * - anything else is unknown (no cap).
 */
export function classifyRenderer(renderer: string | undefined): RendererClass {
  const text = (renderer ?? '').toLowerCase();
  const adreno = /adreno[^0-9]*(\d{3})/.exec(text);
  if (adreno) {
    const model = Number(adreno[1]);
    return { family: 'adreno', tier: model < 620 ? 'low' : model < 730 ? 'mid' : 'high' };
  }
  if (text.includes('adreno')) return { family: 'adreno', tier: 'low' };
  const maliG = /mali[^a-z0-9]*-?g(\d+)/.exec(text);
  if (maliG) {
    const model = Number(maliG[1]);
    const low = model <= 52 || model === 71 || model === 72;
    return { family: 'mali', tier: low ? 'low' : model < 710 ? 'mid' : 'high' };
  }
  if (text.includes('mali')) return { family: 'mali', tier: 'low' };
  if (text.includes('xclipse')) return { family: 'xclipse', tier: 'high' };
  if (text.includes('powervr')) return { family: 'powervr', tier: 'low' };
  if (text.includes('apple')) return { family: 'apple', tier: 'high' };
  return { family: 'other', tier: null };
}

/** Warm-up interval (ms) above which a coarse-pointer device drops one tier. */
export const WARMUP_SLOW_MS = 40;
/** Warm-up interval (ms) above which it drops two. */
export const WARMUP_VERY_SLOW_MS = 90;

/**
 * Refine `capability` for the device. See the module comment for the
 * invariants. An explicit override wins over every heuristic (it is the user's
 * choice) but is still capped by the capability tier, because a tier the
 * context cannot support would fail to allocate.
 */
export function deviceTier(capability: QualityTier, inputs: DeviceTierInputs = {}): QualityTier {
  const override = inputs.override ?? 'auto';
  if (override !== 'auto') return minTier(capability, override);

  let tier = capability;
  const coarse = inputs.coarsePointer === true;

  const gpu = classifyRenderer(inputs.renderer);
  const memory = inputs.deviceMemory;

  // Every device-based cap is gated on a coarse pointer: a fine-pointer machine
  // (a 4 GB laptop, a Windows-on-ARM laptop with an Adreno GPU) keeps its
  // capability tier. Only the override and the session step-down apply there.
  if (coarse) {
    // Known mobile GPU families cap the tier.
    if (gpu.tier) tier = minTier(tier, gpu.tier);

    // Memory: 4 GB or less defaults to the low tier (plan section 6).
    if (typeof memory === 'number' && memory > 0) {
      if (memory <= 4) tier = minTier(tier, 'low');
      else if (memory <= 6) tier = minTier(tier, 'mid');
    }

    // A phone or tablet is mid at best unless its GPU class says otherwise.
    if (gpu.tier === null) tier = minTier(tier, 'mid');
    else if (gpu.tier === 'high' && typeof memory === 'number' && memory > 0 && memory < 8) {
      tier = minTier(tier, 'mid');
    }
    const cores = inputs.hardwareConcurrency;
    if (typeof cores === 'number' && cores > 0 && cores <= 4) tier = minTier(tier, 'low');
    const warmup = inputs.warmupFrameMs;
    if (typeof warmup === 'number' && warmup > 0) {
      if (warmup > WARMUP_VERY_SLOW_MS) tier = stepTierDown(tier, 2);
      else if (warmup > WARMUP_SLOW_MS) tier = stepTierDown(tier, 1);
    }
  }

  if (inputs.stepDown) tier = stepTierDown(tier, inputs.stepDown);
  return minTier(tier, capability);
}

// --- the knob table (plan section 5.1) --------------------------------------

/** Device pixel ratio cap of the preview canvas. */
export const DPR_CAP: PerTier<number> = Object.freeze({ low: 1.5, mid: 2, high: 3 });

/** Dynamic-resolution scales, full quality first. The preview steps along it. */
export const DYNAMIC_RES_LADDER: PerTier<readonly number[]> = Object.freeze({
  low: Object.freeze([0.75, 0.5, 0.35]),
  mid: Object.freeze([1, 0.75, 0.5]),
  high: Object.freeze([1, 0.5]),
});

/** Single-map shadow edge per target (the cascade layouts are tiered in shadow.ts). */
export const SHADOW_MAP_SIZES: Readonly<Record<'preview' | 'final', PerTier<number>>> =
  Object.freeze({
    preview: Object.freeze({ low: 512, mid: 1024, high: 1024 }),
    final: Object.freeze({ low: 1024, mid: 2048, high: 2048 }),
  });

/** Triangle budget of the preview's adaptive detail mesh. */
export const PREVIEW_DETAIL_BUDGET: PerTier<number> = Object.freeze({
  low: 100_000,
  mid: 200_000,
  high: 400_000,
});

/** Preview tree instance cap. */
export const TREE_INSTANCE_CAPS: PerTier<number> = Object.freeze({
  low: 50_000,
  mid: 100_000,
  high: 200_000,
});

/** Longest edge of a bundled texture in the arrays (`Infinity`: the source size). */
export const TEXTURE_MAX_EDGE: PerTier<number> = Object.freeze({
  low: 256,
  mid: 512,
  high: Number.POSITIVE_INFINITY,
});

/** Anisotropic filtering ceiling. */
export const ANISOTROPY_LIMITS: PerTier<number> = Object.freeze({ low: 2, mid: 4, high: 8 });

/** Final-render tile edge limit (the output size itself is never capped). */
export const FINAL_TILE_LIMITS: PerTier<number> = Object.freeze({
  low: 512,
  mid: 800,
  high: 800,
});

/**
 * Water reflection target size relative to today's half-resolution target:
 * the low tier renders it at half of that again, mid and high are unchanged.
 */
export const WATER_REFLECTION_SCALES: PerTier<number> = Object.freeze({
  low: 0.5,
  mid: 1,
  high: 1,
});

/** Largest grid edge the Creation screen should offer (read by the phone package). */
export const MAX_GRID_EDGES: PerTier<number> = Object.freeze({
  low: 1024,
  mid: 2048,
  high: 4096,
});

export const dprCap = (tier: QualityTier): number => tierValue(tier, DPR_CAP);
export const dynamicResLadder = (tier: QualityTier): readonly number[] =>
  tierValue(tier, DYNAMIC_RES_LADDER);
export const shadowMapEdge = (target: 'preview' | 'final', tier: QualityTier): number =>
  tierValue(tier, SHADOW_MAP_SIZES[target]);
export const previewDetailBudget = (tier: QualityTier): number =>
  tierValue(tier, PREVIEW_DETAIL_BUDGET);
export const treeInstanceCap = (tier: QualityTier): number => tierValue(tier, TREE_INSTANCE_CAPS);
export const textureArrayMaxEdge = (tier: QualityTier): number => tierValue(tier, TEXTURE_MAX_EDGE);
export const anisotropyLimit = (tier: QualityTier): number => tierValue(tier, ANISOTROPY_LIMITS);
export const finalTileLimit = (tier: QualityTier): number => tierValue(tier, FINAL_TILE_LIMITS);
/** The largest grid edge for `tier` (4096 on high, so the Creation screen is unchanged there). */
export const maxGridEdge = (tier: QualityTier): number => tierValue(tier, MAX_GRID_EDGES);
/** Multiplier on the reflection target's (half-resolution) size for `tier`; 1 on mid and high. */
export const waterReflectionScale = (tier: QualityTier): number =>
  tierValue(tier, WATER_REFLECTION_SCALES);
