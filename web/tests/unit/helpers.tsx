import { render } from '@testing-library/react';
import type { ReactElement } from 'react';
import { ThemeProvider } from 'styled-components';

import { darkTheme, lightTheme } from '@/app/theme';

/** Render a component inside the app theme (react95 needs a ThemeProvider). */
export function renderWithTheme(ui: ReactElement, mode: 'light' | 'dark' = 'light') {
  return render(
    <ThemeProvider theme={mode === 'light' ? lightTheme : darkTheme}>{ui}</ThemeProvider>,
  );
}
