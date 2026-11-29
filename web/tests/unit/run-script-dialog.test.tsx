/**
 * File ▸ Run Script… dialog (F9): the script picker feeds the run request; Run
 * is disabled until a script is chosen and defaults to no frame output (the
 * renderer's no-`-o` behaviour).
 */
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { RunScriptDialog } from '@/app/RunScriptDialog';
import { openFile } from '@/io/fileAccess';

import { renderWithTheme } from './helpers';

vi.mock('@/io/fileAccess', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    openFile: vi.fn(),
    supportsDirectoryPicker: () => false,
  };
});

const openFileMock = vi.mocked(openFile);

describe('Run Script dialog', () => {
  it('runs the chosen script with no frame output by default', async () => {
    openFileMock.mockResolvedValue({
      name: 'make.scr',
      bytes: new TextEncoder().encode('Vista Script File\n\n'),
    });
    const onRun = vi.fn();
    renderWithTheme(<RunScriptDialog open onClose={() => undefined} onRun={onRun} />);

    const run = screen.getByRole('button', { name: 'Run' });
    expect(run).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Choose…' }));
    await screen.findByText('make.scr');
    expect(run).toBeEnabled();

    fireEvent.click(run);
    await waitFor(() => expect(onRun).toHaveBeenCalledTimes(1));
    expect(onRun.mock.calls[0]![0]).toMatchObject({
      file: { name: 'make.scr' },
      output: null,
    });
  });

  it('offers no folder mode without the directory picker', () => {
    renderWithTheme(<RunScriptDialog open onClose={() => undefined} onRun={() => undefined} />);
    expect(screen.getByText(/No frame output/)).toBeInTheDocument();
    expect(screen.queryByText(/Folder \(one file per frame\)/)).toBeNull();
  });
});
