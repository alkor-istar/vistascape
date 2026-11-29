// @vitest-environment node
/**
 * The text elevation exports honour the render-time vertical scale (T13).
 *
 * The renderer's ASCII Z / GRD / DXF writers print the *stored* int16 heights
 * and apply no scale (docs/formats/dem.md), because its Scale action edits the
 * grid in place. VistaScape keeps
 * `vertical_scale` non-destructively (terrain.md rule 2), so the export path
 * must apply the same `ftol(z · k)` bake the `.V4S`/`.DEM` export does before it
 * hands the rows to the kernel writer. The sea level is already part of the
 * derived grid, so it is not applied a second time.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { MemoryBlobStore, setSceneBlobStore } from '@/io/blobStore';
import { createDefaultDocument } from '@/scene/document';
import { useSceneStore } from '@/scene/store';
import type { ElevationFormat } from '@/kernel/worker';
import type { TerrainGrid, TerrainKernel } from '@/scene/terrain';
import {
  exportTerrain,
  generateTerrain,
  getTerrainRuntime,
  resetTerrainRuntime,
  setTerrainKernel,
  whenTerrainSettled,
} from '@/scene/terrainRuntime';

import { loadKernel } from './helpers/kernel';

/**
 * Two kernel seams: `setTerrainKernel` covers generation/edits, but the
 * elevation writers are called through the worker client directly, so this
 * module swaps `@/kernel/singleton` for a recorder that produces the real
 * kernel's ASCII Z text (no worker in a unit test).
 */
const recorder = vi.hoisted(() => ({
  grid: null as TerrainGrid | null,
  format: null as ElevationFormat | null,
  exportElevations: null as
    ((grid: TerrainGrid, format: ElevationFormat) => Promise<string>) | null,
}));

vi.mock('@/kernel/singleton', () => ({
  getKernelClient: () => ({
    exportElevations: (grid: TerrainGrid, format: ElevationFormat) => {
      recorder.grid = grid;
      recorder.format = format;
      return recorder.exportElevations!(grid, format);
    },
  }),
  installDebugHandle: () => {},
}));

/** The raw grid: a 3×3 working area (5×5 buffer) at 12, one unset sentinel. */
const RAW = (() => {
  const data = new Int16Array(5 * 5).fill(12);
  data[2 * 5 + 1] = -0x8000;
  return data;
})();

/** A kernel stand-in: one fixed raw grid and the sea level applied as `z - sea`. */
const kernel: TerrainKernel = {
  async generate(): Promise<TerrainGrid> {
    return { width: 3, height: 3, data: RAW.slice() };
  },
  async applyEdit(grid): Promise<TerrainGrid> {
    return grid;
  },
  async seaLevel(grid, sea): Promise<{ heights: Int16Array; slots: Uint8Array }> {
    const heights = grid.data.map((value) => (value === -0x8000 ? value : value - sea));
    return { heights, slots: new Uint8Array(grid.data.length) };
  },
};

beforeAll(() => {
  // `downloadText` builds an anchor; Node has `Blob` and the object-URL
  // helpers, but no DOM, so the anchor is a stub that records nothing.
  vi.stubGlobal('document', {
    createElement: () => ({ click: () => {}, href: '', download: '' }),
  });
});

afterAll(() => {
  vi.unstubAllGlobals();
});

afterEach(() => {
  setTerrainKernel(null);
  setSceneBlobStore(null);
  useSceneStore.getState().replaceDocument(createDefaultDocument());
  resetTerrainRuntime();
  recorder.grid = null;
  recorder.format = null;
  recorder.exportElevations = null;
});

describe('text elevation exports apply the vertical-scale bake (T13)', () => {
  it('prints trunc((sunk height) · scale) in ASCII Z, sentinel kept', async () => {
    const tools = await loadKernel();
    recorder.exportElevations = async (grid, format) => {
      expect(format).toBe('ascii-z');
      return tools.exportAsciiZ(grid.data, grid.width, grid.height);
    };
    setTerrainKernel(kernel);
    setSceneBlobStore(new MemoryBlobStore());
    useSceneStore.getState().update((document) => {
      // The sea level is world metres (W10): 4 m at a 2× vertical scale is the
      // raw sink 2 the fake receives. The render-time scale is the factor the
      // bake must apply on top of the sunk row: 12 → 10 → 20.
      document.settings.sea_level = 4;
      document.settings.vertical_scale = 2;
    });

    generateTerrain();
    await whenTerrainSettled();
    const text = await exportTerrain('ascii-z');

    expect(recorder.grid?.data.slice(0, 16)).toEqual(
      new Int16Array([20, 20, 20, 20, 20, 20, 20, 20, 20, 20, 20, -0x8000, 20, 20, 20, 20]),
    );
    expect(text).toBe('Exported elevations.txt (60 bytes)');
    // Rows 0..=height, cols 0..=width (4×4), the sentinel in row 2, col 1.
    expect(
      tools.exportAsciiZ(recorder.grid!.data, recorder.grid!.width, recorder.grid!.height),
    ).toBe('20 20 20 20 \r\n20 20 20 20 \r\n20 -32768 20 20 \r\n20 20 20 20 \r\n');
  });

  it('leaves the grid raw when the scale is 1 (the no-op case)', async () => {
    const tools = await loadKernel();
    recorder.exportElevations = async (grid) =>
      tools.exportAsciiZ(grid.data, grid.width, grid.height);
    setTerrainKernel(kernel);
    setSceneBlobStore(new MemoryBlobStore());
    generateTerrain();
    await whenTerrainSettled();
    await exportTerrain('ascii-z');
    // The same buffer object the runtime holds: no copy, no scale.
    expect(recorder.grid).toBe(getTerrainRuntime().grid);
  });

  it('prints nothing (and the runtime message) before a landscape exists', async () => {
    setTerrainKernel(kernel);
    const text = await exportTerrain('grd');
    expect(text).toBe('Nothing to export — generate a landscape first.');
    expect(recorder.format).toBeNull();
  });
});
