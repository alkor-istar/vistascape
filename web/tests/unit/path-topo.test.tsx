/**
 * M10 step 4a: the path tools on the topographic map — add a node with the
 * renderer's node altitude (5-cell ground max + node height), drag it with one
 * coalesced undo step (which re-places the altitude), and remove it. A path
 * with fewer than four nodes never calls the kernel, so these tests need no
 * expansion stand-in beyond the empty result.
 */
import { fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { TopoMapView } from '@/screens/topo/TopoMapView';
import { addPathNodeAt, removePathNodeAt } from '@/screens/topo/pathTools';
import { createPathNode } from '@/scene/path';
import { createDefaultDocument, type PathNode } from '@/scene/document';
import { resetPathExpansion } from '@/scene/pathRuntime';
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

/** A flat 8×8 landscape: a 240 × 240 m rect at the default 30 m spacing. */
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

async function ready(): Promise<void> {
  setTerrainKernel(flatKernel());
  await refreshTerrain();
  expect(getTerrainRuntime().grid).not.toBeNull();
}

const scene = () => useSceneStore.getState().document;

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

/** Put fresh control nodes in the document (one undo step). */
function setNodes(nodes: PathNode[]): void {
  useSceneStore.getState().update((document) => {
    document.path.nodes = nodes;
  });
}

beforeEach(() => {
  setTerrainKernel(null);
  useSceneStore.getState().replaceDocument(createDefaultDocument());
  resetTerrainRuntime();
  resetPathExpansion();
  useUiStore.setState({
    placement: 'none',
    selection: null,
    topoCursor: null,
    pathTool: 'none',
    selectedPathNode: null,
    pathFrame: null,
  });
});

afterEach(() => {
  restoreCanvasSize?.();
  restoreCanvasSize = null;
  resetPathExpansion();
  setTerrainKernel(null);
});

describe('path tools on the map (M10 step 4a)', () => {
  // 300 × 200 px for a 240 × 240 m grid: 5/6 px per metre, the map's centre
  // (150, 100) is world (120, 120).
  beforeEach(() => stubCanvasSize(300, 200));

  it('adds a node at the clicked point with the 5-cell altitude + node height', async () => {
    await ready();
    useUiStore.getState().setPathTool('add');
    renderWithTheme(<TopoMapView />);
    const canvas = screen.getByTestId('topo-map');
    stubPointerCapture(canvas);

    fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 150, clientY: 100 });

    expect(scene().path.nodes).toHaveLength(1);
    // The flat ground max is 0 and the startup Jet node height is 100
    // (ground max + node height, not the ground alone).
    expect(scene().path.nodes[0]).toMatchObject({
      x: 120,
      y: 120,
      z: 100,
      speed: 3000,
      targetState: 0,
      roll: 0,
    });
    // The new node is selected and the tool stays armed.
    expect(useUiStore.getState().selectedPathNode).toBe(0);
    expect(useUiStore.getState().pathTool).toBe('add');
    expect(screen.getByTestId('topo-path-note')).toHaveTextContent('1 of 4 nodes');
  });

  it('drags a node with one coalesced undo step and re-places its altitude', async () => {
    await ready();
    setNodes([createPathNode(120, 120, 55, 3000)]);
    useUiStore.getState().setPathTool('move');
    renderWithTheme(<TopoMapView />);
    const canvas = screen.getByTestId('topo-map');
    stubPointerCapture(canvas);

    fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 150, clientY: 100 });
    fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 175, clientY: 100 });
    fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 200, clientY: 100 });
    fireEvent.pointerUp(canvas, { pointerId: 1, clientX: 200, clientY: 100 });

    const node = scene().path.nodes[0]!;
    expect(node.x).toBeCloseTo(180, 6);
    expect(node.y).toBeCloseTo(120, 6);
    // The Move-node drag re-places z: the flat ground max 0 plus
    // the Jet node height 100, not the hand-set 55.
    expect(node.z).toBe(100);
    expect(useUiStore.getState().selectedPathNode).toBe(0);
    // The prep edit plus the whole drag: two steps, not one per pointer move.
    expect(useSceneStore.getState().past).toHaveLength(2);

    useSceneStore.getState().undo();
    expect(scene().path.nodes[0]).toMatchObject({ x: 120, y: 120, z: 55 });
  });

  it('removes the node under a remove-tool click', async () => {
    await ready();
    setNodes([createPathNode(120, 120, 0, 3000), createPathNode(120, 180, 0, 3000)]);
    useUiStore.getState().setPathTool('remove');
    renderWithTheme(<TopoMapView />);
    const canvas = screen.getByTestId('topo-map');
    stubPointerCapture(canvas);

    // The first node is at the map centre (150, 100).
    fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 150, clientY: 100 });

    expect(scene().path.nodes).toHaveLength(1);
    expect(scene().path.nodes[0]!.y).toBeCloseTo(180, 6);
    expect(useUiStore.getState().selectedPathNode).toBeNull();
  });

  it('leaves the path alone when no path tool is armed', async () => {
    await ready();
    renderWithTheme(<TopoMapView />);
    const canvas = screen.getByTestId('topo-map');
    stubPointerCapture(canvas);

    fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 150, clientY: 100 });
    fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 200, clientY: 100 });
    fireEvent.pointerUp(canvas, { pointerId: 1, clientX: 200, clientY: 100 });

    expect(scene().path.nodes).toHaveLength(0);
  });

  it('re-clamps the selection after a removal', async () => {
    await ready();
    setNodes([createPathNode(0, 0, 0, 3000), createPathNode(30, 0, 0, 3000)]);
    useUiStore.getState().setSelectedPathNode(1);

    removePathNodeAt(0);
    expect(useUiStore.getState().selectedPathNode).toBe(0);

    removePathNodeAt(0);
    expect(useUiStore.getState().selectedPathNode).toBeNull();
    expect(scene().path.nodes).toHaveLength(0);
  });

  it('does nothing before there is a landscape', () => {
    useUiStore.getState().setPathTool('add');
    expect(addPathNodeAt({ x: 10, y: 10 })).toBeNull();
    expect(scene().path.nodes).toHaveLength(0);
  });
});
