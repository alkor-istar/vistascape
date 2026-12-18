/**
 * The layout-mode override chosen in Settings (Auto / Desktop / Tablet / Phone).
 * A preference, stored in localStorage next to `featureSettings`.
 */
import { useSyncExternalStore } from 'react';

export type LayoutOverride = 'auto' | 'desktop' | 'tablet' | 'phone';

export const LAYOUT_OVERRIDES: readonly LayoutOverride[] = ['auto', 'desktop', 'tablet', 'phone'];

export const LAYOUT_OVERRIDE_KEY = 'vistascape.layout-override';

function isOverride(value: unknown): value is LayoutOverride {
  return typeof value === 'string' && (LAYOUT_OVERRIDES as readonly string[]).includes(value);
}

function readStored(): LayoutOverride {
  try {
    const raw = globalThis.localStorage?.getItem(LAYOUT_OVERRIDE_KEY);
    return isOverride(raw) ? raw : 'auto';
  } catch {
    return 'auto';
  }
}

let state: LayoutOverride = readStored();
const listeners = new Set<() => void>();

export function getLayoutOverride(): LayoutOverride {
  return state;
}

export function setLayoutOverride(next: LayoutOverride): void {
  if (next === state) return;
  state = next;
  try {
    if (next === 'auto') globalThis.localStorage?.removeItem(LAYOUT_OVERRIDE_KEY);
    else globalThis.localStorage?.setItem(LAYOUT_OVERRIDE_KEY, next);
  } catch {
    // Storage unavailable: the in-memory choice still applies.
  }
  for (const listener of listeners) listener();
}

export function subscribeLayoutOverride(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useLayoutOverride(): LayoutOverride {
  return useSyncExternalStore(subscribeLayoutOverride, getLayoutOverride, getLayoutOverride);
}
