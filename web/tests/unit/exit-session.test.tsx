/**
 * F4 — File ▸ Exit / Alt-X (docs/user-guide.md).
 *
 * The browser cannot close the tab reliably, so the menu action and the
 * renderer's only accelerator (Alt-X) close the *session*: a saved scene goes
 * straight to the "Session closed" screen, unsaved work asks first (Save and
 * exit downloads the native `.vscape` through File ▸ Save Landscape; Exit
 * without saving keeps the document in memory), and Reopen brings the editor
 * back without a reload — the document is the same and nothing re-runs the
 * startup/restore path. Exiting clears the session autosave.
 *
 * The shell is rendered with its heavy children mocked (the kernel, the
 * WebGL viewport and the topo map), so the cases exercise the real App wiring
 * without a renderer or a worker.
 */
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App } from '@/app/App';
import { clearAutosave, loadAutosave, loadRestorePromptDisabled } from '@/io/autosave';
import { MemoryBlobStore, setSceneBlobStore } from '@/io/blobStore';
import { openFile, saveFile } from '@/io/fileAccess';
import { createDefaultDocument } from '@/scene/document';
import { documentToNative } from '@/scene/native';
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
  Viewport: () => <div data-testid="viewport" />,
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
    setRestorePromptDisabled: vi.fn(() => Promise.resolve()),
    clearRestorePromptPreference: vi.fn(() => Promise.resolve()),
  };
});

vi.mock('@/io/fileAccess', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    saveFile: vi.fn(() => Promise.resolve('tahoe.vscape')),
    openFile: vi.fn(() => Promise.resolve(null)),
  };
});

const clearMock = vi.mocked(clearAutosave);
const createPageMock = vi.mocked(saveFile);

/** An unsaved change in the open scene (the same recipe the store tests use). */
function editDocument(): void {
  useSceneStore.getState().update((draft) => {
    draft.settings.heading += 1;
  });
}

/** File ▸ Exit left the menu; Alt-X is the way out. */
async function chooseExit() {
  fireEvent.keyDown(document, { key: 'x', altKey: true });
}

beforeEach(() => {
  useSceneStore.getState().replaceDocument(createDefaultDocument(), 'tahoe.vscape');
  setSceneBlobStore(new MemoryBlobStore());
  vi.mocked(loadAutosave).mockResolvedValue(null);
  vi.mocked(loadRestorePromptDisabled).mockResolvedValue(false);
  clearMock.mockClear();
  createPageMock.mockClear();
});

afterEach(() => {
  setSceneBlobStore(null);
  useSceneStore.getState().replaceDocument(createDefaultDocument());
});

