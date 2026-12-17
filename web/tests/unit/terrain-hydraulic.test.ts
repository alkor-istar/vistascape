// @vitest-environment node
/**
 * Hydraulic (droplet) erosion (Enhanced terrain edit,
 * `kernel/src/terrain/erosion.rs`): the wasm kernel against the native golden
 * hashes, the edit-log plumbing (migration, cache keys, seed, lanes), the
 * deposition map's cache and API (`scene/deposition.ts`) and the runtime's
 * cancellable path.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { runsOnGenerationLane } from '@/kernel/editLanes';
import type * as GlueModule from '@/kernel/pkg/vistascape_kernel.js';
import {
  DEPOSITION_UNITS_PER_METRE,
  DepositionCache,
  depositionMetres,
  depositionSourceIndex,
  type DepositionMap,
} from '@/scene/deposition';
import { createDefaultDocument, migrateDocument, SCENE_FORMAT } from '@/scene/document';
import { useSceneStore } from '@/scene/store';
import {
  editLabel,
  editUsesSeed,
  exportCells,
  hashGrid,
  replayTerrain,
  spacingFor,
  terrainStateHash,
  terrainStateKey,
  TerrainReplayCache,
  type HydraulicErosionEdit,
  type TerrainEdit,
  type TerrainGrid,
  type TerrainKernel,
} from '@/scene/terrain';
import {
  cancelTerrainGeneration,
  generateTerrain,
  getTerrainDeposition,
  getTerrainRuntime,
  hydraulicErodeTerrain,
  redoTerrainEdit,
  resetTerrainRuntime,
  setTerrainKernel,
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

/** The golden input of `erosion.rs`'s hydraulic parity test. */
function goldenInput(): TerrainGrid {
  return paddedGrid(128, 128, (r, c) => {
    const ridge = 1800 - 40 * Math.abs(r - 64) - 15 * Math.abs(c - 40);
    return Math.max(ridge, 0) + ((r * 7 + c * 13) % 41) * 3;
  });
}

const GOLDEN_EDIT: HydraulicErosionEdit = {
  kind: 'hydraulicErosion',
  droplets: 1,
  inertia: 0.3,
  capacity: 4,
  strength: 0.3,
  deposition: 0.3,
  evaporation: 0.02,
  radius: 3,
  spacing: 30,
};
const GOLDEN_SEED = 4242;
const GOLDEN_GRID = '69f428ce9eb041eb';
const GOLDEN_DEPOSITION = 'bfaf4e9cafb54af7';

/** FNV-1a 64 over bytes. */
function fnv1aBytes(bytes: Uint8Array): string {
  let hash = 0xcbf29ce484222325n;
  for (const byte of bytes) {
    hash ^= BigInt(byte);
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, '0');
}

/** `erosion.rs` `grid_hash`: FNV-1a 64 over the exported cells, int16 little-endian. */
function fnv1a(grid: TerrainGrid): string {
  const cells = exportCells(grid);
  return fnv1aBytes(new Uint8Array(cells.buffer, cells.byteOffset, cells.byteLength));
}

function erodeWith(
  kernel: Glue,
  grid: TerrainGrid,
  edit: HydraulicErosionEdit,
  seed = GOLDEN_SEED,
  token = 0,
  onProgress?: (fraction: number) => void,
): { grid: TerrainGrid; deposition: Uint8Array } {
  const result = kernel.hydraulic_erode(
    grid.data,
    grid.width,
    grid.height,
    edit.droplets,
    edit.inertia,
    edit.capacity,
    edit.strength,
    edit.deposition,
    edit.evaporation,
    edit.radius,
    edit.spacing,
    seed,
    token,
    onProgress,
  );
  const deposition = result.take_deposition();
  const out = { width: result.width, height: result.height, data: result.take_data() };
  result.free();
  return { grid: out, deposition };
}

