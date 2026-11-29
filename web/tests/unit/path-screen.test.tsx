/**
 * Path screen (M10 step 4b) against docs/user-guide.md/path.md: the status line, the
 * map tools, the six vehicle presets, spline/surface/speed settings, the node
 * list and its numeric editor, `.SCR` import/export and the scrubber.
 *
 * The kernel expansion is a stand-in (`setPathExpansionKernel`) that returns a
 * fixed 12-float point list, so the screen's status and scrubber run without a
 * worker; the real expansion is proven by `cargo test --test m10_path`.
 */
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as FileAccessModule from '@/io/fileAccess';
import { openFile, saveFile } from '@/io/fileAccess';
import {
  getPreviewCameraOverride,
  setPreviewCameraOverride,
  shownCamera,
  withPreviewCameraOverride,
} from '@/render/previewCamera';
import { createDefaultDocument, type PathNode } from '@/scene/document';
import { createPathNode, pathSetting } from '@/scene/path';
import { PATH_POINT_STRIDE, type PathPoint } from '@/scene/pathGeometry';
import {
  resetPathExpansion,
  setPathExpansionKernel,
  whenPathExpansionSettled,
} from '@/scene/pathRuntime';
import { formatPathScript, type PathFrame } from '@/scene/pathScript';
import { useSceneStore } from '@/scene/store';
import { resetTerrainRuntime, setTerrainKernel } from '@/scene/terrainRuntime';
import { useUiStore } from '@/scene/uiState';
import { PathScreen, speedMetresPerSecond } from '@/screens/PathScreen';
import { PATH_PRESET_WORD } from '@/screens/path/presets';

import { renderWithTheme } from './helpers';

vi.mock('@/io/fileAccess', async (importOriginal) => {
  const actual = await importOriginal<typeof FileAccessModule>();
  return { ...actual, openFile: vi.fn(), saveFile: vi.fn() };
});

const openFileMock = vi.mocked(openFile);
const saveFileMock = vi.mocked(saveFile);

const path = () => useSceneStore.getState().document.path;
const settings = () => useSceneStore.getState().document.settings;

/** Three expanded frames along +x (the scrubber's and the status's input). */
const FRAME_FRAMES: readonly PathFrame[] = [
  { x: 10, y: 20, z: 30, bank: 5, heading: 90, pitch: -2 },
  { x: 40, y: 20, z: 32, bank: 4, heading: 91, pitch: -1 },
  { x: 70, y: 20, z: 34, bank: 3, heading: 92, pitch: 0 },
];

const FRAME_POINTS: readonly Partial<PathPoint>[] = FRAME_FRAMES.map((frame) => ({
  ...frame,
  segment: 1,
}));

/** Four nodes open along +x: the minimum a path needs to expand. */
function fourNodes(): PathNode[] {
  return [
    createPathNode(0, 0, 0, 3000),
    createPathNode(30, 0, 100, 3000),
    createPathNode(60, 0, 200, 3000),
    createPathNode(90, 0, 300, 3000),
  ];
}

/** Encode point records as the kernel's 12-float stride. */
function encodePoints(points: readonly Partial<PathPoint>[]): Float32Array {
  const floats = new Float32Array(points.length * PATH_POINT_STRIDE);
  points.forEach((point, index) => {
    const at = index * PATH_POINT_STRIDE;
    floats.set(
      [
        point.x ?? 0,
        point.y ?? 0,
        point.z ?? 0,
        point.bank ?? 0,
        point.heading ?? 0,
        point.pitch ?? 0,
        point.targetX ?? 0,
        point.targetY ?? 0,
        point.targetZ ?? 0,
        point.hasTarget ? 1 : 0,
        point.segment ?? 0,
        0,
      ],
      at,
    );
  });
  return floats;
}

/** Install the stand-in expansion and four nodes, then let the runtime settle. */
async function seedExpansion(points: readonly Partial<PathPoint>[] = FRAME_POINTS): Promise<void> {
  setPathExpansionKernel({
    async expandPath() {
      return encodePoints(points);
    },
  });
  useSceneStore.getState().update((document) => {
    document.path.nodes = fourNodes();
  });
  await whenPathExpansionSettled();
}

