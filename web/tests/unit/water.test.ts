/**
 * Water state that is not a kernel algorithm (M4–M7 review W1, W7, W8, W11):
 * the live wave phase and the sea level's place in the terrain derivation.
 * The kernel is a stand-in here; `water-tools.test.ts` runs the real one.
 */
import { afterEach, describe, expect, it } from 'vitest';

import { MemoryBlobStore, setSceneBlobStore } from '@/io/blobStore';
import { createDefaultDocument } from '@/scene/document';
import { useSceneStore } from '@/scene/store';
import type { SeaLevelResult, TerrainEdit, TerrainGrid, TerrainKernel } from '@/scene/terrain';
import {
  getTerrainRuntime,
  resetTerrainRuntime,
  setTerrainKernel,
  whenTerrainSettled,
} from '@/scene/terrainRuntime';
import {
  advanceWavePhase,
  resetWaveField,
  setWaveFieldKernel,
  syncWaveField,
  wavePhasePercent,
} from '@/scene/waterField';

function store() {
  return useSceneStore.getState();
}

afterEach(() => {
  setTerrainKernel(null);
  setWaveFieldKernel(null);
  setSceneBlobStore(null);
  store().replaceDocument(createDefaultDocument());
  resetTerrainRuntime();
  resetWaveField();
});

describe('wave phase (water.md rule 5, review W1)', () => {
  // The live phase is a float32 global, so the
  // percent read-out is `phi32·100/(2π)` — 25.0000007 for a quarter cycle,
  // not 25 exactly. Five decimals is the read-out's precision.
  function setWaves(speed: number, phase: number): void {
    store().update((document) => {
      document.settings.wave_speed = speed;
      document.settings.wave_phase = phase;
    });
  }

  it('keeps a render advance across the next sync', () => {
    setWaveFieldKernel({ waveHeights: async () => new Float32Array(0) });
    setWaves(4, 0);
    syncWaveField();
    advanceWavePhase();
    expect(wavePhasePercent()).toBeCloseTo(25, 5);
    // An unrelated edit and an explicit sync must not reset the live phase.
    store().update((document) => {
      document.settings.wave_length = 20;
    });
    syncWaveField();
    expect(wavePhasePercent()).toBeCloseTo(25, 5);
    advanceWavePhase();
    expect(wavePhasePercent()).toBeCloseTo(50, 5);
    // The document keeps the typed value (the advance is not an undoable edit).
    expect(store().document.settings.wave_phase).toBe(0);
  });

  it('resets the live phase on a typed or undone wave_phase', () => {
    setWaveFieldKernel({ waveHeights: async () => new Float32Array(0) });
    setWaves(4, 10);
    syncWaveField();
    advanceWavePhase();
    expect(wavePhasePercent()).toBeCloseTo(35, 5);
    store().update((document) => {
      document.settings.wave_phase = 60;
    });
    expect(wavePhasePercent()).toBeCloseTo(60, 5);
    advanceWavePhase();
    expect(wavePhasePercent()).toBeCloseTo(85, 5);
    store().undo();
    expect(store().document.settings.wave_phase).toBe(10);
    expect(wavePhasePercent()).toBeCloseTo(10, 5);
  });

  it('resets the live phase when a file is loaded, even with the same wave_phase', () => {
    setWaveFieldKernel({ waveHeights: async () => new Float32Array(0) });
    setWaves(4, 0);
    syncWaveField();
    advanceWavePhase();
    expect(wavePhasePercent()).toBeCloseTo(25, 5);
    const document = createDefaultDocument();
    document.settings.wave_speed = 4;
    document.settings.wave_phase = 0;
    store().replaceDocument(document);
    expect(wavePhasePercent()).toBeCloseTo(0, 5);
  });
});