describe('hydraulic erosion — the wasm kernel', () => {
  it('matches the native golden hashes of a 129² erosion and its deposition map', async () => {
    const kernel = await glue();
    const { grid, deposition } = erodeWith(kernel, goldenInput(), GOLDEN_EDIT);
    expect([grid.width, grid.height]).toEqual([128, 128]);
    // The same digests `erosion.rs` asserts natively (`GOLDEN_GRID`, `GOLDEN_DEPOSITION`).
    expect(fnv1a(grid)).toBe(GOLDEN_GRID);
    expect(deposition).toHaveLength(130 * 130);
    expect(fnv1aBytes(deposition)).toBe(GOLDEN_DEPOSITION);
  });

  it('keeps the border ring and a flat grid, and reports progress up to 1', async () => {
    const kernel = await glue();
    const input = goldenInput();
    const fractions: number[] = [];
    const { grid, deposition } = erodeWith(kernel, input, GOLDEN_EDIT, 1, 0, (fraction) =>
      fractions.push(fraction),
    );
    for (let i = 0; i <= 128; i += 1) {
      for (const [row, col] of [
        [0, i],
        [128, i],
        [i, 0],
        [i, 128],
      ] as const) {
        expect(grid.data[row * 130 + col]).toBe(input.data[row * 130 + col]);
        expect(deposition[row * 130 + col]).toBe(0);
      }
    }
    expect(fractions.length).toBeGreaterThan(5);
    expect(fractions.at(-1)).toBe(1);
    const flat = paddedGrid(16, 16, () => 50);
    const still = erodeWith(kernel, flat, GOLDEN_EDIT);
    expect(still.grid.data).toEqual(flat.data);
    expect(still.deposition.every((value) => value === 0)).toBe(true);
  });

  it('depends on the seed', async () => {
    const kernel = await glue();
    const a = erodeWith(kernel, goldenInput(), GOLDEN_EDIT, 1);
    const b = erodeWith(kernel, goldenInput(), GOLDEN_EDIT, 2);
    expect(fnv1a(a.grid)).not.toBe(fnv1a(b.grid));
  });

  it('stops with "cancelled" once its token is cancelled', async () => {
    const kernel = await glue();
    kernel.cancel(79);
    expect(() => erodeWith(kernel, goldenInput(), GOLDEN_EDIT, 1, 79)).toThrow('cancelled');
    // The token is released afterwards.
    expect(
      erodeWith(kernel, goldenInput(), { ...GOLDEN_EDIT, droplets: 0.1 }, 1, 79).grid.width,
    ).toBe(128);
  });

  it('refuses invalid parameters', async () => {
    const kernel = await glue();
    const bad: Partial<HydraulicErosionEdit>[] = [
      { droplets: 0 },
      { droplets: 5 },
      { inertia: 1 },
      { capacity: 0 },
      { strength: 0 },
      { deposition: 2 },
      { evaporation: 1 },
      { radius: 0.5 },
      { radius: 9 },
      { spacing: 0 },
    ];
    for (const change of bad) {
      expect(() => erodeWith(kernel, goldenInput(), { ...GOLDEN_EDIT, ...change })).toThrow();
    }
  });
});

