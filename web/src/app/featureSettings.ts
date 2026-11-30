/**
 * App-level feature switches (File ▸ Settings…).
 *
 * These are preferences, not scene data: they live in localStorage next to the
 * theme, so they apply before a landscape is opened and never enter the
 * document, its undo history or a saved scene.
 */
import { useSyncExternalStore } from 'react';

export interface FeatureSettings {
  /** Show unfinished, resource-hungry options (currently the OhMyGod grid). */
  experimental: boolean;
  /** Show the Enhanced feature set. Nothing is wired up to it yet. */
  enhanced: boolean;
}

export const DEFAULT_FEATURE_SETTINGS: FeatureSettings = Object.freeze({
  experimental: false,
  enhanced: false,
});

const STORAGE_KEY = 'vistascape.feature-settings';

function readStored(): FeatureSettings {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_FEATURE_SETTINGS;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return DEFAULT_FEATURE_SETTINGS;
    const record = parsed as Record<string, unknown>;
    return {
      experimental: record.experimental === true,
      enhanced: record.enhanced === true,
    };
  } catch {
    // No storage (private mode) or malformed JSON: start from the defaults.
    return DEFAULT_FEATURE_SETTINGS;
  }
}

let state: FeatureSettings = readStored();
const listeners = new Set<() => void>();

export function getFeatureSettings(): FeatureSettings {
  return state;
}

/** Update one or both switches; an unchanged value notifies nobody. */
export function setFeatureSettings(patch: Partial<FeatureSettings>): void {
  const next = { ...state, ...patch };
  if (next.experimental === state.experimental && next.enhanced === state.enhanced) return;
  state = next;
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Private mode / disabled storage: the in-memory choice still applies.
  }
  for (const listener of listeners) listener();
}

export function subscribeFeatureSettings(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The live switches; re-renders a component when File ▸ Settings changes them. */
export function useFeatureSettings(): FeatureSettings {
  return useSyncExternalStore(subscribeFeatureSettings, getFeatureSettings, getFeatureSettings);
}
