import react95Themes from 'react95/dist/themes';

/**
 * react95's theme shape (mirrors `react95/dist/common/themes/types`). Declared
 * locally because the package does not re-export the type from its root entry.
 */
export interface React95Theme {
  name: string;
  anchor: string;
  anchorVisited: string;
  borderDark: string;
  borderDarkest: string;
  borderLight: string;
  borderLightest: string;
  canvas: string;
  canvasText: string;
  canvasTextDisabled: string;
  canvasTextDisabledShadow: string;
  canvasTextInvert: string;
  checkmark: string;
  checkmarkDisabled: string;
  desktopBackground: string;
  flatDark: string;
  flatLight: string;
  focusSecondary: string;
  headerBackground: string;
  headerNotActiveBackground: string;
  headerNotActiveText: string;
  headerText: string;
  hoverBackground: string;
  material: string;
  materialDark: string;
  materialText: string;
  materialTextDisabled: string;
  materialTextDisabledShadow: string;
  materialTextInvert: string;
  progress: string;
  tooltip: string;
}

/**
 * App-specific tokens that react95's `Theme` type does not cover.
 *
 * Everything here is layout/chrome, never scene data: the viewport surround is
 * deliberately neutral so rendered colours are judged against a flat backdrop
 * (port-plan §6 "Custom theme").
 */
export interface AppTokens {
  /** Backdrop behind the 3D viewport / topo map canvases. */
  viewportSurround: string;
  /** Border of the viewport well. */
  viewportBorder: string;
  /** Panel body background (slightly recessed from `material`). */
  panelBackground: string;
  /** Secondary/help text. */
  textMuted: string;
  /** Status bar background. */
  statusBackground: string;
  /** Accent used for the active tab underline, focus rings and the render button. */
  accent: string;
  /** Text on top of `accent`. */
  accentText: string;
  /** Dropdown/menu surface. */
  menuSurface: string;
  /** Overlay behind modal dialogs. */
  overlay: string;
}

/**
 * Control density. `compact` is the desktop look; `touch` raises hit targets to
 * 48 CSS px (see `app/ui/density.ts`). Every `@/app/ui` wrapper reads it.
 */
export type Density = 'compact' | 'touch';

export type VistaTheme = React95Theme & { app: AppTokens; density: Density };

/** Muted neutral palette, one accent colour, light variant. */
export const lightTheme: VistaTheme = {
  name: 'vistascape-light',
  anchor: '#3d6b63',
  anchorVisited: '#5a4a7a',
  borderDark: '#8f9490',
  borderDarkest: '#1b1f1d',
  borderLight: '#e2e5e1',
  borderLightest: '#fbfcfb',
  canvas: '#ffffff',
  canvasText: '#1b1f1d',
  canvasTextDisabled: '#8f9490',
  canvasTextDisabledShadow: '#fbfcfb',
  canvasTextInvert: '#fbfcfb',
  checkmark: '#1b1f1d',
  checkmarkDisabled: '#8f9490',
  desktopBackground: '#2c3230',
  flatDark: '#a8aeaa',
  flatLight: '#dfe3df',
  focusSecondary: '#c9a227',
  headerBackground: '#3d6b63',
  headerNotActiveBackground: '#8f9490',
  headerNotActiveText: '#dfe3df',
  headerText: '#fbfcfb',
  hoverBackground: '#3d6b63',
  material: '#d3d8d4',
  materialDark: '#a8aeaa',
  materialText: '#1b1f1d',
  materialTextDisabled: '#8f9490',
  materialTextDisabledShadow: '#fbfcfb',
  materialTextInvert: '#fbfcfb',
  progress: '#3d6b63',
  tooltip: '#fbf6d8',
  density: 'compact',
  app: {
    viewportSurround: '#1b201e',
    viewportBorder: '#0b0e0c',
    panelBackground: '#e6e9e6',
    textMuted: '#5f6862',
    statusBackground: '#d3d8d4',
    accent: '#3d6b63',
    accentText: '#fbfcfb',
    menuSurface: '#e6e9e6',
    overlay: 'rgba(11, 14, 12, 0.45)',
  },
};

