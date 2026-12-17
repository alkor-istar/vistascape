/**
 * App-level feature switches (File ▸ Settings…).
 *
 * These are preferences, not scene data: they live in localStorage next to the
 * theme, so they apply before a landscape is opened and never enter the
 * document, its undo history or a saved scene.
 */
import { useSyncExternalStore } from 'react';

import { DEFAULT_TILE_TEMPLATE } from '@/io/onlineTiles';
import type { EnhancedFeatureId } from '@/render/features';

/**
 * Every individually switchable Enhanced feature: the render flags
 * (`EnhancedFeatureId`) plus the UI-only tools that have no shader flag.
 */
export type EnhancedToggleId = EnhancedFeatureId | 'sunFromTime' | 'dof' | 'refine' | 'erosion';

/** One boolean per Enhanced feature; a missing key means off. */
export type EnhancedToggles = Readonly<Partial<Record<EnhancedToggleId, boolean>>>;

export interface FeatureSettings {
  /** Show unfinished, resource-hungry options (currently the OhMyGod grid). */
  experimental: boolean;
  /**
   * Make the Enhanced feature switches available. On its own it changes
   * nothing: each feature also needs its own switch in `toggles`.
   */
  enhanced: boolean;
  /** The per-feature switches, shown in the panel each feature affects. */
  toggles: EnhancedToggles;
  /**
   * Allow File ▸ Import ▸ Online Elevation Tiles… to fetch tiles from the URL
   * template below. On by default; nothing is requested until the user runs
   * the import, and nothing at all while this is off.
   */
  onlineDem: boolean;
  /** Terrarium tile URL template (`{z}`, `{x}`, `{y}`); AWS Terrain Tiles by default. */
  demTileTemplate: string;
}

export const DEFAULT_FEATURE_SETTINGS: FeatureSettings = Object.freeze({
  experimental: false,
  enhanced: false,
  toggles: Object.freeze({}),
  onlineDem: true,
  demTileTemplate: DEFAULT_TILE_TEMPLATE,
});

function sameToggles(a: EnhancedToggles, b: EnhancedToggles): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]) as Set<EnhancedToggleId>;
  for (const key of keys) if ((a[key] === true) !== (b[key] === true)) return false;
  return true;
}

/** Keep only the entries that are exactly `true`. */
function cleanToggles(raw: unknown): EnhancedToggles {
  const out: Partial<Record<EnhancedToggleId, boolean>> = {};
  if (raw && typeof raw === 'object') {
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (value === true) out[key as EnhancedToggleId] = true;
    }
  }
  return Object.freeze(out);
}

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
      toggles: cleanToggles(record.toggles),
      onlineDem: record.onlineDem !== false,
      // An empty template is unusable: fall back to the default source.
      demTileTemplate:
        typeof record.demTileTemplate === 'string' && record.demTileTemplate.trim() !== ''
          ? record.demTileTemplate
          : DEFAULT_TILE_TEMPLATE,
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
  const next = {
    ...state,
    ...patch,
    toggles: patch.toggles ? cleanToggles(patch.toggles) : state.toggles,
  };
  if (
    next.experimental === state.experimental &&
    next.enhanced === state.enhanced &&
    next.onlineDem === state.onlineDem &&
    next.demTileTemplate === state.demTileTemplate &&
    sameToggles(next.toggles, state.toggles)
  ) {
    return;
  }
  state = next;
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Private mode / disabled storage: the in-memory choice still applies.
  }
  for (const listener of listeners) listener();
}

/** The UI-only Enhanced tools that have no shader flag. */
export const UI_ONLY_TOGGLES: readonly EnhancedToggleId[] = [
  'sunFromTime',
  'dof',
  'refine',
  'erosion',
];

/** Turn one Enhanced feature's own switch on or off. */
export function setEnhancedToggle(id: EnhancedToggleId, on: boolean): void {
  setFeatureSettings({ toggles: { ...state.toggles, [id]: on } });
}

/** Whether Enhanced is on and this feature's own switch is on too. */
export function isEnhancedToggleOn(settings: FeatureSettings, id: EnhancedToggleId): boolean {
  return settings.enhanced && settings.toggles[id] === true;
}

/** Re-renders when the given feature becomes active (Enhanced on and its switch on). */
export function useEnhancedToggle(id: EnhancedToggleId): boolean {
  return isEnhancedToggleOn(useFeatureSettings(), id);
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
