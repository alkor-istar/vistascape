import { useCallback, useEffect, useState } from 'react';

import type { ThemeMode } from './theme';

const STORAGE_KEY = 'vistascape.theme-mode';

/** `system` follows `prefers-color-scheme`; the other two are explicit overrides. */
export type ThemePreference = ThemeMode | 'system';

const isPreference = (value: unknown): value is ThemePreference =>
  value === 'light' || value === 'dark' || value === 'system';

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
  /** The mode actually rendered. */
  mode: ThemeMode;
  /** What the user chose (`system` by default). */
  preference: ThemePreference;
  setPreference: (next: ThemePreference) => void;
  /** Cycles light → dark → system. */
  cycle: () => void;
}

/**
 * Theme mode = manual override, else the OS setting.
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

  const cycle = useCallback(() => {
    setPreference(preference === 'system' ? 'light' : preference === 'light' ? 'dark' : 'system');
  }, [preference, setPreference]);

  return {
    mode: preference === 'system' ? osMode : preference,
    preference,
    setPreference,
    cycle,
  };
}
