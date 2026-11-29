/**
 * Animation screen (M10 step 6b): the path frame source and range, the output
 * settings, the warnings and the run controls.
 *
 * The path expansion and the export run are mocked: the kernel expansion is
 * proven by `cargo test --test m10_path` and the frame loop/writers by
 * `animation-loop.test.ts` / `animation-writers.test.ts`. Here the screen's own
 * wiring is what matters — which options the export gets, how progress/ETA/the
 * preview update, what is saved and that cancel/pause reach the run.
 */
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getAnimationRun, resetAnimationRun } from '@/app/animationRun';
import type * as FileAccessModule from '@/io/fileAccess';
import { saveFile } from '@/io/fileAccess';
import type {
  AnimationExport,
  AnimationExportOptions,
  AnimationExportOutcome,
} from '@/render/animationExport';
import { animationFormatSupport, createAnimationExport } from '@/render/animationExport';
import type { AnimationFrameMeta } from '@/render/animationLoop';
import type { RenderedFrame } from '@/render/final';
import type { PathPoint } from '@/scene/pathGeometry';
import { createDefaultDocument } from '@/scene/document';
import { useSceneStore } from '@/scene/store';
import { useUiStore } from '@/scene/uiState';
import { AnimationScreen } from '@/screens/AnimationScreen';

import { renderWithTheme } from './helpers';

const pathState = vi.hoisted(() => ({
  points: [] as unknown[],
  pending: false,
  error: null as string | null,
}));

const exportState = vi.hoisted(() => ({
  createAnimationExport: vi.fn(),
  animationFormatSupport: vi.fn(),
}));

vi.mock('@/scene/pathRuntime', () => ({
  usePathExpansion: () => pathState,
}));

vi.mock('@/render/animationExport', () => ({
  createAnimationExport: exportState.createAnimationExport,
  animationFormatSupport: exportState.animationFormatSupport,
  isAnimationExportError: (outcome: unknown) =>
    !!outcome && typeof outcome === 'object' && 'error' in outcome,
}));

vi.mock('@/io/fileAccess', async (importOriginal) => {
  const actual = await importOriginal<typeof FileAccessModule>();
  return { ...actual, saveFile: vi.fn() };
});

const saveFileMock = vi.mocked(saveFile);
const createExportMock = vi.mocked(createAnimationExport);
const supportMock = vi.mocked(animationFormatSupport);

const settings = () => useSceneStore.getState().document.settings;

/** `count` synthetic expanded points (only the screen's count matters here). */
function makePoints(count: number): PathPoint[] {
  return Array.from({ length: count }, (_, index) => ({
    x: index * 30,
    y: 0,
    z: 100,
    bank: 0,
    heading: 90,
    pitch: 0,
    targetX: 0,
    targetY: 0,
    targetZ: 0,
    hasTarget: false,
    segment: 1,
  }));
}

interface FakeRun {
  run: AnimationExport;
  pause: ReturnType<typeof vi.fn>;
  resume: ReturnType<typeof vi.fn>;
  cancel: ReturnType<typeof vi.fn>;
  resolve: (outcome: AnimationExportOutcome | null) => void;
}

/** A controllable export: the test drives callbacks and resolves the promise. */
function fakeRun(): FakeRun {
  let resolve!: (outcome: AnimationExportOutcome | null) => void;
  const promise = new Promise<AnimationExportOutcome | null>((done) => {
    resolve = done;
  });
  const pause = vi.fn();
  const resume = vi.fn();
  const cancel = vi.fn();
  return {
    run: {
      promise,
      progress: { frame: 0, total: 0, elapsedMs: 0, etaMs: 0, fps: 0 },
      pause,
      resume,
      cancel,
    },
    pause,
    resume,
    cancel,
    resolve,
  };
}

const frame: RenderedFrame = {
  width: 800,
  height: 600,
  dataUrl: 'data:image/png;base64,AAAA',
};

const meta: AnimationFrameMeta = { index: 2, point: 2, total: 5, frameRate: 15 };

