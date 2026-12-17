import { act, fireEvent, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { pickSlotFromPreview } from '@/app/materialPicking';
import {
  DEFAULT_TOOLBAR_PREFS,
  TOOLBAR_STORAGE_KEY,
  cycleToolbarDock,
  getToolbarPrefs,
  reloadToolbarPrefs,
  setToolbarPrefs,
  toggleToolbar,
} from '@/app/materialToolbarPrefs';
import { setActivePreview } from '@/render/activePreview';
import type { Preview } from '@/render/preview';
import { createDefaultDocument } from '@/scene/document';
import { resetMaterialUi, useMaterialUi } from '@/scene/materialUiState';
import { useSceneStore } from '@/scene/store';
import { MaterialToolbarFrame } from '@/screens/materials/MaterialToolbar';

import { renderWithTheme } from './helpers';

const ui = () => useMaterialUi.getState();

beforeEach(() => {
  localStorage.clear();
  reloadToolbarPrefs();
  resetMaterialUi();
  useSceneStore.getState().replaceDocument(createDefaultDocument());
});
afterEach(() => {
  setActivePreview(null);
  localStorage.clear();
  reloadToolbarPrefs();
  resetMaterialUi();
});

function show() {
  act(() => setToolbarPrefs({ visible: true }));
  return renderWithTheme(
    <MaterialToolbarFrame>
      <div data-testid="slot" />
    </MaterialToolbarFrame>,
  );
}

describe('toolbar preferences', () => {
  it('start hidden at the bottom edge', () => {
    expect(getToolbarPrefs()).toEqual(DEFAULT_TOOLBAR_PREFS);
  });

  it('persist to localStorage and reload', () => {
    toggleToolbar();
    cycleToolbarDock();
    expect(JSON.parse(localStorage.getItem(TOOLBAR_STORAGE_KEY)!)).toEqual({
      visible: true,
      dock: 'left',
    });
    localStorage.setItem(TOOLBAR_STORAGE_KEY, '{"visible":true,"dock":"right"}');
    reloadToolbarPrefs();
    expect(getToolbarPrefs()).toEqual({ visible: true, dock: 'right' });
  });

  it('ignore malformed storage', () => {
    localStorage.setItem(TOOLBAR_STORAGE_KEY, '{"dock":"diagonal"');
    reloadToolbarPrefs();
    expect(getToolbarPrefs()).toEqual(DEFAULT_TOOLBAR_PREFS);
    localStorage.setItem(TOOLBAR_STORAGE_KEY, '{"visible":true,"dock":"diagonal"}');
    reloadToolbarPrefs();
    expect(getToolbarPrefs()).toEqual({ visible: true, dock: 'bottom' });
  });

  it('cycle through all four edges', () => {
    const seen = [getToolbarPrefs().dock];
    for (let i = 0; i < 4; i += 1) {
      cycleToolbarDock();
      seen.push(getToolbarPrefs().dock);
    }
    expect(seen).toEqual(['bottom', 'left', 'top', 'right', 'bottom']);
  });
});

describe('MaterialToolbar', () => {
  it('renders only the children while hidden', () => {
    renderWithTheme(
      <MaterialToolbarFrame>
        <div data-testid="slot" />
      </MaterialToolbarFrame>,
    );
    expect(screen.getByTestId('slot')).toBeTruthy();
    expect(screen.queryByRole('toolbar', { name: 'Material toolbar' })).toBeNull();
  });

  it('shows over the shared selection and edits through the store', () => {
    ui().setSelection([0x21]);
    show();
    const bar = screen.getByRole('toolbar', { name: 'Material toolbar' });
    expect(bar.getAttribute('data-dock')).toBe('bottom');
    const rough = () => useSceneStore.getState().document.colours.slots[0x21]!.attributes.roughness;
    const before = rough();
    const slider = screen.getAllByRole('slider', { name: /roughness/i })[0]!;
    fireEvent.keyDown(slider, { key: 'ArrowRight' });
    expect(rough()).not.toBe(before);
    useSceneStore.getState().undo();
    expect(rough()).toBe(before);
  });

  it('Pick arms the slot pick mode and Panel opens the panel on the slot', async () => {
    ui().setSelection([0x33]);
    show();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Pick' }));
    expect(ui().pickMode).toBe('slot');
    await user.click(screen.getByRole('button', { name: 'Open Materials panel' }));
    expect(ui().open).toBe(true);
    expect(ui().selection).toEqual([0x33]);
  });

  it('reports its dock and hides itself from the strip', async () => {
    act(() => setToolbarPrefs({ dock: 'left' }));
    show();
    expect(
      screen.getByRole('toolbar', { name: 'Material toolbar' }).getAttribute('data-dock'),
    ).toBe('left');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Hide material toolbar' }));
    expect(getToolbarPrefs().visible).toBe(false);
    expect(screen.queryByRole('toolbar', { name: 'Material toolbar' })).toBeNull();
  });
});

describe('slot picking with the toolbar', () => {
  const install = (slot: number | null) =>
    setActivePreview({ pickSlotAt: vi.fn(() => slot) } as unknown as Preview);

  it('only selects while the toolbar shows and the panel is closed', () => {
    setToolbarPrefs({ visible: true });
    install(0x2b);
    expect(pickSlotFromPreview(5, 5)).toBe(0x2b);
    expect(ui().selection).toEqual([0x2b]);
    expect(ui().open).toBe(false);
  });

  it('still opens the panel when the toolbar is hidden or the panel is open', () => {
    install(0x2b);
    pickSlotFromPreview(5, 5);
    expect(ui().open).toBe(true);
    ui().closePanel();
    setToolbarPrefs({ visible: true });
    ui().openPanel();
    pickSlotFromPreview(5, 5);
    expect(ui().open).toBe(true);
  });
});
