/**
 * The GPU quality-tier override (Settings ▸ Quality tier).
 *
 * A preference like the feature switches: localStorage, never the scene. The
 * default `auto` lets `render/gpu/tier.ts` derive the tier from the device.
 */
import { useSyncExternalStore } from 'react';

import { TIER_OVERRIDES, type TierOverride } from '@/render/gpu/tier';

const STORAGE_KEY = 'vistascape.tier-override';

function readStored(): TierOverride {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    return TIER_OVERRIDES.includes(raw as TierOverride) ? (raw as TierOverride) : 'auto';
  } catch {
    return 'auto';
  }
}

let state: TierOverride = readStored();
const listeners = new Set<() => void>();

export function getTierOverride(): TierOverride {
  return state;
}

export function setTierOverride(next: TierOverride): void {
  if (!TIER_OVERRIDES.includes(next) || next === state) return;
  state = next;
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, next);
  } catch {
    // Private mode: the in-memory choice still applies.
  }
  for (const listener of listeners) listener();
}

export function subscribeTierOverride(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The live override; re-renders when Settings changes it. */
export function useTierOverride(): TierOverride {
  return useSyncExternalStore(subscribeTierOverride, getTierOverride, getTierOverride);
}
