/**
 * Control density helpers. `theme.density` is `compact` on desktop and `touch`
 * in the tablet and phone layouts; the wrappers in `app/ui` read it so one
 * switch resizes every screen.
 */
import { useContext, type ReactNode } from 'react';
import { ThemeContext, ThemeProvider } from 'styled-components';

import type { Density, VistaTheme } from '@/app/theme';

/** Minimum hit target in CSS px at touch density (48 dp at default zoom). */
export const TOUCH_TARGET_PX = 48;
/** Minimum size of push buttons and toolbar buttons at touch density. */
export const TOUCH_BUTTON_PX = 24;
/** Label and input font sizes at touch density. */
export const TOUCH_LABEL_PX = 14;
export const TOUCH_INPUT_PX = 16;
/** Gap between rows at touch density. */
export const TOUCH_ROW_GAP_PX = 8;

/** The theme with another density; every other token is unchanged. */
export function withDensity(theme: VistaTheme, density: Density): VistaTheme {
  if (!theme) return { density } as VistaTheme;
  return theme.density === density ? theme : { ...theme, density };
}

/** True when the styled-components theme asks for touch density. */
export const isTouch = ({ theme }: { theme: { density?: Density } }): boolean =>
  theme.density === 'touch';

/** The current density (`compact` outside a provider or for an older theme). */
export function useDensity(): Density {
  // The context, not `useTheme`, which throws outside a provider.
  const theme = useContext(ThemeContext) as Partial<VistaTheme> | undefined;
  return theme?.density === 'touch' ? 'touch' : 'compact';
}

/** Re-provides the surrounding theme with `density` set. */
export function DensityProvider({ density, children }: { density: Density; children: ReactNode }) {
  return (
    <ThemeProvider theme={(outer) => withDensity(outer as VistaTheme, density)}>
      {children}
    </ThemeProvider>
  );
}
