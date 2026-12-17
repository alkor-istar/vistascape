/**
 * S8 — "Swap views" (and the narrow drawer/tab path) must not remount the 3D
 * viewport: one canvas and one WebGL context for the whole session.
 *
 * The shell is rendered with the heavy children mocked (the kernel, the topo
 * map, autosave), but the *real* `Viewport` and the real layout run; the
 * renderer seam is a fake `Preview` that counts constructions and disposals.
 * Moving the viewport between the centre workspace, the sidebar and the narrow
 * drawer is a DOM re-parent: the same node, the same canvas, the same preview
 * (no new `Preview`, no `dispose`, and the AN3 suspension binding is not
 * re-run).
 */
import { fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App } from '@/app/App';
import { clearAutosave, loadAutosave, loadRestorePromptDisabled } from '@/io/autosave';
import { MemoryBlobStore, setSceneBlobStore } from '@/io/blobStore';
import { createDefaultDocument } from '@/scene/document';
import { useSceneStore } from '@/scene/store';

import { renderWithTheme } from './helpers';

const previews = vi.hoisted(() => ({
  created: 0,
  disposed: 0,
  starts: 0,
  stops: 0,
  canvasConnectedAtCreate: false,
}));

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

// The renderer seam: the viewport constructs exactly one Preview for its whole
// life; a remount would show up as a second construction and a dispose.
vi.mock('@/render', () => {
  class Preview {
    readonly renderer = { renderImageAsync: vi.fn(async () => null) };

    constructor(options: { canvas: HTMLCanvasElement }) {
      previews.created += 1;
      previews.canvasConnectedAtCreate = options.canvas.isConnected;
    }

    syncScene(): void {
      // No GPU in the unit test.
    }

    stop(): void {
      previews.stops += 1;
    }

    start(): void {
      previews.starts += 1;
    }

    invalidate(): void {}

    dispose(): void {
      previews.disposed += 1;
    }
  }

  return {
    Preview,
    axesFromKeys: () => ({ right: false, forward: false, up: false }),
    cameraFrame: () => ({ right: [1, 0, 0], up: [0, 0, 1], forward: [0, 1, 0] }),
    dollyPatch: () => null,
    flyPatch: () => null,
    lookPatch: () => ({}),
    pixelRay: () => ({ origin: [0, 0, 0], direction: [0, 0, 1] }),
  };
});

const clearMock = vi.mocked(clearAutosave);

/** jsdom has no `matchMedia`; the narrow layout query is the only one used. */
function stubNarrow(narrow: boolean): void {
  vi.stubGlobal(
    'matchMedia',
    (query: string): MediaQueryList =>
      ({
        matches: narrow && query.includes('max-width'),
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

beforeEach(() => {
  previews.created = 0;
  previews.disposed = 0;
  previews.starts = 0;
  previews.stops = 0;
  useSceneStore.getState().replaceDocument(createDefaultDocument(), 'tahoe.vscape');
  setSceneBlobStore(new MemoryBlobStore());
  vi.mocked(loadAutosave).mockResolvedValue(null);
  vi.mocked(loadRestorePromptDisabled).mockResolvedValue(false);
  clearMock.mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  setSceneBlobStore(null);
  useSceneStore.getState().replaceDocument(createDefaultDocument());
});

// The shell mounts the screens and session glue, so keep the timeout generous
// against a loaded full-suite run.
describe('one WebGL viewport across layout swaps (S8)', { timeout: 20000 }, () => {
  it('keeps the same canvas and renderer when the wide layout swaps views', async () => {
    renderWithTheme(<App />);
    await screen.findByRole('toolbar', { name: 'Quick actions' });

    const viewport = await screen.findByTestId('viewport');
    const canvas = within(viewport).getByRole('img', { name: '3D preview' });
    expect(previews.created).toBe(1);
    expect(previews.starts).toBe(1);
    // VistaScapeal's host was already attached to the slot when the canvas
    // mounted, so the preview is created with the real size (no 1×1 start).
    expect(previews.canvasConnectedAtCreate).toBe(true);
    expect(screen.getAllByTestId('viewport')).toHaveLength(1);
    expect(screen.getByTestId('viewport-slot')).toContainElement(viewport);

    fireEvent.click(screen.getByRole('button', { name: 'Swap views' }));
    expect(screen.getByRole('button', { name: 'Swap views' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    // Identity: the same `<Viewport>` wrapper, canvas and preview instance.
    expect(screen.getAllByTestId('viewport')).toHaveLength(1);
    expect(screen.getByTestId('viewport')).toBe(viewport);
    expect(within(viewport).getByRole('img', { name: '3D preview' })).toBe(canvas);
    expect(previews.created).toBe(1);
    expect(previews.disposed).toBe(0);
    // The preview loop's AN3 suspension binding was not re-run.
    expect(previews.starts).toBe(1);
    expect(previews.stops).toBe(0);

    // The host moved to the sidebar's slot, not rebuilt there.
    expect(screen.getByTestId('viewport-slot')).toContainElement(viewport);

    // …and back again.
    fireEvent.click(screen.getByRole('button', { name: 'Swap views' }));
    expect(screen.getByTestId('viewport')).toBe(viewport);
    expect(screen.getByTestId('viewport-slot')).toContainElement(viewport);
    expect(previews.created).toBe(1);
    expect(previews.disposed).toBe(0);
  });

  it('keeps it mounted through the narrow drawer open, swap and close', async () => {
    stubNarrow(true);
    const user = userEvent.setup();
    renderWithTheme(<App />);
    await screen.findByRole('toolbar', { name: 'Quick actions' });

    const viewport = await screen.findByTestId('viewport');
    expect(previews.created).toBe(1);
    // Narrow, unswapped: the viewport is the workspace, the drawer the topo map.
    expect(screen.getByTestId('viewport-slot')).toContainElement(viewport);

    await user.click(screen.getByRole('button', { name: 'Topo' }));
    const drawer = await screen.findByTestId('drawer-left');
    expect(within(drawer).queryByTestId('viewport')).toBeNull();

    // Swapping (from the viewport's own toolbar) while the drawer is open moves the viewport into it.
    await user.click(screen.getByRole('button', { name: 'Swap views' }));
    expect(within(drawer).getByTestId('viewport')).toBe(viewport);
    expect(within(drawer).getByTestId('viewport-slot')).toContainElement(viewport);
    expect(screen.getByTestId('topo-map')).toBeInTheDocument();
    expect(previews.created).toBe(1);

    // Closing the drawer detaches the host (no layout slot shows it) but it
    // stays mounted: no dispose, so Reopen gets the same context back.
    await user.click(within(drawer).getByRole('button', { name: 'Close drawer' }));
    expect(viewport.isConnected).toBe(false);
    expect(previews.disposed).toBe(0);

    await user.click(screen.getByRole('button', { name: '3D view' }));
    expect(screen.getByTestId('viewport')).toBe(viewport);
    expect(viewport.isConnected).toBe(true);
    expect(previews.created).toBe(1);
    expect(previews.disposed).toBe(0);
    expect(previews.starts).toBe(1);
  });
});
