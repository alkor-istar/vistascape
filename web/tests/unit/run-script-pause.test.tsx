/**
 * F10 integration: the Run Script hooks that only `useSceneFile` can wire.
 *
 *  - `Pause` suspends the run on the dialog (`scriptPause`) and Continue/Stop
 *    decide whether the rest of the script runs.
 *  - A path-taking hook asks for the referenced file
 *    (`CloudLoad` here: no kernel decode, so the picker path is what the test
 *    exercises), so a production build can run a script that names files.
 *
 * The kernel's cloud generator is stubbed, since the fallback needs a current
 * pattern to merge the loaded bytes into.
 */
import { act, fireEvent, renderHook, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { MemoryBlobStore, setSceneBlobStore } from '@/io/blobStore';
import { openFile } from '@/io/fileAccess';
import { useSceneFile } from '@/app/useSceneFile';
import { ScriptPauseDialog } from '@/app/ScriptPauseDialog';
import { createDefaultDocument } from '@/scene/document';
import { useSceneStore } from '@/scene/store';

import { renderWithTheme } from './helpers';

const reported = vi.hoisted(() => ({ cloudCalls: 0 }));

vi.mock('@/kernel/singleton', () => ({
  getKernelClient: () => ({
    cloudPattern: async () => {
      reported.cloudCalls += 1;
      return new Uint8Array(256 * 256).fill(0);
    },
  }),
  installDebugHandle: () => undefined,
}));

vi.mock('@/io/fileAccess', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, openFile: vi.fn(), supportsDirectoryPicker: () => false };
});

const openFileMock = vi.mocked(openFile);

const HEADER = 'Vista Script File\n\n';

function script(name: string, body: string) {
  return { name, bytes: new TextEncoder().encode(`${HEADER}${body}`) };
}

beforeEach(() => {
  openFileMock.mockReset();
  setSceneBlobStore(new MemoryBlobStore());
  useSceneStore.getState().replaceDocument(createDefaultDocument());
});

describe('Pause', () => {
  it('waits for Continue, then runs the rest of the script', async () => {
    const { result } = renderHook(() => useSceneFile());
    let run!: Promise<void>;
    act(() => {
      run = result.current.runScriptFile({
        file: script('pause.scr', 'Haze 10\nPause\nHaze 90\n'),
        output: null,
      });
    });

    await waitFor(() => expect(result.current.scriptPause).not.toBeNull());
    expect(result.current.scriptPause).toEqual({ script: 'pause.scr', line: 4 });
    // Suspended: the line after Pause has not run.
    expect(useSceneStore.getState().document.settings.haze).toBe(10);

    act(() => result.current.resolveScriptPause('continue'));
    await act(async () => {
      await run;
    });

    expect(result.current.scriptPause).toBeNull();
    expect(useSceneStore.getState().document.settings.haze).toBe(90);
    expect(result.current.error).toBeNull();
    expect(result.current.message).toContain('0 errors');
  });

  it('stops the run on Stop, keeping the commands already run', async () => {
    const { result } = renderHook(() => useSceneFile());
    let run!: Promise<void>;
    act(() => {
      run = result.current.runScriptFile({
        file: script('stop.scr', 'Haze 10\nPause\nHaze 90\n'),
        output: null,
      });
    });

    await waitFor(() => expect(result.current.scriptPause).not.toBeNull());
    act(() => result.current.resolveScriptPause('stop'));
    await act(async () => {
      await run;
    });

    expect(result.current.scriptPause).toBeNull();
    expect(useSceneStore.getState().document.settings.haze).toBe(10);
    expect(result.current.error).toBeNull();
    // `Haze 10` and the `Pause` line itself were executed; `Haze 90` was not.
    expect(result.current.message).toContain('2 commands');
  });
});

describe('the Pause dialog', () => {
  it('shows the script and line and answers Continue', () => {
    const onAnswer = vi.fn();
    renderWithTheme(
      <ScriptPauseDialog request={{ script: 'pause.scr', line: 4 }} onAnswer={onAnswer} />,
    );
    expect(screen.getByText('Continue or Stop script?')).toBeInTheDocument();
    expect(screen.getByText(/pause\.scr paused at line 4/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(onAnswer).toHaveBeenCalledWith('continue');
  });

  it('answers Stop, and renders nothing while no script pauses', () => {
    const onAnswer = vi.fn();
    const { rerender } = renderWithTheme(
      <ScriptPauseDialog request={{ script: 'pause.scr', line: 4 }} onAnswer={onAnswer} />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(onAnswer).toHaveBeenCalledWith('stop');

    rerender(<ScriptPauseDialog request={null} onAnswer={onAnswer} />);
    expect(screen.queryByText('Continue or Stop script?')).toBeNull();
  });
});

describe('the picker fallback (F10)', () => {
  it('picks a path-taking hook’s file', async () => {
    const picked = Uint8Array.of(1, 2, 3, 4);
    openFileMock.mockResolvedValue({ name: 'storm.cld', bytes: picked });

    const { result } = renderHook(() => useSceneFile());
    await act(async () => {
      await result.current.runScriptFile({
        file: script('cloud.scr', 'CloudLoad C:\\job\\storm.cld\n'),
        output: null,
      });
    });

    expect(openFileMock).toHaveBeenCalledWith('.cld', 'Cloud pattern');
    expect(reported.cloudCalls).toBeGreaterThan(0);
    expect(result.current.error).toBeNull();
    expect(useSceneStore.getState().document.cloudPatternBlobId).toMatch(/^[0-9a-f]{64}$/);
  });

  it('reports a cancelled picker without failing the whole run', async () => {
    openFileMock.mockResolvedValue(null);

    const { result } = renderHook(() => useSceneFile());
    await act(async () => {
      await result.current.runScriptFile({
        file: script('cloud.scr', 'CloudLoad C:\\job\\storm.cld\nHaze 42\n'),
        output: null,
      });
    });

    // The command failed (one error in the summary), the next line still ran.
    expect(result.current.error).toBeNull();
    expect(result.current.message).toContain('1 errors');
    expect(useSceneStore.getState().document.settings.haze).toBe(42);
  });
});
