/**
 * T10: the Manipulation brushes are modes on the topographic map
 * (docs/user-guide.md/topo-map.md "Terrain brushes"). Arming one makes a map click /
 * drag sculpt through the one terrain-edit path, one coalesced history step per
 * stroke; disarming (or Escape, or another map mode) leaves the map's normal
 * click modes and panning alone.
 *
 * No WebGL: the map is a 2D canvas and the kernel is the stand-in the terrain
 * tests use (a grid whose cells count the edits it has seen).
 */
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { TopoMapView } from '@/screens/topo/TopoMapView';
import { createDefaultDocument } from '@/scene/document';
import { resetPathExpansion } from '@/scene/pathRuntime';
import { useSceneStore } from '@/scene/store';
import type { TerrainEdit, TerrainGrid, TerrainKernel } from '@/scene/terrain';
import { resetTerrainBrush } from '@/scene/terrainBrush';
import {
  getTerrainRuntime,
  refreshTerrain,
  resetTerrainRuntime,
  setTerrainKernel,
  whenTerrainSettled,
} from '@/scene/terrainRuntime';
import { useUiStore } from '@/scene/uiState';

import { renderWithTheme } from './helpers';

/** A flat 8×8 landscape (240 × 240 m at the default 30 m spacing). */
function fakeKernel(): TerrainKernel & { edits: TerrainEdit[] } {
  const edits: TerrainEdit[] = [];
  return {
    edits,
    async generate(): Promise<TerrainGrid> {
      return { width: 8, height: 8, data: new Int16Array(10 * 10) };
    },
    async applyEdit(grid: TerrainGrid, _seed: number, edit: TerrainEdit): Promise<TerrainGrid> {
      edits.push(edit);
      const data = grid.data.slice();
      data[0] = (data[0] ?? 0) + 1;
      return { width: grid.width, height: grid.height, data };
    },
  };
}

let restoreCanvasSize: (() => void) | null = null;

/** jsdom has no layout: give the canvas a size the map can measure. */
function stubCanvasSize(width: number, height: number): void {
  const proto = HTMLCanvasElement.prototype;
  const original = proto.getBoundingClientRect;
  proto.getBoundingClientRect = () =>
    ({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: width,
      bottom: height,
      width,
      height,
      toJSON: () => ({}),
    }) as DOMRect;
  restoreCanvasSize = () => {
    proto.getBoundingClientRect = original;
  };
}

function stubPointerCapture(element: HTMLElement): void {
  const canvas = element as HTMLCanvasElement & {
    setPointerCapture: (id: number) => void;
    hasPointerCapture: (id: number) => boolean;
    releasePointerCapture: (id: number) => void;
  };
  canvas.setPointerCapture = () => undefined;
  canvas.hasPointerCapture = () => true;
  canvas.releasePointerCapture = () => undefined;
}

beforeEach(() => {
  stubCanvasSize(300, 200);
  setTerrainKernel(null);
  useSceneStore.getState().replaceDocument(createDefaultDocument());
  resetTerrainRuntime();
  resetTerrainBrush();
  resetPathExpansion();
  useUiStore.setState({
    placement: 'none',
    selection: null,
    topoCursor: null,
    pathTool: 'none',
    brush: 'none',
    selectedPathNode: null,
    pathFrame: null,
  });
});

afterEach(() => {
  restoreCanvasSize?.();
  restoreCanvasSize = null;
  resetTerrainBrush();
  resetTerrainRuntime();
  setTerrainKernel(null);
});

/** Flat landscape ready, then the map mounted at 300 × 200 px. */
async function ready(): Promise<{ kernel: TerrainKernel & { edits: TerrainEdit[] } }> {
  const kernel = fakeKernel();
  setTerrainKernel(kernel);
  await refreshTerrain();
  expect(getTerrainRuntime().grid).not.toBeNull();
  return { kernel };
}

function mountMap(): HTMLCanvasElement {
  renderWithTheme(<TopoMapView />);
  const canvas = screen.getByTestId('topo-map') as HTMLCanvasElement;
  stubPointerCapture(canvas);
  return canvas;
}

