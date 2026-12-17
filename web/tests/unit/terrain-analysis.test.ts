// @vitest-environment node
/**
 * The terrain analysis (Enhanced `terrainAux`): the wasm kernel against the
 * native golden hash (`kernel/src/terrain/analysis.rs`), the `uTerrainAux`
 * upload layout (`render/terrainAux.ts`), the shader's flag gating, and the
 * runtime's cache keying and demand (`scene/terrainAnalysis.ts`).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type * as GlueModule from '@/kernel/pkg/vistascape_kernel.js';
import { featureDefines, resolveFeatures } from '@/render/features';
import { HEIGHT_TILE_SIZE } from '@/render/heightTexture';
import { TERRAIN_COLOR_FRAGMENT } from '@/render/shaders/terrain';
import {
  ANALYSIS_LAYERS,
  AUX_CHANNELS,
  HORIZON_DIRECTIONS,
  HORIZON_LAYERS,
  analysisViewUniform,
  auxArrayLayer,
  auxTiles,
  decodeCurvature,
  packAuxTile,
  TERRAIN_AUX_UNIT,
} from '@/render/terrainAux';
import { SKY_ATLAS_UNIT } from '@/render/shaders/sky';
import { createDefaultDocument } from '@/scene/document';
import { whenRegisteredRenderInputsSettled } from '@/scene/renderInputWaits';
import { useSceneStore } from '@/scene/store';
import type { TerrainGrid, TerrainKernel } from '@/scene/terrain';
import {
  analysisDemanded,
  analysisKey,
  analysisRequest,
  getTerrainAnalysis,
  horizonDemanded,
  syncTerrainAnalysis,
  HORIZON_CONSUMERS,
  TERRAIN_AUX_CONSUMERS,
  resetTerrainAnalysis,
  setAnalysisView,
  setTerrainAnalysisDelay,
  setTerrainAnalysisFeatures,
  setTerrainAnalysisKernel,
  whenTerrainAnalysisSettled,
  type TerrainAnalysisKernel,
} from '@/scene/terrainAnalysis';
import {
  generateTerrain,
  getTerrainRuntime,
  resetTerrainRuntime,
  setTerrainKernel,
  whenTerrainSettled,
} from '@/scene/terrainRuntime';

import { loadKernel } from './helpers/kernel';
import { preprocess } from './helpers/glslSamplers';

type Glue = typeof GlueModule;

async function glue(): Promise<Glue> {
  await loadKernel();
  return import('@/kernel/pkg/vistascape_kernel.js');
}

function paddedGrid(
  width: number,
  height: number,
  value: (row: number, col: number) => number,
): TerrainGrid {
  const data = new Int16Array((width + 2) * (height + 2));
  for (let row = 0; row <= height + 1; row += 1) {
    for (let col = 0; col <= width + 1; col += 1) {
      data[row * (width + 2) + col] = value(Math.min(row, height), Math.min(col, width));
    }
  }
  return { width, height, data };
}

/** The golden input of `analysis.rs`'s parity test. */
function goldenInput(): TerrainGrid {
  return paddedGrid(128, 128, (r, c) => {
    const ridge = 1800 - 40 * Math.abs(r - 64) - 15 * Math.abs(c - 40);
    return Math.max(ridge, 0) + ((r * 7 + c * 13) % 41) * 3;
  });
}

function fnv1a(bytes: Uint8Array): string {
  let hash = 0xcbf29ce484222325n;
  for (const byte of bytes) {
    hash ^= BigInt(byte);
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, '0');
}

