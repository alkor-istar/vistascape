/**
 * The browser-facing half of the device tier: reads `navigator`, `matchMedia`
 * and the Settings override, keeps the session's context-loss state, and
 * notifies when anything that changes the tier changes.
 *
 * `deviceTier` (tier.ts) stays pure; this module only gathers its inputs.
 */
import { getTierOverride, subscribeTierOverride } from '@/app/tierSetting';

import type { QualityTier } from './device';
import { LossTracker } from './lossTracker';
import type { DeviceTierInputs } from './tier';

const STEP_DOWN_KEY = 'vistascape.tier-stepdown';

const tracker = new LossTracker();
let warmupFrameMs: number | undefined;
let stepDown = readStepDown();
const listeners = new Set<() => void>();

function readStepDown(): number {
  try {
    const raw = globalThis.sessionStorage?.getItem(STEP_DOWN_KEY);
    const value = raw === null || raw === undefined ? 0 : Number(raw);
    return Number.isFinite(value) && value > 0 ? Math.min(2, Math.floor(value)) : 0;
  } catch {
    return 0;
  }
}

function emit(): void {
  for (const listener of listeners) listener();
}

/** The tier the live device is using (read by the kernel client's recycle policy). */
let activeTier: QualityTier = 'high';

export function setActiveTier(tier: QualityTier): void {
  activeTier = tier;
}

export function getActiveTier(): QualityTier {
  return activeTier;
}

/** True on a phone or tablet (a coarse primary pointer). */
export function isCoarsePointer(): boolean {
  try {
    return globalThis.matchMedia?.('(pointer: coarse)').matches === true;
  } catch {
    return false;
  }
}

/** Everything `deviceTier` needs from the browser, for a GPU with `renderer`. */
export function readDeviceTierInputs(renderer: string): DeviceTierInputs {
  const nav = (globalThis.navigator ?? {}) as Navigator & { deviceMemory?: number };
  return {
    renderer,
    deviceMemory: nav.deviceMemory,
    hardwareConcurrency: nav.hardwareConcurrency,
    coarsePointer: isCoarsePointer(),
    warmupFrameMs,
    override: getTierOverride(),
    stepDown,
  };
}

/** Subscribe to changes of the tier inputs (override, warm-up, step-down). */
export function subscribeTierInputs(listener: () => void): () => void {
  listeners.add(listener);
  const unsubscribeOverride = subscribeTierOverride(listener);
  return () => {
    listeners.delete(listener);
    unsubscribeOverride();
  };
}

/** Record the preview's warm-up frame time (ms); only the first value counts. */
export function reportWarmup(ms: number): void {
  if (warmupFrameMs !== undefined || !(ms > 0)) return;
  warmupFrameMs = ms;
  emit();
}

/** Context-loss bookkeeping: returns the loss number and whether the tier stepped down. */
export function recordContextLoss(now: number): { count: number; steppedDown: boolean } {
  const outcome = tracker.recordLoss(now);
  if (outcome.stepDown) {
    stepDown = Math.min(2, stepDown + 1);
    try {
      globalThis.sessionStorage?.setItem(STEP_DOWN_KEY, String(stepDown));
    } catch {
      // The step-down still holds for this page's lifetime.
    }
    emit();
  }
  return { count: outcome.count, steppedDown: outcome.stepDown };
}

/** Losses this session. */
export function contextLossCount(): number {
  return tracker.count;
}

/** Tests only: forget the session state. */
export function resetTierRuntime(): void {
  tracker.reset();
  warmupFrameMs = undefined;
  stepDown = 0;
  try {
    globalThis.sessionStorage?.removeItem(STEP_DOWN_KEY);
  } catch {
    // ignore
  }
}
