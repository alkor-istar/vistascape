import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useThemeMode } from '@/app/useThemeMode';

const STORAGE_KEY = 'vistascape.theme-mode';

/** jsdom has no `matchMedia`; the hook only listens to the dark-scheme query. */
function stubSystemMode(dark: boolean): void {
  vi.stubGlobal(
    'matchMedia',
    (query: string): MediaQueryList =>
      ({
        matches: dark && query.includes('prefers-color-scheme'),
        media: query,
        onchange: null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
        dispatchEvent: () => false,
      }) as unknown as MediaQueryList,
  );
}

beforeEach(() => {
  localStorage.clear();
  stubSystemMode(false);
});

describe('useThemeMode', () => {
  it('defaults to system and resolves it through prefers-color-scheme', () => {
    const { result } = renderHook(() => useThemeMode());
    expect(result.current.preference).toBe('system');
    expect(result.current.mode).toBe('light');
  });

  it('resolves system to dark when the OS is dark', () => {
    stubSystemMode(true);
    const { result } = renderHook(() => useThemeMode());
    expect(result.current.mode).toBe('dark');
  });

  it('accepts a bundled react95 theme id as a stored preference', () => {
    localStorage.setItem(STORAGE_KEY, 'millenium');
    const { result } = renderHook(() => useThemeMode());
    expect(result.current.preference).toBe('millenium');
    expect(result.current.mode).toBe('millenium');
  });

  it('falls back to system for an unknown stored value', () => {
    localStorage.setItem(STORAGE_KEY, 'not-a-theme');
    const { result } = renderHook(() => useThemeMode());
    expect(result.current.preference).toBe('system');
  });

  it('persists the chosen theme', () => {
    const { result } = renderHook(() => useThemeMode());
    act(() => result.current.setPreference('solarizedDark'));
    expect(result.current.preference).toBe('solarizedDark');
    expect(result.current.mode).toBe('solarizedDark');
    expect(localStorage.getItem(STORAGE_KEY)).toBe('solarizedDark');
  });
});