/** A stand-in kernel: the sea level subtracts and records its calls. */
function seaKernel(): TerrainKernel & {
  generates: number;
  seaCalls: Array<{ sea: number; seed: number }>;
  edits: TerrainEdit[];
} {
  const kernel = {
    generates: 0,
    seaCalls: [] as Array<{ sea: number; seed: number }>,
    edits: [] as TerrainEdit[],
    async generate(): Promise<TerrainGrid> {
      kernel.generates += 1;
      const data = new Int16Array(10 * 10).fill(100);
      return { width: 8, height: 8, data };
    },
    async applyEdit(grid: TerrainGrid, _seed: number, edit: TerrainEdit): Promise<TerrainGrid> {
      kernel.edits.push(edit);
      return { ...grid, data: grid.data.slice() };
    },
    async seaLevel(grid: TerrainGrid, sea: number, seed: number): Promise<SeaLevelResult> {
      kernel.seaCalls.push({ sea, seed });
      const heights = grid.data.map((value) => Math.max(value, sea) - sea);
      const slots = new Uint8Array(grid.data.length).map((_, index) =>
        (grid.data[index] ?? 0) <= sea ? 0x33 : 0,
      );
      return { heights: Int16Array.from(heights), slots };
    },
  };
  return kernel;
}

/** An imported 8×8 landscape: a 200 m plain with a 50 m hollow at (3, 3). */
async function openImported(kernel: TerrainKernel): Promise<void> {
  const cells = new Int16Array(10 * 10).fill(200);
  cells[3 * 10 + 3] = 50;
  const blobs = new MemoryBlobStore();
  const blobId = await blobs.put(new Uint8Array(cells.buffer));
  setSceneBlobStore(blobs);
  setTerrainKernel(kernel);
  const document = createDefaultDocument();
  document.terrain = {
    source: {
      kind: 'imported',
      blobId,
      width: 10,
      height: 10,
      minElevation: 50,
      maxElevation: 200,
    },
    edits: [],
  };
  store().replaceDocument(document);
  await whenTerrainSettled();
}

describe('sea level in the derived grid (review W7, W8, W11)', () => {
  it('does not start a generation on a fresh document', async () => {
    const kernel = seaKernel();
    setTerrainKernel(kernel);
    store().update((document) => {
      document.settings.sea_level = 500;
    });
    await whenTerrainSettled();
    expect(kernel.generates).toBe(0);
    expect(kernel.seaCalls).toEqual([]);
    expect(getTerrainRuntime().grid).toBeNull();
  });

  it('derives the sunk grid and the water slots, and re-derives from the cache', async () => {
    const kernel = seaKernel();
    await openImported(kernel);
    expect(getTerrainRuntime().waterSlots).toBeNull();
    store().update((document) => {
      document.settings.sea_level = 100;
    });
    await whenTerrainSettled();
    const runtime = getTerrainRuntime();
    expect(kernel.seaCalls.map((call) => call.sea)).toEqual([100]);
    expect(runtime.grid?.data[0]).toBe(100);
    expect(runtime.grid?.data[3 * 10 + 3]).toBe(0);
    expect(runtime.waterSlots?.[3 * 10 + 3]).toBe(0x33);
    // Back to 0: the raw grid again, no sea pass, no replay, no generation.
    store().undo();
    await whenTerrainSettled();
    expect(getTerrainRuntime().grid?.data[0]).toBe(200);
    expect(getTerrainRuntime().waterSlots).toBeNull();
    expect(kernel.seaCalls).toHaveLength(1);
    expect(kernel.edits).toEqual([]);
    expect(kernel.generates).toBe(0);
  });

  it('re-derives the shore jitter when the seed changes under a sea level', async () => {
    const kernel = seaKernel();
    await openImported(kernel);
    store().update((document) => {
      document.settings.sea_level = 100;
    });
    await whenTerrainSettled();
    store().update((document) => {
      document.settings.random_seed = 4242;
    });
    await whenTerrainSettled();
    expect(kernel.seaCalls.map((call) => call.seed)).toEqual([
      createDefaultDocument().settings.random_seed >>> 0,
      4242,
    ]);
  });

  it('keeps the grid when the seed changes with no sea level', async () => {
    const kernel = seaKernel();
    await openImported(kernel);
    const grid = getTerrainRuntime().grid;
    store().update((document) => {
      document.settings.random_seed = 4242;
    });
    await whenTerrainSettled();
    expect(getTerrainRuntime().grid).toBe(grid);
    expect(kernel.seaCalls).toEqual([]);
  });
});
