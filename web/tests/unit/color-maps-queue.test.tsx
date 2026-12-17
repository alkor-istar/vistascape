/**
 * The colour/shade map queue (M4–M7 review C3, C4, C5) and the colour editor's
 * page (C6), against a fake kernel whose colour map is slow, so document edits
 * land while a job is in flight.
 */
import { act, fireEvent, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { StatusBar } from '@/app/layout/StatusBar';
import {
  colorParams,
  getColorMaps,
  resetColorMaps,
  setColorMapsKernel,
  shadeParams,
  syncColorMaps,
  whenColorMapsSettled,
  type ColorMapsKernel,
} from '@/scene/colorMaps';
import { createDefaultDocument } from '@/scene/document';
import { resetMaterialUi, useMaterialUi } from '@/scene/materialUiState';
import { useSceneStore } from '@/scene/store';
import type { TerrainGrid, TerrainKernel } from '@/scene/terrain';
import {
  generateTerrain,
  resetTerrainRuntime,
  setTerrainKernel,
  whenTerrainSettled,
} from '@/scene/terrainRuntime';
import { TerrainScreen } from '@/screens/TerrainScreen';
import { MaterialsPanel } from '@/screens/materials/MaterialEditor';

import { renderWithTheme } from './helpers';

afterEach(() => {
  setTerrainKernel(null);
  setColorMapsKernel(null);
  useSceneStore.getState().replaceDocument(createDefaultDocument());
  resetTerrainRuntime();
  resetColorMaps();
});

function fakeTerrainKernel(): TerrainKernel {
  return {
    async generate(): Promise<TerrainGrid> {
      const data = new Int16Array(10 * 10);
      for (let i = 0; i < data.length; i += 1) data[i] = i * 10;
      return { width: 8, height: 8, data };
    },
    async applyEdit(current: TerrainGrid): Promise<TerrainGrid> {
      return current;
    },
  };
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A kernel whose colour map takes a few milliseconds and records the tree line
 * it was built for (so the committed map says which request it answers).
 * `failTreeLine` makes the colour map reject once for that tree line.
 */
function slowKernel() {
  const built = new WeakMap<Uint8Array, number>();
  const log: number[] = [];
  const control = { failTreeLine: null as number | null, params: [] as string[] };
  const kernel: ColorMapsKernel = {
    async colorMap(grid, params) {
      control.params.push(params);
      const treeLine = (JSON.parse(params) as { tree_line: number }).tree_line;
      log.push(treeLine);
      await delay(5);
      if (control.failTreeLine === treeLine) {
        control.failTreeLine = null;
        throw new Error('worker terminated');
      }
      const map = new Uint8Array((grid.width + 2) * (grid.height + 2));
      built.set(map, treeLine);
      return map;
    },
    async shadeMap(grid) {
      return new Uint16Array((grid.width + 2) * (grid.height + 2));
    },
    async strataPattern() {
      return new Uint8Array(256);
    },
    async treePlacement(grid) {
      return new Uint8Array((grid.width + 1) * (grid.height + 1));
    },
    async treeInstances() {
      return new Float32Array(0);
    },
    async treeTemplates() {
      return new Float32Array([1, 0]);
    },
    async houseInstances() {
      return new Float32Array(0);
    },
    async houseTemplates() {
      return new Float32Array([1, 0]);
    },
  };
  /** The tree line the committed colour map was built for. */
  const committed = (): number | undefined => {
    const maps = getColorMaps().maps;
    return maps ? built.get(maps.color) : undefined;
  };
  return { kernel, log, control, committed };
}

function setTreeLine(value: number): void {
  useSceneStore.getState().update((draft) => {
    draft.settings.tree_line = value;
  });
}

async function ready() {
  setTerrainKernel(fakeTerrainKernel());
  const fake = slowKernel();
  setColorMapsKernel(fake.kernel);
  generateTerrain();
  await whenTerrainSettled();
  await whenColorMapsSettled();
  expect(fake.committed()).toBe(908);
  return fake;
}

describe('colour map queue (review C3, C5)', () => {
  it('A→B→A: going back to the committed maps drops the queued job', async () => {
    const fake = await ready();
    setTreeLine(10); // B, running
    setTreeLine(500); // C, queued
    setTreeLine(908); // back to A, which is on screen
    await whenColorMapsSettled();
    expect(fake.committed()).toBe(908);
    // C was never computed.
    expect(fake.log).toEqual([908, 10]);
    expect(getColorMaps().status).toBe('idle');
  });

  it('B→C→B: a request equal to the running job clears the queued one', async () => {
    const fake = await ready();
    setTreeLine(10); // B, running
    setTreeLine(500); // C, queued
    setTreeLine(10); // B again: the running result must commit
    await whenColorMapsSettled();
    expect(fake.committed()).toBe(10);
    expect(colorParams(useSceneStore.getState().document).tree_line).toBe(10);
    expect(fake.log).toEqual([908, 10]);
  });

  it('A→B→A→B: the queue converges on the document', async () => {
    const fake = await ready();
    setTreeLine(10);
    setTreeLine(908);
    setTreeLine(10);
    await whenColorMapsSettled();
    expect(fake.committed()).toBe(10);
  });

  it('an error clears the queue, so the next sync with the same key runs', async () => {
    const fake = await ready();
    fake.control.failTreeLine = 10;
    setTreeLine(10); // B, running, will reject
    setTreeLine(500); // C, queued when B fails
    await whenColorMapsSettled();
    expect(getColorMaps().status).toBe('error');
    expect(getColorMaps().error).toBe('worker terminated');
    // A store change that does not touch the maps re-syncs with key C.
    useSceneStore.getState().update((draft) => {
      draft.settings.camera_position = [10, 20, 30];
    });
    await whenColorMapsSettled();
    expect(fake.committed()).toBe(500);
    expect(getColorMaps().status).toBe('idle');
  });

  it('retries the same key after an error with nothing queued', async () => {
    const fake = await ready();
    fake.control.failTreeLine = 10;
    setTreeLine(10);
    await whenColorMapsSettled();
    expect(getColorMaps().status).toBe('error');
    syncColorMaps();
    await whenColorMapsSettled();
    expect(fake.committed()).toBe(10);
  });
});

describe('integer parameters (review C4)', () => {
  it('truncates fractional values before they reach the i32 params', async () => {
    const fake = await ready();
    useSceneStore.getState().update((draft) => {
      draft.settings.tree_line = 908.5;
      draft.settings.snow_line = -12.7;
      draft.settings.contrast = 191.9;
    });
    await whenColorMapsSettled();
    const params = JSON.parse(fake.control.params.at(-1)!) as Record<string, number>;
    expect(params.tree_line).toBe(908);
    expect(params.snow_line).toBe(-12);
    expect(shadeParams(useSceneStore.getState().document).contrast).toBe(191);
    expect(getColorMaps().status).toBe('idle');
  });

  it('carries the vertical scale and one spacing fallback (C2, C7)', () => {
    const document = createDefaultDocument();
    document.settings.vertical_scale = 2;
    document.settings.grid_spacing = [0, 0, 1];
    const color = colorParams(document);
    const shade = shadeParams(document);
    expect(color.vertical_scale).toBe(2);
    expect(shade.vertical_scale).toBe(2);
    expect([color.grid_dx, color.grid_dy, shade.grid_dx, shade.grid_dy]).toEqual([30, 30, 30, 30]);
  });

  it('shows a colour-map error in the status bar', async () => {
    const fake = await ready();
    renderWithTheme(
      <StatusBar
        message=""
        progress={null}
        viewport={{ width: 1, height: 1, dpr: 1 }}
        kernel={{ status: 'ready', version: 'test', error: null }}
        themeMode="light"
      />,
    );
    expect(screen.queryByTestId('status-colormaps')).toBeNull();
    fake.control.failTreeLine = 10;
    await act(async () => {
      setTreeLine(10);
      await whenColorMapsSettled();
    });
    expect(screen.getByTestId('status-colormaps')).toHaveTextContent('worker terminated');
  });
});

describe('colour editor page (review C6)', () => {
  it('opens the Materials panel on the role of the button that opened it, every time', async () => {
    resetMaterialUi();
    renderWithTheme(
      <>
        <TerrainScreen />
        <MaterialsPanel />
      </>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Colors…' }));
    expect(await screen.findByRole('option', { name: /^bare1 \(/ })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /^cliff1 \(/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cliff colors…' }));
    expect(await screen.findByRole('option', { name: /^cliff1 \(/ })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /^bare1 \(/ })).toBeNull();
    // A role picked by hand does not stick across a reopen.
    useMaterialUi.getState().setRoleFilter('water');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cliff colors…' }));
    expect(await screen.findByRole('option', { name: /^cliff1 \(/ })).toBeInTheDocument();
    resetMaterialUi();
  });
});
