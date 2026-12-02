import { describe, expect, it } from 'vitest';

import react95Themes from 'react95/dist/themes';

import {
  darkTheme,
  lightTheme,
  themeOptions,
  themes,
  type ThemeMode,
  type VistaTheme,
} from '@/app/theme';

const react95Keys: (keyof VistaTheme)[] = [
  'name',
  'anchor',
  'anchorVisited',
  'borderDark',
  'borderDarkest',
  'borderLight',
  'borderLightest',
  'canvas',
  'canvasText',
  'canvasTextDisabled',
  'canvasTextDisabledShadow',
  'canvasTextInvert',
  'checkmark',
  'checkmarkDisabled',
  'desktopBackground',
  'flatDark',
  'flatLight',
  'focusSecondary',
  'headerBackground',
  'headerNotActiveBackground',
  'headerNotActiveText',
  'headerText',
  'hoverBackground',
  'material',
  'materialDark',
  'materialText',
  'materialTextDisabled',
  'materialTextDisabledShadow',
  'materialTextInvert',
  'progress',
  'tooltip',
];

const appKeys = [
  'viewportSurround',
  'viewportBorder',
  'panelBackground',
  'textMuted',
  'statusBackground',
  'accent',
  'accentText',
  'menuSurface',
  'overlay',
] as const;

describe('theme', () => {
  it('exposes the built-ins plus every bundled react95 theme', () => {
    expect(themes.light).toBe(lightTheme);
    expect(themes.dark).toBe(darkTheme);
    const react95Ids = Object.keys(react95Themes) as ThemeMode[];
    expect(Object.keys(themes)).toHaveLength(2 + react95Ids.length);
    for (const id of react95Ids) {
      expect(themes[id].name).toBe(react95Themes[id as keyof typeof react95Themes].name);
    }
  });

  it('lists system, the built-ins and every react95 theme as options', () => {
    expect(themeOptions.slice(0, 3)).toEqual([
      { label: 'System', value: 'system' },
      { label: 'VistaScape Light', value: 'light' },
      { label: 'VistaScape Dark', value: 'dark' },
    ]);
    expect(themeOptions.slice(3).map((option) => option.value)).toEqual(Object.keys(react95Themes));
  });

  it.each(Object.entries(themes))('%s theme defines every react95 token', (_name, theme) => {
    for (const key of react95Keys) {
      expect(theme[key], `missing ${String(key)}`).toBeTruthy();
    }
  });

  it.each(Object.entries(themes))('%s theme defines every app token', (_name, theme) => {
    for (const key of appKeys) {
      expect(theme.app[key], `missing app.${key}`).toBeTruthy();
    }
  });

  it('uses distinct surface colours per variant', () => {
    expect(lightTheme.canvas).not.toBe(darkTheme.canvas);
    expect(lightTheme.material).not.toBe(darkTheme.material);
    expect(lightTheme.app.viewportSurround).not.toBe(darkTheme.app.viewportSurround);
  });

  it('keeps the viewport surround neutral and dark in both variants', () => {
    for (const theme of [lightTheme, darkTheme]) {
      const hex = theme.app.viewportSurround.replace('#', '');
      const [r, g, b] = [0, 2, 4].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
      const luminance = (r! * 0.299 + g! * 0.587 + b! * 0.114) / 255;
      expect(luminance).toBeLessThan(0.25);
    }
  });
});