/** Put exact control nodes in the document (one undo step each call). */
function setNodes(nodes: PathNode[]): void {
  useSceneStore.getState().update((document) => {
    document.path.nodes = nodes;
  });
}

beforeEach(() => {
  setPathExpansionKernel(null);
  setTerrainKernel(null);
  useSceneStore.getState().replaceDocument(createDefaultDocument());
  resetTerrainRuntime();
  resetPathExpansion();
  setPreviewCameraOverride(null);
  useUiStore.setState({
    placement: 'none',
    selection: null,
    topoCursor: null,
    pathTool: 'none',
    selectedPathNode: null,
    pathFrame: null,
  });
  openFileMock.mockReset();
  saveFileMock.mockReset();
});

afterEach(() => {
  setPreviewCameraOverride(null);
  resetPathExpansion();
  setPathExpansionKernel(null);
  setTerrainKernel(null);
  resetTerrainRuntime();
  vi.useRealTimers();
});

describe('Path screen status and map tools', () => {
  it('shows the node and frame counts and the under-four note', async () => {
    await seedExpansion();
    renderWithTheme(<PathScreen />);

    expect(screen.getByTestId('path-status')).toHaveTextContent('4 nodes · 3 frames');
    expect(screen.queryByTestId('path-too-few')).not.toBeInTheDocument();
    expect(screen.queryByTestId('path-expansion-error')).not.toBeInTheDocument();
  });

  it('notes that fewer than four nodes do not expand', () => {
    renderWithTheme(<PathScreen />);

    expect(screen.getByTestId('path-status')).toHaveTextContent('0 nodes · 0 frames');
    expect(screen.getByTestId('path-too-few')).toHaveTextContent('at least 4');
    expect(screen.getByTestId('path-frame-label')).toHaveTextContent('Frame 0 of 0');
  });

  it('shows a kernel expansion error inline', async () => {
    setPathExpansionKernel({
      async expandPath() {
        throw new Error('worker unavailable');
      },
    });
    useSceneStore.getState().update((document) => {
      document.path.nodes = fourNodes();
    });
    await whenPathExpansionSettled();

    renderWithTheme(<PathScreen />);
    expect(screen.getByTestId('path-expansion-error')).toHaveTextContent('worker unavailable');
    expect(screen.getByTestId('path-status')).toHaveTextContent('4 nodes · 0 frames');
  });

  it('arms Add / Move / Remove / Select through uiState.pathTool', async () => {
    const user = userEvent.setup();
    renderWithTheme(<PathScreen />);

    for (const [testId, tool] of [
      ['path-tool-add', 'add'],
      ['path-tool-move', 'move'],
      ['path-tool-remove', 'remove'],
      ['path-tool-none', 'none'],
    ] as const) {
      await user.click(screen.getByTestId(testId));
      expect(useUiStore.getState().pathTool).toBe(tool);
      expect(screen.getByTestId(testId)).toHaveAttribute('aria-pressed', 'true');
    }
  });
});

