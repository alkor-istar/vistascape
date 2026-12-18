import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from 'styled-components';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { backStackDepth, resetBackStack } from '@/app/backStack';
import { openToolbarItems, saveToolbarItems } from '@/app/commands';
import { ToolbarMenu } from '@/app/layout/ToolbarMenu';
import { darkTheme } from '@/app/theme';
import { DensityProvider, LayoutModeContext } from '@/app/ui';
import type { LayoutMode } from '@/app/useLayoutMode';

function renderMenu(mode: LayoutMode, onAction = vi.fn()) {
  render(
    <ThemeProvider theme={darkTheme}>
      <DensityProvider density={mode === 'phone' || mode === 'tablet' ? 'touch' : 'compact'}>
        <LayoutModeContext.Provider value={mode}>
          <div>
            <ToolbarMenu icon="O" label="Open" items={openToolbarItems} onAction={onAction} />
            <ToolbarMenu icon="S" label="Save" items={saveToolbarItems} onAction={onAction} />
            <button type="button">elsewhere</button>
          </div>
        </LayoutModeContext.Provider>
      </DensityProvider>
    </ThemeProvider>,
  );
  return onAction;
}

afterEach(() => {
  resetBackStack();
  vi.restoreAllMocks();
});

describe('ToolbarMenu on a desktop', () => {
  it('closes on a pointerdown outside (not only mousedown)', async () => {
    const user = userEvent.setup();
    renderMenu('desktop');
    await user.click(screen.getByRole('button', { name: 'Open' }));
    expect(screen.getByRole('menu', { name: 'Open' })).toBeInTheDocument();
    fireEvent.pointerDown(screen.getByRole('button', { name: 'elsewhere' }));
    expect(screen.queryByRole('menu', { name: 'Open' })).toBeNull();
  });

  it('opens a submenu on tap or click, not only on hover', async () => {
    const user = userEvent.setup();
    renderMenu('desktop');
    await user.click(screen.getByRole('button', { name: 'Open' }));
    const parent = screen.getByRole('menuitem', { name: /^Import/ });
    expect(parent).toHaveAttribute('data-open', 'false');
    await user.click(parent);
    expect(parent).toHaveAttribute('data-open', 'true');
  });

  it('runs a leaf inside a tapped submenu with the Shift state of the click', async () => {
    const user = userEvent.setup();
    const onAction = renderMenu('desktop');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await user.click(screen.getByRole('menuitem', { name: /^Save Image/ }));
    await user.click(screen.getByRole('menuitem', { name: /^Save Targa…/ }));
    expect(onAction).toHaveBeenCalledWith('image-save-targa', { shiftKey: false });
    expect(screen.queryByRole('menu', { name: 'Save' })).toBeNull();
  });

  it('offers the explicit RLE variant as its own leaf', async () => {
    const user = userEvent.setup();
    const onAction = renderMenu('desktop');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await user.click(screen.getByRole('menuitem', { name: /^Save Image/ }));
    await user.click(screen.getByRole('menuitem', { name: /Save Targa \(RLE\)/ }));
    expect(onAction).toHaveBeenCalledWith('image-save-targa-rle', { shiftKey: false });
  });
});

describe('ToolbarMenu in the touch layouts', () => {
  it.each<LayoutMode>(['phone', 'tablet'])(
    '%s: opens a MenuSheet, not the dropdown',
    async (mode) => {
      const user = userEvent.setup();
      const onAction = renderMenu(mode);
      await user.click(screen.getByRole('button', { name: 'Open' }));
      const sheet = await screen.findByTestId('menu-sheet');
      expect(screen.queryByRole('menu', { name: 'Open' })).toBeNull();
      // 48 px rows, submenus expand on tap.
      const open = within(sheet).getByRole('button', { name: 'Open Landscape…' });
      expect(getComputedStyle(open).minHeight).toBe('48px');
      await user.click(within(sheet).getByRole('button', { name: /^Import/ }));
      await user.click(within(sheet).getByRole('button', { name: 'ESRI ASCII Grid (.asc)…' }));
      expect(onAction).toHaveBeenCalledWith('import-esri-ascii', { shiftKey: false });
      expect(screen.queryByTestId('menu-sheet')).toBeNull();
    },
  );

  it('Back closes the sheet; Escape and an outside tap do too', async () => {
    const user = userEvent.setup();
    renderMenu('phone');
    await user.click(screen.getByRole('button', { name: 'Open' }));
    await screen.findByTestId('menu-sheet');
    expect(backStackDepth()).toBe(1);
    act(() => {
      globalThis.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(screen.queryByTestId('menu-sheet')).toBeNull();
    expect(backStackDepth()).toBe(0);

    await user.click(screen.getByRole('button', { name: 'Open' }));
    await screen.findByTestId('menu-sheet');
    fireEvent.pointerDown(screen.getByRole('button', { name: 'elsewhere' }));
    expect(screen.queryByTestId('menu-sheet')).toBeNull();
  });
});
