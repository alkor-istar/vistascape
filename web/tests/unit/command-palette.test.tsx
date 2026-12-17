/**
 * U5 — the command palette in the real `App`: Ctrl+K opens it, typing filters
 * settings/commands/screens/colours, the inline editor commits one undo step,
 * Alt+Enter jumps to the field, Escape closes, and a text field keeps Ctrl+K.
 */
import { fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App } from '@/app/App';
import { registerPaletteProvider, type PaletteEntry } from '@/app/paletteEntries';
import { PALETTE_RECENT_KEY } from '@/app/paletteRecent';
import { MemoryBlobStore, setSceneBlobStore } from '@/io/blobStore';
import { createDefaultDocument } from '@/scene/document';
import { useSceneStore } from '@/scene/store';

import { renderWithTheme } from './helpers';

vi.mock('@/app/useKernel', () => ({
  useKernel: () => ({ status: 'ready', version: 'test', error: null }),
}));

vi.mock('@/app/testMode', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, markTestBridgeReady: vi.fn(), isTestMode: () => false };
});

vi.mock('@/app/layout/Viewport', () => ({
  Viewport: () => <canvas data-testid="viewport" tabIndex={0} />,
}));

vi.mock('@/app/layout/TopoMap', () => ({
  TopoMap: () => <div data-testid="topo-map" />,
}));

vi.mock('@/io/autosave', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    installAutosave: vi.fn(() => () => undefined),
    loadAutosave: vi.fn(() => Promise.resolve(null)),
    loadRestorePromptDisabled: vi.fn(() => Promise.resolve(false)),
    clearAutosave: vi.fn(() => Promise.resolve()),
  };
});

const azimuth = () => useSceneStore.getState().document.settings.sun_azimuth;

beforeEach(() => {
  globalThis.localStorage?.removeItem(PALETTE_RECENT_KEY);
  useSceneStore.getState().replaceDocument(createDefaultDocument(), 'tahoe.vscape');
  setSceneBlobStore(new MemoryBlobStore());
});

afterEach(() => {
  setSceneBlobStore(null);
  useSceneStore.getState().replaceDocument(createDefaultDocument());
});

async function openPalette() {
  renderWithTheme(<App />);
  await screen.findByRole('toolbar', { name: 'Quick actions' });
  fireEvent.keyDown(document.body, { key: 'k', ctrlKey: true });
  return screen.findByRole('combobox', { name: /search settings/i });
}

