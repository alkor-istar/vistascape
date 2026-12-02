/**
 * SceneSession's blob-sweep gate: closed while the "Restore last session?"
 * prompt is pending, open (and a sweep requested) once it is answered, closed
 * again while a load is busy.
 */
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { SceneSession } from '@/app/SceneSession';
import type { SceneFileApi } from '@/app/useSceneFile';
import { loadAutosave } from '@/io/autosave';
import { createBlobSweeper, type BlobSweeperOptions } from '@/io/blobSweep';
import { createDefaultDocument } from '@/scene/document';

import { renderWithTheme } from './helpers';

vi.mock('@/io/autosave', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    installAutosave: vi.fn(() => () => undefined),
    loadAutosave: vi.fn(),
    clearAutosave: vi.fn(() => Promise.resolve()),
    loadRestorePromptDisabled: vi.fn(() => Promise.resolve(false)),
  };
});
vi.mock('@/io/blobSweep', () => ({
  holdSessionLock: () => () => undefined,
  createBlobSweeper: vi.fn(),
}));

const request = vi.fn();
let options: BlobSweeperOptions | null = null;
vi.mocked(createBlobSweeper).mockImplementation((opts) => {
  options = opts;
  return { request, runNow: () => Promise.resolve(null), dispose: () => undefined };
});

const idle = {
  busy: false,
  message: null,
  error: null,
  placement: null,
  binaryElevation: null,
  openInstallFile: vi.fn(() => Promise.resolve()),
  resolvePlacement: vi.fn(),
  loadStartupScene: vi.fn(() => Promise.resolve()),
} as unknown as SceneFileApi;

beforeEach(() => {
  request.mockClear();
  options = null;
  vi.mocked(loadAutosave).mockResolvedValue({
    document: createDefaultDocument(),
    fileName: 'yosemite.v4s',
    savedAt: Date.UTC(2026, 10, 20, 12),
  });
});

describe('blob sweep gate', () => {
  it('stays closed while the restore prompt is pending and opens once answered', async () => {
    const user = userEvent.setup();
    const view = renderWithTheme(<SceneSession file={idle} onMessage={() => undefined} />);
    await screen.findByText('Restore last session?');
    expect(options?.canSweep()).toBe(false);
    expect(request).not.toHaveBeenCalled();

    await user.keyboard('{Escape}');
    await waitFor(() => expect(options?.canSweep()).toBe(true));
    expect(request).toHaveBeenCalled();

    // A busy load closes the gate again.
    view.rerender(<SceneSession file={{ ...idle, busy: true }} onMessage={() => undefined} />);
    expect(options?.canSweep()).toBe(false);
  });

  it('opens without a prompt when there is no autosave', async () => {
    vi.mocked(loadAutosave).mockResolvedValue(null);
    renderWithTheme(<SceneSession file={idle} onMessage={() => undefined} />);
    await waitFor(() => expect(options?.canSweep()).toBe(true));
    expect(request).toHaveBeenCalled();
  });
});