describe('terrain analysis — wasm kernel', () => {
  it('matches the native golden hash', async () => {
    const kernel = await glue();
    const grid = goldenInput();
    const layers = kernel.terrain_analysis(
      grid.data,
      128,
      128,
      30,
      25,
      1.5,
      new Uint8Array(0),
      new Uint8Array(0),
      false,
      0,
      undefined,
    );
    expect(layers.length).toBe(130 * 130 * 4 * ANALYSIS_LAYERS);
    // `analysis.rs` GOLDEN_AUX.
    expect(fnv1a(layers)).toBe('f109fb963a980a1e');
  });

  it('matches the native golden hash with the horizon bake (terrain AO)', async () => {
    const kernel = await glue();
    const grid = goldenInput();
    const layers = kernel.terrain_analysis(
      grid.data,
      128,
      128,
      30,
      25,
      1.5,
      new Uint8Array(0),
      new Uint8Array(0),
      true,
      0,
      undefined,
    );
    expect(layers.length).toBe(130 * 130 * 4 * (ANALYSIS_LAYERS + HORIZON_LAYERS));
    // `analysis.rs` GOLDEN_AUX_HORIZON.
    expect(fnv1a(layers)).toBe('1ce31edfe14fef0b');
  });

  it('bakes AO 1 and a level horizon on a plane, and less AO in a pit', async () => {
    const kernel = await glue();
    const bake = (grid: TerrainGrid) =>
      kernel.terrain_analysis(
        grid.data,
        grid.width,
        grid.height,
        30,
        30,
        1,
        new Uint8Array(0),
        new Uint8Array(0),
        true,
        0,
        undefined,
      );
    const stride = 34;
    const layer = stride * stride * 4;
    const plane = bake(paddedGrid(32, 32, () => 700));
    const at = (data: Uint8Array, l: number, r: number, c: number, ch: number) =>
      data[l * layer + (r * stride + c) * 4 + ch]!;
    for (const [r, c] of [
      [0, 0],
      [16, 16],
      [32, 5],
    ] as const) {
      expect(at(plane, 0, r, c, 3)).toBe(255);
      for (let k = 0; k < 8; k += 1) expect(at(plane, 2 + (k >> 2), r, c, k & 3)).toBe(0);
    }
    const pit = bake(
      paddedGrid(32, 32, (r, c) => ((r - 16) ** 2 + (c - 16) ** 2 < 25 ? 100 : 400)),
    );
    expect(at(pit, 0, 16, 16, 3)).toBeLessThan(128);
    expect(at(pit, 0, 2, 2, 3)).toBe(255);
    // Looking east from the pit floor (direction 0, 2.R) the rim rises.
    expect(at(pit, 2, 16, 16, 0)).toBeGreaterThan(100);
  });

  it('reports progress, honours a cancelled token and rejects a bad deposition map', async () => {
    const kernel = await glue();
    const grid = goldenInput();
    const fractions: number[] = [];
    kernel.terrain_analysis(
      grid.data,
      128,
      128,
      30,
      30,
      1,
      new Uint8Array(0),
      new Uint8Array(0),
      false,
      0,
      (fraction: number) => fractions.push(fraction),
    );
    expect(fractions.at(-1)).toBe(1);
    kernel.cancel(91);
    expect(() =>
      kernel.terrain_analysis(
        grid.data,
        128,
        128,
        30,
        30,
        1,
        new Uint8Array(0),
        new Uint8Array(0),
        false,
        91,
        undefined,
      ),
    ).toThrow('cancelled');
    expect(() =>
      kernel.terrain_analysis(
        grid.data,
        128,
        128,
        30,
        30,
        1,
        new Uint8Array(0),
        new Uint8Array(7),
        false,
        0,
        undefined,
      ),
    ).toThrow(/deposition map/);
  });

  it('copies a supplied deposition map into layer 1.R', async () => {
    const kernel = await glue();
    const grid = paddedGrid(16, 16, (r, c) => 500 + 10 * r + 3 * c);
    const deposition = new Uint8Array(18 * 18);
    deposition[5 * 18 + 6] = 99;
    const layers = kernel.terrain_analysis(
      grid.data,
      16,
      16,
      30,
      30,
      1,
      new Uint8Array(0),
      deposition,
      false,
      0,
      undefined,
    );
    const layer = 18 * 18 * 4;
    expect(layers[layer + (5 * 18 + 6) * 4]).toBe(99);
    // AO placeholder, reserved water depth.
    expect(layers[(5 * 18 + 6) * 4 + 3]).toBe(255);
    expect(layers[layer + (5 * 18 + 6) * 4 + 1]).toBe(0);
  });
});

