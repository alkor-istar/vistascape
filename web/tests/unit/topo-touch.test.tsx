/**
 * Touch on the map (Android plan §4.6) reuses this file's harness. T10: the Manipulation brushes are modes on the topographic map
 * (docs/user-guide.md/topo-map.md "Terrain brushes"). Arming one makes a map click /
 * drag sculpt through the one terrain-edit path, one coalesced history step per
 * stroke; disarming (or Escape, or another map mode) leaves the map's normal
 * click modes and panning alone.
 *
 * No WebGL: the map is a 2D canvas and the kernel is the stand-in the terrain
 * tests use (a grid whose cells count the edits it has seen).
 */
import { fireEvent, screen } from '@testing-library/react';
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

const touch = (id: number, x: number, y: number) => ({
  pointerId: id,
  pointerType: 'touch',
  clientX: x,
  clientY: y,
});

describe('touch on the topo map (§4.6)', () => {
  it('a tap with the brush armed dabs once, as a click', async () => {
    await ready();
    useUiStore.getState().setBrush('raise');
    const canvas = mountMap();
    fireEvent.pointerDown(canvas, touch(1, 150, 100));
    expect(getTerrainRuntime().edits).toHaveLength(0);
    fireEvent.pointerUp(canvas, touch(1, 150, 100));
    expect(getTerrainRuntime().edits).toEqual([{ kind: 'brush', brush: 'raise', col: 4, row: 4 }]);
  });

  it('a one-finger drag with the brush armed strokes from the touch-down cell', async () => {
    await ready();
    useUiStore.getState().setBrush('lower');
    const canvas = mountMap();
    fireEvent.pointerDown(canvas, touch(1, 150, 100));
    fireEvent.pointerMove(canvas, touch(1, 180, 100));
    fireEvent.pointerMove(canvas, touch(1, 210, 100));
    fireEvent.pointerUp(canvas, touch(1, 210, 100));
    expect(getTerrainRuntime().edits.map((edit) => edit.kind)).toEqual(['brush', 'brush', 'brush']);
  });

  it('two fingers with the brush armed leave no stray dab', async () => {
    await ready();
    useUiStore.getState().setBrush('raise');
    const canvas = mountMap();
    fireEvent.pointerDown(canvas, touch(1, 120, 100));
    fireEvent.pointerDown(canvas, touch(2, 180, 100));
    fireEvent.pointerMove(canvas, touch(2, 240, 100));
    fireEvent.pointerMove(canvas, touch(1, 100, 100));
    fireEvent.pointerUp(canvas, touch(2, 240, 100));
    fireEvent.pointerUp(canvas, touch(1, 100, 100));
    expect(getTerrainRuntime().edits).toHaveLength(0);
    expect(useUiStore.getState().brush).toBe('raise');
  });

  it('a second finger ends an open stroke as one history step', async () => {
    await ready();
    useUiStore.getState().setBrush('lower');
    const canvas = mountMap();
    const before = useSceneStore.getState().past.length;
    fireEvent.pointerDown(canvas, touch(1, 150, 100));
    fireEvent.pointerMove(canvas, touch(1, 180, 100));
    const dabs = getTerrainRuntime().edits.length;
    expect(dabs).toBeGreaterThan(0);
    fireEvent.pointerDown(canvas, touch(2, 60, 60));
    fireEvent.pointerMove(canvas, touch(1, 210, 100));
    fireEvent.pointerUp(canvas, touch(2, 60, 60));
    fireEvent.pointerUp(canvas, touch(1, 210, 100));
    expect(getTerrainRuntime().edits).toHaveLength(dabs);
    await whenTerrainSettled();
    expect(useSceneStore.getState().past).toHaveLength(before + 1);
  });

  it('pen uses the tool directly on pointer-down', async () => {
    await ready();
    useUiStore.getState().setBrush('raise');
    const canvas = mountMap();
    fireEvent.pointerDown(canvas, { ...touch(1, 150, 100), pointerType: 'pen' });
    expect(getTerrainRuntime().edits).toHaveLength(1);
  });

  it('the map surface is touch-action none', async () => {
    await ready();
    const canvas = mountMap();
    expect(getComputedStyle(canvas).touchAction).toBe('none');
  });
});
