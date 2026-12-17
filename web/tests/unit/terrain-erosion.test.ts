// @vitest-environment node
/**
 * Thermal erosion (Enhanced terrain edit, `kernel/src/terrain/erosion.rs`):
 * the wasm kernel against the native golden hash, the edit-log plumbing
 * (migration, cache keys, spacing, lanes) and the runtime's cancellable path.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { runsOnGenerationLane } from '@/kernel/editLanes';
import type * as GlueModule from '@/kernel/pkg/vistascape_kernel.js';
import { createDefaultDocument, migrateDocument, SCENE_FORMAT } from '@/scene/document';
import { useSceneStore } from '@/scene/store';
import {
  editLabel,
  editUsesSeed,
  exportCells,
  hashGrid,
  replayTerrain,
  spacingFor,
  terrainStateKey,
  TerrainReplayCache,
  type TerrainEdit,
  type TerrainGrid,
  type TerrainKernel,
  type ThermalErosionEdit,
} from '@/scene/terrain';
import {
  cancelTerrainGeneration,
  generateTerrain,
  getTerrainRuntime,
  redoTerrainEdit,
  resetTerrainRuntime,
  setTerrainKernel,
  thermalErodeTerrain,
  undoTerrainEdit,
  whenTerrainSettled,
} from '@/scene/terrainRuntime';

import { loadKernel } from './helpers/kernel';

type Glue = typeof GlueModule;

async function glue(): Promise<Glue> {
  await loadKernel();
  return import('@/kernel/pkg/vistascape_kernel.js');
}

/** A padded grid; the spare last row/column repeats the edge (like the Rust helper). */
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

/** The golden input of `erosion.rs`'s parity test. */
function goldenInput(): TerrainGrid {
  return paddedGrid(128, 128, (r, c) => {
    const ridge = 1800 - 40 * Math.abs(r - 64) - 15 * Math.abs(c - 40);
    return Math.max(ridge, 0) + ((r * 7 + c * 13) % 41) * 3;
  });
}

const GOLDEN_EDIT: ThermalErosionEdit = {
  kind: 'thermalErosion',
  iterations: 40,
  talusDeg: 33,
  rate: 0.6,
  spacing: 30,
};
const GOLDEN_HASH = '701c5dd003190b94';

/** `erosion.rs` `fnv1a`: FNV-1a 64 over the exported cells, int16 little-endian. */
function fnv1a(grid: TerrainGrid): string {
  const cells = exportCells(grid);
  const bytes = new Uint8Array(cells.buffer, cells.byteOffset, cells.byteLength);
  let hash = 0xcbf29ce484222325n;
  for (const byte of bytes) {
    hash ^= BigInt(byte);
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, '0');
}

function erodeWith(
  kernel: Glue,
  grid: TerrainGrid,
  edit: ThermalErosionEdit,
  token = 0,
  onProgress?: (fraction: number) => void,
): TerrainGrid {
  const result = kernel.thermal_erode(
    grid.data,
    grid.width,
    grid.height,
    edit.iterations,
    edit.talusDeg,
    edit.rate,
    edit.spacing,
    token,
    onProgress,
  );
  const out = { width: result.width, height: result.height, data: result.take_data() };
  result.free();
  return out;
}

