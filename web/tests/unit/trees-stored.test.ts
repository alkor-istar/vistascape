// @vitest-environment node
/**
 * TR12: a loaded scene's stored auto trees are **drawn verbatim**, not
 * re-planted.
 *
 * A VP4 loader sets `colours_at = 1` when the file has a colour map, so no
 * colour/Trees pass runs at render: the colour map's high bytes `0x22..=0x25`
 * are drawn as they are until an edit invalidates the map. Re-planting from
 * the stored (post-cliff) slots loses trees a cliff overwrote and re-randomises
 * any density below 256. A Vista file zeroes every high byte, so a Vista scene
 * with a colour map shows no auto trees.
 */
import { afterEach, describe, expect, it } from 'vitest';

import { MemoryBlobStore, setSceneBlobStore } from '@/io/blobStore';
import {
  getColorMaps,
  resetColorMaps,
  setColorMapsKernel,
  whenColorMapsSettled,
  type ColorMapsKernel,
} from '@/scene/colorMaps';
import { createDefaultDocument, type SceneDocument } from '@/scene/document';
import { useSceneStore } from '@/scene/store';
import type { TerrainGrid, TerrainKernel } from '@/scene/terrain';
import {
  refreshTerrain,
  resetTerrainRuntime,
  setTerrainKernel,
  whenTerrainSettled,
} from '@/scene/terrainRuntime';
import { storedAutoTreeCodes, treeParams, TREE_INSTANCE_STRIDE } from '@/scene/treeLayer';
import {
  containerBytesFromDocument,
  containerFromDocument,
  documentFromV4s,
  parseContainer,
  setTextureTableKernel,
  type ParsedGrid,
  type ParsedV4s,
} from '@/scene/v4s';

import { loadKernel, type TestKernel } from './helpers/kernel';
import { buildSyntheticScene, gridFrom } from './helpers/legacyScene';

afterEach(() => {
  setSceneBlobStore(null);
  setTerrainKernel(null);
  setColorMapsKernel(null);
  useSceneStore.getState().replaceDocument(createDefaultDocument());
  resetTerrainRuntime();
  resetColorMaps();
  setTextureTableKernel(null);
});

/** Point the importer at the real kernel (the app uses the worker client). */
async function loadTestKernel(): Promise<TestKernel> {
  const kernel = await loadKernel();
  setTextureTableKernel({
    parseTextureTable: async (data) => kernel.parseTextureTable(data),
    decodeTextureBlob: async (data, slot, sectionStart) =>
      kernel.decodeTextureBlob(data, slot, sectionStart),
    textureMips: async (data, width, height) => kernel.textureMips(data, width, height),
  });
  return kernel;
}

function gridOf(parsed: ParsedV4s, name: string): ParsedGrid | undefined {
  return parsed.grids.find((grid) => grid.name === name);
}

/** The working grid the document derives from a file's padded heights grid. */
function workingGrid(heights: ParsedGrid): TerrainGrid {
  const raw = new Int16Array(
    heights.data.buffer,
    heights.data.byteOffset,
    heights.width * heights.height,
  );
  return { width: heights.width - 2, height: heights.height - 2, data: Int16Array.from(raw) };
}

interface SceneMaps {
  grid: TerrainGrid;
  params: string;
  /** The auto-tree codes the file's high bytes carry. */
  stored: Uint8Array;
  /** The codes the kernel draws from the stored map. */
  drawn: Uint8Array;
  /** What a re-plant from the stored low slots gives. */
  replant: Uint8Array;
}

/** The tree maps of a written synthetic scene, read back through the codec. */
async function sceneMaps(scene: Awaited<ReturnType<typeof buildSyntheticScene>>) {
  const kernel = await loadTestKernel();
  const blobs = new MemoryBlobStore();
  const document = await documentFromV4s(scene.parsed, blobs);
  const heights = gridOf(scene.parsed, 'heights');
  const colormap = gridOf(scene.parsed, 'colormap');
  if (!heights || !colormap) throw new Error('the scene has no heights/colour map');
  const grid = workingGrid(heights);
  const params = JSON.stringify(treeParams(document, grid));
  const stride = grid.width + 2;
  const rows = grid.height + 1;
  const cols = grid.width + 1;
  const stored = storedAutoTreeCodes(colormap.data, stride, rows, cols);
  const slots = new Uint8Array(colormap.width * colormap.height);
  for (let index = 0; index < slots.length; index += 1) {
    slots[index] = colormap.data[index * 2] ?? 0;
  }
  const drawn = kernel.treePlacement(
    grid.data,
    grid.width,
    grid.height,
    slots,
    params,
    '',
    new Uint8Array(0),
    stored,
  );
  const replant = kernel.treePlacement(grid.data, grid.width, grid.height, slots, params);
  const maps: SceneMaps = { grid, params, stored, drawn, replant };
  return { maps, document, blobs, kernel };
}