beforeEach(() => {
  resetAnimationRun();
  useSceneStore.getState().replaceDocument(createDefaultDocument());
  useUiStore.setState({ requestedScreen: null });
  pathState.points = makePoints(5);
  pathState.pending = false;
  pathState.error = null;
  exportState.createAnimationExport.mockReset();
  exportState.animationFormatSupport.mockReset();
  exportState.animationFormatSupport.mockResolvedValue({ webm: true, mp4: false });
  saveFileMock.mockReset();
  saveFileMock.mockResolvedValue('animation.zip');
});

afterEach(() => {
  delete (globalThis as { showSaveFilePicker?: unknown }).showSaveFilePicker;
  vi.clearAllMocks();
});

type PickerGlobal = {
  showSaveFilePicker?: (options: { suggestedName?: string }) => Promise<{
    name: string;
    getFile: () => Promise<File>;
    createWritable: () => Promise<{
      write: (data: unknown) => Promise<void>;
      close: () => Promise<void>;
      abort?: () => Promise<void>;
    }>;
  }>;
};

describe('frame source and range', () => {
  it('shows the path frame count and clamps the 0-based range to M−1', async () => {
    const user = userEvent.setup();
    renderWithTheme(<AnimationScreen />);

    expect(screen.getByTestId('animation-frame-count')).toHaveTextContent(
      '5 frames from the current path',
    );
    expect(screen.getByTestId('animation-range-count')).toHaveTextContent('5 of 5 frames selected');

    const start = screen.getByLabelText('Start frame');
    const end = screen.getByLabelText('End frame');
    expect(start).toHaveValue('0');
    expect(end).toHaveValue('4');

    await user.clear(start);
    await user.type(start, '2{Enter}');
    expect(screen.getByTestId('animation-range-count')).toHaveTextContent('3 of 5 frames selected');

    // An end past the last point is clamped to M−1.
    await user.clear(end);
    await user.type(end, '9{Enter}');
    expect(end).toHaveValue('4');

    // Start after end: validation, not a silent clamp.
    await user.clear(end);
    await user.type(end, '1{Enter}');
    await user.clear(start);
    await user.type(start, '4{Enter}');
    expect(screen.getByTestId('animation-range-error')).toBeInTheDocument();
    expect(screen.getByTestId('animation-start')).toBeDisabled();
  });

  it('disables the run and links to the Path screen with no frames', async () => {
    const user = userEvent.setup();
    pathState.points = [];
    renderWithTheme(<AnimationScreen />);

    expect(screen.getByTestId('animation-frame-count')).toHaveTextContent('0 frames');
    expect(screen.getByTestId('animation-start')).toBeDisabled();
    expect(screen.getByTestId('animation-no-frames')).toHaveTextContent('at least 4');

    await user.click(screen.getByRole('button', { name: 'Open the Path screen' }));
    expect(useUiStore.getState().requestedScreen).toBe('path');
  });

  it('shows a pending expansion and a kernel error', () => {
    pathState.pending = true;
    pathState.error = 'worker unavailable';
    renderWithTheme(<AnimationScreen />);

    expect(screen.getByTestId('animation-pending')).toBeInTheDocument();
    expect(screen.getByTestId('animation-expansion-error')).toHaveTextContent('worker unavailable');
  });
});

