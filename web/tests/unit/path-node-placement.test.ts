// @vitest-environment node
/**
 * M10/AN8: a control node's altitude is the expected value — the 5-cell
 * ground max plus the path's node height (`+0x38`), with `min_elev` off the
 * grid. Create path, Add node and Move node all store that z; a map move
 * re-places it, while the altitude display's direct z edit does not (it does
 * not go through `movePathNode`).
 *
 * The reference is G2's GUI capture (`a-open5-jet.v4s`): each of its five
 * nodes is exactly ground max + 100, the Jet node height.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { MemoryBlobStore } from '@/io/blobStore';
import { createDefaultDocument, DEFAULT_PATH_SETTINGS_WORDS } from '@/scene/document';
import { createPathNode, pathSetting, setPathSetting, updatePathNode } from '@/scene/path';
import { pathNodeAltitude } from '@/scene/pathGeometry';
import { resetPathExpansion } from '@/scene/pathRuntime';
import { useSceneStore } from '@/scene/store';
import { gridRange, importedGrid, type TerrainGrid, type TerrainKernel } from '@/scene/terrain';
import { refreshTerrain, resetTerrainRuntime, setTerrainKernel } from '@/scene/terrainRuntime';
import { documentFromV4s, parsePathSection } from '@/scene/v4s';
import { addPathNodeAtCentre } from '@/screens/path/nodeEdits';
import { addPathNodeAt, movePathNode } from '@/screens/topo/pathTools';

import { buildSyntheticScene, gridFrom } from './helpers/legacyScene';

/** Parse a hex string back into bytes (the container's `path_raw`). */
function hexToBytes(text: string): Uint8Array {
  const out = new Uint8Array(text.length / 2);
  for (let i = 0; i < out.length; i += 1)
    out[i] = Number.parseInt(text.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** An 8×8 landscape at the default 30 m spacing with one 500 m peak at (4, 4). */
function bumpKernel(): TerrainKernel {
  return {
    async generate(): Promise<TerrainGrid> {
      const width = 8;
      const height = 8;
      const stride = width + 2;
      const data = new Int16Array(stride * (height + 2));
      data[4 * stride + 4] = 500;
      return { width, height, data };
    },
    async applyEdit(grid: TerrainGrid): Promise<TerrainGrid> {
      return grid;
    },
  };
}

const path = () => useSceneStore.getState().document.path;

beforeEach(() => {
  setTerrainKernel(null);
  useSceneStore.getState().replaceDocument(createDefaultDocument());
  resetTerrainRuntime();
  resetPathExpansion();
});

afterEach(() => {
  setTerrainKernel(null);
  resetTerrainRuntime();
  resetPathExpansion();
});

describe('node placement (AN8)', () => {
  /** Derive the bump landscape and set the path's node height to 120 m. */
  async function ready(): Promise<void> {
    setTerrainKernel(bumpKernel());
    await refreshTerrain();
    useSceneStore.getState().update((document) => {
      document.path = setPathSetting(document.path, 'nodeHeight', 120);
    });
  }

  it('adds a clicked node at ground max + node height', async () => {
    await ready();
    expect(addPathNodeAt({ x: 120, y: 120 })).toBe(0);
    // 500 m peak + 120 m node height.
    expect(path().nodes[0]).toMatchObject({ x: 120, y: 120, z: 620 });
  });

  it('re-places z on a node move, overriding a hand-set altitude', async () => {
    await ready();
    addPathNodeAt({ x: 120, y: 120 });
    // The altitude display's z edit (the Path screen's Node Z field) survives
    // until the node is moved on the map.
    useSceneStore.getState().update((document) => {
      document.path = updatePathNode(document.path, 0, { z: 999 });
    });
    movePathNode(0, 30, 30);
    // Ground max 0 at (30, 30) + 120.
    expect(path().nodes[0]).toMatchObject({ x: 30, y: 30, z: 120 });
  });

  it('places the Path screen Add-node with the same node altitude', async () => {
    await ready();
    // The map centre is on the grid (120, 120); the bump's 500 m + 120.
    expect(addPathNodeAtCentre()).toBe(0);
    expect(path().nodes[0]).toMatchObject({ x: 120, y: 120, z: 620 });
  });

  it('places the node on the scaled ground at a non-1 vertical scale (T17)', async () => {
    await ready();
    useSceneStore.getState().update((document) => {
      document.settings.vertical_scale = 0.5;
    });
    expect(addPathNodeAt({ x: 120, y: 120 })).toBe(0);
    // Raw 500 m peak → the drawn 250 m; the 120 m node height is a world offset.
    expect(path().nodes[0]).toMatchObject({ x: 120, y: 120, z: 370 });
  });

  it('the Path screen Add-node uses the scaled ground too (T17)', async () => {
    await ready();
    useSceneStore.getState().update((document) => {
      document.settings.vertical_scale = 0.5;
    });
    expect(addPathNodeAtCentre()).toBe(0);
    expect(path().nodes[0]).toMatchObject({ x: 120, y: 120, z: 370 });
  });
});

/** The ground max at `(col, row)`: the 5-cell cross, inside the grid only. */
function groundMax(grid: TerrainGrid, col: number, row: number): number {
  const stride = grid.width + 2;
  let max = -Infinity;
  const cross: [number, number][] = [
    [col, row],
    [col - 1, row],
    [col + 1, row],
    [col, row - 1],
    [col, row + 1],
  ];
  for (const [c, r] of cross) {
    if (c < 0 || r < 0 || c > grid.width || r > grid.height) continue;
    max = Math.max(max, grid.data[r * stride + c] ?? 0);
  }
  return max;
}

describe('a GUI-made path stores ground max + the node height (AN8)', () => {
  const W = 8;
  const H = 8;
  const SPACING = 30;
  const NODE_HEIGHT = 100;
  /** Five click points, as world metres. */
  const NODES: [number, number][] = [
    [60, 60],
    [120, 90],
    [150, 150],
    [210, 120],
    [240, 240],
  ];

  function landscape(): TerrainGrid {
    return gridFrom(W, H, (col, row) => (row === 4 && col === 4 ? 500 : row * 10 + col * 3));
  }

  it('re-reads the exported altitudes as ground max + node height', async () => {
    const grid = landscape();
    const nodes = NODES.map(([x, y]) =>
      createPathNode(x, y, groundMax(grid, x / SPACING, y / SPACING) + NODE_HEIGHT, 3000),
    );
    const scene = await buildSyntheticScene({
      grid,
      mutate: (document) => {
        document.path = {
          settingsWords: [...DEFAULT_PATH_SETTINGS_WORDS],
          nodes,
        };
        document.path = setPathSetting(document.path, 'nodeHeight', NODE_HEIGHT);
      },
    });

    const blobs = new MemoryBlobStore();
    const document = await documentFromV4s(scene.parsed, blobs);
    const source = document.terrain.source;
    expect(source.kind).toBe('imported');
    if (source.kind !== 'imported') return;
    const bytes = await blobs.get(source.blobId);
    const imported = importedGrid(source, bytes!);
    const range = gridRange(imported);

    const pathState = parsePathSection(hexToBytes(scene.parsed.meta.path_raw!));
    expect(pathState.nodes).toHaveLength(NODES.length);
    expect(pathSetting(pathState, 'nodeHeight')).toBe(NODE_HEIGHT);
    expect(scene.parsed.meta.header.grid_dx).toBe(SPACING);

    // The expected altitude is computed from the grid, not from the export.
    const expected = NODES.map(
      ([x, y]) => groundMax(imported, x / SPACING, y / SPACING) + NODE_HEIGHT,
    );
    for (const [index, node] of pathState.nodes.entries()) {
      expect(pathNodeAltitude(imported, SPACING, node.x, node.y, range.min, NODE_HEIGHT)).toBe(
        node.z,
      );
      expect(node.z).toBe(expected[index]);
    }
    // The nodes are not all at the same height: the peak and the slope matter.
    expect(new Set(pathState.nodes.map((node) => node.z)).size).toBeGreaterThan(1);
    expect(Math.max(...expected)).toBe(600);
  });
});
