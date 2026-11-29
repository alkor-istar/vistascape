/**
 * M9 step 5: the Placement screen's tools on the topographic map
 * (docs/user-guide.md, docs/architecture.md rules 1–2).
 *
 * One click writes one cell: a house or tree replaces the colour map's high
 * byte (keeping the cell's low byte), the Road tool writes the whole word — so
 * it erases the object on its cell — and a road *drag* paints one cell per
 * pointer event, with no line fill. All of it goes through the scene store, so
 * each click is one undoable step.
 */
import { fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { TopoMapView } from '@/screens/topo/TopoMapView';
import {
  applyPlacement,
  cellUnder,
  clearAllRoads,
  deleteSelection,
  eraseAllObjects,
} from '@/screens/topo';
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

/** A landscape to click on (30 m cells at the default spacing). */
async function ready(): Promise<void> {
  setTerrainKernel(flatKernel());
  await refreshTerrain();
  expect(getTerrainRuntime().grid).not.toBeNull();
}

const scene = () => useSceneStore.getState().document;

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

beforeEach(() => {
  setTerrainKernel(null);
  useSceneStore.getState().replaceDocument(createDefaultDocument());
  resetTerrainRuntime();
  useUiStore.setState({ placement: 'none', selection: null, topoCursor: null });
});

afterEach(() => {
  restoreCanvasSize?.();
  restoreCanvasSize = null;
});

describe('object tools on the map (objects.md rule 1)', () => {
  it('reads the clicked world point as a buffer cell', async () => {
    await ready();
    expect(cellUnder({ x: 105, y: 75 })).toEqual([3, 2]);
    // Off the grid (the runtime's spacing is 30 m and the grid 8 cells wide).
    expect(cellUnder({ x: 900, y: 0 })).toBeNull();
  });

  it('places one house per click, as one undoable step', async () => {
    await ready();
    applyPlacement('house1', { x: 105, y: 75 }, 0);
    expect(scene().objects).toEqual([{ type: 'house1', cell: [3, 2], rotation: 0 }]);
    expect(useSceneStore.getState().past).toHaveLength(1);

    useSceneStore.getState().undo();
    expect(scene().objects).toEqual([]);
  });

  it('replaces the object on a cell instead of stacking a second one', async () => {
    await ready();
    applyPlacement('house1', { x: 105, y: 75 }, 0);
    applyPlacement('pine', { x: 105, y: 75 }, 0);
    expect(scene().objects).toEqual([{ type: 'pine', cell: [3, 2], rotation: 0 }]);
  });

  it('leaves the road under a house click (the high-byte write)', async () => {
    await ready();
    applyPlacement('road', { x: 105, y: 75 }, 0);
    applyPlacement('house2', { x: 105, y: 75 }, 0);
    expect(scene().roads).toEqual([{ cell: [3, 2], slot: 0x58 }]);
    expect(scene().objects).toEqual([{ type: 'house2', cell: [3, 2], rotation: 0 }]);
  });

  it('erases the object on a road cell (the whole-word write)', async () => {
    await ready();
    applyPlacement('house4', { x: 105, y: 75 }, 0);
    applyPlacement('road', { x: 105, y: 75 }, 0);
    expect(scene().objects).toEqual([]);
    expect(scene().roads).toEqual([{ cell: [3, 2], slot: 0x58 }]);
  });

  it('writes nothing before there is a landscape', () => {
    applyPlacement('house1', { x: 105, y: 75 }, 0);
    expect(scene().objects).toEqual([]);
    expect(useSceneStore.getState().past).toHaveLength(0);
  });
});

describe('select, delete and erase (M9 User input 3)', () => {
  it('selects the object on the clicked cell, else the road, else nothing', async () => {
    await ready();
    applyPlacement('house1', { x: 105, y: 75 }, 0);
    applyPlacement('road', { x: 15, y: 15 }, 0);
    applyPlacement('select', { x: 105, y: 75 }, 0);
    expect(useUiStore.getState().selection).toEqual({ cell: [3, 2], kind: 'object' });

    applyPlacement('select', { x: 15, y: 15 }, 0);
    expect(useUiStore.getState().selection).toEqual({ cell: [0, 0], kind: 'road' });

    applyPlacement('select', { x: 225, y: 225 }, 0);
    expect(useUiStore.getState().selection).toBeNull();
  });

  it('deletes the selected object and undo restores it', async () => {
    await ready();
    applyPlacement('cactus', { x: 45, y: 45 }, 0);
    applyPlacement('select', { x: 45, y: 45 }, 0);
    expect(deleteSelection()).toBe(true);
    expect(scene().objects).toEqual([]);
    expect(useUiStore.getState().selection).toBeNull();

    useSceneStore.getState().undo();
    expect(scene().objects).toEqual([{ type: 'cactus', cell: [1, 1], rotation: 0 }]);
  });

  it('deletes the selected road', async () => {
    await ready();
    applyPlacement('road', { x: 45, y: 45 }, 0);
    applyPlacement('select', { x: 45, y: 45 }, 0);
    expect(deleteSelection()).toBe(true);
    expect(scene().roads).toEqual([]);
  });

  it('clears the whole cell word, dropping the road under the deleted object (O11)', async () => {
    await ready();
    applyPlacement('road', { x: 45, y: 45 }, 0);
    applyPlacement('house1', { x: 45, y: 45 }, 0);
    applyPlacement('select', { x: 45, y: 45 }, 0);
    expect(useUiStore.getState().selection).toEqual({ cell: [1, 1], kind: 'object' });

    expect(deleteSelection()).toBe(true);
    expect(scene().objects).toEqual([]);
    expect(scene().roads).toEqual([]);
    // The renderer's one-cell erase writes the whole colour-map word to 0.
    expect(scene().paints).toEqual([{ cell: [1, 1], slot: 0 }]);

    useSceneStore.getState().undo();
    expect(scene().objects).toEqual([{ type: 'house1', cell: [1, 1], rotation: 0 }]);
    expect(scene().roads).toEqual([{ cell: [1, 1], slot: 0x58 }]);
    expect(scene().paints).toEqual([]);
  });

  it('erases the objects and the roads independently', async () => {
    await ready();
    applyPlacement('oak', { x: 45, y: 45 }, 0);
    applyPlacement('road', { x: 105, y: 75 }, 0);
    applyPlacement('beach', { x: 15, y: 15 }, 0);

    clearAllRoads();
    expect(scene().objects).toHaveLength(1);
    expect(scene().roads).toEqual([]);
    expect(scene().paints).toHaveLength(1);

    useSceneStore.getState().undo();
    expect(scene().roads).toHaveLength(1);

    eraseAllObjects();
    expect(scene().objects).toEqual([]);
    // The renderer's single button clears the road cells too (O6).
    expect(scene().roads).toEqual([]);
    // Water/beach paints are terrain slots, not user objects.
    expect(scene().paints).toHaveLength(1);
  });

  it('paints water and beach slots, clearing an object or road on the cell (O5)', async () => {
    await ready();
    applyPlacement('house1', { x: 105, y: 75 }, 0);
    applyPlacement('water', { x: 105, y: 75 }, 0);
    expect(scene().objects).toEqual([]);
    expect(scene().paints).toEqual([{ cell: [3, 2], slot: 0x33 }]);

    applyPlacement('road', { x: 105, y: 75 }, 0);
    expect(scene().paints).toEqual([]);
    expect(scene().roads).toEqual([{ cell: [3, 2], slot: 0x58 }]);

    applyPlacement('beach', { x: 105, y: 75 }, 0);
    expect(scene().roads).toEqual([]);
    expect(scene().paints).toEqual([{ cell: [3, 2], slot: 0x32 }]);
  });

  it('does nothing when the list is already empty', async () => {
    await ready();
    const before = useSceneStore.getState().revision;
    eraseAllObjects();
    clearAllRoads();
    expect(useSceneStore.getState().revision).toBe(before);
  });
});

describe('the map paints what the tools ask', () => {
  // 300 × 200 px for a 240 × 240 m grid: one 30 m cell is 25 px, the map's
  // centre (150, 100) is cell [4, 4].
  beforeEach(() => stubCanvasSize(300, 200));

  it('places one object on the cell under a click', async () => {
    await ready();
    useUiStore.getState().setPlacement('house1');
    renderWithTheme(<TopoMapView />);
    const canvas = screen.getByTestId('topo-map');
    stubPointerCapture(canvas);

    fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 150, clientY: 100 });
    expect(scene().objects).toEqual([{ type: 'house1', cell: [4, 4], rotation: 0 }]);
    // The tool stays armed (only the water tools release themselves).
    expect(useUiStore.getState().placement).toBe('house1');
  });

  it('paints one road cell per pointer event while dragging, with no fill', async () => {
    await ready();
    useUiStore.getState().setPlacement('road');
    renderWithTheme(<TopoMapView />);
    const canvas = screen.getByTestId('topo-map');
    stubPointerCapture(canvas);

    fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 150, clientY: 100 });
    // A motion within the same cell is a no-op.
    fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 160, clientY: 100 });
    // One event that lands three cells away paints only its own cell.
    fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 225, clientY: 100 });
    // And one that moves two rows down paints only that cell too.
    fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 225, clientY: 150 });
    fireEvent.pointerUp(canvas, { pointerId: 1, clientX: 225, clientY: 150 });

    expect(scene().roads).toEqual([
      { cell: [4, 4], slot: 0x58 },
      { cell: [7, 4], slot: 0x58 },
      { cell: [7, 2], slot: 0x58 },
    ]);
    // Nothing is painted after the button is released.
    fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 150, clientY: 100 });
    expect(scene().roads).toHaveLength(3);
  });

  it('selects the object under a select-tool click', async () => {
    await ready();
    useSceneStore.getState().update((draft) => {
      draft.objects = [{ type: 'house3', cell: [4, 4], rotation: 0 }];
    });
    useUiStore.getState().setPlacement('select');
    renderWithTheme(<TopoMapView />);
    const canvas = screen.getByTestId('topo-map');

    fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 150, clientY: 100 });
    expect(useUiStore.getState().selection).toEqual({ cell: [4, 4], kind: 'object' });
  });
});