describe('vehicle presets (G2)', () => {
  it('applies Dune Buggy as ground, bank −2 and leaves speed/clearance/closed/avoid', async () => {
    const user = userEvent.setup();
    renderWithTheme(<PathScreen />);

    await user.click(screen.getByLabelText('Vehicle preset'));
    await user.click(screen.getByRole('option', { name: 'Dune Buggy' }));

    expect(pathSetting(path(), 'type')).toBe(3);
    expect(pathSetting(path(), 'bank')).toBe(-2);
    expect(pathSetting(path(), 'nodeHeight')).toBe(50);
    expect(pathSetting(path(), 'smooth')).toBe(20);
    expect(pathSetting(path(), 'pitchOn')).toBe(1);
    expect(pathSetting(path(), 'extraPitch')).toBe(0);
    expect(path().settingsWords[PATH_PRESET_WORD]).toBe(10);
    // Not touched by any preset (G2): avoid terrain in particular stays off,
    // or the preset would switch on the air avoid pass.
    expect(pathSetting(path(), 'avoid')).toBe(0);
    expect(pathSetting(path(), 'speed')).toBe(3000);
    expect(pathSetting(path(), 'clearance')).toBe(30);
    expect(pathSetting(path(), 'closed')).toBe(0);
    // One store update, so one undo step.
    expect(useSceneStore.getState().past).toHaveLength(1);
  });

  it('does not switch on avoid terrain and leaves a hand-set avoid alone', async () => {
    const user = userEvent.setup();
    renderWithTheme(<PathScreen />);

    // Turn avoid on by hand, then pick a preset: the renderer writes no avoid
    // flag, so the manual setting survives.
    await user.click(screen.getByLabelText('Avoid terrain'));
    expect(pathSetting(path(), 'avoid')).toBe(1);
    await user.click(screen.getByLabelText('Vehicle preset'));
    await user.click(screen.getByRole('option', { name: 'Jet' }));
    expect(pathSetting(path(), 'avoid')).toBe(1);
    // Toggling avoid is not a preset-owned field, so the preset label stays.
    expect(screen.getByLabelText('Vehicle preset')).toHaveTextContent('Jet');
  });

  it('applies Glider and Motorcycle values and returns to Custom on a manual edit', async () => {
    const user = userEvent.setup();
    renderWithTheme(<PathScreen />);

    await user.click(screen.getByLabelText('Vehicle preset'));
    await user.click(screen.getByRole('option', { name: 'Glider' }));
    expect(pathSetting(path(), 'bank')).toBe(5);
    expect(pathSetting(path(), 'nodeHeight')).toBe(140);
    expect(pathSetting(path(), 'smooth')).toBe(60);
    expect(path().settingsWords[PATH_PRESET_WORD]).toBe(7);

    await user.click(screen.getByLabelText('Vehicle preset'));
    await user.click(screen.getByRole('option', { name: 'Motorcycle' }));
    expect(pathSetting(path(), 'type')).toBe(3);
    expect(pathSetting(path(), 'bank')).toBe(15);
    expect(pathSetting(path(), 'smooth')).toBe(15);

    const bank = screen.getByLabelText('Bank coefficient');
    await user.clear(bank);
    await user.type(bank, '12{Enter}');
    expect(pathSetting(path(), 'bank')).toBe(12);
    expect(screen.getByLabelText('Vehicle preset')).toHaveTextContent('Custom');
  });
});

