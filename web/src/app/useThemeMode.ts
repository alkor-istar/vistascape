import { useCallback, useEffect, useState } from 'react';

import { themes, type ThemeMode, type ThemePreference } from './theme';

export type { ThemePreference } from './theme';

const STORAGE_KEY = 'vistascape.theme-mode';

const themeIds = new Set<string>(Object.keys(themes));

/** `system` follows `prefers-color-scheme`; anything else is a theme id. */
const isPreference = (value: unknown): value is ThemePreference =>
  value === 'system' || (typeof value === 'string' && themeIds.has(value));

function readStoredPreference(): ThemePreference {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    return isPreference(raw) ? raw : 'system';
  } catch {
    return 'system';
  }
}

function systemMode(): ThemeMode {
  if (typeof globalThis.matchMedia !== 'function') return 'light';
  return globalThis.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export interface ThemeModeState {
  /** The theme actually rendered. */
  mode: ThemeMode;
  /** What the user chose (`system` by default). */
  preference: ThemePreference;
  setPreference: (next: ThemePreference) => void;
}

/**
 * Theme = manual override, else the OS setting.
 * Persisted in localStorage so the choice survives reloads.
 */
export function useThemeMode(): ThemeModeState {
  const [preference, setPreferenceState] = useState<ThemePreference>(readStoredPreference);
  const [osMode, setOsMode] = useState<ThemeMode>(systemMode);

  useEffect(() => {
    if (typeof globalThis.matchMedia !== 'function') return;
    const query = globalThis.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => setOsMode(query.matches ? 'dark' : 'light');
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);

  const setPreference = useCallback((next: ThemePreference) => {
    setPreferenceState(next);
    try {
      globalThis.localStorage?.setItem(STORAGE_KEY, next);
    } catch {
      // Private mode / disabled storage: the in-memory choice still applies.
    }
  }, []);

  return {
    mode: preference === 'system' ? osMode : preference,
    preference,
    setPreference,
  };
}
