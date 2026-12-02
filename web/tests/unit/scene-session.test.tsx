/**
 * The "Restore last session?" prompt: dismissing it (Escape, ✕, an overlay
 * click) keeps the autosave for the next load; Discard deletes it; Discard
 * forever (T9) deletes it and stores the preference that stops the prompt, with
 * a notice that can turn the preference back on.
 */
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { SceneSession } from '@/app/SceneSession';
import type { SceneFileApi } from '@/app/useSceneFile';
import {
  clearAutosave,
  clearRestorePromptPreference,
  installAutosave,
  loadAutosave,
  loadRestorePromptDisabled,
  setRestorePromptDisabled,
} from '@/io/autosave';
import { useToastStore } from '@/app/ui/toasts';
import { createDefaultDocument } from '@/scene/document';
import { useSceneStore } from '@/scene/store';

import { renderWithTheme } from './helpers';

vi.mock('@/io/autosave', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    installAutosave: vi.fn(() => () => undefined),
    loadAutosave: vi.fn(),
    clearAutosave: vi.fn(() => Promise.resolve()),
    loadRestorePromptDisabled: vi.fn(() => Promise.resolve(false)),
    setRestorePromptDisabled: vi.fn(() => Promise.resolve()),
    clearRestorePromptPreference: vi.fn(() => Promise.resolve()),
  };
});

const loadMock = vi.mocked(loadAutosave);
const clearMock = vi.mocked(clearAutosave);
const loadPromptOffMock = vi.mocked(loadRestorePromptDisabled);
const setPromptOffMock = vi.mocked(setRestorePromptDisabled);
const clearPromptOffMock = vi.mocked(clearRestorePromptPreference);

const file = {
  message: null,
  error: null,
  placement: null,
  openInstallFile: vi.fn(() => Promise.resolve()),
  resolvePlacement: vi.fn(),
  loadStartupScene: vi.fn(() => Promise.resolve()),
} as unknown as SceneFileApi;

const loadStartupMock = file.loadStartupScene as ReturnType<typeof vi.fn>;

beforeEach(() => {
  loadMock.mockReset();
  loadStartupMock.mockClear();
  clearMock.mockClear();
  loadPromptOffMock.mockReset();
  loadPromptOffMock.mockResolvedValue(false);
  setPromptOffMock.mockClear();
  clearPromptOffMock.mockClear();
  loadMock.mockResolvedValue({
    document: createDefaultDocument(),
    fileName: 'yosemite.v4s',
    savedAt: Date.UTC(2026, 10, 20, 12),
  });
});

async function showPrompt() {
  renderWithTheme(<SceneSession file={file} onMessage={() => undefined} />);
  await screen.findByText('Restore last session?');
}

describe('restore prompt', () => {
  it('keeps the autosave when dismissed with Escape', async () => {
    const user = userEvent.setup();
    await showPrompt();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByText('Restore last session?')).toBeNull());
    expect(clearMock).not.toHaveBeenCalled();
    expect(setPromptOffMock).not.toHaveBeenCalled();
  });

  it('keeps the autosave when closed with the ✕ button or the overlay', async () => {
    const user = userEvent.setup();
    await showPrompt();
    await user.click(screen.getByRole('button', { name: 'Close dialog' }));
    await waitFor(() => expect(screen.queryByText('Restore last session?')).toBeNull());

    await showPrompt();
    await user.click(screen.getByTestId('dialog-overlay'));
    await waitFor(() => expect(screen.queryByText('Restore last session?')).toBeNull());
    expect(clearMock).not.toHaveBeenCalled();
    expect(setPromptOffMock).not.toHaveBeenCalled();
  });

  it('deletes the autosave only through Discard, without storing a preference', async () => {
    const user = userEvent.setup();
    await showPrompt();
    await user.click(screen.getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(clearMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByText('Restore last session?')).toBeNull());
    expect(setPromptOffMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId('restore-prompt-off')).toBeNull();
  });

  it('does not offer the prompt when the preference is already stored', async () => {
    loadPromptOffMock.mockResolvedValue(true);
    renderWithTheme(<SceneSession file={file} onMessage={() => undefined} />);
    await screen.findByTestId('restore-prompt-off');
    expect(loadMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Restore last session?')).toBeNull();
  });

  it('Discard forever clears the record, stores the flag and shows the notice', async () => {
    const user = userEvent.setup();
    await showPrompt();
    await user.click(screen.getByRole('button', { name: 'Discard forever' }));
    await waitFor(() => expect(clearMock).toHaveBeenCalledTimes(1));
    expect(setPromptOffMock).toHaveBeenCalledWith(true);
    await waitFor(() => expect(screen.queryByText('Restore last session?')).toBeNull());
    expect(await screen.findByTestId('restore-prompt-off')).toBeTruthy();
  });

  it('turns the preference back on from the notice', async () => {
    loadPromptOffMock.mockResolvedValue(true);
    const user = userEvent.setup();
    renderWithTheme(<SceneSession file={file} onMessage={() => undefined} />);
    await screen.findByTestId('restore-prompt-off');
    await user.click(screen.getByRole('button', { name: 'Turn it back on' }));
    await waitFor(() => expect(clearPromptOffMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByTestId('restore-prompt-off')).toBeNull());
  });
});