describe('thermal erosion — the wasm kernel', () => {
  it('matches the native golden hash of a 129² erosion', async () => {
    const kernel = await glue();
    const out = erodeWith(kernel, goldenInput(), GOLDEN_EDIT);
    expect([out.width, out.height]).toEqual([128, 128]);
    // The same digest `erosion.rs` asserts natively (`GOLDEN`).
    expect(fnv1a(out)).toBe(GOLDEN_HASH);
  });

  it('keeps the border ring and a flat grid, and reports progress up to 1', async () => {
    const kernel = await glue();
    const input = goldenInput();
    const fractions: number[] = [];
    const out = erodeWith(kernel, input, GOLDEN_EDIT, 0, (fraction) => fractions.push(fraction));
    for (let i = 0; i <= 128; i += 1) {
      for (const [row, col] of [
        [0, i],
        [128, i],
        [i, 0],
        [i, 128],
      ] as const) {
        expect(out.data[row * 130 + col]).toBe(input.data[row * 130 + col]);
      }
    }
    expect(fractions.length).toBeGreaterThan(40);
    expect(fractions.at(-1)).toBe(1);
    const flat = paddedGrid(16, 16, () => 50);
    expect(erodeWith(kernel, flat, GOLDEN_EDIT).data).toEqual(flat.data);
  });

  it('stops with "cancelled" once its token is cancelled', async () => {
    const kernel = await glue();
    kernel.cancel(78);
    expect(() => erodeWith(kernel, goldenInput(), GOLDEN_EDIT, 78)).toThrow('cancelled');
    expect(erodeWith(kernel, goldenInput(), { ...GOLDEN_EDIT, iterations: 1 }, 78).width).toBe(128);
  });

  it('refuses invalid parameters', async () => {
    const kernel = await glue();
    expect(() => erodeWith(kernel, goldenInput(), { ...GOLDEN_EDIT, iterations: 0 })).toThrow();
    expect(() => erodeWith(kernel, goldenInput(), { ...GOLDEN_EDIT, talusDeg: 0 })).toThrow();
  });
});

describe('thermal erosion — the edit log', () => {
  it('is a known kind of a vistascape/2 document', () => {
    const document = createDefaultDocument();
    const raw = JSON.parse(JSON.stringify({ ...document, format: SCENE_FORMAT })) as {
      terrain: { edits: unknown[] };
    };
    raw.terrain.edits = [GOLDEN_EDIT];
    expect(migrateDocument(raw).terrain.edits).toEqual([GOLDEN_EDIT]);
  });

  it('runs on the generation lane, keeps the spacing and labels itself', () => {
    expect(runsOnGenerationLane(GOLDEN_EDIT)).toBe(true);
    expect(spacingFor(30, [GOLDEN_EDIT])).toBe(30);
    expect(editUsesSeed(GOLDEN_EDIT)).toBe(false);
    expect(editLabel(GOLDEN_EDIT)).toBe('Thermal erosion (40 passes, 33° talus)');
  });

  it('keys the cache on every parameter, and ignores the seed', () => {
    const source = createDefaultDocument().terrain.source;
    const base = terrainStateKey(source, [GOLDEN_EDIT], 1);
    const keys = new Set([base]);
    const changes: Partial<ThermalErosionEdit>[] = [
      { iterations: 41 },
      { talusDeg: 30 },
      { rate: 0.5 },
      { spacing: 15 },
    ];
    for (const change of changes)
      keys.add(terrainStateKey(source, [{ ...GOLDEN_EDIT, ...change }], 1));
    expect(keys.size).toBe(changes.length + 1);
    expect(terrainStateKey(source, [GOLDEN_EDIT], 2)).toBe(base);
  });

  it('replays to the same grid hash after undo and redo', async () => {
    const kernel = await glue();
    const base = goldenInput();
    const calls: { edit: TerrainEdit; token: number | undefined }[] = [];
    const terrainKernel: TerrainKernel = {
      async generate() {
        throw new Error('not used');
      },
      async applyEdit(grid, _seed, edit, options) {
        calls.push({ edit, token: options?.token });
        if (edit.kind !== 'thermalErosion') throw new Error(`unexpected ${edit.kind}`);
        return erodeWith(kernel, grid, edit, options?.token ?? 0);
      },
    };
    const source = { ...createDefaultDocument().terrain.source };
    const context = (cache: TerrainReplayCache) => ({
      kernel: terrainKernel,
      cache,
      loadBase: async () => base,
      seed: 4242,
    });
    const cache = new TerrainReplayCache();
    const eroded = await replayTerrain(source, [GOLDEN_EDIT], context(cache), { token: 9 });
    expect(calls).toEqual([{ edit: GOLDEN_EDIT, token: 9 }]);
    const erodedHash = await hashGrid(eroded.grid);
    const undone = await replayTerrain(source, [], context(cache));
    expect(await hashGrid(undone.grid)).toBe(await hashGrid(base));
    const redone = await replayTerrain(source, [GOLDEN_EDIT], context(cache));
    expect(redone.applied).toBe(0);
    expect(await hashGrid(redone.grid)).toBe(erodedHash);
    expect(erodedHash).not.toBe(await hashGrid(base));
    const cold = await replayTerrain(source, [GOLDEN_EDIT], context(new TerrainReplayCache()));
    expect(await hashGrid(cold.grid)).toBe(erodedHash);
    expect(fnv1a(cold.grid)).toBe(GOLDEN_HASH);
  });
});