describe('hydraulic erosion — the edit log', () => {
  it('is a known kind of a vistascape/2 document', () => {
    const document = createDefaultDocument();
    const raw = JSON.parse(JSON.stringify({ ...document, format: SCENE_FORMAT })) as {
      terrain: { edits: unknown[] };
    };
    raw.terrain.edits = [GOLDEN_EDIT];
    expect(migrateDocument(raw).terrain.edits).toEqual([GOLDEN_EDIT]);
  });

  it('runs on the generation lane, reads the seed, keeps the spacing and labels itself', () => {
    expect(runsOnGenerationLane(GOLDEN_EDIT)).toBe(true);
    expect(editUsesSeed(GOLDEN_EDIT)).toBe(true);
    expect(spacingFor(30, [GOLDEN_EDIT])).toBe(30);
    expect(editLabel(GOLDEN_EDIT)).toBe('Hydraulic erosion (1 droplets per cell)');
  });

  it('keys the cache on every parameter and on the seed', () => {
    const source = createDefaultDocument().terrain.source;
    const base = terrainStateKey(source, [GOLDEN_EDIT], 1);
    const keys = new Set([base]);
    const changes: Partial<HydraulicErosionEdit>[] = [
      { droplets: 0.5 },
      { inertia: 0.2 },
      { capacity: 3 },
      { strength: 0.2 },
      { deposition: 0.2 },
      { evaporation: 0.03 },
      { radius: 2 },
      { spacing: 15 },
    ];
    for (const change of changes)
      keys.add(terrainStateKey(source, [{ ...GOLDEN_EDIT, ...change }], 1));
    expect(keys.size).toBe(changes.length + 1);
    expect(terrainStateKey(source, [GOLDEN_EDIT], 2)).not.toBe(base);
  });

  /** A kernel that erodes with the wasm glue and fakes the short edits. */
  function wasmKernel(kernel: Glue, calls: { edit: TerrainEdit; token: number | undefined }[]) {
    const terrainKernel: TerrainKernel = {
      async generate() {
        throw new Error('not used');
      },
      async applyEdit(grid, seed, edit, options) {
        calls.push({ edit, token: options?.token });
        if (edit.kind === 'hydraulicErosion') {
          const out = erodeWith(kernel, grid, edit, seed, options?.token ?? 0);
          options?.onDeposition?.(out.deposition);
          return out.grid;
        }
        if (edit.kind === 'brush') {
          const data = grid.data.slice();
          const index = edit.row * (grid.width + 2) + edit.col;
          data[index] = (data[index] ?? 0) + 5;
          return { ...grid, data };
        }
        if (edit.kind === 'enlargeAll') {
          return paddedGrid(grid.width * 2, grid.height * 2, () => 0);
        }
        throw new Error(`unexpected ${edit.kind}`);
      },
    };
    return terrainKernel;
  }

  it('replays to the same grid hash after undo and redo, with its deposition map', async () => {
    const kernel = await glue();
    const base = goldenInput();
    const calls: { edit: TerrainEdit; token: number | undefined }[] = [];
    const source = { ...createDefaultDocument().terrain.source };
    const context = (cache: TerrainReplayCache) => ({
      kernel: wasmKernel(kernel, calls),
      cache,
      loadBase: async () => base,
      seed: GOLDEN_SEED,
    });
    const cache = new TerrainReplayCache();
    const eroded = await replayTerrain(source, [GOLDEN_EDIT], context(cache), { token: 9 });
    expect(calls).toEqual([{ edit: GOLDEN_EDIT, token: 9 }]);
    expect(fnv1a(eroded.grid)).toBe(GOLDEN_GRID);
    // The side output is cached under the state key right after the edit.
    const key = await terrainStateHash(source, [GOLDEN_EDIT], GOLDEN_SEED);
    expect(eroded.deposition?.key).toBe(key);
    expect(fnv1aBytes(eroded.deposition!.data)).toBe(GOLDEN_DEPOSITION);
    expect(cache.deposition.peek(key)).toBe(eroded.deposition);
    const erodedHash = await hashGrid(eroded.grid);

    const undone = await replayTerrain(source, [], context(cache));
    expect(await hashGrid(undone.grid)).toBe(await hashGrid(base));
    expect(undone.deposition).toBeNull();
    const redone = await replayTerrain(source, [GOLDEN_EDIT], context(cache));
    expect(redone.applied).toBe(0);
    expect(await hashGrid(redone.grid)).toBe(erodedHash);
    expect(redone.deposition).toBe(eroded.deposition);
    expect(calls).toHaveLength(1);
  });

  it('keeps the map through later same-size edits and drops it after a resize', async () => {
    const kernel = await glue();
    const calls: { edit: TerrainEdit; token: number | undefined }[] = [];
    const source = { ...createDefaultDocument().terrain.source };
    const cache = new TerrainReplayCache();
    const context = {
      kernel: wasmKernel(kernel, calls),
      cache,
      loadBase: async () => goldenInput(),
      seed: GOLDEN_SEED,
    };
    const brush: TerrainEdit = { kind: 'brush', brush: 'raise', col: 10, row: 10 };
    const brushed = await replayTerrain(source, [GOLDEN_EDIT, brush], context);
    expect(brushed.deposition?.key).toBe(
      await terrainStateHash(source, [GOLDEN_EDIT], GOLDEN_SEED),
    );
    const enlarged = await replayTerrain(
      source,
      [GOLDEN_EDIT, brush, { kind: 'enlargeAll', interpolate: true }],
      context,
    );
    expect(enlarged.grid.width).toBe(256);
    expect(enlarged.deposition).toBeNull();
    // A second hydraulic edit's map wins; a different seed is another state.
    const twice = await replayTerrain(source, [GOLDEN_EDIT, brush, GOLDEN_EDIT], context);
    expect(twice.deposition?.key).toBe(
      await terrainStateHash(source, [GOLDEN_EDIT, brush, GOLDEN_EDIT], GOLDEN_SEED),
    );
    expect(twice.deposition?.key).not.toBe(brushed.deposition?.key);
  });
});