describe('path settings', () => {
  it('selects B-spline, Bezier and Catmull-Rom', async () => {
    const user = userEvent.setup();
    renderWithTheme(<PathScreen />);

    expect(pathSetting(path(), 'spline')).toBe(1);
    await user.click(screen.getByLabelText('Spline type'));
    await user.click(
      screen.getByRole('option', { name: 'Catmull-Rom (through nodes, non-classic)' }),
    );
    expect(pathSetting(path(), 'spline')).toBe(2);

    await user.click(screen.getByLabelText('Spline type'));
    await user.click(screen.getByRole('option', { name: 'Bezier (classic)' }));
    expect(pathSetting(path(), 'spline')).toBe(0);

    await user.click(screen.getByLabelText('Spline type'));
    await user.click(screen.getByRole('option', { name: 'B-spline (classic)' }));
    expect(pathSetting(path(), 'spline')).toBe(1);
  });

  it('writes closed loop, surface, pitch and avoid', async () => {
    const user = userEvent.setup();
    renderWithTheme(<PathScreen />);

    await user.click(screen.getByLabelText('Closed loop'));
    expect(pathSetting(path(), 'closed')).toBe(1);
    expect(pathSetting(path(), 'closedRuntime')).toBe(1);

    await user.click(screen.getByLabelText('Surface'));
    await user.click(screen.getByRole('option', { name: 'Ground' }));
    expect(pathSetting(path(), 'type')).toBe(3);

    await user.click(screen.getByLabelText('Pitch from path'));
    expect(pathSetting(path(), 'pitchOn')).toBe(0);

    await user.click(screen.getByLabelText('Avoid terrain'));
    expect(pathSetting(path(), 'avoid')).toBe(1);
  });

  it('shows cm/frame and the m/s equivalent at the frame rate', async () => {
    const user = userEvent.setup();
    renderWithTheme(<PathScreen />);

    expect(speedMetresPerSecond(3000, 15)).toBe(450);
    expect(screen.getByTestId('path-speed-mps')).toHaveTextContent('450.0 m/s at 15 fps');

    const speed = screen.getByLabelText('Speed');
    expect(speed).toHaveValue('3000');
    await user.clear(speed);
    await user.type(speed, '1500{Enter}');
    expect(pathSetting(path(), 'speed')).toBe(1500);
    expect(screen.getByTestId('path-speed-mps')).toHaveTextContent('225.0 m/s at 15 fps');

    const rate = screen.getByLabelText('Frame rate');
    await user.clear(rate);
    await user.type(rate, '30{Enter}');
    expect(settings()['frame_rate']).toBe(30);
    expect(screen.getByTestId('path-speed-mps')).toHaveTextContent('450.0 m/s at 30 fps');
  });

  it('clamps the speed field to 1..9999 and warns above the 2000-frame limit', async () => {
    const user = userEvent.setup();
    await seedExpansion(
      Array.from({ length: 2001 }, (_, index) => ({ x: index * 30, segment: 1 })),
    );
    useSceneStore.getState().update((document) => {
      document.settings.image_size = [2048, 1536];
    });
    renderWithTheme(<PathScreen />);

    expect(screen.getByTestId('path-frame-warning')).toHaveTextContent('2001 frames');

    const speed = screen.getByLabelText('Speed');
    await user.clear(speed);
    await user.type(speed, '50000{Enter}');
    expect(pathSetting(path(), 'speed')).toBe(9999);
  });
});

describe('node list and editor', () => {
  it('selects a row and edits x/y/z and the node speed', async () => {
    setNodes([createPathNode(10, 20, 30, 3000), createPathNode(40, 20, 30, 1500)]);
    useUiStore.getState().setSelectedPathNode(1);
    const user = userEvent.setup();
    renderWithTheme(<PathScreen />);

    await user.click(screen.getByTestId('path-node-0'));
    expect(useUiStore.getState().selectedPathNode).toBe(0);

    const x = screen.getByLabelText('Node X');
    await user.clear(x);
    await user.type(x, '42{Enter}');
    expect(path().nodes[0]!.x).toBe(42);

    const z = screen.getByLabelText('Node Z');
    await user.clear(z);
    await user.type(z, '88{Enter}');
    expect(path().nodes[0]!.z).toBe(88);

    const nodeSpeed = screen.getByLabelText('Node speed');
    await user.clear(nodeSpeed);
    await user.type(nodeSpeed, '900{Enter}');
    expect(path().nodes[0]!.speed).toBe(900);
  });

  it('sets and unsets a target, keeping the coordinates on unset', async () => {
    setNodes([createPathNode(10, 20, 30, 3000)]);
    useUiStore.getState().setSelectedPathNode(0);
    const user = userEvent.setup();
    renderWithTheme(<PathScreen />);

    expect(screen.queryByLabelText('Target X')).not.toBeInTheDocument();

    await user.click(screen.getByTestId('path-set-target'));
    expect(path().nodes[0]!.targetState).toBe(1);
    const targetX = screen.getByLabelText('Target X');
    await user.clear(targetX);
    await user.type(targetX, '300{Enter}');
    expect(path().nodes[0]!.targetX).toBe(300);

    await user.click(screen.getByTestId('path-unset-target'));
    expect(path().nodes[0]!.targetState).toBe(2);
    expect(path().nodes[0]!.targetX).toBe(300);
    expect(screen.queryByLabelText('Target X')).not.toBeInTheDocument();
  });

  it('edits and removes a roll', async () => {
    setNodes([createPathNode(0, 0, 0, 3000), createPathNode(30, 0, 0, 3000)]);
    useUiStore.getState().setSelectedPathNode(1);
    const user = userEvent.setup();
    renderWithTheme(<PathScreen />);

    const roll = screen.getByLabelText('Roll frames');
    await user.clear(roll);
    await user.type(roll, '-20{Enter}');
    expect(path().nodes[1]!.roll).toBe(-20);

    await user.click(screen.getByTestId('path-remove-roll'));
    expect(path().nodes[1]!.roll).toBe(0);
  });

  it('adds, inserts and removes nodes, keeping the selection valid', async () => {
    setNodes([createPathNode(0, 0, 0, 3000), createPathNode(30, 0, 0, 3000)]);
    const user = userEvent.setup();
    renderWithTheme(<PathScreen />);

    await user.click(screen.getByTestId('path-add-node'));
    expect(path().nodes).toHaveLength(3);
    expect(useUiStore.getState().selectedPathNode).toBe(2);
    // No landscape: the map centre is the origin at z = 0.
    expect(path().nodes[2]).toMatchObject({ x: 0, y: 0, z: 0, speed: 3000 });

    await user.click(screen.getByTestId('path-insert-node'));
    expect(path().nodes).toHaveLength(4);
    expect(useUiStore.getState().selectedPathNode).toBe(3);

    await user.click(screen.getByTestId('path-remove-node'));
    expect(path().nodes).toHaveLength(3);
    // The node that followed takes the removed one's place.
    expect(useUiStore.getState().selectedPathNode).toBe(2);

    // A removal outside the screen (undo, an import) re-clamps a stale index.
    act(() => {
      useUiStore.getState().setSelectedPathNode(2);
      useSceneStore.getState().update((document) => {
        document.path.nodes = document.path.nodes.slice(0, 1);
      });
    });
    expect(useUiStore.getState().selectedPathNode).toBe(0);
  });
});