describe('manipulation brushes on the topo map (T10)', () => {
  it('applies the armed brush at the clicked cell through the edit log', async () => {
    const { kernel } = await ready();
    useUiStore.getState().setBrush('raise');
    const canvas = mountMap();

    expect(screen.getByTestId('topo-brush-note')).toHaveTextContent('Raise brush');

    // The map centre (150, 100) is world (120, 120) = cell (4, 4).
    fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 150, clientY: 100 });

    expect(getTerrainRuntime().edits).toEqual([{ kind: 'brush', brush: 'raise', col: 4, row: 4 }]);
    await waitFor(() => expect(kernel.edits).toHaveLength(1));
    expect(kernel.edits[0]).toEqual({ kind: 'brush', brush: 'raise', col: 4, row: 4 });
    // The brush stays armed after the click (like the expected map modes).
    expect(useUiStore.getState().brush).toBe('raise');
  });

  it('coalesces a drag into one undo step while every cell is a log entry', async () => {
    const { kernel } = await ready();
    useUiStore.getState().setBrush('lower');
    useUiStore.getState().clearSelection();
    const canvas = mountMap();
    const before = useSceneStore.getState().past.length;

    // 30 px right = 36 m at the map's 5/6 px/m, so each move crosses a cell.
    fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 150, clientY: 100 });
    fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 180, clientY: 100 });
    fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 210, clientY: 100 });
    fireEvent.pointerUp(canvas, { pointerId: 1, clientX: 210, clientY: 100 });

    expect(getTerrainRuntime().edits.map((edit) => edit.kind)).toEqual(['brush', 'brush', 'brush']);
    expect(getTerrainRuntime().edits).toEqual([
      { kind: 'brush', brush: 'lower', col: 4, row: 4 },
      { kind: 'brush', brush: 'lower', col: 5, row: 4 },
      { kind: 'brush', brush: 'lower', col: 6, row: 4 },
    ]);

    await waitFor(() => expect(kernel.edits).toHaveLength(3), { timeout: 5000 });
    await whenTerrainSettled();
    // One history entry for the stroke, not one per contact.
    expect(useSceneStore.getState().past).toHaveLength(before + 1);

    useSceneStore.getState().undo();
    expect(getTerrainRuntime().edits).toHaveLength(0);
  });

  it('applies a smudge as one edit at the end of the stroke', async () => {
    const { kernel } = await ready();
    useUiStore.getState().setBrush('smudge');
    const canvas = mountMap();

    fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 150, clientY: 100 });
    fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 180, clientY: 100 });
    fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 210, clientY: 100 });
    // Nothing is logged while the stroke is still open: smudge needs the run.
    expect(getTerrainRuntime().edits).toHaveLength(0);
    fireEvent.pointerUp(canvas, { pointerId: 1, clientX: 210, clientY: 100 });

    expect(getTerrainRuntime().edits).toHaveLength(1);
    expect(getTerrainRuntime().edits[0]).toEqual({
      kind: 'smudge',
      cells: [
        { col: 4, row: 4 },
        { col: 5, row: 4 },
        { col: 6, row: 4 },
      ],
    });
    await waitFor(() => expect(kernel.edits).toHaveLength(1), { timeout: 5000 });
  });

  it('does not fire twice while the pointer stays inside one cell', async () => {
    const { kernel } = await ready();
    useUiStore.getState().setBrush('raise');
    const canvas = mountMap();

    // Row 4 is world y 120..150 = pixel y 100..75: stay north of the centre.
    fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 150, clientY: 100 });
    fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 151, clientY: 96 });
    fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 152, clientY: 92 });
    fireEvent.pointerUp(canvas, { pointerId: 1, clientX: 152, clientY: 92 });

    expect(getTerrainRuntime().edits).toHaveLength(1);
    await waitFor(() => expect(kernel.edits).toHaveLength(1), { timeout: 5000 });
  });

  it('leaves camera placement and panning alone when no brush is armed', async () => {
    const { kernel } = await ready();
    useUiStore.getState().setPlacement('camera');
    const canvas = mountMap();

    fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 150, clientY: 100 });
    expect(useSceneStore.getState().document.settings.camera_position.slice(0, 2)).toEqual([
      120, 120,
    ]);
    expect(kernel.edits).toHaveLength(0);

    // No armed mode: a drag pans and sculpts nothing.
    useUiStore.getState().setPlacement('none');
    fireEvent.pointerDown(canvas, { pointerId: 2, clientX: 150, clientY: 100 });
    fireEvent.pointerMove(canvas, { pointerId: 2, clientX: 170, clientY: 100 });
    fireEvent.pointerUp(canvas, { pointerId: 2, clientX: 170, clientY: 100 });
    expect(getTerrainRuntime().edits).toHaveLength(0);
    expect(kernel.edits).toHaveLength(0);
  });

  it('disarms on Escape and on another map mode', async () => {
    await ready();
    const canvas = mountMap();

    act(() => useUiStore.getState().setBrush('raise'));
    expect(useUiStore.getState().brush).toBe('raise');
    expect(screen.getByTestId('topo-brush-note')).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(useUiStore.getState().brush).toBe('none');
    expect(screen.queryByTestId('topo-brush-note')).toBeNull();

    // A brush click after the disarm must not sculpt.
    fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 150, clientY: 100 });
    expect(getTerrainRuntime().edits).toHaveLength(0);

    // Arming another map mode clears the brush; arming a brush clears both
    // the placement and the path tool, so only one mode can own the click.
    useUiStore.getState().setBrush('lower');
    useUiStore.getState().setPlacement('camera');
    expect(useUiStore.getState().brush).toBe('none');
    useUiStore.getState().setBrush('smudge');
    expect(useUiStore.getState().placement).toBe('none');
    useUiStore.getState().setPathTool('add');
    expect(useUiStore.getState().brush).toBe('none');
    useUiStore.getState().setBrush('raise');
    expect(useUiStore.getState().pathTool).toBe('none');
  });

  it('takes the click before an armed placement when both are set directly', async () => {
    const { kernel } = await ready();
    const canvas = mountMap();
    const camera = useSceneStore.getState().document.settings.camera_position.slice(0, 2);
    // uiState normally keeps them exclusive; the map still gives the brush the
    // click if a stale placement somehow survives (defensive precedence).
    act(() => useUiStore.setState({ brush: 'raise', placement: 'camera' }));

    fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 150, clientY: 100 });

    expect(getTerrainRuntime().edits).toHaveLength(1);
    await waitFor(() => expect(kernel.edits).toHaveLength(1), { timeout: 5000 });
    // The armed placement never ran: the camera did not move.
    expect(useSceneStore.getState().document.settings.camera_position.slice(0, 2)).toEqual(camera);
  });
});