describe('the deposition map API', () => {
  const map = (key: string, fill = 1): DepositionMap => ({
    key,
    width: 2,
    height: 2,
    data: new Uint8Array(16).fill(fill),
  });

  it('finds the edit whose map describes the grid', () => {
    const hydraulic = GOLDEN_EDIT;
    const brush: TerrainEdit = { kind: 'brush', brush: 'lower', col: 1, row: 1 };
    const thermal: TerrainEdit = {
      kind: 'thermalErosion',
      iterations: 1,
      talusDeg: 30,
      rate: 0.5,
      spacing: 30,
    };
    expect(depositionSourceIndex([])).toBe(-1);
    expect(depositionSourceIndex([brush])).toBe(-1);
    expect(depositionSourceIndex([hydraulic])).toBe(0);
    expect(depositionSourceIndex([hydraulic, brush, thermal])).toBe(0);
    expect(depositionSourceIndex([hydraulic, brush, hydraulic, brush])).toBe(2);
    for (const resize of [
      { kind: 'enlargeAll', interpolate: false },
      { kind: 'enlargeSection', x: 0, y: 0, interpolate: true },
      { kind: 'shrink', autoSize: false },
      {
        kind: 'refine',
        factor: 2,
        smoothness: 1,
        peakSharpness: 0.5,
        detail: 0,
        decay: 0.5,
        steep: 0.5,
        ridged: 0.5,
        spacing: 30,
      },
    ] as TerrainEdit[]) {
      expect(depositionSourceIndex([hydraulic, resize])).toBe(-1);
      expect(depositionSourceIndex([resize, hydraulic])).toBe(1);
    }
  });

  it('reads metres at a buffer sample', () => {
    const m = map('a', 0);
    m.data[1 * 4 + 2] = 48;
    expect(DEPOSITION_UNITS_PER_METRE).toBe(32);
    expect(depositionMetres(m, 1, 2)).toBe(1.5);
    expect(depositionMetres(m, 0, 0)).toBe(0);
  });

  it('caches maps by key with a bounded memory', async () => {
    const cache = new DepositionCache({ memoryLimit: 2 });
    await cache.set(map('a'));
    await cache.set(map('b'));
    expect((await cache.get('a'))?.key).toBe('a');
    // `a` was just used, so `b` is the oldest when `c` arrives.
    await cache.set(map('c'));
    expect(cache.peek('b')).toBeNull();
    expect(cache.peek('a')?.key).toBe('a');
    expect(await cache.get('c')).toEqual(map('c'));
    expect(await cache.get('missing')).toBeNull();
    cache.clear();
    expect(cache.peek('a')).toBeNull();
  });

  it('is cleared with the replay cache', async () => {
    const replay = new TerrainReplayCache();
    await replay.deposition.set(map('k'));
    replay.clear();
    expect(replay.deposition.peek('k')).toBeNull();
  });
});