describe('thermal erosion — the terrain runtime', () => {
  afterEach(() => {
    setTerrainKernel(null);
    useSceneStore.getState().replaceDocument(createDefaultDocument());
    resetTerrainRuntime();
  });

  /** Erosion hangs until cancelled (once) or resolves at once; generate is a flat grid. */
  function erosionKernel() {
    const tokens: (number | undefined)[] = [];
    const cancelled: number[] = [];
    let hang = false;
    let reject: ((error: unknown) => void) | null = null;
    const kernel: TerrainKernel & { hangNext(): void } = {
      hangNext() {
        hang = true;
      },
      async generate(): Promise<TerrainGrid> {
        return paddedGrid(8, 8, () => 100);
      },
      async applyEdit(grid, _seed, edit, options): Promise<TerrainGrid> {
        tokens.push(options?.token);
        if (edit.kind === 'thermalErosion' && hang) {
          hang = false;
          return new Promise((_resolve, rejectWith) => {
            reject = rejectWith;
          });
        }
        return paddedGrid(grid.width, grid.height, (r) => 100 + r);
      },
      async cancelGeneration(token: number): Promise<void> {
        cancelled.push(token);
        reject?.(new Error('cancelled'));
      },
    };
    return { kernel, tokens, cancelled };
  }

  const OPTIONS = { iterations: 5, talusDeg: 30, rate: 0.5 };

  it('captures the spacing, runs under a token and undoes like any edit', async () => {
    const { kernel, tokens } = erosionKernel();
    setTerrainKernel(kernel);
    generateTerrain();
    await whenTerrainSettled();
    const spacing = getTerrainRuntime().spacing;
    const flatHash = getTerrainRuntime().hash;

    thermalErodeTerrain(OPTIONS);
    await whenTerrainSettled();
    expect(useSceneStore.getState().document.terrain.edits).toEqual([
      { kind: 'thermalErosion', ...OPTIONS, spacing },
    ]);
    expect(tokens).toHaveLength(1);
    expect(tokens[0]).toBeGreaterThan(0);
    const erodedHash = getTerrainRuntime().hash;
    expect(erodedHash).not.toBe(flatHash);
    expect(getTerrainRuntime().spacing).toBe(spacing);

    undoTerrainEdit();
    await whenTerrainSettled();
    expect(getTerrainRuntime().hash).toBe(flatHash);
    redoTerrainEdit();
    await whenTerrainSettled();
    expect(getTerrainRuntime().hash).toBe(erodedHash);
  });

  it('a cancel takes the edit back out and leaves the landscape unchanged', async () => {
    const { kernel, cancelled } = erosionKernel();
    setTerrainKernel(kernel);
    generateTerrain();
    await whenTerrainSettled();
    const revision = useSceneStore.getState().revision;
    const hash = getTerrainRuntime().hash;

    kernel.hangNext();
    thermalErodeTerrain(OPTIONS);
    await vi.waitFor(() => expect(getTerrainRuntime().cancellable).toBe(true));
    cancelTerrainGeneration();
    await whenTerrainSettled();

    const after = useSceneStore.getState();
    expect(cancelled).toHaveLength(1);
    expect(after.document.terrain.edits).toEqual([]);
    expect(after.revision).toBe(revision);
    expect(after.future).toHaveLength(0);
    expect(getTerrainRuntime().status).toBe('idle');
    expect(getTerrainRuntime().hash).toBe(hash);
  });
});
