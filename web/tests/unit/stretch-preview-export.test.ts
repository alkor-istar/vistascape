/**
 * A file export never writes an armed Stretch preview (T6).
 *
 * The `.V4S`/elevation exports save the *applied* landscape: a preview is a
 * view, not a document edit, so it is dropped and the committed grid is
 * written. The same rule guards the File-menu exports (`useSceneFile.ts`),
 * which call the runtime's `settleAppliedTerrain` before reading the grid.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { createDefaultDocument } from '@/scene/document';
import { useSceneStore } from '@/scene/store';
import type { TerrainGrid, TerrainKernel } from '@/scene/terrain';
import {
  exportTerrain,
  generateTerrain,
  getTerrainRuntime,
  previewStretch,
  resetTerrainRuntime,
  setTerrainKernel,
  whenTerrainSettled,
} from '@/scene/terrainRuntime';

/** The elevation writer is reached through the worker client, so mock it. */
const recorder = vi.hoisted(() => ({ grid: null as TerrainGrid | null }));

vi.mock('@/kernel/singleton', () => ({
  getKernelClient: () => ({
    exportElevations: async (grid: TerrainGrid) => {
      recorder.grid = grid;
      return 'exported';
    },
  }),
  installDebugHandle: () => {},
}));

/** A deterministic kernel: a ramp base, one bump for every edit. */
const kernel: TerrainKernel = {
  async generate(): Promise<TerrainGrid> {
    const data = new Int16Array(10 * 10);
    for (let index = 0; index < data.length; index += 1) data[index] = 100 + ((index * 3) % 40);
    return { width: 8, height: 8, data };
  },
  async applyEdit(current: TerrainGrid): Promise<TerrainGrid> {
    const data = current.data.slice();
    data[1] = (data[1] ?? 0) + 1;
    return { width: current.width, height: current.height, data };
  },
};

beforeAll(() => {
  // jsdom builds the download anchor but has no object-URL implementation, and
  // clicking it would try to navigate.
  URL.createObjectURL = () => 'blob:stretch-preview';
  URL.revokeObjectURL = () => {};
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
});

afterAll(() => {
  vi.restoreAllMocks();
  recorder.grid = null;
});

afterEach(() => {
  setTerrainKernel(null);
  useSceneStore.getState().replaceDocument(createDefaultDocument());
  resetTerrainRuntime();
  recorder.grid = null;
});

describe('elevation export with an armed Stretch preview (T6)', () => {
  it('drops the preview and writes the applied grid', async () => {
    setTerrainKernel(kernel);
    generateTerrain();
    await whenTerrainSettled();
    const committedHash = getTerrainRuntime().hash;
    const committedData = getTerrainRuntime().grid!.data.slice();
    const edits = useSceneStore.getState().document.terrain.edits;

    previewStretch(4);
    await whenTerrainSettled();
    expect(getTerrainRuntime().stretchPreview).toBe(4);
    expect(getTerrainRuntime().hash).not.toBe(committedHash);

    const message = await exportTerrain('ascii-z');

    expect(message).toBe('Exported elevations.txt (8 bytes)');
    // The writer got the committed grid, not the preview's.
    expect(recorder.grid?.data).toEqual(committedData);
    expect(getTerrainRuntime().hash).toBe(committedHash);
    expect(getTerrainRuntime().stretchPreview).toBeNull();
    // Still nothing committed: a save/export is not an Apply.
    expect(useSceneStore.getState().document.terrain.edits).toBe(edits);
    expect(useSceneStore.getState().document.terrain.edits).toHaveLength(0);
  });
});
