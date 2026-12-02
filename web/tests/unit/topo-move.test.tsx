/**
 * The topo map's Move tool (docs/user-guide.md "Place camera / Place target"):
 * a click on the camera or target marker selects it, a drag moves it — the
 * same placement patch a Place click writes (axis locks, re-derived heading
 * and pitch), coalesced so a whole drag is one undoable step. A click away
 * from both markers drops the selection and pans.
 */
import { fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { TopoScreen } from '@/screens/TopoScreen';
import { TopoMapView } from '@/screens/topo';
import { fitView, nearestMapMarker, worldRectFor } from '@/screens/topo';
import { createDefaultDocument } from '@/scene/document';
import { useSceneStore } from '@/scene/store';
import type { TerrainGrid, TerrainKernel } from '@/scene/terrain';
import {
  getTerrainRuntime,
  refreshTerrain,
  resetTerrainRuntime,
  setTerrainKernel,
} from '@/scene/terrainRuntime';
import { useUiStore } from '@/scene/uiState';

import { renderWithTheme } from './helpers';

/** A kernel stand-in: an 8×8 flat grid, so the map has a 240 × 240 m rect. */
function flatKernel(): TerrainKernel {
  return {
    async generate(): Promise<TerrainGrid> {
      return { width: 8, height: 8, data: new Int16Array(10 * 10) };
    },
    async applyEdit(grid: TerrainGrid): Promise<TerrainGrid> {
      return grid;
    },
  };
}

/**
 * The camera and target the map shows: both inside the grid, well apart, so
 * each marker has its own hit area. The fitted 300 × 300 map of the 240 × 240
 * rect scales at 1.25 px/m, so the camera sits at pixel (75, 225) and the
 * target at (225, 150).
 */
const CAMERA = [60, 60, 100] as const;
const TARGET = [180, 120, 0] as const;
const CAMERA_PIXEL = { x: 75, y: 225 };
const TARGET_PIXEL = { x: 225, y: 150 };

/** A landscape with the markers on it. */
async function ready(): Promise<void> {
  setTerrainKernel(flatKernel());
  await refreshTerrain();
  expect(getTerrainRuntime().grid).not.toBeNull();
  useSceneStore.getState().update((document) => {
    document.settings.camera_position = [...CAMERA];
    document.settings.target_position = [...TARGET];
  });
}

let restoreCanvasSize: (() => void) | null = null;

/**
 * jsdom has no layout, so the canvas has to be given a size: the component
 * measures it on mount and every hit test scales off that measurement.
 */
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

/** jsdom implements no pointer capture; the drag only needs the calls to exist. */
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

const scene = () => useSceneStore.getState().document;

beforeEach(() => {
  setTerrainKernel(null);
  useSceneStore.getState().replaceDocument(createDefaultDocument());
  resetTerrainRuntime();
  useUiStore.setState({ placement: 'none', markerSelection: null, topoCursor: null });
});

afterEach(() => {
  restoreCanvasSize?.();
  restoreCanvasSize = null;
});

describe('the Move tool hit test', () => {
  const rect = worldRectFor(8, 8, 30);
  const view = fitView(rect);
  const size = { width: 300, height: 300 };

  it('finds the nearer marker within the radius', () => {
    expect(
      nearestMapMarker(view, size, rect, { x: 60, y: 60 }, { x: 180, y: 120 }, 78, 222, 8),
    ).toBe('camera');
    expect(
      nearestMapMarker(view, size, rect, { x: 60, y: 60 }, { x: 180, y: 120 }, 222, 152, 8),
    ).toBe('target');
  });

  it('returns null outside the radius', () => {
    expect(
      nearestMapMarker(view, size, rect, { x: 60, y: 60 }, { x: 180, y: 120 }, 150, 150, 8),
    ).toBeNull();
  });

  it('picks the closer of two overlapping markers', () => {
    // The camera pixel is (75, 225); a point 6 px away is still nearer the
    // camera than the target even though both are within 8 px.
    expect(
      nearestMapMarker(view, size, rect, { x: 66, y: 66 }, { x: 180, y: 120 }, 80, 222, 8),
    ).toBe('camera');
  });
});

describe('the Move tool on the map', () => {
  // The map the user sees is the persistent panel (`app/layout/TopoMap.tsx`),
  // not the Topo screen: the tool must be armable from the map itself.
  it('arms from the map button row and moves the camera there', async () => {
    await ready();
    stubCanvasSize(300, 300);
    renderWithTheme(<TopoMapView />);
    const canvas = screen.getByTestId('topo-map') as HTMLCanvasElement;
    stubPointerCapture(canvas);

    const arm = screen.getByRole('button', { name: 'Move camera and target' });
    expect(useUiStore.getState().placement).toBe('none');
    fireEvent.click(arm);
    expect(useUiStore.getState().placement).toBe('move');
    expect(arm).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('topo-move-note')).toBeInTheDocument();

    // Click selects…
    fireEvent.pointerDown(canvas, {
      pointerId: 1,
      clientX: CAMERA_PIXEL.x,
      clientY: CAMERA_PIXEL.y,
    });
    fireEvent.pointerUp(canvas, { pointerId: 1 });
    expect(useUiStore.getState().markerSelection).toBe('camera');
    // …and a drag moves, on the same armed mode.
    fireEvent.pointerDown(canvas, {
      pointerId: 1,
      clientX: CAMERA_PIXEL.x,
      clientY: CAMERA_PIXEL.y,
    });
    fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 200, clientY: 100 });
    fireEvent.pointerUp(canvas, { pointerId: 1 });
    expect(scene().settings.camera_position).toEqual([160, 160, 100]);

    // The button toggles the mode off again.
    fireEvent.click(arm);
    expect(useUiStore.getState().placement).toBe('none');
    expect(arm).toHaveAttribute('aria-pressed', 'false');
  });

  it('selects the marker under the click without moving it', async () => {
    await ready();
    stubCanvasSize(300, 300);
    renderWithTheme(<TopoScreen />);
    const canvas = screen.getByTestId('topo-map') as HTMLCanvasElement;
    stubPointerCapture(canvas);

    fireEvent.click(screen.getByRole('button', { name: 'Move camera / target' }));
    expect(useUiStore.getState().placement).toBe('move');

    fireEvent.pointerDown(canvas, {
      pointerId: 1,
      clientX: CAMERA_PIXEL.x,
      clientY: CAMERA_PIXEL.y,
    });
    fireEvent.pointerUp(canvas, { pointerId: 1 });
    expect(useUiStore.getState().markerSelection).toBe('camera');
    expect(scene().settings.camera_position).toEqual([...CAMERA]);
    // The selection is drawn: the draw state carries it while the tool is armed.
    expect(useUiStore.getState().placement).toBe('move');
  });

  it('drags the selected camera as one undoable step', async () => {
    await ready();
    stubCanvasSize(300, 300);
    renderWithTheme(<TopoScreen />);
    const canvas = screen.getByTestId('topo-map') as HTMLCanvasElement;
    stubPointerCapture(canvas);
    fireEvent.click(screen.getByRole('button', { name: 'Move camera / target' }));
    // `ready()` set the markers through the store, so the drag's single step
    // is the history delta, not the absolute length.
    const historyBefore = useSceneStore.getState().past.length;

    fireEvent.pointerDown(canvas, {
      pointerId: 1,
      clientX: CAMERA_PIXEL.x,
      clientY: CAMERA_PIXEL.y,
    });
    // Pixel (200, 100) is world (160, 160); the flat grid keeps z at
    // camera_height above the ground.
    fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 200, clientY: 100 });
    fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 205, clientY: 105 });
    fireEvent.pointerUp(canvas, { pointerId: 1 });

    expect(scene().settings.camera_position).toEqual([164, 156, 100]);
    expect(scene().settings.target_position).toEqual([...TARGET]);
    expect(useSceneStore.getState().past).toHaveLength(historyBefore + 1);
  });

  it('drags the target and re-derives heading and pitch', async () => {
    await ready();
    stubCanvasSize(300, 300);
    renderWithTheme(<TopoScreen />);
    const canvas = screen.getByTestId('topo-map') as HTMLCanvasElement;
    stubPointerCapture(canvas);
    fireEvent.click(screen.getByRole('button', { name: 'Move camera / target' }));

    const before = scene().settings;
    fireEvent.pointerDown(canvas, {
      pointerId: 1,
      clientX: TARGET_PIXEL.x,
      clientY: TARGET_PIXEL.y,
    });
    // Pixel (100, 100) is world (80, 160); the target sits on the flat ground.
    fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 100, clientY: 100 });
    fireEvent.pointerUp(canvas, { pointerId: 1 });

    expect(scene().settings.target_position).toEqual([80, 160, 0]);
    expect(scene().settings.camera_position).toEqual([...CAMERA]);
    // The direction the camera looks along changed, so the derived pair did.
    expect(scene().settings.heading).not.toBe(before.heading);
    expect(scene().settings.pitch).not.toBe(before.pitch);
  });

  it('drops the selection and pans when the click hits no marker', async () => {
    await ready();
    stubCanvasSize(300, 300);
    renderWithTheme(<TopoScreen />);
    const canvas = screen.getByTestId('topo-map') as HTMLCanvasElement;
    stubPointerCapture(canvas);
    fireEvent.click(screen.getByRole('button', { name: 'Move camera / target' }));

    // Select first, so the drop is observable.
    fireEvent.pointerDown(canvas, {
      pointerId: 1,
      clientX: CAMERA_PIXEL.x,
      clientY: CAMERA_PIXEL.y,
    });
    fireEvent.pointerUp(canvas, { pointerId: 1 });
    expect(useUiStore.getState().markerSelection).toBe('camera');

    // (10, 10) is world (80, 200) — far from both markers.
    fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 10, clientY: 10 });
    fireEvent.pointerUp(canvas, { pointerId: 1 });
    expect(useUiStore.getState().markerSelection).toBeNull();
    expect(scene().settings.camera_position).toEqual([...CAMERA]);
    expect(scene().settings.target_position).toEqual([...TARGET]);
  });

  it('clears the selection when another mode is armed', async () => {
    await ready();
    stubCanvasSize(300, 300);
    renderWithTheme(<TopoScreen />);
    const canvas = screen.getByTestId('topo-map') as HTMLCanvasElement;
    stubPointerCapture(canvas);
    fireEvent.click(screen.getByRole('button', { name: 'Move camera / target' }));
    fireEvent.pointerDown(canvas, {
      pointerId: 1,
      clientX: TARGET_PIXEL.x,
      clientY: TARGET_PIXEL.y,
    });
    fireEvent.pointerUp(canvas, { pointerId: 1 });
    expect(useUiStore.getState().markerSelection).toBe('target');

    fireEvent.click(screen.getByRole('button', { name: 'Place camera' }));
    expect(useUiStore.getState().placement).toBe('camera');
    expect(useUiStore.getState().markerSelection).toBeNull();
  });
});
