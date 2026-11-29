/**
 * The derived cell spacing after Enlarge/Shrink (docs/architecture.md rule 8,
 * T4). The document's `grid_spacing` is the *base*: the derived grid is rebuilt
 * by replaying the edit log, so writing the resized value back would apply the
 * resize twice. Every world-space consumer reads `effectiveGridSpacing` instead.
 */
import { afterEach, describe, expect, it } from 'vitest';

import { setSceneBlobStore } from '@/io/blobStore';
import {
  colorParams,
  resetColorMaps,
  setColorMapsKernel,
  shadeParams,
  type ColorMapsKernel,
} from '@/scene/colorMaps';
import { createDefaultDocument, type SceneDocument } from '@/scene/document';
import { objectParams } from '@/scene/houseLayer';
import { useSceneStore } from '@/scene/store';
import {
  effectiveGridSpacing,
  gridSpacing,
  spacingFactor,
  type TerrainEdit,
  type TerrainGrid,
  type TerrainKernel,
} from '@/scene/terrain';
import {
  applyTerrainEdit,
  generateTerrain,
  getTerrainRuntime,
  resetTerrainRuntime,
  setTerrainKernel,
  whenTerrainSettled,
} from '@/scene/terrainRuntime';
import { treeParams } from '@/scene/treeLayer';
import { resetWaveField, setWaveFieldKernel, waveParams } from '@/scene/waterField';

function store() {
  return useSceneStore.getState();
}

/** A kernel stand-in: an 8×8 grid and an identity replay (the spacing is ours). */
function fakeTerrainKernel(): TerrainKernel {
  return {
    async generate(): Promise<TerrainGrid> {
      return { width: 8, height: 8, data: new Int16Array(10 * 10) };
    },
    async applyEdit(current: TerrainGrid): Promise<TerrainGrid> {
      return current;
    },
  };
}

/** The colour pass's kernel: its maps are never read here, only committed. */
function fakeColorKernel(): ColorMapsKernel {
  return {
    colorMap: async (grid) => new Uint8Array(grid.data.length),
    shadeMap: async (grid) => new Uint16Array(grid.data.length),
    strataPattern: async () => new Uint8Array(256),
    treePlacement: async () => new Uint8Array(0),
    treeInstances: async () => new Float32Array(0),
    treeTemplates: async () => new Float32Array(0),
    houseInstances: async () => new Float32Array(0),
    houseTemplates: async () => new Float32Array(0),
  };
}

/** A generated landscape with the colour and wave passes switched off. */
async function openLandscape(gridSpacingValue: [number, number, number]): Promise<void> {
  store().update((document) => {
    document.settings.grid_spacing = gridSpacingValue;
    document.settings.trees = 0;
    document.settings.waves = 0;
  });
  setTerrainKernel(fakeTerrainKernel());
  setColorMapsKernel(fakeColorKernel());
  setWaveFieldKernel({ waveHeights: async () => new Float32Array(0) });
  generateTerrain();
  await whenTerrainSettled();
}

/** Every params builder the render and map paths feed the kernel. */
function spacings(document: SceneDocument): Record<string, [number, number]> {
  const grid = getTerrainRuntime().grid as TerrainGrid;
  const trees = treeParams(document, grid);
  const colour = colorParams(document);
  const shade = shadeParams(document);
  const objects = objectParams(document);
  const waves = waveParams(document);
  return {
    effective: effectiveGridSpacing(document),
    colour: [colour.grid_dx, colour.grid_dy],
    shade: [shade.grid_dx, shade.grid_dy],
    trees: [trees.grid_dx, trees.grid_dy],
    objects: [objects.grid_dx, objects.grid_dy],
    waves: [waves.cell_x, waves.cell_y],
  };
}

afterEach(() => {
  setTerrainKernel(null);
  setColorMapsKernel(null);
  setWaveFieldKernel(null);
  setSceneBlobStore(null);
  store().replaceDocument(createDefaultDocument());
  resetTerrainRuntime();
  resetColorMaps();
  resetWaveField();
});

describe('effective cell spacing (terrain.md rule 8)', () => {
  it('halves both axes once for Enlarge and leaves the document base alone', async () => {
    await openLandscape([30, 30, 1]);
    applyTerrainEdit({ kind: 'enlargeAll', interpolate: false } as TerrainEdit);
    await whenTerrainSettled();

    const document = store().document;
    // The document keeps the base value it was built with.
    expect(document.settings.grid_spacing).toEqual([30, 30, 1]);
    expect(gridSpacing(document.settings)).toEqual([30, 30]);

    const runtime = getTerrainRuntime();
    expect(runtime.baseSpacing).toBe(30);
    expect(runtime.spacing).toBe(15);
    expect([runtime.spacingX, runtime.spacingY]).toEqual([15, 15]);
    // A Stretch edit bakes the valley terms, so its cell size is the effective one.
    expect([runtime.valley.cellX, runtime.valley.cellY]).toEqual([15, 15]);
    // Every consumer of the derived spacing agrees: the map path (runtime) and
    // the render/colour/tree/house/wave params.
    const all = spacings(document);
    for (const value of Object.values(all)) expect(value).toEqual([15, 15]);
  });

  it('doubles a non-square base on each axis for Shrink', async () => {
    await openLandscape([20, 40, 1]);
    applyTerrainEdit({ kind: 'shrink', autoSize: false } as TerrainEdit);
    await whenTerrainSettled();

    const document = store().document;
    expect(document.settings.grid_spacing).toEqual([20, 40, 1]);
    const runtime = getTerrainRuntime();
    expect([runtime.baseSpacing, runtime.baseSpacingY]).toEqual([20, 40]);
    expect([runtime.spacingX, runtime.spacingY]).toEqual([40, 80]);
    // The topo map and the exports read the scalar (x), like the renderer.
    expect(runtime.spacing).toBe(40);
    expect([runtime.valley.cellX, runtime.valley.cellY]).toEqual([40, 80]);

    const all = spacings(document);
    for (const value of Object.values(all)) expect(value).toEqual([40, 80]);
  });

  it('applies the log factor exactly once (Enlarge then Shrink is the base)', async () => {
    expect(spacingFactor([])).toBe(1);
    const enlarge: TerrainEdit = { kind: 'enlargeAll', interpolate: false };
    const shrink: TerrainEdit = { kind: 'shrink', autoSize: false };
    expect(spacingFactor([enlarge])).toBe(0.5);
    expect(spacingFactor([enlarge, shrink])).toBe(1);

    await openLandscape([30, 30, 1]);
    applyTerrainEdit(enlarge);
    await whenTerrainSettled();
    applyTerrainEdit(shrink);
    await whenTerrainSettled();
    expect(getTerrainRuntime().spacing).toBe(30);
    expect(store().document.settings.grid_spacing).toEqual([30, 30, 1]);
  });
});
