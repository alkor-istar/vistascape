import { describe, expect, it } from 'vitest';

import { darkTheme, lightTheme, themes, type VistaTheme } from '@/app/theme';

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
  it('exposes a light and a dark variant', () => {
    expect(Object.keys(themes)).toEqual(['light', 'dark']);
    expect(themes.light).toBe(lightTheme);
    expect(themes.dark).toBe(darkTheme);
  });

  it.each([
    ['light', lightTheme],
    ['dark', darkTheme],
  ])('%s theme defines every react95 token', (_name, theme) => {
    for (const key of react95Keys) {
      expect(theme[key], `missing ${String(key)}`).toBeTruthy();
    }
  });

  it.each([
    ['light', lightTheme],
    ['dark', darkTheme],
  ])('%s theme defines every app token', (_name, theme) => {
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
