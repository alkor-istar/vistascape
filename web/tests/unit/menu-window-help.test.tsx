/**
 * S1 — Window and Help menus in the real shell (docs/user-guide.md
 * § Window and Help menus). The heavy children (kernel, WebGL viewport, topo
 * map) are mocked, as in exit-session.test.tsx, so these cases exercise the
 * App wiring and the dialogs without a renderer or worker.
 */
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App } from '@/app/App';
import { HelpDialogs } from '@/app/HelpDialogs';
import {
  DEFAULT_FEATURE_SETTINGS,
  getFeatureSettings,
  setFeatureSettings,
} from '@/app/featureSettings';
import { PORT_HINTS } from '@/app/helpContent';
import { SHORTCUTS } from '@/app/shortcuts';
import { clearAutosave, loadAutosave, loadRestorePromptDisabled } from '@/io/autosave';
import { MemoryBlobStore, setSceneBlobStore } from '@/io/blobStore';
import { createDefaultDocument } from '@/scene/document';
import { useSceneStore } from '@/scene/store';

import packageJson from '../../package.json';
import { renderWithTheme } from './helpers';

vi.mock('@/app/useKernel', () => ({
  useKernel: () => ({ status: 'ready', version: 'test-kernel', error: null }),
}));

vi.mock('@/app/testMode', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, markTestBridgeReady: vi.fn(), isTestMode: () => false };
});

vi.mock('@/app/layout/Viewport', () => ({
  Viewport: () => <div data-testid="viewport" />,
}));

vi.mock('@/app/layout/TopoMap', () => ({
  TopoMap: () => <div data-testid="topo-map" data-panel-focus="topo" tabIndex={-1} />,
}));

vi.mock('@/io/autosave', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    installAutosave: vi.fn(() => () => undefined),
    loadAutosave: vi.fn(() => Promise.resolve(null)),
    loadRestorePromptDisabled: vi.fn(() => Promise.resolve(false)),
    clearAutosave: vi.fn(() => Promise.resolve()),
    setRestorePromptDisabled: vi.fn(() => Promise.resolve()),
    clearRestorePromptPreference: vi.fn(() => Promise.resolve()),
  };
});

/** The screen id of the section the Window menu currently points at. */
function currentSection(): string | null {
  return (
    globalThis.document
      .querySelector('section[aria-current="true"]')
      ?.getAttribute('data-screen-id') ?? null
  );
}

/** Open a top-level menu and click one of its leaves by label. */
async function choose(menuLabel: string, itemLabel: string): Promise<void> {
  const user = userEvent.setup();
  await user.click(screen.getByRole('menuitem', { name: menuLabel }));
  const menu = await screen.findByRole('menu', { name: menuLabel });
  await user.click(within(menu).getByText(itemLabel));
}

beforeEach(() => {
  setFeatureSettings(DEFAULT_FEATURE_SETTINGS);
  useSceneStore.getState().replaceDocument(createDefaultDocument());
  setSceneBlobStore(new MemoryBlobStore());
  vi.mocked(loadAutosave).mockResolvedValue(null);
  vi.mocked(loadRestorePromptDisabled).mockResolvedValue(false);
  vi.mocked(clearAutosave).mockClear();
});

afterEach(() => {
  setFeatureSettings(DEFAULT_FEATURE_SETTINGS);
  globalThis.localStorage?.removeItem('vistascape.feature-settings');
  setSceneBlobStore(null);
  useSceneStore.getState().replaceDocument(createDefaultDocument());
});