describe('script import and export', () => {
  const SCRIPT = [
    'Vista Script File',
    '  CameraX,   CameraY,   CameraZ,      Bank,   Heading,     Pitch,  (delta)',
    '  1000.00,   2000.00,    300.00,      0.00,     90.00,      0.00, ',
    '  1030.00,   2000.00,    301.00,      1.00,     90.00,      0.00,  (30.02)',
  ].join('\r\n');

  it('exports the expanded frames as a .SCR through saveFile', async () => {
    await seedExpansion();
    saveFileMock.mockResolvedValue('path.scr');
    const user = userEvent.setup();
    renderWithTheme(<PathScreen />);

    await user.click(screen.getByTestId('path-export'));
    await waitFor(() => expect(saveFileMock).toHaveBeenCalledTimes(1));

    const [name, bytes, accept, description] = saveFileMock.mock.calls[0]!;
    expect(name).toBe('path.scr');
    expect(accept).toBe('.scr');
    expect(description).toBe('Path script');
    expect(new TextDecoder().decode(bytes)).toBe(formatPathScript(FRAME_FRAMES));
  });

  it('disables export with no frames', () => {
    renderWithTheme(<PathScreen />);
    expect(screen.getByTestId('path-export')).toBeDisabled();
  });

  it('imports a .SCR through openFile and shows the approximation warnings', async () => {
    openFileMock.mockResolvedValue({
      name: 'in.scr',
      bytes: new TextEncoder().encode(SCRIPT),
    });
    const scrollIntoView = vi.fn();
    const original = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView');
    Element.prototype.scrollIntoView = scrollIntoView;
    const user = userEvent.setup();
    renderWithTheme(<PathScreen />);

    await user.click(screen.getByTestId('path-import'));
    await waitFor(() => expect(path().nodes).toHaveLength(2));

    try {
      expect(openFileMock).toHaveBeenCalledWith('.scr', 'Path script');
      expect(path().nodes[0]).toMatchObject({ x: 1000, y: 2000, z: 300 });
      expect(pathSetting(path(), 'spline')).toBe(1);
      expect(pathSetting(path(), 'type')).toBe(2);
      expect(useUiStore.getState().selectedPathNode).toBe(0);

      // A live region with an accessible name, so the block is announced and
      // can be found by role, and the panel brings it into view.
      const block = screen.getByTestId('path-import-warnings');
      expect(block).toHaveAttribute('role', 'status');
      expect(block).toHaveAccessibleName('Path import result');
      expect(block).toHaveTextContent('Imported 2 frames');
      expect(block).toHaveTextContent('one node per frame');
      expect(block).toHaveTextContent('approximates');
      expect(block).toHaveTextContent('Settings set to B-spline, air');
      expect(block).toHaveTextContent('no target or roll columns');
      expect(scrollIntoView).toHaveBeenCalled();

      await user.click(screen.getByRole('button', { name: 'Dismiss' }));
      expect(screen.queryByTestId('path-import-warnings')).not.toBeInTheDocument();
    } finally {
      if (original) Object.defineProperty(Element.prototype, 'scrollIntoView', original);
      else Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
    }
  });

  it('shows skipped commands and a missing header in the same block', async () => {
    const text = [
      'LoadLandscape C:\\VistaScape 4.2\\startup.v4s',
      '  1000.00,   2000.00,    300.00,      0.00,     90.00,      0.00, ',
    ].join('\r\n');
    openFileMock.mockResolvedValue({ name: 'plain.scr', bytes: new TextEncoder().encode(text) });
    const user = userEvent.setup();
    renderWithTheme(<PathScreen />);

    await user.click(screen.getByTestId('path-import'));
    await waitFor(() => expect(path().nodes).toHaveLength(1));

    const block = screen.getByTestId('path-import-warnings');
    expect(block).toHaveTextContent('line 1: skipped');
    expect(block).toHaveTextContent('not a frame line');
    expect(block).toHaveTextContent('not "Vista Script File"');
    expect(block).toHaveTextContent('Speed estimated');
  });

  it('does nothing when the import picker is cancelled', async () => {
    openFileMock.mockResolvedValue(null);
    const user = userEvent.setup();
    renderWithTheme(<PathScreen />);

    await user.click(screen.getByTestId('path-import'));
    await waitFor(() => expect(openFileMock).toHaveBeenCalledTimes(1));
    expect(path().nodes).toHaveLength(0);
    expect(screen.queryByTestId('path-import-warnings')).not.toBeInTheDocument();
  });
});

