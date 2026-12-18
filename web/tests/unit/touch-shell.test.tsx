/**
 * A3c: the shell per layout mode. Desktop keeps the sidebar header and the
 * three-column grid; tablet and phone get a full-width top bar, sheets, the
 * map PiP and (with the Fly tool) the joystick. The 3D viewport stays one
 * canvas in every layout.
 */
import { fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App } from '@/app/App';
import { resetBackStack } from '@/app/backStack';
import { setLayoutOverride } from '@/app/layoutOverride';
import { getTouchFlight, resetTouchFlight } from '@/app/layout/touchFlight';
import { loadAutosave, loadRestorePromptDisabled } from '@/io/autosave';
import { MemoryBlobStore, setSceneBlobStore } from '@/io/blobStore';
import { createDefaultDocument } from '@/scene/document';
import { useSceneStore } from '@/scene/store';
import { useUiStore } from '@/scene/uiState';

import { renderWithTheme } from './helpers';

const previews = vi.hoisted(() => ({ created: 0, disposed: 0 }));

vi.mock('@/app/useKernel', () => ({
  useKernel: () => ({ status: 'ready', version: 'test', error: null }),
}));

vi.mock('@/app/testMode', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, markTestBridgeReady: vi.fn(), isTestMode: () => false };
});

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
    setRestorePromptDisabled: vi.fn(() => Promise.resolve()),
    clearRestorePromptPreference: vi.fn(() => Promise.resolve()),
  };
});

vi.mock('@/render', () => {
  class Preview {
    readonly renderer = { renderImageAsync: vi.fn(async () => null) };
    constructor() {
      previews.created += 1;
    }
    syncScene(): void {}
    stop(): void {}
    start(): void {}
    invalidate(): void {}
    dispose(): void {
      previews.disposed += 1;
    }
  }
  return {
    Preview,
    axesFromKeys: () => ({ right: 0, forward: 0, up: 0 }),
    cameraFrame: () => ({ right: [1, 0, 0], up: [0, 0, 1], forward: [0, 1, 0] }),
    dollyPatch: () => null,
    flyPatch: () => null,
    lookPatch: () => ({}),
    pixelRay: () => ({ origin: [0, 0, 0], direction: [0, 0, 1] }),
  };
});

interface Screen {
  coarse: boolean;
  width: number;
  height: number;
}

/** A `matchMedia` for the queries the shell and `useLayoutMode` evaluate. */
function stubScreen({ coarse, width, height }: Screen): void {
  const matches = (query: string): boolean => {
    if (query === '(pointer: coarse)') return coarse;
    if (query === '(min-width: 900px)') return width >= 900;
    if (query === '(max-width: 900px)') return width <= 900;
    if (query === '(min-width: 600px) and (min-height: 600px)')
      return width >= 600 && height >= 600;
    if (query === '(orientation: portrait)') return height > width;
    return false;
  };
  vi.stubGlobal(
    'matchMedia',
    (query: string): MediaQueryList =>
      ({
        matches: matches(query),
        media: query,
        onchange: null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
        dispatchEvent: () => false,
      }) as unknown as MediaQueryList,
  );
}

const DESKTOP = { coarse: false, width: 1280, height: 900 };
const PHONE = { coarse: true, width: 412, height: 839 };
const TABLET_LANDSCAPE = { coarse: true, width: 1138, height: 712 };
const TABLET_PORTRAIT = { coarse: true, width: 712, height: 1138 };