describe('the bundled startup scene on a first run', () => {
  it('loads it when there is no autosave record', async () => {
    loadMock.mockResolvedValue(null);
    renderWithTheme(<SceneSession file={file} onMessage={() => undefined} />);
    await waitFor(() => expect(loadStartupMock).toHaveBeenCalledTimes(1));
  });

  it('does not load it while a record is offered, and loads it after Discard', async () => {
    const user = userEvent.setup();
    await showPrompt();
    expect(loadStartupMock).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(loadStartupMock).toHaveBeenCalledTimes(1));
  });

  it('loads it after Discard forever', async () => {
    const user = userEvent.setup();
    await showPrompt();
    await user.click(screen.getByRole('button', { name: 'Discard forever' }));
    await waitFor(() => expect(loadStartupMock).toHaveBeenCalledTimes(1));
  });

  it('does not load it when the prompt is dismissed (the record stays for the next visit)', async () => {
    const user = userEvent.setup();
    await showPrompt();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByText('Restore last session?')).toBeNull());
    expect(loadStartupMock).not.toHaveBeenCalled();
  });
});

describe('the dirty flag after Restore', () => {
  beforeEach(() => {
    useSceneStore.getState().replaceDocument(createDefaultDocument());
  });

  it('restores a clean autosave without unsaved changes', async () => {
    loadMock.mockResolvedValue({
      document: createDefaultDocument(),
      fileName: 'yosemite.v4s',
      savedAt: Date.UTC(2026, 10, 20, 12),
      dirty: false,
    });
    const user = userEvent.setup();
    await showPrompt();
    await user.click(screen.getByRole('button', { name: 'Restore' }));
    await waitFor(() => expect(useSceneStore.getState().fileName).toBe('yosemite.v4s'));
    expect(useSceneStore.getState().isDirty()).toBe(false);
  });

  it('restores an edited autosave as unsaved work', async () => {
    loadMock.mockResolvedValue({
      document: createDefaultDocument(),
      fileName: 'yosemite.v4s',
      savedAt: Date.UTC(2026, 10, 20, 12),
      dirty: true,
    });
    const user = userEvent.setup();
    await showPrompt();
    await user.click(screen.getByRole('button', { name: 'Restore' }));
    await waitFor(() => expect(useSceneStore.getState().fileName).toBe('yosemite.v4s'));
    expect(useSceneStore.getState().isDirty()).toBe(true);
  });

  it('treats a record without the flag as unsaved work (old records)', async () => {
    const user = userEvent.setup();
    await showPrompt();
    await user.click(screen.getByRole('button', { name: 'Restore' }));
    await waitFor(() => expect(useSceneStore.getState().fileName).toBe('yosemite.v4s'));
    expect(useSceneStore.getState().isDirty()).toBe(true);
  });
});

describe('autosave errors', () => {
  const installMock = vi.mocked(installAutosave);

  beforeEach(() => {
    installMock.mockClear();
    useToastStore.getState().clear();
    loadMock.mockResolvedValue(null);
  });

  it('announces a failed write once, until a write succeeds again', async () => {
    renderWithTheme(<SceneSession file={file} onMessage={() => undefined} />);
    await waitFor(() => expect(installMock).toHaveBeenCalled());
    const options = installMock.mock.calls.at(-1)![1]!;
    options.onError?.(new Error('QuotaExceededError'));
    options.onError?.(new Error('QuotaExceededError'));
    expect(useToastStore.getState().toasts).toHaveLength(1);
    expect(useToastStore.getState().toasts[0]).toMatchObject({
      tone: 'error',
      detail: 'QuotaExceededError',
    });
    options.onSaved?.({ document: createDefaultDocument(), fileName: null, savedAt: 0 });
    options.onError?.(new Error('again'));
    expect(useToastStore.getState().toasts).toHaveLength(2);
  });

  it('reports an unreadable record and holds autosave when it could not be kept aside', async () => {
    const dispose = vi.fn();
    installMock.mockImplementation(() => dispose);
    loadMock.mockImplementation(async (options) => {
      options?.onUnreadable?.(new Error('unsupported scene format 9'), false);
      return null;
    });
    renderWithTheme(<SceneSession file={file} onMessage={() => undefined} />);
    await waitFor(() => expect(useToastStore.getState().toasts).toHaveLength(1));
    expect(useToastStore.getState().toasts[0]!.message).toContain('autosave is off');
    // The installed autosave is torn down and not re-armed.
    await waitFor(() => expect(dispose).toHaveBeenCalled());
    expect(installMock).toHaveBeenCalledTimes(1);
    installMock.mockImplementation(() => () => undefined);
  });
});

describe('the placement-mode prompt', () => {
  it('cancels the load when dismissed (Escape), instead of proceeding with Auto', async () => {
    loadMock.mockResolvedValue(null);
    const resolvePlacement = vi.fn();
    const asking = {
      ...file,
      resolvePlacement,
      placement: { fileName: 'tile.v4s', fileGrid: [6, 6], currentGrid: [10, 10] },
    } as unknown as SceneFileApi;
    const user = userEvent.setup();
    renderWithTheme(<SceneSession file={asking} onMessage={() => undefined} />);
    await screen.findByText('Choose placement mode');
    await user.keyboard('{Escape}');
    expect(resolvePlacement).toHaveBeenCalledWith(null);
    expect(resolvePlacement).not.toHaveBeenCalledWith('auto');
  });
});