describe('timeline scrubbing', () => {
  it('sets pathFrame and the preview override, without an undo step', async () => {
    await seedExpansion();
    const user = userEvent.setup();
    renderWithTheme(<PathScreen />);

    const historyBefore = useSceneStore.getState().past.length;
    const revisionBefore = useSceneStore.getState().revision;
    expect(getPreviewCameraOverride()).toBeNull();
    expect(screen.getByTestId('path-frame-label')).toHaveTextContent('Frame 0 of 3');

    const slider = screen.getByRole('slider', { name: 'Path frame' });
    act(() => slider.focus());
    await user.keyboard('{ArrowRight}');

    expect(useUiStore.getState().pathFrame).toBe(1);
    expect(screen.getByTestId('path-frame-label')).toHaveTextContent('Frame 1 of 3');
    expect(getPreviewCameraOverride()).toEqual({
      position: [40, 20, 32],
      bank: 4,
      heading: 91,
      pitch: -1,
    });
    // Scrubbing is transient: the document, its revision and the history stay put.
    expect(useSceneStore.getState().past).toHaveLength(historyBefore);
    expect(useSceneStore.getState().revision).toBe(revisionBefore);

    await user.click(screen.getByTestId('path-frame-clear'));
    expect(useUiStore.getState().pathFrame).toBeNull();
    expect(getPreviewCameraOverride()).toBeNull();
    expect(screen.getByTestId('path-frame-label')).toHaveTextContent('Frame 0 of 3');
  });

  it('steps frames with the buttons and clamps at both ends', async () => {
    await seedExpansion();
    const user = userEvent.setup();
    renderWithTheme(<PathScreen />);

    await user.click(screen.getByTestId('path-frame-prev'));
    expect(useUiStore.getState().pathFrame).toBe(0);

    await user.click(screen.getByTestId('path-frame-next'));
    expect(useUiStore.getState().pathFrame).toBe(1);
    await user.click(screen.getByTestId('path-frame-next'));
    expect(useUiStore.getState().pathFrame).toBe(2);
    await user.click(screen.getByTestId('path-frame-next'));
    expect(useUiStore.getState().pathFrame).toBe(2);
  });

  it('plays at the frame rate and stops on the last frame', async () => {
    await seedExpansion();
    vi.useFakeTimers();
    renderWithTheme(<PathScreen />);

    fireEvent.click(screen.getByTestId('path-play'));
    expect(screen.getByTestId('path-play')).toHaveTextContent('Stop');
    expect(useUiStore.getState().pathFrame).toBe(0);

    // Default frame rate 15 → one frame every 66.7 ms.
    act(() => {
      vi.advanceTimersByTime(70);
    });
    expect(useUiStore.getState().pathFrame).toBe(1);
    act(() => {
      vi.advanceTimersByTime(70);
    });
    expect(useUiStore.getState().pathFrame).toBe(2);
    act(() => {
      vi.advanceTimersByTime(70);
    });
    // The last frame: playback stops instead of running past the end.
    expect(useUiStore.getState().pathFrame).toBe(2);
    expect(screen.getByTestId('path-play')).toHaveTextContent('Play');
  });

  it('clears the override when the screen unmounts', async () => {
    await seedExpansion();
    const view = renderWithTheme(<PathScreen />);

    act(() => {
      useUiStore.getState().setPathFrame(2);
    });
    expect(getPreviewCameraOverride()).not.toBeNull();

    view.unmount();
    expect(getPreviewCameraOverride()).toBeNull();
  });

  it('ignores an out-of-range pathFrame instead of overriding the camera', async () => {
    await seedExpansion();
    const view = renderWithTheme(<PathScreen />);

    act(() => {
      useUiStore.getState().setPathFrame(99);
    });
    expect(getPreviewCameraOverride()).toBeNull();
    // The slider shows the last real frame.
    expect(screen.getByTestId('path-frame-label')).toHaveTextContent('Frame 2 of 3');
    view.unmount();
  });
});