describe('output settings', () => {
  it('annotates and refuses MP4 when the browser cannot encode it', async () => {
    const user = userEvent.setup();
    renderWithTheme(<AnimationScreen />);
    await waitFor(() => expect(supportMock).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByTestId('animation-format-support')).toBeInTheDocument());

    await user.click(screen.getByLabelText('Animation format'));
    const mp4 = screen.getByRole('option', {
      name: 'MP4 (H.264) — unavailable in this browser',
    });
    await user.click(mp4);

    // The selection did not move off the always-available PNG sequence.
    expect(screen.getByLabelText('Animation format')).toHaveTextContent('PNG sequence (.zip)');
  });

  it('writes the frame rate, size and supersample as coalesced document edits', async () => {
    const user = userEvent.setup();
    renderWithTheme(<AnimationScreen />);

    const rate = screen.getByLabelText('Animation frame rate');
    await user.clear(rate);
    await user.type(rate, '30{Enter}');
    expect(settings().frame_rate).toBe(30);

    const width = screen.getByLabelText('Animation width');
    await user.clear(width);
    await user.type(width, '1280{Enter}');
    expect(settings().image_size).toEqual([1280, 600]);

    await user.click(screen.getByLabelText('Animation supersampling'));
    await user.click(screen.getByRole('option', { name: '2×' }));
    expect(settings().image_supersample).toBe(2);
  });

  it('sanitises the file base and follows the format extension', async () => {
    const user = userEvent.setup();
    renderWithTheme(<AnimationScreen />);

    const name = screen.getByLabelText('Animation file name');
    await user.clear(name);
    await user.type(name, 'My Scene/01');
    expect(screen.getByTestId('animation-file-name')).toHaveTextContent('My_Scene_01.zip');

    await user.click(screen.getByLabelText('Animation format'));
    await user.click(screen.getByRole('option', { name: 'WebM (VP9)' }));
    expect(screen.getByTestId('animation-file-name')).toHaveTextContent('My_Scene_01.webm');
  });

  it('warns above 2000 frames at a size over 1080p', async () => {
    const user = userEvent.setup();
    pathState.points = makePoints(2001);
    renderWithTheme(<AnimationScreen />);

    const width = screen.getByLabelText('Animation width');
    await user.clear(width);
    await user.type(width, '2048{Enter}');
    const height = screen.getByLabelText('Animation height');
    await user.clear(height);
    await user.type(height, '1536{Enter}');

    expect(screen.getByTestId('animation-frame-warning')).toHaveTextContent('2001 frames');
    expect(screen.getByTestId('animation-frame-warning')).toHaveTextContent('2048×1536');
  });

  it('refuses an odd MP4 frame size before the run starts', async () => {
    const user = userEvent.setup();
    supportMock.mockResolvedValue({ webm: true, mp4: true });
    renderWithTheme(<AnimationScreen />);
    await waitFor(() => expect(supportMock).toHaveBeenCalled());

    await user.click(screen.getByLabelText('Animation format'));
    // The option only carries the plain label once the probe answered true.
    await user.click(await screen.findByRole('option', { name: 'MP4 (H.264)' }));
    expect(screen.queryByTestId('animation-mp4-size-error')).not.toBeInTheDocument();
    expect(screen.getByTestId('animation-start')).not.toBeDisabled();

    const width = screen.getByLabelText('Animation width');
    await user.clear(width);
    await user.type(width, '801{Enter}');

    const warning = screen.getByTestId('animation-mp4-size-error');
    expect(warning).toHaveTextContent('MP4 (H.264) output needs an even frame size, not 801×600');
    expect(screen.getByTestId('animation-start')).toBeDisabled();

    await user.clear(width);
    await user.type(width, '802{Enter}');
    expect(screen.queryByTestId('animation-mp4-size-error')).not.toBeInTheDocument();
    expect(screen.getByTestId('animation-start')).not.toBeDisabled();
  });
});

