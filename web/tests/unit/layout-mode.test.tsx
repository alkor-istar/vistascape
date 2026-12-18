import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LAYOUT_OVERRIDE_KEY, setLayoutOverride } from '@/app/layoutOverride';
import { densityForMode, layoutModeFor, useLayoutMode } from '@/app/useLayoutMode';

describe('layoutModeFor', () => {
  const fineWide = { coarse: false, tabletSized: true, wide: true };

  it('is desktop for a fine pointer on a wide window', () => {
    expect(layoutModeFor(fineWide)).toBe('desktop');
  });

  it('is narrow for a fine pointer below 900 px', () => {
    expect(layoutModeFor({ ...fineWide, wide: false })).toBe('narrow');
  });

  it('is tablet for a coarse pointer with a short side of 600 px or more', () => {
    expect(layoutModeFor({ coarse: true, tabletSized: true, wide: true })).toBe('tablet');
    expect(layoutModeFor({ coarse: true, tabletSized: true, wide: false })).toBe('tablet');
  });

  it('is phone for a coarse pointer with a short side under 600 px', () => {
    expect(layoutModeFor({ coarse: true, tabletSized: false, wide: false })).toBe('phone');
  });

  it('lets the override win over detection', () => {
    expect(layoutModeFor(fineWide, 'phone')).toBe('phone');
    expect(layoutModeFor(fineWide, 'tablet')).toBe('tablet');
    expect(layoutModeFor({ coarse: true, tabletSized: true, wide: true }, 'desktop')).toBe(
      'desktop',
    );
    // Forcing desktop on a small window still gives the drawer layout.
    expect(layoutModeFor({ coarse: true, tabletSized: false, wide: false }, 'desktop')).toBe(
      'narrow',
    );
    expect(layoutModeFor(fineWide, 'auto')).toBe('desktop');
  });

  it('uses touch density for tablet and phone only', () => {
    expect(densityForMode('desktop')).toBe('compact');
    expect(densityForMode('narrow')).toBe('compact');
    expect(densityForMode('tablet')).toBe('touch');
    expect(densityForMode('phone')).toBe('touch');
  });
});

interface Screen {
  coarse: boolean;
  width: number;
  height: number;
}

/** A `matchMedia` that evaluates the three queries `useLayoutMode` uses. */
function stubScreen(screen: Screen): void {
  const matches = (query: string): boolean => {
    if (query === '(pointer: coarse)') return screen.coarse;
    if (query === '(min-width: 900px)') return screen.width >= 900;
    if (query === '(min-width: 600px) and (min-height: 600px)') {
      return screen.width >= 600 && screen.height >= 600;
    }
    return false;
  };
  vi.stubGlobal(
    'matchMedia',
    (query: string): MediaQueryList =>
      ({
        matches: matches(query),
        media: query,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }) as unknown as MediaQueryList,
  );
}

describe('useLayoutMode', () => {
  beforeEach(() => {
    setLayoutOverride('auto');
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    setLayoutOverride('auto');
  });

  it('detects a mouse desktop, a narrow window, a tablet and a phone', () => {
    stubScreen({ coarse: false, width: 1400, height: 900 });
    expect(renderHook(() => useLayoutMode()).result.current).toBe('desktop');
    stubScreen({ coarse: false, width: 700, height: 900 });
    expect(renderHook(() => useLayoutMode()).result.current).toBe('narrow');
    stubScreen({ coarse: true, width: 1280, height: 800 });
    expect(renderHook(() => useLayoutMode()).result.current).toBe('tablet');
    stubScreen({ coarse: true, width: 412, height: 915 });
    expect(renderHook(() => useLayoutMode()).result.current).toBe('phone');
    // A phone in landscape is still a phone: the shortest side decides.
    stubScreen({ coarse: true, width: 915, height: 412 });
    expect(renderHook(() => useLayoutMode()).result.current).toBe('phone');
  });

  it('applies the Settings override live and persists it', () => {
    stubScreen({ coarse: false, width: 1400, height: 900 });
    const { result } = renderHook(() => useLayoutMode());
    expect(result.current).toBe('desktop');
    act(() => setLayoutOverride('phone'));
    expect(result.current).toBe('phone');
    expect(globalThis.localStorage.getItem(LAYOUT_OVERRIDE_KEY)).toBe('phone');
    act(() => setLayoutOverride('auto'));
    expect(result.current).toBe('desktop');
    expect(globalThis.localStorage.getItem(LAYOUT_OVERRIDE_KEY)).toBeNull();
  });
});