describe('the preview camera override', () => {
  it('clones the settings with the frame camera and re-aims the target', () => {
    const document = createDefaultDocument();
    const originalCamera = [...document.settings.camera_position];
    // The target keeps the distance from the *override* camera to the stored
    // target, as `applyHeadingPitch` does for a Camera-screen edit.
    const distance = Math.hypot(
      document.settings.target_position[0],
      document.settings.target_position[1],
      document.settings.target_position[2],
    );

    const overridden = withPreviewCameraOverride(document, {
      position: [0, 0, 0],
      bank: 12,
      heading: 90,
      pitch: 0,
    });

    expect(overridden).not.toBe(document);
    expect(overridden.settings).not.toBe(document.settings);
    expect(overridden.settings.camera_position).toEqual([0, 0, 0]);
    expect(overridden.settings.bank).toBe(12);
    expect(overridden.settings.heading).toBe(90);
    expect(overridden.settings.pitch).toBe(0);
    // Heading 90 looks along −X; the target is one distance away.
    expect(overridden.settings.target_position[0]).toBeCloseTo(-distance, 6);
    expect(overridden.settings.target_position[1]).toBeCloseTo(0, 6);
    expect(overridden.settings.target_position[2]).toBeCloseTo(0, 6);
    // The source document is untouched.
    expect(document.settings.camera_position).toEqual(originalCamera);
  });
});

