/**
 * The one-cell delete's whole-word zero (O11).
 *
 * The renderer's `code == 0` erase writes both colour-map bytes
 * to 0, so a deleted house loses the road/ground slot under it too. VistaScape
 * carries that as a `PaintedCell` with slot 0: the derived colour map commits
 * slot 0, the tree pass draws no tree there, and the `.V4S` export writes
 * `0x0000`.
 */
import { afterEach, describe, expect, it } from 'vitest';

import { MemoryBlobStore } from '@/io/blobStore';
import { deleteSelection } from '@/screens/topo';
import {
  getColorMaps,
  resetColorMaps,
  setColorMapsKernel,
  whenColorMapsSettled,
  type ColorMapsKernel,
} from '@/scene/colorMaps';
import { CLEARED_PAINT_SLOT, createDefaultDocument } from '@/scene/document';
import { TREE_INSTANCE_STRIDE } from '@/scene/treeLayer';
import { useSceneStore } from '@/scene/store';
import type { TerrainGrid, TerrainKernel } from '@/scene/terrain';
import {
  generateTerrain,
  resetTerrainRuntime,
  setTerrainKernel,
  whenTerrainSettled,
} from '@/scene/terrainRuntime';
import { useUiStore } from '@/scene/uiState';
import { containerFromDocument } from '@/scene/v4s';

afterEach(() => {
  setTerrainKernel(null);
  setColorMapsKernel(null);
  useSceneStore.getState().replaceDocument(createDefaultDocument());
  resetTerrainRuntime();
  resetColorMaps();
  useUiStore.setState({ selection: null });
});

/** An 8×8 flat grid: 10 × 10 buffer samples, so cell [1, 1] is index 11. */
function flatTerrainKernel(): TerrainKernel {
  return {
    async generate(): Promise<TerrainGrid> {
      return { width: 8, height: 8, data: new Int16Array(10 * 10) };
    },
    async applyEdit(current: TerrainGrid): Promise<TerrainGrid> {
      return current;
    },
  };
}

/** A colour pass that paints every cell slot 0x26 and every tree cell 0x22. */
function flatColorKernel(): ColorMapsKernel {
  return {
    colorMap: async (grid) => new Uint8Array(grid.data.length).fill(0x26),
    shadeMap: async (grid) => new Uint16Array(grid.data.length),
    strataPattern: async () => new Uint8Array(256),
    treePlacement: async (grid) => new Uint8Array((grid.width + 1) * (grid.height + 1)).fill(0x22),
    treeInstances: async () => new Float32Array(TREE_INSTANCE_STRIDE),
    treeTemplates: async () => new Float32Array(0),
    houseInstances: async () => new Float32Array(0),
    houseTemplates: async () => new Float32Array(0),
  };
}

const documents = () => useSceneStore.getState().document;
const cellIndex = (col: number, row: number) => row * 10 + col;
/** The tree code map is (h+1) × (w+1): a `w+1` stride, not the grid's. */
const codeIndex = (col: number, row: number) => row * 9 + col;

describe('the one-cell delete zeros the whole colour-map word (O11)', () => {
  it('commits slot 0 and drops the road under a deleted object', async () => {
    useSceneStore.getState().update((draft) => {
      draft.settings.trees = 1;
      draft.objects = [{ type: 'house1', cell: [1, 1], rotation: 0 }];
      draft.roads = [{ cell: [1, 1], slot: 0x58 }];
    });
    setTerrainKernel(flatTerrainKernel());
    setColorMapsKernel(flatColorKernel());
    generateTerrain();
    await whenTerrainSettled();
    await whenColorMapsSettled();
    const before = getColorMaps().maps;
    expect(before?.color[cellIndex(1, 1)]).toBe(0x26);
    expect(before?.trees?.codes[codeIndex(1, 1)]).toBe(0x22);

    useUiStore.getState().setSelection({ cell: [1, 1], kind: 'object' });
    expect(deleteSelection()).toBe(true);
    expect(documents().objects).toEqual([]);
    expect(documents().roads).toEqual([]);
    expect(documents().paints).toEqual([{ cell: [1, 1], slot: CLEARED_PAINT_SLOT }]);

    await whenColorMapsSettled();
    const after = getColorMaps().maps;
    // The cell lost its slot and its tree; its neighbours are untouched.
    expect(after?.color[cellIndex(1, 1)]).toBe(0);
    expect(after?.color[cellIndex(1, 2)]).toBe(0x26);
    expect(after?.trees?.codes[codeIndex(1, 1)]).toBe(0);
    expect(after?.trees?.codes[codeIndex(1, 2)]).toBe(0x22);
  });

  it('exports the deleted cell as 0x0000', async () => {
    const document = createDefaultDocument();
    // The delete removed the object and road, leaving the cleared paint.
    document.paints = [{ cell: [1, 1], slot: CLEARED_PAINT_SLOT }];
    const out = await containerFromDocument(document, new MemoryBlobStore(), {
      grid: { width: 2, height: 2, data: new Int16Array(16) },
      colorMap: new Uint8Array(4 * 4).fill(0x26),
    });
    const grid = out.grids.find((entry) => entry.name === 'colormap');
    expect(grid).toBeDefined();
    const words = new Uint16Array(
      grid!.data.buffer,
      grid!.data.byteOffset,
      grid!.width * grid!.height,
    );
    expect(words[1 * 4 + 1]).toBe(0x0000);
    expect(words[1 * 4 + 2]).toBe(0x0026);
  });
});
