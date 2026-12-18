import { render } from '@testing-library/react';
import type { ReactElement } from 'react';
import { ThemeProvider } from 'styled-components';

import { darkTheme, lightTheme } from '@/app/theme';
import { withDensity } from '@/app/ui/density';

/** Render a component inside the app theme (react95 needs a ThemeProvider). */
export function renderWithTheme(ui: ReactElement, mode: 'light' | 'dark' = 'light') {
  return render(
    <ThemeProvider theme={mode === 'light' ? lightTheme : darkTheme}>{ui}</ThemeProvider>,
  );
}

/** Render a component at touch density (the tablet and phone layouts). */
export function renderTouch(ui: ReactElement) {
  return render(<ThemeProvider theme={withDensity(lightTheme, 'touch')}>{ui}</ThemeProvider>);
}