/** Muted neutral palette, one accent colour, dark variant. */
export const darkTheme: VistaTheme = {
  name: 'vistascape-dark',
  anchor: '#7fc4b2',
  anchorVisited: '#b9a6e0',
  borderDark: '#4a524e',
  borderDarkest: '#0b0e0c',
  borderLight: '#333a36',
  borderLightest: '#5a625d',
  canvas: '#1b201d',
  canvasText: '#e6eae7',
  canvasTextDisabled: '#7c8580',
  canvasTextDisabledShadow: '#0b0e0c',
  canvasTextInvert: '#0b0e0c',
  checkmark: '#e6eae7',
  checkmarkDisabled: '#7c8580',
  desktopBackground: '#0f1311',
  flatDark: '#2a302c',
  flatLight: '#3c443f',
  focusSecondary: '#d9b45a',
  headerBackground: '#2f5c53',
  headerNotActiveBackground: '#333a36',
  headerNotActiveText: '#9aa39d',
  headerText: '#f2f5f3',
  hoverBackground: '#2f5c53',
  material: '#262c28',
  materialDark: '#1b201d',
  materialText: '#e6eae7',
  materialTextDisabled: '#7c8580',
  materialTextDisabledShadow: '#0b0e0c',
  materialTextInvert: '#0b0e0c',
  progress: '#5f9e8f',
  tooltip: '#3a3a26',
  density: 'compact',
  app: {
    viewportSurround: '#0f1311',
    viewportBorder: '#000000',
    panelBackground: '#202622',
    textMuted: '#9aa39d',
    statusBackground: '#262c28',
    accent: '#5f9e8f',
    accentText: '#0b0e0c',
    menuSurface: '#202622',
    overlay: 'rgba(0, 0, 0, 0.6)',
  },
};

/**
 * App tokens derived from a react95 palette so every bundled react95 theme
 * renders the whole shell, not just the react95 widgets. The viewport keeps
 * the theme's desktop background as its surround.
 */
function appTokensFor(theme: React95Theme): AppTokens {
  return {
    viewportSurround: theme.desktopBackground,
    viewportBorder: theme.borderDarkest,
    panelBackground: theme.flatLight,
    textMuted: theme.materialTextDisabled,
    statusBackground: theme.material,
    accent: theme.headerBackground,
    accentText: theme.headerText,
    menuSurface: theme.canvas,
    overlay: 'rgba(0, 0, 0, 0.45)',
  };
}

/** Every react95 theme the package ships, lifted to a full `VistaTheme`. */
export const bundledReact95Themes: Record<React95ThemeId, VistaTheme> = Object.fromEntries(
  Object.entries(react95Themes).map(([id, theme]) => [
    id,
    { ...theme, density: 'compact', app: appTokensFor(theme) },
  ]),
) as Record<React95ThemeId, VistaTheme>;

export type React95ThemeId = keyof typeof react95Themes;

export const themes: Record<ThemeMode, VistaTheme> = {
  light: lightTheme,
  dark: darkTheme,
  ...bundledReact95Themes,
};

export type ThemeMode = 'light' | 'dark' | React95ThemeId;

/** What the user can pick in the theme dropdown: a mode override, or `system`. */
export type ThemePreference = ThemeMode | 'system';

export interface ThemeOption {
  label: string;
  value: ThemePreference;
}

/** Dropdown entries: the built-ins and every bundled react95 theme. */
export const themeOptions: readonly ThemeOption[] = [
  { label: 'System', value: 'system' },
  { label: 'VistaScape Light', value: 'light' },
  { label: 'VistaScape Dark', value: 'dark' },
  ...(Object.keys(react95Themes) as React95ThemeId[]).map((id) => ({ label: id, value: id })),
];