describe('uTerrainAux upload layout', () => {
  it('tiles like the height texture and stacks analysis layers after each other', () => {
    expect(auxTiles(1024, 1024)).toEqual({ x: 2, y: 2 });
    expect(auxTiles(1023, 512)).toEqual({ x: 1, y: 1 });
    const tiles = { x: 3, y: 2 };
    expect(auxArrayLayer(0, 0, 0, tiles)).toBe(0);
    expect(auxArrayLayer(0, 2, 1, tiles)).toBe(5);
    expect(auxArrayLayer(1, 0, 0, tiles)).toBe(6);
    expect(auxArrayLayer(1, 1, 1, tiles)).toBe(10);
  });

  it('packs one tile of one layer with a tile-wide row stride', () => {
    const width = 1100;
    const height = 3;
    const stride = width + 2;
    const layerBytes = stride * (height + 2) * 4;
    const data = new Uint8Array(layerBytes * 2);
    // Mark texels by layer, row and column.
    const mark = (layer: number, row: number, col: number) =>
      (layer * 101 + row * 7 + col * 3) & 0xff;
    for (let layer = 0; layer < 2; layer += 1) {
      for (let row = 0; row <= height; row += 1) {
        for (let col = 0; col <= width; col += 1) {
          const at = layer * layerBytes + (row * stride + col) * 4;
          data[at] = mark(layer, row, col);
          data[at + 3] = 200 + layer;
        }
      }
    }
    const staging = new Uint8Array(HEIGHT_TILE_SIZE * HEIGHT_TILE_SIZE * 4);
    const maps = { width, height, data };
    expect(packAuxTile(maps, 0, 0, 0, staging)).toEqual({ width: 1024, height: 4 });
    expect(staging[(2 * HEIGHT_TILE_SIZE + 5) * 4]).toBe(mark(0, 2, 5));
    const second = packAuxTile(maps, 1, 1, 0, staging);
    // Columns 1024..=1100: the working area ends at column `width`.
    expect(second).toEqual({ width: 77, height: 4 });
    expect(staging[(3 * HEIGHT_TILE_SIZE + 10) * 4]).toBe(mark(1, 3, 1034));
    expect(staging[(3 * HEIGHT_TILE_SIZE + 10) * 4 + 3]).toBe(201);
    // A tile beyond the grid copies nothing.
    expect(packAuxTile(maps, 0, 0, 1, staging)).toEqual({ width: 1024, height: 0 });
  });

  it('documents every channel and decodes the encodings', () => {
    expect(AUX_CHANNELS.map((c) => `${c.id}:${c.layer}.${c.channel}`)).toEqual([
      'flow:0.0',
      'wetness:0.1',
      'curvature:0.2',
      'ao:0.3',
      'deposition:1.0',
      'slope:1.2',
      'profileCurvature:1.3',
    ]);
    const decode = (id: string, byte: number) =>
      AUX_CHANNELS.find((c) => c.id === id)!.decode(byte);
    expect(decode('flow', 80)).toBe(1024);
    expect(decode('wetness', 16)).toBe(0);
    expect(decode('deposition', 64)).toBe(2);
    expect(decode('slope', 0)).toBe(0);
    expect(decode('slope', 128)).toBeCloseTo(1.0079, 3);
    expect(decodeCurvature(128)).toBe(0);
    expect(decodeCurvature(255)).toBe(Number.POSITIVE_INFINITY);
    expect(decodeCurvature(192)).toBeCloseTo(0.01, 3);
    expect(analysisViewUniform('off')).toEqual([0, 0, 0]);
    expect(analysisViewUniform('wetness')).toEqual([1, 0, 1]);
    expect(analysisViewUniform('curvature')).toEqual([2, 0, 2]);
    expect(analysisViewUniform('ao')).toEqual([1, 0, 3]);
    // The horizon bake's directions, counter-clockwise from east.
    expect(HORIZON_LAYERS).toBe(2);
    expect(
      HORIZON_DIRECTIONS.map(([dc, dr]) => Math.round((Math.atan2(dr, dc) * 180) / Math.PI)),
    ).toEqual([0, 45, 90, 135, 180, -135, -90, -45]);
  });

  it('takes the 16th unit, after the sky atlas', () => {
    expect(SKY_ATLAS_UNIT).toBe(14);
    expect(TERRAIN_AUX_UNIT).toBe(15);
  });
});