describe('run controls', () => {
  it('streams progress/ETA/preview and saves the finished file', async () => {
    const user = userEvent.setup();
    const fake = fakeRun();
    createExportMock.mockReturnValue(fake.run);
    renderWithTheme(<AnimationScreen />);
    await waitFor(() => expect(supportMock).toHaveBeenCalled());

    await user.click(screen.getByLabelText('Animation format'));
    await user.click(screen.getByRole('option', { name: 'PNG sequence (.zip)' }));
    await user.click(screen.getByTestId('animation-start'));

    expect(createExportMock).toHaveBeenCalledTimes(1);
    const options = createExportMock.mock.calls[0]![0] as AnimationExportOptions;
    expect(options.points).toHaveLength(5);
    expect(options.startFrame).toBe(0);
    expect(options.endFrame).toBe(4);
    expect(options.width).toBe(800);
    expect(options.height).toBe(600);
    expect(options.format).toBe('png-zip');
    expect(options.frameRate).toBe(15);
    expect(options.supersample).toBe(1);
    expect(options.base).toBe('animation');

    act(() => {
      options.onProgress?.({ frame: 2, total: 5, elapsedMs: 2000, etaMs: 4000, fps: 1.5 });
    });
    const progressText = screen.getByTestId('animation-progress-text');
    expect(progressText).toHaveTextContent('Frame 2 of 5');
    expect(progressText).toHaveTextContent('40%');
    expect(progressText).toHaveTextContent('1.50 fps');
    expect(screen.getByTestId('animation-eta')).toHaveTextContent('~4s left');

    act(() => options.onFrame?.(frame, 2, meta));
    expect(screen.getByTestId('animation-preview')).toHaveAttribute('src', frame.dataUrl);

    await user.click(screen.getByTestId('animation-pause'));
    expect(fake.pause).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('animation-pause')).toHaveTextContent('Resume');
    await user.click(screen.getByTestId('animation-pause'));
    expect(fake.resume).toHaveBeenCalledTimes(1);

    const bytes = new Uint8Array([1, 2, 3]);
    await act(async () => {
      fake.resolve({
        bytes,
        streamed: false,
        size: bytes.length,
        fileName: 'animation.zip',
        mime: 'application/zip',
        frames: 5,
        warning: null,
        elapsedMs: 2500,
      });
      await Promise.resolve();
    });

    await waitFor(() => expect(saveFileMock).toHaveBeenCalledTimes(1));
    expect(saveFileMock).toHaveBeenCalledWith(
      'animation.zip',
      bytes,
      '.zip',
      'PNG sequence animation',
    );
    expect(screen.getByTestId('animation-result')).toHaveTextContent('Saved animation.zip');
    expect(screen.getByTestId('animation-result')).toHaveTextContent('5 frames');
    expect(screen.getByTestId('animation-result')).toHaveTextContent('3 B');
    expect(screen.getByTestId('animation-result')).toHaveTextContent('2.5s');
  });

  it('shows an export error and its warning', async () => {
    const user = userEvent.setup();
    const fake = fakeRun();
    createExportMock.mockReturnValue(fake.run);
    renderWithTheme(<AnimationScreen />);

    await user.click(screen.getByTestId('animation-start'));
    await act(async () => {
      fake.resolve({ error: 'WebM encoding is not supported', frames: 3, warning: 'capped' });
      await Promise.resolve();
    });

    expect(screen.getByTestId('animation-error')).toHaveTextContent(
      'WebM encoding is not supported',
    );
    expect(screen.getByTestId('animation-run-warning')).toHaveTextContent('capped');
    expect(saveFileMock).not.toHaveBeenCalled();
  });

  it('cancels the run and reports it', async () => {
    const user = userEvent.setup();
    const first = fakeRun();
    createExportMock.mockReturnValueOnce(first.run);
    renderWithTheme(<AnimationScreen />);

    await user.click(screen.getByTestId('animation-start'));
    await user.click(screen.getByTestId('animation-cancel'));
    expect(first.cancel).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('animation-result')).toHaveTextContent('cancelled');
    expect(getAnimationRun().running).toBe(false);
  });

  it('picks the destination before the run and saves a streamed export without saveFile', async () => {
    const user = userEvent.setup();
    const write = vi.fn(() => Promise.resolve());
    const close = vi.fn(() => Promise.resolve());
    const abort = vi.fn(() => Promise.resolve());
    const picker = vi.fn(async () => ({
      name: 'chosen.zip',
      getFile: async () => new File([], 'chosen.zip'),
      createWritable: async () => ({ write, close, abort }),
    }));
    (globalThis as PickerGlobal).showSaveFilePicker = picker;

    const fake = fakeRun();
    createExportMock.mockReturnValue(fake.run);
    renderWithTheme(<AnimationScreen />);
    await user.click(screen.getByTestId('animation-start'));

    await waitFor(() => expect(createExportMock).toHaveBeenCalledTimes(1));
    expect(picker).toHaveBeenCalledWith(
      expect.objectContaining({ suggestedName: 'animation.zip' }),
    );
    const options = createExportMock.mock.calls[0]![0] as AnimationExportOptions;
    expect(options.sink).toBeDefined();

    await act(async () => {
      fake.resolve({
        bytes: null,
        streamed: true,
        size: 4096,
        fileName: 'animation.zip',
        mime: 'application/zip',
        frames: 5,
        warning: null,
        elapsedMs: 1000,
      });
      await Promise.resolve();
    });

    expect(saveFileMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('animation-result')).toHaveTextContent('Saved chosen.zip');
    expect(screen.getByTestId('animation-result')).toHaveTextContent('4.0 KB');
  });

  it('cancelling the destination picker cancels the run without rendering', async () => {
    const user = userEvent.setup();
    (globalThis as PickerGlobal).showSaveFilePicker = vi.fn(() =>
      Promise.reject(new DOMException('dismissed', 'AbortError')),
    );
    renderWithTheme(<AnimationScreen />);
    await user.click(screen.getByTestId('animation-start'));

    await waitFor(() => expect(getAnimationRun().result).toContain('cancelled'));
    expect(createExportMock).not.toHaveBeenCalled();
    expect(saveFileMock).not.toHaveBeenCalled();
  });

  it('keeps the run alive when the screen unmounts and reattaches on remount', async () => {
    const user = userEvent.setup();
    const fake = fakeRun();
    createExportMock.mockReturnValue(fake.run);
    const view = renderWithTheme(<AnimationScreen />);

    await user.click(screen.getByTestId('animation-start'));
    const options = createExportMock.mock.calls[0]![0] as AnimationExportOptions;
    view.unmount();
    expect(fake.cancel).not.toHaveBeenCalled();
    expect(getAnimationRun().running).toBe(true);

    // Progress arriving while no screen is mounted is kept.
    act(() => {
      options.onProgress?.({ frame: 3, total: 5, elapsedMs: 3000, etaMs: 2000, fps: 1 });
    });
    renderWithTheme(<AnimationScreen />);
    expect(screen.getByTestId('animation-progress-text')).toHaveTextContent('Frame 3 of 5');
    expect(screen.getByTestId('animation-cancel')).not.toBeDisabled();
    expect(screen.getByTestId('animation-start')).toBeDisabled();

    // The run finishes (and saves) even if the screen is gone again.
    cleanup();
    const bytes = new Uint8Array([9]);
    await act(async () => {
      fake.resolve({
        bytes,
        streamed: false,
        size: bytes.length,
        fileName: 'animation.zip',
        mime: 'application/zip',
        frames: 5,
        warning: null,
        elapsedMs: 1000,
      });
      await Promise.resolve();
    });
    await waitFor(() => expect(saveFileMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(getAnimationRun().result).toContain('Saved animation.zip'));
    renderWithTheme(<AnimationScreen />);
    expect(screen.getByTestId('animation-result')).toHaveTextContent('Saved animation.zip');

    // The remounted screen's Cancel still reaches a new run.
    const second = fakeRun();
    createExportMock.mockReturnValueOnce(second.run);
    await user.click(screen.getByTestId('animation-start'));
    await user.click(screen.getByTestId('animation-cancel'));
    expect(second.cancel).toHaveBeenCalledTimes(1);
  });
});

describe('progress helpers', () => {
  it('formats bytes and the ETA', async () => {
    const { formatAnimationBytes, formatAnimationEta } = await import('@/screens/AnimationScreen');
    expect(formatAnimationBytes(512)).toBe('512 B');
    expect(formatAnimationBytes(1536)).toBe('1.5 KB');
    expect(formatAnimationBytes(12 * 1024 * 1024)).toBe('12.0 MB');
    expect(formatAnimationEta(4000)).toBe('~4s left');
    expect(formatAnimationEta(1)).toBe('~1s left');
    expect(formatAnimationEta(0)).toBe('—');
  });
});

// Keep a fireEvent use so the helper import stays meaningful if the suite is
// trimmed (a click on a disabled control must not start a run).
describe('disabled run', () => {
  it('does not create an export without frames', () => {
    pathState.points = [];
    renderWithTheme(<AnimationScreen />);
    fireEvent.click(screen.getByTestId('animation-start'));
    expect(createExportMock).not.toHaveBeenCalled();
  });
});
