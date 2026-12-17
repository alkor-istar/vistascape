// @vitest-environment node
/**
 * Refine (Enhanced terrain edit, `kernel/src/terrain/refine.rs`): the wasm
 * kernel against the native golden hash, the edit-log plumbing (migration,
 * cache keys, spacing, lanes) and the runtime's cancellable path.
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
  type RefineEdit,
  type TerrainEdit,
  type TerrainGrid,
  type TerrainKernel,
} from '@/scene/terrain';
import {
  cancelTerrainGeneration,
  getTerrainRuntime,
  refineTerrain,
  resetTerrainRuntime,
  setTerrainKernel,
  generateTerrain,
  undoTerrainEdit,
  redoTerrainEdit,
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

/** The golden input of `refine.rs`'s parity test. */
function goldenInput(): TerrainGrid {
  return paddedGrid(64, 64, (r, c) => {
    const ridge = 1200 - 25 * Math.abs(r - 32) - 9 * Math.abs(c - 20);
    return Math.max(ridge, 0) + ((r * 7 + c * 13) % 41) * 3;
  });
}

const GOLDEN_EDIT: RefineEdit = {
  kind: 'refine',
  factor: 4,
  smoothness: 0.9,
  peakSharpness: 0.6,
  detail: 40,
  decay: 0.5,
  steep: 0.7,
  ridged: 0.5,
  spacing: 30,
};

/** `refine.rs` `fnv1a`: FNV-1a 64 over the exported cells, int16 little-endian. */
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

function refineWith(
  kernel: Glue,
  grid: TerrainGrid,
  edit: RefineEdit,
  seed: number,
  token = 0,
  onProgress?: (fraction: number) => void,
): TerrainGrid {
  const result = kernel.refine_terrain(
    grid.data,
    grid.width,
    grid.height,
    edit.factor,
    edit.smoothness,
    edit.peakSharpness,
    edit.detail,
    edit.decay,
    edit.steep,
    edit.ridged,
    edit.spacing,
    seed,
    token,
    onProgress,
  );
  const out = { width: result.width, height: result.height, data: result.take_data() };
  result.free();
  return out;
}

describe('refine — the wasm kernel', () => {
  it('matches the native golden hash of a 65² → 257² refine', async () => {
    const kernel = await glue();
    const out = refineWith(kernel, goldenInput(), GOLDEN_EDIT, 4242);
    expect([out.width, out.height]).toEqual([256, 256]);
    // The same digest `refine.rs` asserts natively (`GOLDEN`).
    expect(fnv1a(out)).toBe('45c3c08daaacb225');
  });

  it('keeps every coarse height and reports progress up to 1', async () => {
    const kernel = await glue();
    const input = goldenInput();
    const fractions: number[] = [];
    const out = refineWith(kernel, input, { ...GOLDEN_EDIT, factor: 2 }, 1, 0, (fraction) =>
      fractions.push(fraction),
    );
    for (let row = 0; row <= 64; row += 1) {
      for (let col = 0; col <= 64; col += 1) {
        expect(out.data[2 * row * (out.width + 2) + 2 * col]).toBe(input.data[row * 66 + col]);
      }
    }
    expect(fractions.length).toBeGreaterThan(1);
    expect(fractions.at(-1)).toBe(1);
  });

  it('stops with "cancelled" once its token is cancelled', async () => {
    const kernel = await glue();
    kernel.cancel(77);
    expect(() => refineWith(kernel, goldenInput(), GOLDEN_EDIT, 1, 77)).toThrow('cancelled');
    // The token was released: the same token runs to completion afterwards.
    expect(refineWith(kernel, goldenInput(), { ...GOLDEN_EDIT, factor: 2 }, 1, 77).width).toBe(128);
  });

  it('refuses a result above the kernel size limit', async () => {
    const kernel = await glue();
    const big = paddedGrid(2048, 4, () => 0);
    expect(() => refineWith(kernel, big, GOLDEN_EDIT, 1)).toThrow(/sample limit/);
  });
});