const count = (codes: Uint8Array): number => codes.reduce((n, code) => n + (code !== 0 ? 1 : 0), 0);

/** A 4 × 4 landscape whose colour map carries the tree codes. */
function sceneWithTrees(treeCodes: Uint8Array, mutate?: (document: SceneDocument) => void) {
  const grid = gridFrom(4, 4, (col, row) => row * 25 + col * 5 + 100);
  const colorMap = new Uint8Array(6 * 6).fill(0x38);
  return buildSyntheticScene({
    grid,
    colorMap,
    treeCodes,
    mutate: (document) => {
      // The default scene has Trees off; these tests are about drawing them.
      document.settings.trees = 1;
      mutate?.(document);
    },
    sections: { colormap: true },
  });
}

describe('stored auto trees (TR12)', () => {
  it('extracts a scene’s high bytes and draws them verbatim', async () => {
    const treeCodes = new Uint8Array(5 * 5);
    treeCodes[0] = 0x23;
    treeCodes[1 * 5 + 1] = 0x25;
    treeCodes[2 * 5 + 2] = 0x22;
    const scene = await sceneWithTrees(treeCodes);
    const { maps } = await sceneMaps(scene);

    expect(count(maps.stored)).toBe(3);
    expect(maps.drawn).toEqual(maps.stored);
    // Every drawn code is an auto tree code from the file.
    expect(maps.drawn.every((code) => code === 0 || (code >= 0x22 && code <= 0x25))).toBe(true);
    // The high bytes really came from the codes written above.
    expect(maps.stored[0]).toBe(0x23);
    expect(maps.stored[1 * 5 + 1]).toBe(0x25);
    expect(maps.stored[2 * 5 + 2]).toBe(0x22);
  });

  it('draws none of a stored map’s codes when Trees is off', async () => {
    const treeCodes = new Uint8Array(5 * 5);
    treeCodes[0] = 0x23;
    treeCodes[3] = 0x24;
    const scene = await sceneWithTrees(treeCodes, (document) => {
      document.settings.trees = 0;
    });
    const { maps } = await sceneMaps(scene);
    expect((JSON.parse(maps.params) as { trees: number }).trees).toBe(0);
    // The codes are in the file; the Trees flag gates every one.
    expect(count(maps.stored)).toBe(2);
    expect(count(maps.drawn)).toBe(0);
  });

  it('keeps the user trees and houses the document owns', async () => {
    // The stored pass is the document's objects over the file's auto codes: a
    // user tree is written and a house clears its cell.
    const scene = await sceneWithTrees(new Uint8Array(5 * 5), (document) => {
      document.objects = [
        { type: 'oak', cell: [1, 1], rotation: 0 },
        { type: 'house1', cell: [2, 2], rotation: 0 },
      ];
    });
    const { maps, document } = await sceneMaps(scene);
    expect(document.objects.map((object) => object.type)).toEqual(['oak', 'house1']);
    const params = treeParams(document, maps.grid);
    expect(params.user_trees.length).toBe(1);
    expect(params.user_trees[0]).toEqual([1, 1, 0x3d]);
    // The document's own user tree is drawn; the house is not a tree.
    expect([...maps.drawn].filter((code) => code >= 0x3c && code <= 0x3f)).toHaveLength(1);
    expect(maps.drawn.length).toBe((maps.grid.height + 1) * (maps.grid.width + 1));
  });

  it('writes the tree layer’s auto codes into a built colour map (export)', async () => {
    // An exported scene keeps its trees: the saver runs the colour pass (Trees
    // included) when the map is stale, so the high bytes carry the layout.
    const document = createDefaultDocument();
    const blobs = new MemoryBlobStore();
    const grid: TerrainGrid = { width: 2, height: 2, data: new Int16Array(16) };
    const colorMap = new Uint8Array(16).fill(0x38);
    const treeCodes = new Uint8Array(3 * 3);
    treeCodes[0] = 0x23; // (0, 0) oak
    treeCodes[1 * 3 + 1] = 0x25; // (1, 1) pine
    treeCodes[2 * 3 + 2] = 0x3d; // a user code never comes from the layer
    const out = await containerFromDocument(document, blobs, {
      grid,
      colorMap,
      treeCodes,
      sections: { colormap: true },
    });
    const kernel = await loadKernel();
    const exported = parseContainer(
      kernel.parseV4s(
        kernel.writeV4s(
          await containerBytesFromDocument(document, blobs, {
            grid,
            colorMap,
            treeCodes,
            sections: { colormap: true },
          }),
        ),
      ),
    );
    expect(exported.grids.map((entry) => entry.name)).toContain('colormap');
    expect(out.grids.map((entry) => entry.name)).toContain('colormap');
    const colormap = exported.grids.find((entry) => entry.name === 'colormap')!;
    const words = new Uint16Array(colormap.data.buffer, colormap.data.byteOffset, 16);
    expect(words[0]).toBe(0x2338);
    expect(words[1 * 4 + 1]).toBe(0x2538);
    expect(words[2 * 4 + 2]).toBe(0x0038);
  });
});