describe('Path screen altitude display', () => {
  /** Box coordinates map 1:1 to client pixels in jsdom (a 0×0 rect falls back to 240×112). */
  const profile = () => screen.getByTestId('path-profile');

  it('reads out Z and H of the current frame', async () => {
    await seedExpansion();
    renderWithTheme(<PathScreen />);
    // No landscape: the ground is 0, so H = Z.
    expect(screen.getByTestId('path-profile-readout')).toHaveTextContent('Z = 30');
    expect(screen.getByTestId('path-profile-readout')).toHaveTextContent('H = 30');

    act(() => useUiStore.getState().setPathFrame(2));
    expect(screen.getByTestId('path-profile-readout')).toHaveTextContent('Z = 34');
  });

  it('drags a node square vertically as one undo step', async () => {
    await seedExpansion();
    renderWithTheme(<PathScreen />);
    const historyBefore = useSceneStore.getState().past.length;
    // Frame 0: node 1 (z 100) sits on the cursor column 120. scale = 140/3000,
    // offset = trunc(30 − 74/scale) = −1555 → row 112 − trunc(1655·scale) = 35.
    fireEvent.pointerDown(profile(), { pointerId: 1, clientX: 120, clientY: 35 });
    fireEvent.pointerMove(profile(), { pointerId: 1, clientX: 120, clientY: 28 });
    fireEvent.pointerMove(profile(), { pointerId: 1, clientX: 120, clientY: 21 });
    fireEvent.pointerUp(profile(), { pointerId: 1, clientX: 120, clientY: 21 });

    expect(useUiStore.getState().selectedPathNode).toBe(1);
    // 14 rows up at 140/3000 px/m = 300 m.
    expect(path().nodes[1]!.z).toBeCloseTo(400, 3);
    expect(path().nodes[2]!.z).toBe(200);
    expect(useSceneStore.getState().past).toHaveLength(historyBefore + 1);
  });

  it('never drags a node below the ground', async () => {
    await seedExpansion();
    renderWithTheme(<PathScreen />);
    fireEvent.pointerDown(profile(), { pointerId: 1, clientX: 120, clientY: 35 });
    fireEvent.pointerMove(profile(), { pointerId: 1, clientX: 120, clientY: 400 });
    fireEvent.pointerUp(profile(), { pointerId: 1, clientX: 120, clientY: 400 });
    expect(path().nodes[1]!.z).toBe(0);
  });

  it('jumps to a clicked frame and scrubs without an undo step', async () => {
    await seedExpansion();
    renderWithTheme(<PathScreen />);
    const historyBefore = useSceneStore.getState().past.length;
    fireEvent.pointerDown(profile(), { pointerId: 1, clientX: 122, clientY: 100 });
    fireEvent.pointerUp(profile(), { pointerId: 1, clientX: 122, clientY: 100 });
    expect(useUiStore.getState().pathFrame).toBe(2);
    expect(getPreviewCameraOverride()?.position).toEqual([70, 20, 34]);

    fireEvent.keyDown(profile(), { key: 'ArrowLeft' });
    expect(useUiStore.getState().pathFrame).toBe(1);
    fireEvent.keyDown(profile(), { key: 'Home' });
    expect(useUiStore.getState().pathFrame).toBe(0);
    expect(useSceneStore.getState().past).toHaveLength(historyBefore);
  });

  it('zooms the path zoom word in, out and back to 1', async () => {
    await seedExpansion();
    renderWithTheme(<PathScreen />);
    expect(screen.getByTestId('path-profile-zoom-reset')).toBeDisabled();
    fireEvent.click(screen.getByTestId('path-profile-zoom-in'));
    fireEvent.click(screen.getByTestId('path-profile-zoom-in'));
    expect(pathSetting(path(), 'zoom')).toBe(4);
    fireEvent.click(screen.getByTestId('path-profile-zoom-out'));
    expect(pathSetting(path(), 'zoom')).toBe(2);
    fireEvent.click(screen.getByTestId('path-profile-zoom-reset'));
    expect(pathSetting(path(), 'zoom')).toBe(1);
  });
});

describe('topo map camera follows a scrubbed frame', () => {
  it('marks the override position and its aimed target', () => {
    const document = createDefaultDocument();
    const { camera_position: camera, target_position: target } = document.settings;
    expect(shownCamera(document, null, camera, target)).toEqual({ camera, target });

    const shown = shownCamera(
      document,
      { position: [100, 200, 300], heading: 0, pitch: 0, bank: 0 },
      camera,
      target,
    );
    expect(shown.camera).toEqual([100, 200, 300]);
    // Heading 0 looks along +Y, level, at the document's camera–target distance.
    expect(shown.target[0]).toBeCloseTo(100, 6);
    expect(shown.target[1]).toBeGreaterThan(200);
    expect(shown.target[2]).toBeCloseTo(300, 6);
  });
});