describe('Window menu (S1)', { timeout: 20000 }, () => {
  it('Next and Previous move the active screen section, wrapping at the ends', async () => {
    renderWithTheme(<App />);
    await screen.findByRole('menubar');
    // A fresh session opens on Terrain ▸ Creation.
    expect(currentSection()).toBe('creation');
    expect(screen.getByRole('button', { name: 'Creation' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );

    await choose('Window', 'Next');
    await waitFor(() => expect(currentSection()).toBe('manipulation'));

    await choose('Window', 'Previous');
    await waitFor(() => expect(currentSection()).toBe('creation'));

    // Creation is first, so Previous wraps to the last section (Animation)
    // and switches to the Render page.
    await choose('Window', 'Previous');
    await waitFor(() => expect(currentSection()).toBe('animation'));
    expect(screen.getByRole('tab', { name: 'Render' })).toHaveAttribute('aria-selected', 'true');

    // Next wraps from Animation back to Creation on the Terrain page.
    await choose('Window', 'Next');
    await waitFor(() => expect(currentSection()).toBe('creation'));
    expect(screen.getByRole('tab', { name: 'Terrain' })).toHaveAttribute('aria-selected', 'true');
  });

  it('focuses the topographic map and the screen panel', async () => {
    renderWithTheme(<App />);
    await screen.findByRole('menubar');

    await choose('Window', 'Topographic Map');
    await waitFor(() => expect(screen.getByTestId('topo-map')).toHaveFocus());

    await choose('Window', '3D View');
    await waitFor(() => expect(screen.getByTestId('viewport-slot')).toHaveFocus());

    await choose('Window', 'Screen Panel');
    await waitFor(() => expect(screen.getByTestId('right-column')).toHaveFocus());
  });

  it('opens and raises the Image window (empty until a render)', async () => {
    renderWithTheme(<App />);
    await screen.findByRole('menubar');
    expect(screen.queryByTestId('image-window')).toBeNull();

    await choose('Window', 'Image Window');
    const window = await screen.findByTestId('image-window');
    expect(window).toHaveFocus();
    expect(within(window).getByText(/No image yet/)).toBeInTheDocument();
  });
});

describe('File ▸ New Landscape (web port)', { timeout: 20000 }, () => {
  it('resets a dirty scene to the bundled startup scene after confirmation', async () => {
    useSceneStore.getState().update((draft) => {
      draft.settings.haze = 42;
    });
    renderWithTheme(<App />);
    await screen.findByRole('menubar');
    expect(useSceneStore.getState().isDirty()).toBe(true);

    // Move away from the default section so the reset is observable.
    await choose('Window', 'Next');
    await waitFor(() => expect(currentSection()).toBe('manipulation'));

    await choose('File', 'New Landscape');
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('New Landscape')).toBeInTheDocument();
    expect(within(dialog).getByText(/the startup scene will replace it/)).toBeInTheDocument();

    const user = userEvent.setup();
    await user.click(within(dialog).getByRole('button', { name: 'Start over without saving' }));

    await waitFor(() =>
      expect(useSceneStore.getState().document.settings.haze).toBe(
        createDefaultDocument().settings.haze,
      ),
    );
    expect(useSceneStore.getState().fileName).toBeNull();
    expect(useSceneStore.getState().isDirty()).toBe(false);
    expect(useSceneStore.getState().past).toHaveLength(0);
    // New Landscape returns the workspace to Terrain ▸ Creation.
    await waitFor(() => expect(currentSection()).toBe('creation'));
    expect(screen.getByRole('tab', { name: 'Terrain' })).toHaveAttribute('aria-selected', 'true');
  });
});

describe('File ▸ Settings (feature switches)', { timeout: 20000 }, () => {
  it('opens the dialog and gates the OhMyGod tier on the experimental switch', async () => {
    renderWithTheme(<App />);
    await screen.findByRole('menubar');

    // Hidden by default, including in the current Creation section.
    expect(screen.queryByLabelText(/OhMyGod/)).toBeNull();

    await choose('File', 'Settings…');
    const dialog = await screen.findByRole('dialog', { name: 'Settings' });
    const experimental = within(dialog).getByRole('checkbox', {
      name: 'Enable experimental features',
    });
    expect(experimental).not.toBeChecked();
    expect(
      within(dialog).getByRole('checkbox', { name: 'Enable enhanced features' }),
    ).not.toBeChecked();

    await userEvent.setup().click(experimental);
    expect(experimental).toBeChecked();
    expect(getFeatureSettings().experimental).toBe(true);

    // The Creation section re-renders behind the dialog with the tier shown.
    expect(screen.getByLabelText(/OhMyGod/)).toBeInTheDocument();
  });
});

describe('File menu exclusions (T7, F7, F2)', { timeout: 20000 }, () => {
  it('shows the excluded formats as disabled leaves with a tooltip', async () => {
    renderWithTheme(<App />);
    await screen.findByRole('menubar');

    const user = userEvent.setup();
    await user.click(screen.getByRole('menuitem', { name: 'File' }));
    const menu = await screen.findByRole('menu', { name: 'File' });

    const sdts = within(menu).getByText(/USGS SDTS DEM \(\.ddf\)/);
    expect(sdts).toHaveAttribute('title', expect.stringContaining('ISO 8211'));
    expect(sdts.closest('li')).toHaveAttribute('aria-disabled', 'true');

    const pcx = within(menu).getByText(/^PCX as Elevations… \(excluded/);
    expect(pcx).toHaveAttribute('title', expect.stringContaining('16-bit PNG'));
    expect(pcx.closest('li')).toHaveAttribute('aria-disabled', 'true');
  });
});

describe('Help menu (S1)', { timeout: 20000 }, () => {
  it('Hints lists VistaScape hints, not numbered placeholders', async () => {
    renderWithTheme(<App />);
    await screen.findByRole('menubar');

    await choose('Help', 'Hints…');

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Hints')).toBeInTheDocument();
    const hints = within(dialog).getByTestId('help-hints');
    expect(within(hints).getAllByRole('listitem')).toHaveLength(PORT_HINTS.length);
    expect(within(dialog).queryByText(/^Hint \d$/)).toBeNull();
  });

  it('Keyboard Shortcuts is generated from the registry', async () => {
    renderWithTheme(<App />);
    await screen.findByRole('menubar');

    await choose('Help', 'Keyboard Shortcuts…');

    const dialog = await screen.findByRole('dialog', { name: 'Keyboard Shortcuts' });
    const rows = within(dialog).getAllByRole('row');
    expect(rows).toHaveLength(SHORTCUTS.length);
    for (const shortcut of SHORTCUTS) {
      expect(dialog.querySelector(`[data-shortcut-id="${shortcut.id}"]`)).not.toBeNull();
    }
    // Scope subheads come from the registry, not a hand-written list.
    for (const scope of ['Global', '3D viewport', 'Number and text fields', 'Dialogs', 'Menus']) {
      expect(within(dialog).getByText(scope)).toBeInTheDocument();
    }
    // The global Escape row is documented as the stop shortcut.
    expect(within(dialog).getByText(/Stop the running landscape generation/)).toBeInTheDocument();
  });

  it('File ▸ Exit shows the accelerator from the shortcut registry', async () => {
    renderWithTheme(<App />);
    await screen.findByRole('menubar');

    const user = userEvent.setup();
    await user.click(screen.getByRole('menuitem', { name: 'File' }));
    const menu = await screen.findByRole('menu', { name: 'File' });
    expect(within(menu).getByText('Alt-X')).toBeInTheDocument();
  });

  it('About Landscape reports the current grid, spacing and source', async () => {
    renderWithTheme(<App />);
    await screen.findByRole('menubar');

    await choose('Help', 'About Landscape');

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('About Landscape')).toBeInTheDocument();
    expect(within(dialog).getByText('Grid')).toBeInTheDocument();
    expect(within(dialog).getByText('258 × 258 samples')).toBeInTheDocument();
    expect(within(dialog).getByText('Spacing')).toBeInTheDocument();
    expect(within(dialog).getByText('30 × 30 m')).toBeInTheDocument();
    expect(within(dialog).getByText(/Generated \(fractal/)).toBeInTheDocument();
  });

  it('About VistaScape reads the package version, kernel and build mode', async () => {
    renderWithTheme(<App />);
    await screen.findByRole('menubar');

    await choose('Help', 'About VistaScape');

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Version')).toBeInTheDocument();
    expect(within(dialog).getByText(packageJson.version)).toBeInTheDocument();
    expect(within(dialog).getByText(/Rust\/WASM kernel \(test-kernel\)/)).toBeInTheDocument();
    expect(within(dialog).getByText(/web build/)).toBeInTheDocument();
  });

  it('About Image explains the empty window, and reports a real picture', async () => {
    renderWithTheme(<App />);
    await screen.findByRole('menubar');

    await choose('Help', 'About Image');
    let dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/No image yet/)).toBeInTheDocument();
    await userEvent.setup().click(within(dialog).getByRole('button', { name: 'Close' }));

    renderWithTheme(
      <HelpDialogs
        id="about-image"
        onClose={() => undefined}
        image={{ width: 1024, height: 768, format: 'PNG', source: 'Final render' }}
      />,
    );
    dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('1024 × 768 px')).toBeInTheDocument();
    expect(within(dialog).getByText('PNG')).toBeInTheDocument();
    expect(within(dialog).getByText('Final render')).toBeInTheDocument();
    expect(within(dialog).getByText('1 (still image)')).toBeInTheDocument();
  });
});