beforeEach(() => {
  previews.created = 0;
  previews.disposed = 0;
  setLayoutOverride('auto');
  useSceneStore.getState().replaceDocument(createDefaultDocument(), 'tahoe.vscape');
  setSceneBlobStore(new MemoryBlobStore());
  vi.mocked(loadAutosave).mockResolvedValue(null);
  vi.mocked(loadRestorePromptDisabled).mockResolvedValue(false);
  useUiStore.setState({
    viewportTool: 'orbit',
    placement: 'none',
    brush: 'none',
    pathTool: 'none',
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetBackStack();
  resetTouchFlight();
  setSceneBlobStore(null);
  useSceneStore.getState().replaceDocument(createDefaultDocument());
});

describe('layout per mode', { timeout: 20000 }, () => {
  it('desktop: sidebar header, right column, no sheets or PiP', async () => {
    stubScreen(DESKTOP);
    renderWithTheme(<App />);
    await screen.findByRole('toolbar', { name: 'Quick actions' });
    expect(screen.getByTestId('right-column')).toBeInTheDocument();
    expect(screen.queryByTestId('sheet')).toBeNull();
    expect(screen.queryByTestId('side-sheet')).toBeNull();
    expect(screen.queryByTestId('pip')).toBeNull();
    expect(screen.queryByTestId('tablet-shell')).toBeNull();
    // Compact density: a toolbar button keeps its dense size (no 48 px floor).
    const undo = screen.getByRole('button', { name: 'Undo' });
    expect(getComputedStyle(undo).minHeight).not.toBe('48px');
    // The Panels menu is the pointer route to Materials, Looks and Render queue.
    expect(screen.getByRole('button', { name: 'Panels' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'More' })).toBeNull();
    // The toolbar and the sidebar each have a Render button.
    expect(
      within(screen.getByRole('toolbar', { name: 'Quick actions' })).getByRole('button', {
        name: 'Render',
      }),
    ).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Render' })).toHaveLength(2);
  });

  it('phone: stacked view and screens, no sheet or nav, ⋯ overflow, one viewport', async () => {
    stubScreen(PHONE);
    renderWithTheme(<App />);
    await screen.findByRole('toolbar', { name: 'Quick actions' });
    const shell = screen.getByTestId('phone-shell');
    const pane = within(shell).getByTestId('screens-pane');
    expect(within(pane).getByTestId('right-column')).toBeInTheDocument();
    for (const name of ['Terrain', 'Landscape', 'Render']) {
      expect(within(pane).getByRole('tab', { name })).toBeInTheDocument();
    }
    expect(within(shell).queryByTestId('sheet')).toBeNull();
    expect(screen.queryByTestId('phone-nav')).toBeNull();
    expect(screen.queryByTestId('phone-tweak')).toBeNull();
    expect(within(shell).queryByTestId('pip')).toBeNull();
    expect(screen.queryByTestId('side-sheet')).toBeNull();
    // The toolbar has both Render and New scene.
    const bar = screen.getByRole('toolbar', { name: 'Quick actions' });
    expect(within(bar).getByRole('button', { name: 'Render' })).toBeInTheDocument();
    expect(within(bar).getByRole('button', { name: 'New scene' })).toBeInTheDocument();
    // Touch top bar: touch-density buttons, no inline Settings/Help, a ⋯ sheet instead.
    expect(screen.queryByRole('button', { name: 'Settings' })).toBeNull();
    expect(screen.getByRole('button', { name: 'More' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Panels' })).toBeNull();
    // No drawer buttons in the touch layouts.
    expect(screen.queryByRole('button', { name: 'Topo' })).toBeNull();
    expect(screen.getAllByTestId('viewport')).toHaveLength(1);
    expect(previews.created).toBe(1);
  });

  it('tablet landscape: side sheet, tool rail, wide top bar with fullscreen-capable items', async () => {
    stubScreen(TABLET_LANDSCAPE);
    renderWithTheme(<App />);
    await screen.findByRole('toolbar', { name: 'Quick actions' });
    const shell = screen.getByTestId('tablet-shell');
    expect(within(shell).getByTestId('side-sheet')).toBeInTheDocument();
    expect(within(shell).getByTestId('right-column')).toBeInTheDocument();
    expect(within(shell).queryByTestId('sheet')).toBeNull();
    expect(within(shell).getByRole('toolbar', { name: 'Tools' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Settings' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Panels' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Render' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'More' })).toBeNull();
  });

  it('tablet portrait: stacked view and screens, no sheet, a ⋯ bar with Render and New scene', async () => {
    stubScreen(TABLET_PORTRAIT);
    renderWithTheme(<App />);
    await screen.findByRole('toolbar', { name: 'Quick actions' });
    const shell = screen.getByTestId('tablet-shell');
    expect(
      within(within(shell).getByTestId('screens-pane')).getByTestId('right-column'),
    ).toBeInTheDocument();
    expect(within(shell).queryByTestId('sheet')).toBeNull();
    expect(screen.queryByTestId('side-sheet')).toBeNull();
    expect(screen.getByRole('button', { name: 'More' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Render' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'New scene' })).toBeInTheDocument();
  });

  it('has no PiP; Swap views in the ⋯ sheet swaps without remounting the viewport', async () => {
    stubScreen(PHONE);
    renderWithTheme(<App />);
    await screen.findByRole('toolbar', { name: 'Quick actions' });
    const viewport = screen.getByTestId('viewport');
    expect(screen.queryByTestId('pip')).toBeNull();
    expect(screen.queryByTestId('topo-map')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    fireEvent.click(await screen.findByText('Swap 3D view and map'));
    expect(await screen.findByTestId('topo-map')).toBeInTheDocument();
    // Nothing floats the 3D view while the map is in the centre; it is only detached.
    expect(screen.queryByTestId('viewport')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    fireEvent.click(await screen.findByText('Swap 3D view and map'));
    expect(await screen.findByTestId('viewport')).toBe(viewport);
    expect(previews.created).toBe(1);
    expect(previews.disposed).toBe(0);
  });

  it('keeps the joystick hidden until a finger touches the viewport', async () => {
    stubScreen(TABLET_LANDSCAPE);
    renderWithTheme(<App />);
    await screen.findByRole('toolbar', { name: 'Quick actions' });
    expect(screen.queryByTestId('joystick')).toBeNull();
    fireEvent.click(
      within(screen.getByRole('toolbar', { name: 'Tools' })).getByRole('button', { name: 'Fly' }),
    );
    expect(screen.queryByTestId('joystick')).toBeNull();
    expect(getTouchFlight().axes).toEqual({ right: 0, forward: 0, up: 0 });
  });

  it('phone: the command palette is full screen with a 16 px input', async () => {
    stubScreen(PHONE);
    const user = userEvent.setup();
    renderWithTheme(<App />);
    await screen.findByRole('toolbar', { name: 'Quick actions' });
    await user.click(screen.getByRole('button', { name: 'Search' }));
    const dialog = await screen.findByRole('dialog', { name: 'Command palette' });
    expect(getComputedStyle(dialog).height).toBe('100%');
    const input = within(dialog).getByRole('combobox');
    expect(getComputedStyle(input).fontSize).toBe('16px');
  });

  it('the ⋯ sheet carries Settings, Help, and the panels', async () => {
    stubScreen(PHONE);
    const user = userEvent.setup();
    renderWithTheme(<App />);
    await screen.findByRole('toolbar', { name: 'Quick actions' });
    await user.click(screen.getByRole('button', { name: 'More' }));
    const menu = await screen.findByTestId('menu-sheet');
    for (const name of ['Settings…', 'Materials panel', 'Looks panel', 'Render Queue…']) {
      expect(within(menu).getByRole('button', { name })).toBeInTheDocument();
    }
    expect(within(menu).getByRole('button', { name: 'Help' })).toBeInTheDocument();
  });
});