// The shell mounts every screen, so the first render is heavier than a screen
// test; keep it off the default 5 s against a loaded full-suite run.
describe('File ▸ Exit (F4)', { timeout: 20000 }, () => {
  it('closes a saved scene at once, with no confirmation', async () => {
    renderWithTheme(<App />);
    await screen.findByRole('toolbar', { name: 'Quick actions' });
    expect(useSceneStore.getState().isDirty()).toBe(false);

    await chooseExit();

    expect(await screen.findByTestId('session-closed')).toBeInTheDocument();
    expect(screen.queryByText('Exit VistaScape')).toBeNull();
    // The editor's menu and workspace are gone from the closed screen.
    expect(screen.queryByRole('toolbar', { name: 'Quick actions' })).toBeNull();
    expect(clearMock).toHaveBeenCalledTimes(1);
  });

  it('asks about unsaved work, with all three choices', async () => {
    editDocument();
    renderWithTheme(<App />);
    await screen.findByRole('toolbar', { name: 'Quick actions' });

    await chooseExit();

    const dialog = await screen.findByRole('dialog', { name: 'Exit VistaScape' });
    expect(within(dialog).getByRole('button', { name: 'Save and exit' })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Exit without saving' })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
    // Asking does not close anything yet.
    expect(screen.queryByTestId('session-closed')).toBeNull();
  });

  it('Cancel leaves the editor open and the session unclosed', async () => {
    editDocument();
    renderWithTheme(<App />);
    await screen.findByRole('toolbar', { name: 'Quick actions' });

    await chooseExit();
    const dialog = await screen.findByRole('dialog', { name: 'Exit VistaScape' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));

    await waitFor(() => expect(screen.queryByText('Exit VistaScape')).toBeNull());
    expect(screen.queryByTestId('session-closed')).toBeNull();
    expect(screen.getByRole('toolbar', { name: 'Quick actions' })).toBeInTheDocument();
    expect(useSceneStore.getState().isDirty()).toBe(true);
  });

  it('Exit without saving closes the session, then Reopen restores the same document', async () => {
    editDocument();
    const heading = useSceneStore.getState().document.settings.heading;
    renderWithTheme(<App />);
    await screen.findByRole('toolbar', { name: 'Quick actions' });

    await chooseExit();
    await screen.findByText('Exit VistaScape');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Exit without saving' }));

    expect(await screen.findByTestId('session-closed')).toBeInTheDocument();
    expect(screen.queryByRole('toolbar', { name: 'Quick actions' })).toBeNull();
    await waitFor(() => expect(clearMock).toHaveBeenCalledTimes(1));

    await user.click(screen.getByRole('button', { name: 'Reopen' }));

    expect(screen.queryByTestId('session-closed')).toBeNull();
    expect(screen.getByRole('toolbar', { name: 'Quick actions' })).toBeInTheDocument();
    // The same editor, not a reloaded scene: the edit and its dirty flag hold.
    expect(useSceneStore.getState().document.settings.heading).toBe(heading);
    expect(useSceneStore.getState().isDirty()).toBe(true);
  });

  it('Save and exit downloads the native scene, then closes', async () => {
    editDocument();
    renderWithTheme(<App />);
    await screen.findByRole('toolbar', { name: 'Quick actions' });

    await chooseExit();
    await screen.findByText('Exit VistaScape');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Save and exit' }));

    expect(await screen.findByTestId('session-closed')).toBeInTheDocument();
    expect(createPageMock).toHaveBeenCalledTimes(1);
    expect(createPageMock.mock.calls[0]?.[0]).toMatch(/\.vscape$/);
    expect(useSceneStore.getState().isDirty()).toBe(false);
  });

  it('Alt-X is the same action and stays out of text fields', async () => {
    editDocument();
    renderWithTheme(<App />);
    await screen.findByRole('toolbar', { name: 'Quick actions' });

    const input = document.createElement('input');
    document.body.appendChild(input);
    input.focus();
    fireEvent.keyDown(input, { key: 'x', altKey: true });
    expect(screen.queryByText('Exit VistaScape')).toBeNull();
    input.remove();

    fireEvent.keyDown(document, { key: 'x', altKey: true });
    expect(await screen.findByText('Exit VistaScape')).toBeInTheDocument();
  });

  it('File ▸ Open Landscape asks with the same dialog, and Cancel keeps the scene', async () => {
    const incoming = createDefaultDocument();
    incoming.settings.heading = 123;
    vi.mocked(openFile).mockResolvedValueOnce({
      name: 'next.vscape',
      bytes: await documentToNative(incoming, new MemoryBlobStore()),
    });
    editDocument();
    const heading = useSceneStore.getState().document.settings.heading;
    renderWithTheme(<App />);
    await screen.findByRole('toolbar', { name: 'Quick actions' });

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Open' }));
    const menu = await screen.findByRole('menu', { name: 'Open' });
    await user.click(within(menu).getByText('Open Landscape…'));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('button', { name: 'Save and open' })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Open without saving' })).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));

    await waitFor(() => expect(screen.queryByRole('button', { name: 'Save and open' })).toBeNull());
    expect(useSceneStore.getState().document.settings.heading).toBe(heading);
    expect(useSceneStore.getState().isDirty()).toBe(true);
  });
});