describe('refine — the edit log', () => {
  it('is a known kind of a vistascape/2 document', () => {
    const document = createDefaultDocument();
    const raw = JSON.parse(JSON.stringify({ ...document, format: SCENE_FORMAT })) as {
      terrain: { edits: unknown[] };
    };
    raw.terrain.edits = [GOLDEN_EDIT];
    const migrated = migrateDocument(raw);
    expect(migrated.terrain.edits).toEqual([GOLDEN_EDIT]);
  });

  it('runs on the generation lane', () => {
    expect(runsOnGenerationLane(GOLDEN_EDIT)).toBe(true);
    expect(runsOnGenerationLane({ kind: 'smooth' })).toBe(false);
  });

  it('divides the spacing by its factor and labels itself', () => {
    expect(spacingFor(30, [GOLDEN_EDIT])).toBe(7.5);
    expect(spacingFor(30, [{ ...GOLDEN_EDIT, factor: 2 }])).toBe(15);
    expect(editLabel(GOLDEN_EDIT)).toBe('Refine ×4 (detail 40 m)');
  });

  it('keys the cache on every parameter, and on the seed only with detail', () => {
    const source = createDefaultDocument().terrain.source;
    const base = terrainStateKey(source, [GOLDEN_EDIT], 1);
    const keys = new Set([base]);
    const changes: Partial<RefineEdit>[] = [
      { factor: 2 },
      { smoothness: 0.5 },
      { peakSharpness: 0.1 },
      { detail: 10 },
      { decay: 0.2 },
      { steep: 0.1 },
      { ridged: 0.9 },
      { spacing: 15 },
    ];
    for (const change of changes)
      keys.add(terrainStateKey(source, [{ ...GOLDEN_EDIT, ...change }], 1));
    expect(keys.size).toBe(changes.length + 1);
    expect(terrainStateKey(source, [GOLDEN_EDIT], 2)).not.toBe(base);
    const flat = { ...GOLDEN_EDIT, detail: 0 };
    expect(editUsesSeed(flat)).toBe(false);
    expect(terrainStateKey(source, [flat], 2)).toBe(terrainStateKey(source, [flat], 1));
  });

  it('replays to the same grid hash after undo and redo', async () => {
    const kernel = await glue();
    const base = goldenInput();
    const calls: { edit: TerrainEdit; token: number | undefined }[] = [];
    const terrainKernel: TerrainKernel = {
      async generate() {
        throw new Error('not used');
      },
      async applyEdit(grid, seed, edit, options) {
        calls.push({ edit, token: options?.token });
        if (edit.kind !== 'refine') throw new Error(`unexpected ${edit.kind}`);
        return refineWith(kernel, grid, edit, seed, options?.token ?? 0);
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
    const refined = await replayTerrain(source, [GOLDEN_EDIT], context(cache), { token: 9 });
    // The replay passes its token to the long edit.
    expect(calls).toEqual([{ edit: GOLDEN_EDIT, token: 9 }]);
    const refinedHash = await hashGrid(refined.grid);
    // Undo (the empty log) restores the base, redo the refined grid, both
    // from the cache; a cold replay reproduces the same grid.
    const undone = await replayTerrain(source, [], context(cache));
    expect(await hashGrid(undone.grid)).toBe(await hashGrid(base));
    const redone = await replayTerrain(source, [GOLDEN_EDIT], context(cache));
    expect(redone.applied).toBe(0);
    expect(await hashGrid(redone.grid)).toBe(refinedHash);
    const cold = await replayTerrain(source, [GOLDEN_EDIT], context(new TerrainReplayCache()));
    expect(await hashGrid(cold.grid)).toBe(refinedHash);
    expect(fnv1a(cold.grid)).toBe('45c3c08daaacb225');
  });
});

describe('refine — the terrain runtime', () => {
  afterEach(() => {
    setTerrainKernel(null);
    useSceneStore.getState().replaceDocument(createDefaultDocument());
    resetTerrainRuntime();
  });

  /** Refine hangs until cancelled (once) or resolves at once; generate is a flat grid. */
  function refineKernel() {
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
        if (edit.kind === 'refine' && hang) {
          hang = false;
          return new Promise((_resolve, rejectWith) => {
            reject = rejectWith;
          });
        }
        const factor = edit.kind === 'refine' ? edit.factor : 1;
        return paddedGrid(grid.width * factor, grid.height * factor, () => 100);
      },
      async cancelGeneration(token: number): Promise<void> {
        cancelled.push(token);
        reject?.(new Error('cancelled'));
      },
    };
    return { kernel, tokens, cancelled };
  }

  const OPTIONS = {
    factor: 2 as const,
    smoothness: 1,
    peakSharpness: 0.5,
    detail: 5,
    decay: 0.5,
    steep: 0.8,
    ridged: 0.5,
  };

  it('captures the spacing, runs under a token and undoes like any edit', async () => {
    const { kernel, tokens } = refineKernel();
    setTerrainKernel(kernel);
    generateTerrain();
    await whenTerrainSettled();
    const spacing = getTerrainRuntime().spacing;

    refineTerrain(OPTIONS);
    await whenTerrainSettled();
    const edits = useSceneStore.getState().document.terrain.edits;
    expect(edits).toEqual([{ kind: 'refine', ...OPTIONS, spacing }]);
    expect(tokens).toHaveLength(1);
    expect(tokens[0]).toBeGreaterThan(0);
    expect(getTerrainRuntime().grid?.width).toBe(16);
    expect(getTerrainRuntime().spacing).toBe(spacing / 2);
    expect(getTerrainRuntime().cancellable).toBe(false);

    undoTerrainEdit();
    await whenTerrainSettled();
    expect(getTerrainRuntime().grid?.width).toBe(8);
    redoTerrainEdit();
    await whenTerrainSettled();
    expect(getTerrainRuntime().grid?.width).toBe(16);
  });

  it('a cancel takes the edit back out and leaves the landscape unchanged', async () => {
    const { kernel, cancelled } = refineKernel();
    setTerrainKernel(kernel);
    generateTerrain();
    await whenTerrainSettled();
    const before = useSceneStore.getState();
    const revision = before.revision;
    const hash = getTerrainRuntime().hash;

    kernel.hangNext();
    refineTerrain(OPTIONS);
    await vi.waitFor(() => expect(getTerrainRuntime().cancellable).toBe(true));
    expect(getTerrainRuntime().status).toBe('editing');
    cancelTerrainGeneration();
    await whenTerrainSettled();

    const after = useSceneStore.getState();
    expect(cancelled).toHaveLength(1);
    expect(after.document.terrain.edits).toEqual([]);
    expect(after.revision).toBe(revision);
    expect(after.future).toHaveLength(0);
    const runtime = getTerrainRuntime();
    expect(runtime.status).toBe('idle');
    expect(runtime.error).toBeNull();
    expect(runtime.hash).toBe(hash);
    expect(runtime.grid?.width).toBe(8);
    expect(runtime.message).toMatch(/cancelled/i);

    // The tools are live again.
    refineTerrain(OPTIONS);
    await whenTerrainSettled();
    expect(getTerrainRuntime().grid?.width).toBe(16);
  });
});