describe('command palette (U5)', { timeout: 30000 }, () => {
  it('opens on Ctrl+K, filters as you type and closes on Escape', async () => {
    const input = await openPalette();
    expect(screen.getByRole('dialog', { name: 'Command palette' })).toBeInTheDocument();
    expect(input).toHaveFocus();

    await userEvent.type(input, 'azimuth');
    const option = await screen.findByRole('option', { name: /^(?!.*Add key).*Sun azimuth/ });
    expect(option).toHaveAttribute('aria-selected', 'true');
    expect(input).toHaveAttribute('aria-activedescendant', option.id);
    expect(screen.getByRole('listbox')).toBeInTheDocument();

    fireEvent.keyDown(input, { key: 'Escape' });
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Command palette' })).toBeNull(),
    );
  });

  it('also opens on Ctrl+Shift+P and toggles closed on Ctrl+K', async () => {
    renderWithTheme(<App />);
    await screen.findByRole('toolbar', { name: 'Quick actions' });
    fireEvent.keyDown(document.body, { key: 'P', ctrlKey: true, shiftKey: true });
    const input = await screen.findByRole('combobox', { name: /search settings/i });
    fireEvent.keyDown(input, { key: 'k', ctrlKey: true });
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Command palette' })).toBeNull(),
    );
  });

  it('keeps Ctrl+K for a focused text field', async () => {
    renderWithTheme(<App />);
    await screen.findByRole('toolbar', { name: 'Quick actions' });
    const field = screen.getAllByRole('spinbutton')[0]!;
    field.focus();
    fireEvent.keyDown(field, { key: 'k', ctrlKey: true });
    expect(screen.queryByRole('dialog', { name: 'Command palette' })).toBeNull();
  });

  it('edits a setting inline as one undo step', async () => {
    const input = await openPalette();
    const before = azimuth();
    const undoDepth = useSceneStore.getState().past.length;

    await userEvent.type(input, 'sun azimuth');
    await screen.findByRole('option', { name: /^(?!.*Add key).*Sun azimuth/ });
    // Enter moves into the inline editor; typing a value and Enter commits it.
    await userEvent.keyboard('{Enter}');
    const editor = await screen.findByRole('spinbutton', { name: /Sun azimuth value/ });
    expect(editor).toHaveFocus();
    await userEvent.keyboard('120{Enter}');

    expect(azimuth()).toBe(120);
    expect(useSceneStore.getState().past).toHaveLength(undoDepth + 1);
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Command palette' })).toBeNull(),
    );

    useSceneStore.getState().undo();
    expect(azimuth()).toBe(before);
  });

  it('jumps to the screen and focuses the field on Alt+Enter, and the field shows the value', async () => {
    const input = await openPalette();
    await userEvent.type(input, 'sun azimuth');
    await screen.findByRole('option', { name: /^(?!.*Add key).*Sun azimuth/ });
    fireEvent.keyDown(input, { key: 'Enter', altKey: true });

    await waitFor(() => {
      const field = document.querySelector<HTMLElement>('[data-param="sun_azimuth"]');
      expect(field).not.toBeNull();
      expect(field).toHaveFocus();
    });
    expect(screen.queryByRole('dialog', { name: 'Command palette' })).toBeNull();
    const field = document.querySelector<HTMLInputElement>('[data-param="sun_azimuth"]')!;
    await userEvent.keyboard('120{Enter}');
    expect(azimuth()).toBe(120);
    await waitFor(() => expect(field).toHaveValue(120));
  });

  it('runs a command through the menu dispatcher and remembers it', async () => {
    const input = await openPalette();
    await userEvent.type(input, 'keyboard shortcuts');
    const option = await screen.findByRole('option', { name: /Keyboard Shortcuts/ });
    expect(option).toHaveAttribute('data-kind', 'command');
    await userEvent.keyboard('{Enter}');
    await screen.findByRole('dialog', { name: /Keyboard Shortcuts/i });
    const recent = JSON.parse(
      globalThis.localStorage.getItem(PALETTE_RECENT_KEY) ?? '{}',
    ) as Record<string, number>;
    expect(Object.keys(recent)).toContain('command:help-shortcuts');
  });

  it('finds a colour slot by its script alias and opens the colour editor', async () => {
    const input = await openPalette();
    await userEvent.type(input, 'SetColorSky');
    const [option] = await screen.findAllByRole('option', { name: /Colour: sky/ });
    // The exact alias outranks SetColorSkyHaze.
    expect(option).toHaveTextContent(/Colour: sky(?! haze)/);
    expect(option).toHaveAttribute('data-kind', 'colour');
    await userEvent.keyboard('{Enter}');
    await screen.findByRole('dialog', { name: 'Materials' });
  });

  it('finds settings by script alias, screens and help anchors', async () => {
    const input = await openPalette();
    await userEvent.type(input, 'CameraHeight');
    await screen.findByRole('option', { name: /Height above ground/ });
    await userEvent.clear(input);
    await userEvent.type(input, 'go to water');
    expect(await screen.findByRole('option', { name: /Go to Water/ })).toHaveAttribute(
      'data-kind',
      'screen',
    );
    await userEvent.clear(input);
    await userEvent.type(input, 'help water');
    expect(await screen.findByRole('option', { name: /Help: Water/ })).toHaveAttribute(
      'data-kind',
      'help',
    );
  });

  it('lists entries from registered providers (Materials / look hooks)', async () => {
    const run = vi.fn();
    const entry: PaletteEntry = {
      id: 'look:test',
      kind: 'look',
      title: 'Look: Test dusk',
      run,
    };
    const unregister = registerPaletteProvider(() => [entry]);
    try {
      const input = await openPalette();
      await userEvent.type(input, 'test dusk');
      await screen.findByRole('option', { name: /Test dusk/ });
      await userEvent.keyboard('{Enter}');
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      unregister();
    }
  });
});