describe('hydraulic erosion — the terrain runtime', () => {
  afterEach(() => {
    setTerrainKernel(null);
    useSceneStore.getState().replaceDocument(createDefaultDocument());
    resetTerrainRuntime();
  });

  /** Erosion hangs until cancelled (once) or resolves at once; generate is a flat grid. */
  function erosionKernel() {
    const calls: { token: number | undefined; seed: number }[] = [];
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
      async applyEdit(grid, seed, edit, options): Promise<TerrainGrid> {
        calls.push({ token: options?.token, seed });
        if (edit.kind === 'hydraulicErosion' && hang) {
          hang = false;
          return new Promise((_resolve, rejectWith) => {
            reject = rejectWith;
          });
        }
        if (edit.kind === 'hydraulicErosion') {
          options?.onDeposition?.(new Uint8Array(100).fill(seed & 0xff));
        }
        return paddedGrid(grid.width, grid.height, (r) => 100 + r + (seed % 7));
      },
      async cancelGeneration(token: number): Promise<void> {
        cancelled.push(token);
        reject?.(new Error('cancelled'));
      },
    };
    return { kernel, calls, cancelled };
  }

  const OPTIONS = {
    droplets: 0.5,
    inertia: 0.1,
    capacity: 4,
    strength: 0.3,
    deposition: 0.3,
    evaporation: 0.02,
    radius: 3,
  };

  it('captures the spacing, runs under a token, exposes its map and undoes like any edit', async () => {
    const { kernel, calls } = erosionKernel();
    setTerrainKernel(kernel);
    generateTerrain();
    await whenTerrainSettled();
    const spacing = getTerrainRuntime().spacing;
    const flatHash = getTerrainRuntime().hash;
    expect(getTerrainDeposition()).toBeNull();

    hydraulicErodeTerrain(OPTIONS);
    await whenTerrainSettled();
    expect(useSceneStore.getState().document.terrain.edits).toEqual([
      { kind: 'hydraulicErosion', ...OPTIONS, spacing },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.token).toBeGreaterThan(0);
    const seed = useSceneStore.getState().document.settings.random_seed;
    expect(calls[0]!.seed).toBe(seed);
    const erodedHash = getTerrainRuntime().hash;
    expect(erodedHash).not.toBe(flatHash);
    const deposition = getTerrainDeposition();
    expect(deposition).not.toBeNull();
    expect(getTerrainRuntime().deposition).toBe(deposition);
    expect([deposition!.width, deposition!.height]).toEqual([8, 8]);

    undoTerrainEdit();
    await whenTerrainSettled();
    expect(getTerrainRuntime().hash).toBe(flatHash);
    expect(getTerrainDeposition()).toBeNull();
    redoTerrainEdit();
    await whenTerrainSettled();
    expect(getTerrainRuntime().hash).toBe(erodedHash);
    expect(getTerrainDeposition()).toBe(deposition);
    expect(calls).toHaveLength(1);
  });

  it('a cancel takes the edit back out and leaves the landscape unchanged', async () => {
    const { kernel, cancelled } = erosionKernel();
    setTerrainKernel(kernel);
    generateTerrain();
    await whenTerrainSettled();
    const revision = useSceneStore.getState().revision;
    const hash = getTerrainRuntime().hash;

    kernel.hangNext();
    hydraulicErodeTerrain(OPTIONS);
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
    expect(getTerrainDeposition()).toBeNull();
  });
});
