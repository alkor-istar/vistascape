import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ThemeProvider } from 'styled-components';

import { lightTheme } from '@/app/theme';
import { FloatingPanel, LayoutModeContext } from '@/app/ui';
import { withDensity } from '@/app/ui/density';
import { ROW_HEIGHT, rowHeightFor, TOUCH_ROW_HEIGHT } from '@/screens/materials/SlotList';

import { render } from '@testing-library/react';

describe('slot list row height', () => {
  it('is a full 48 px target at touch density and unchanged on desktop', () => {
    expect(rowHeightFor('compact')).toBe(ROW_HEIGHT);
    expect(ROW_HEIGHT).toBe(28);
    expect(rowHeightFor('touch')).toBe(TOUCH_ROW_HEIGHT);
    expect(TOUCH_ROW_HEIGHT).toBeGreaterThanOrEqual(48);
  });
});

function panel(density: 'compact' | 'touch', mode: 'desktop' | 'tablet' | 'phone') {
  return render(
    <ThemeProvider theme={withDensity(lightTheme, density)}>
      <LayoutModeContext.Provider value={mode}>
        <FloatingPanel id="t" open title="Panel" onClose={() => {}}>
          body
        </FloatingPanel>
      </LayoutModeContext.Provider>
    </ThemeProvider>,
  );
}

describe('FloatingPanel at touch density', () => {
  it('keeps the dock buttons on desktop', () => {
    panel('compact', 'desktop');
    expect(screen.getAllByRole('button')).toHaveLength(6);
  });

  it('keeps the dock buttons on a tablet and at desktop size', () => {
    panel('touch', 'tablet');
    const close = screen.getByRole('button', { name: 'Close panel' });
    expect(close).toBeInTheDocument();
    expect(screen.getAllByRole('button')).toHaveLength(6);
  });

  it('is a full-screen sheet with only Close on a phone', () => {
    panel('touch', 'phone');
    expect(screen.getAllByRole('button')).toHaveLength(1);
    expect(screen.getByRole('dialog')).toHaveStyle({ position: 'fixed' });
  });
});