describe('uTerrainAux in the terrain fragment', () => {
  const compile = (on: boolean) =>
    preprocess(TERRAIN_COLOR_FRAGMENT, {
      ...featureDefines(resolveFeatures(true, { terrainAux: on })),
      CLASSIC: 0,
      MESH: 1,
    });

  it('declares the sampler and the view only with the flag', () => {
    expect(compile(true)).toMatch(/uniform sampler2DArray uTerrainAux;/);
    expect(compile(true)).toMatch(/uniform ivec3 uAuxView;/);
    expect(compile(false)).not.toMatch(/uTerrainAux|uAuxView/);
  });

  it('compiles the flag-off and Classic sources exactly as without the feature', () => {
    // Removing the #if TERRAIN_AUX blocks from the source must not change the
    // flag-off output: the feature adds nothing outside its guards.
    const stripped = TERRAIN_COLOR_FRAGMENT.replace(/#if TERRAIN_AUX\n[\s\S]*?\n#endif\n/g, '');
    for (const defines of [
      { ...featureDefines(resolveFeatures(true, { terrainAux: false })), CLASSIC: 0, MESH: 1 },
      { ...featureDefines(resolveFeatures(false)), CLASSIC: 1, MESH: 0 },
    ]) {
      expect(preprocess(TERRAIN_COLOR_FRAGMENT, defines)).toBe(preprocess(stripped, defines));
    }
  });
});

describe('terrain analysis — runtime', () => {
  // The Analysis view's own demand: no consumer feature on.
  const ON = resolveFeatures(true, {
    terrainAo: false,
    materialSplat: false,
    ecologicalTrees: false,
    cascadedShadows: false,
  });
  let calls: {
    grid: TerrainGrid;
    verticalScale: number;
    deposition: Uint8Array | null;
    horizon: boolean;
  }[];
  let cancelled: number[];

  function analysisKernel(): TerrainAnalysisKernel {
    return {
      async terrainAnalysis(grid, params, _water, deposition) {
        calls.push({
          grid,
          verticalScale: params.verticalScale,
          deposition,
          horizon: params.horizon ?? false,
        });
        const layers = ANALYSIS_LAYERS + (params.horizon ? HORIZON_LAYERS : 0);
        return new Uint8Array((grid.width + 2) * (grid.height + 2) * 4 * layers).fill(calls.length);
      },
      async cancelGeneration(token) {
        cancelled.push(token);
      },
    };
  }

  const terrainKernel: TerrainKernel = {
    async generate(): Promise<TerrainGrid> {
      return paddedGrid(8, 8, (r, c) => 100 + r * 3 + c);
    },
    async applyEdit(grid): Promise<TerrainGrid> {
      return grid;
    },
    async cancelGeneration(): Promise<void> {},
  };

  beforeEach(async () => {
    calls = [];
    cancelled = [];
    setTerrainAnalysisDelay(0);
    setTerrainAnalysisKernel(analysisKernel());
    setTerrainAnalysisFeatures(ON);
    setTerrainKernel(terrainKernel);
    generateTerrain();
    await whenTerrainSettled();
  });

  afterEach(() => {
    resetTerrainAnalysis();
    setTerrainAnalysisFeatures(null);
    setTerrainAnalysisKernel(null);
    setTerrainAnalysisDelay(null);
    setTerrainKernel(null);
    useSceneStore.getState().replaceDocument(createDefaultDocument());
    resetTerrainRuntime();
  });

  it('keys on the grid state, the vertical scale, the sea level, the spacing and the deposition', () => {
    const base = {
      stateKey: 'abc|sea:0|cm:',
      verticalScale: 1,
      seaLevel: 0,
      spacingX: 30,
      spacingY: 30,
      depositionKey: null,
    };
    const key = analysisKey(base);
    expect(analysisKey({ ...base })).toBe(key);
    for (const change of [
      { stateKey: 'abd|sea:0|cm:' },
      { verticalScale: 1.5 },
      { seaLevel: 10 },
      { spacingX: 15 },
      { spacingY: 15 },
      { depositionKey: 'dep' },
    ]) {
      expect(analysisKey({ ...base, ...change })).not.toBe(key);
    }
  });

  it('drops a deposition map that does not line up with the grid', () => {
    const grid = paddedGrid(4, 4, () => 0);
    const runtime = {
      grid,
      stateKey: 'k',
      spacingX: 30,
      spacingY: 30,
      waterSlots: null,
      deposition: { key: 'd', width: 8, height: 8, data: new Uint8Array(100) },
    };
    const settings = { vertical_scale: 1, sea_level: 0 };
    expect(analysisRequest(runtime, settings)!.deposition).toBeNull();
    const aligned = { key: 'd', width: 4, height: 4, data: new Uint8Array(36) };
    const request = analysisRequest({ ...runtime, deposition: aligned }, settings)!;
    expect(request.deposition).toBe(aligned);
    expect(request.key).toContain('dep:d');
    expect(analysisRequest({ ...runtime, stateKey: null }, settings)).toBeNull();
  });

  it('runs only on demand: the flag and a view (or a consumer)', async () => {
    expect(analysisDemanded(ON, 'off')).toBe(false);
    expect(analysisDemanded(ON, 'flow')).toBe(true);
    expect(analysisDemanded(resolveFeatures(false), 'flow')).toBe(false);
    expect(analysisDemanded(resolveFeatures(true, { terrainAux: false }), 'flow')).toBe(false);
    // A consumer (material splatting) demands the layers without a view.
    expect(analysisDemanded(resolveFeatures(true), 'off')).toBe(true);
    expect(
      analysisDemanded(resolveFeatures(true, { terrainAux: false, materialSplat: true }), 'off'),
    ).toBe(false);
    // Ecological trees demand the layers without a view, but only with trees on.
    const eco = { ...ON, ecologicalTrees: true };
    expect(analysisDemanded(eco, 'off', { trees: 1 })).toBe(true);
    expect(analysisDemanded(eco, 'off', { trees: 0 })).toBe(false);
    expect(analysisDemanded(eco, 'off')).toBe(false);
    expect(analysisDemanded({ ...eco, poissonTrees: false }, 'off', { trees: 1 })).toBe(false);
    expect(analysisDemanded({ ...eco, terrainAux: false }, 'off', { trees: 1 })).toBe(false);
    await whenTerrainAnalysisSettled();
    expect(calls).toHaveLength(0);
    setTerrainAnalysisFeatures(resolveFeatures(false));
    setAnalysisView('slope');
    await whenTerrainAnalysisSettled();
    expect(calls).toHaveLength(0);
    expect(getTerrainAnalysis().maps).toBeNull();
  });

  it('analyses the derived grid once per key and serves repeats from the cache', async () => {
    setAnalysisView('flow');
    await whenTerrainAnalysisSettled();
    expect(calls).toHaveLength(1);
    const grid = getTerrainRuntime().grid!;
    expect(calls[0]!.grid).toBe(grid);
    const first = getTerrainAnalysis().maps!;
    expect(first.grid).toBe(grid);
    expect(first.deposition).toBe('proxy');
    expect(first.layers).toBe(ANALYSIS_LAYERS);

    // Switching channels reuses the layers.
    setAnalysisView('wetness');
    await whenTerrainAnalysisSettled();
    expect(calls).toHaveLength(1);

    // A vertical scale change is a new key; undo goes back to the cached one.
    useSceneStore.getState().update((draft) => {
      draft.settings.vertical_scale = 2;
    });
    await whenTerrainAnalysisSettled();
    expect(calls).toHaveLength(2);
    expect(calls[1]!.verticalScale).toBe(2);
    expect(getTerrainAnalysis().maps!.key).not.toBe(first.key);
    useSceneStore.getState().undo();
    await whenTerrainAnalysisSettled();
    expect(calls).toHaveLength(2);
    expect(getTerrainAnalysis().maps!.key).toBe(first.key);

    // Turning the view off unpublishes the layers without recomputing.
    setAnalysisView('off');
    expect(getTerrainAnalysis().maps).toBeNull();
    setAnalysisView('slope');
    await whenTerrainAnalysisSettled();
    expect(calls).toHaveLength(2);
  });

  it('runs with the horizon bake for terrain AO, a consumer, without any view', async () => {
    const AO = resolveFeatures(true);
    expect(AO.terrainAo).toBe(true);
    expect(TERRAIN_AUX_CONSUMERS).toContain('terrainAo');
    // The cascaded shadows' far field reads the horizon layers.
    expect(TERRAIN_AUX_CONSUMERS).toContain('cascadedShadows');
    expect(HORIZON_CONSUMERS).toContain('cascadedShadows');
    expect(horizonDemanded(AO)).toBe(true);
    expect(horizonDemanded(ON)).toBe(false);
    expect(analysisDemanded(AO, 'off')).toBe(true);
    // Terrain AO reads uTerrainAux: without the analysis flag nothing runs.
    expect(analysisDemanded(resolveFeatures(true, { terrainAux: false }), 'off')).toBe(false);
    setTerrainAnalysisFeatures(AO);
    syncTerrainAnalysis();
    await whenTerrainAnalysisSettled();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.horizon).toBe(true);
    const maps = getTerrainAnalysis().maps!;
    expect(maps.layers).toBe(ANALYSIS_LAYERS + HORIZON_LAYERS);
    expect(maps.key).toMatch(/\|hz$/);
    // The plain analysis is a different key (the bake changes the layers).
    setTerrainAnalysisFeatures(ON);
    setAnalysisView('flow');
    await whenTerrainAnalysisSettled();
    expect(calls).toHaveLength(2);
    expect(calls[1]!.horizon).toBe(false);
    expect(getTerrainAnalysis().maps!.layers).toBe(ANALYSIS_LAYERS);
  });

  it('is a registered final-render input: the render waits for a scheduled job', async () => {
    setTerrainAnalysisDelay(30);
    setTerrainAnalysisFeatures(resolveFeatures(true));
    syncTerrainAnalysis();
    expect(getTerrainAnalysis().maps).toBeNull();
    await whenRegisteredRenderInputsSettled();
    expect(calls).toHaveLength(1);
    expect(getTerrainAnalysis().maps!.layers).toBe(ANALYSIS_LAYERS + HORIZON_LAYERS);
  });

  it('cancels a stale job when the inputs change before it ran', async () => {
    setTerrainAnalysisDelay(50);
    setAnalysisView('flow');
    useSceneStore.getState().update((draft) => {
      draft.settings.vertical_scale = 3;
    });
    await whenTerrainAnalysisSettled();
    // The first job never started (its timer was cleared), the second ran.
    expect(calls).toHaveLength(1);
    expect(calls[0]!.verticalScale).toBe(3);
  });
});
