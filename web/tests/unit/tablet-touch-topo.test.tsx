/**
 * Tablet touch pass on the topo map (Android plan §4.5-§4.7): the touch
 * toolbar replaces the C / T keys, and a long press on a marker selects it
 * only while the Move tool is the sole armed tool.
 */
import { act, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TopoMapView } from '@/screens/topo';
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
import { useToastStore } from '@/app/ui';

import { renderTouch, renderWithTheme } from './helpers';

const kernel: TerrainKernel = {
  async generate(): Promise<TerrainGrid> {
    return { width: 8, height: 8, data: new Int16Array(10 * 10) };
  },
  async applyEdit(grid: TerrainGrid): Promise<TerrainGrid> {
    return grid;
  },
};

// Fitted 300 x 300 map of the 240 m rect: 1.25 px/m.
const CAMERA_PIXEL = { x: 75, y: 225 };

let restore: (() => void) | null = null;

function stubCanvas(canvas: HTMLCanvasElement): void {
  const proto = HTMLCanvasElement.prototype;
  const original = proto.getBoundingClientRect;
  proto.getBoundingClientRect = () =>
    ({ x: 0, y: 0, left: 0, top: 0, right: 300, bottom: 300, width: 300, height: 300 }) as DOMRect;
  restore = () => {
    proto.getBoundingClientRect = original;
  };
  Object.assign(canvas, {
    setPointerCapture: () => undefined,
    hasPointerCapture: () => true,
    releasePointerCapture: () => undefined,
  });
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  setTerrainKernel(kernel);
  useSceneStore.getState().replaceDocument(createDefaultDocument());
  resetTerrainRuntime();
  useUiStore.setState({
    placement: 'none',
    markerSelection: null,
    brush: 'none',
    pathTool: 'none',
  });
  stubCanvas(document.createElement('canvas'));
  await vi.waitFor(async () => {
    await refreshTerrain();
    expect(getTerrainRuntime().grid).not.toBeNull();
  });
  useSceneStore.getState().update((draft) => {
    draft.settings.camera_position = [60, 60, 100];
    draft.settings.target_position = [180, 120, 0];
  });
});

afterEach(() => {
  restore?.();
  vi.useRealTimers();
  useToastStore.setState({ toasts: [] });
});

const touch = (x: number, y: number) => ({
  pointerId: 1,
  pointerType: 'touch',
  clientX: x,
  clientY: y,
});

function mount(touchDensity: boolean): HTMLCanvasElement {
  if (touchDensity) renderTouch(<TopoMapView />);
  else renderWithTheme(<TopoMapView />);
  const canvas = screen.getByTestId('topo-map') as HTMLCanvasElement;
  stubCanvas(canvas);
  return canvas;
}

describe('topo touch toolbar', () => {
  it('has Centre on camera and Centre on target buttons at touch density only', () => {
    mount(true);
    fireEvent.click(screen.getByRole('button', { name: 'Map tools' }));
    expect(screen.getByRole('group', { name: 'Map view' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Centre on camera' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Centre on target' })).toBeInTheDocument();
  });

  it('keeps the desktop row without a target button', () => {
    mount(false);
    expect(screen.getByRole('group', { name: 'Map view' })).toBeInTheDocument();
    expect(screen.queryByRole('toolbar', { name: 'Map view' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Centre on target' })).toBeNull();
  });

  it('centres on the target like the T key', () => {
    mount(true);
    fireEvent.click(screen.getByRole('button', { name: 'Map tools' }));
    const canvas = screen.getByTestId('topo-map');
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    fireEvent.click(screen.getByRole('button', { name: 'Centre on target' }));
    const afterButton = canvas.getAttribute('data-zoom');
    expect(afterButton).not.toBe('1.000');
    // The key path gives the same view as the button.
    fireEvent.click(screen.getByRole('button', { name: 'Reset zoom' }));
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    fireEvent.keyDown(globalThis.window, { key: 't' });
    expect(canvas.getAttribute('data-zoom')).toBe(afterButton);
  });

  it('arms the Move tool', () => {
    mount(true);
    fireEvent.click(screen.getByRole('button', { name: 'Map tools' }));
    fireEvent.click(screen.getByRole('button', { name: 'Move camera and target' }));
    expect(useUiStore.getState().placement).toBe('move');
  });
});

describe('topo long press', () => {
  it('selects the marker and shows its info under the Move tool', () => {
    useUiStore.setState({ placement: 'move' });
    const canvas = mount(true);
    fireEvent.pointerDown(canvas, touch(CAMERA_PIXEL.x, CAMERA_PIXEL.y));
    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(useUiStore.getState().markerSelection).toBe('camera');
    expect(useToastStore.getState().toasts.some((t) => /Camera selected/.test(t.message))).toBe(
      true,
    );
    fireEvent.pointerUp(canvas, touch(CAMERA_PIXEL.x, CAMERA_PIXEL.y));
    // The camera did not move.
    expect(useSceneStore.getState().document.settings.camera_position).toEqual([60, 60, 100]);
  });

  it('a one-finger drag from a marker still moves it (one undo step)', () => {
    useUiStore.setState({ placement: 'move' });
    const canvas = mount(true);
    const before = useSceneStore.getState().past.length;
    fireEvent.pointerDown(canvas, touch(CAMERA_PIXEL.x, CAMERA_PIXEL.y));
    fireEvent.pointerMove(canvas, touch(150, 200));
    fireEvent.pointerMove(canvas, touch(200, 100));
    fireEvent.pointerUp(canvas, touch(200, 100));
    expect(useSceneStore.getState().document.settings.camera_position).toEqual([160, 160, 100]);
    expect(useSceneStore.getState().past.length).toBe(before + 1);
  });

  it('is a plain tool press with another tool armed (a held finger still clicks)', () => {
    useUiStore.setState({ placement: 'move', brush: 'raise' });
    const canvas = mount(true);
    fireEvent.pointerDown(canvas, touch(CAMERA_PIXEL.x, CAMERA_PIXEL.y));
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(useUiStore.getState().markerSelection).toBeNull();
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  it('does nothing when the long press misses the markers', () => {
    useUiStore.setState({ placement: 'move' });
    const canvas = mount(true);
    fireEvent.pointerDown(canvas, touch(150, 20));
    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(useUiStore.getState().markerSelection).toBeNull();
  });
});