describe('the runtime and queue use the stored codes (TR12)', () => {
  function fakeTerrainKernel(): TerrainKernel {
    return {
      async generate(): Promise<TerrainGrid> {
        throw new Error('the imported scene must not generate');
      },
      async applyEdit(current: TerrainGrid): Promise<TerrainGrid> {
        return current;
      },
    };
  }

  function recordingKernel() {
    const calls: Array<{ stored?: Uint8Array; colorParams?: string; params: string }> = [];
    const kernel: ColorMapsKernel = {
      async colorMap(grid) {
        return new Uint8Array((grid.width + 2) * (grid.height + 2)).fill(0x38);
      },
      async shadeMap(grid) {
        return new Uint16Array((grid.width + 2) * (grid.height + 2));
      },
      async strataPattern() {
        return new Uint8Array(256);
      },
      async treePlacement(_grid, _color, params, colorParams, _overlay, storedCodes) {
        calls.push({ stored: storedCodes, colorParams, params });
        const parsed = JSON.parse(params) as { trees: number };
        return new Uint8Array((_grid.width + 1) * (_grid.height + 1)).fill(
          parsed.trees === 0 ? 0 : 0x23,
        );
      },
      async treeInstances() {
        return new Float32Array(TREE_INSTANCE_STRIDE);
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
    return { kernel, calls };
  }

  /** Write a scene with stored tree codes and open it like File ▸ Open. */
  async function openSyntheticScene() {
    const treeCodes = new Uint8Array(5 * 5);
    treeCodes[0] = 0x23;
    treeCodes[1 * 5 + 1] = 0x25;
    treeCodes[2 * 5 + 2] = 0x24;
    const scene = await sceneWithTrees(treeCodes);
    const blobs = new MemoryBlobStore();
    setSceneBlobStore(blobs);
    const document = await documentFromV4s(scene.parsed, blobs);
    const recorded = recordingKernel();
    setTerrainKernel(fakeTerrainKernel());
    setColorMapsKernel(recorded.kernel);
    useSceneStore.getState().replaceDocument(document);
    await whenTerrainSettled();
    await whenColorMapsSettled();
    const heights = gridOf(scene.parsed, 'heights')!;
    const colormap = gridOf(scene.parsed, 'colormap')!;
    const grid = workingGrid(heights);
    const expected = storedAutoTreeCodes(
      colormap.data,
      grid.width + 2,
      grid.height + 1,
      grid.width + 1,
    );
    return { parsed: scene.parsed, grid, expected, recorded };
  }

  it('passes the imported high bytes instead of planting, until a colour edit', async () => {
    const { expected, recorded } = await openSyntheticScene();
    expect(recorded.calls.length).toBeGreaterThan(0);
    const first = recorded.calls[0]!;
    expect(first.colorParams ?? '').toBe('');
    expect(first.stored).toBeDefined();
    expect(first.stored!.length).toBe(expected.length);
    expect(first.stored).toEqual(expected);
    expect(getColorMaps().maps?.trees?.codes).toBeDefined();

    // A colouring parameter invalidates the stored map: the next placement
    // re-plants from the fresh pre-cliff map (`colorParams` given, no stored
    // codes), exactly the behaviour before a stored map exists.
    useSceneStore.getState().update((draft) => {
      draft.settings.tree_line += 100;
    });
    await whenColorMapsSettled();
    const last = recorded.calls[recorded.calls.length - 1]!;
    expect(last.stored).toBeUndefined();
    expect(last.colorParams).toBeTruthy();
  });

  it('zeroes the codes for a Vista-format colour map', async () => {
    const { expected, recorded, grid } = await openSyntheticScene();
    expect(count(expected)).toBeGreaterThan(0);
    // The Vista loader zeroes every high byte, so the same file drawn as one
    // has no auto trees.
    useSceneStore.getState().update((draft) => {
      if (draft.importV4s) draft.importV4s.variant = 'vista';
    });
    await refreshTerrain();
    await whenTerrainSettled();
    await whenColorMapsSettled();
    const last = recorded.calls[recorded.calls.length - 1]!;
    expect(last.stored).toBeDefined();
    expect(last.stored!.length).toBe((grid.height + 1) * (grid.width + 1));
    expect(count(last.stored!)).toBe(0);
  });
});
