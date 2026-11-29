import { describe, expect, it } from 'vitest';

import {
  DEFAULT_VALLEY,
  exportCells,
  gridSizeFor,
  gridRange,
  hashGrid,
  replayTerrain,
  spacingFor,
  TerrainReplayCache,
  terrainStateHash,
  terrainStateKey,
  withReplaySlot,
  importedGrid,
  type GeneratedSource,
  type ImportedSource,
  type TerrainEdit,
  type TerrainGrid,
  type TerrainKernel,
} from '@/scene/terrain';

const source: GeneratedSource = {
  kind: 'generated',
  seed: 12345,
  size: 'small',
  roughness: 100,
  featureSize: 1,
  island: false,
};

/** A replay context whose base grid comes from the fake kernel. */
function context(kernel: TerrainKernel, cache: TerrainReplayCache) {
  return {
    kernel,
    cache,
    seed: source.seed,
    loadBase: (options?: { onProgress?: (fraction: number) => void; token?: number }) =>
      kernel.generate(source, options),
  };
}

function grid(width: number, height: number, fill = 0): TerrainGrid {
  const data = new Int16Array((width + 2) * (height + 2));
  if (fill === 0) data.fill(0);
  return { width, height, data };
}

/** A kernel stand-in: remembers every call and bumps one cell per edit. */
function fakeKernel(): TerrainKernel & { calls: string[] } {
  const calls: string[] = [];
  const kernel = {
    calls,
    async generate(next: GeneratedSource): Promise<TerrainGrid> {
      calls.push(`generate:${next.seed}:${next.size}`);
      const out = grid(8, 8);
      out.data.fill(1);
      return out;
    },
    async applyEdit(current: TerrainGrid, _seed: number, edit: TerrainEdit): Promise<TerrainGrid> {
      calls.push(`edit:${edit.kind}`);
      const data = current.data.slice();
      data[0] = (data[0] ?? 0) + 1;
      return { width: current.width, height: current.height, data };
    },
  };
  return kernel;
}

/**
 * A kernel stand-in that mirrors `KernelClient`'s private-grid contract:
 * `privateGrid` copies (recording it), an edit on a private grid returns a
 * private grid, and the edit inputs are recorded so a test can see what the
 * replay chain handed over. `maxActive` counts edits in flight at once.
 */
function relayKernel() {
  const privateGrids = new WeakSet<TerrainGrid>();
  const copies: TerrainGrid[] = [];
  const inputs: TerrainGrid[] = [];
  let active = 0;
  let maxActive = 0;
  const kernel = {
    copies,
    inputs,
    get maxActive() {
      return maxActive;
    },
    isPrivate: (candidate: TerrainGrid) => privateGrids.has(candidate),
    privateGrid(candidate: TerrainGrid): TerrainGrid {
      const copy = {
        width: candidate.width,
        height: candidate.height,
        data: candidate.data.slice(),
      };
      privateGrids.add(copy);
      copies.push(copy);
      return copy;
    },
    shareGrid(candidate: TerrainGrid): void {
      privateGrids.delete(candidate);
    },
    async generate(): Promise<TerrainGrid> {
      const out = grid(8, 8);
      out.data.fill(1);
      return out;
    },
    async applyEdit(current: TerrainGrid, _seed: number, _edit: TerrainEdit): Promise<TerrainGrid> {
      inputs.push(current);
      active += 1;
      maxActive = Math.max(maxActive, active);
      await Promise.resolve();
      active -= 1;
      const data = current.data.slice();
      data[0] = (data[0] ?? 0) + 1;
      const result = { width: current.width, height: current.height, data };
      if (privateGrids.has(current)) privateGrids.add(result);
      return result;
    },
  };
  return kernel;
}

describe('terrain edit log', () => {
  it('keys a state by its source and its ordered edits', () => {
    const smooth: TerrainEdit = { kind: 'smooth' };
    const stretch: TerrainEdit = { kind: 'stretch', divisor: 1, valley: DEFAULT_VALLEY };
    expect(terrainStateKey(source, [])).toBe('generated:12345:small:100:1:0|');
    expect(terrainStateKey(source, [smooth, stretch])).not.toBe(
      terrainStateKey(source, [stretch, smooth]),
    );
    expect(terrainStateKey(source, [smooth])).toBe(terrainStateKey({ ...source }, [smooth]));
    expect(terrainStateKey({ ...source, island: true }, [smooth])).not.toBe(
      terrainStateKey(source, [smooth]),
    );
  });

  it('captures the parameters an edit depends on in the key', () => {
    const a: TerrainEdit = { kind: 'stretch', divisor: 1, valley: DEFAULT_VALLEY };
    const b: TerrainEdit = {
      kind: 'stretch',
      divisor: 1,
      valley: { ...DEFAULT_VALLEY, strength: 50 },
    };
    expect(terrainStateKey(source, [a])).not.toBe(terrainStateKey(source, [b]));
  });

  it('hashes a state to a stable sha256', async () => {
    await expect(terrainStateHash(source, [])).resolves.toBe(
      'a68b1b7aeca0addcf4d630a3781ac7e4f644fb73132144c40ea8879caeafb983',
    );
  });

  it('exports rows 0..=h and columns 0..=w', () => {
    const g = grid(2, 2);
    for (let index = 0; index < g.data.length; index += 1) g.data[index] = index;
    // The 4x4 buffer's rows 0..=2 / columns 0..=2 are 0,1,2 / 4,5,6 / 8,9,10.
    expect(Array.from(exportCells(g))).toEqual([0, 1, 2, 4, 5, 6, 8, 9, 10]);
    // The minimum skips 0 (the sea floor) like the expected post-scan
    // (generation.md rule 12) and the kernel's `min_max_peak`.
    expect(gridRange(g)).toEqual({ min: 1, max: 10 });
  });

  it('hashes the exported cells, not the buffer', async () => {
    const g = grid(2, 2);
    for (let index = 0; index < g.data.length; index += 1) g.data[index] = index;
    await expect(hashGrid(g)).resolves.toBe(
      'db45a99a85cf21c93fa267d1329b2d529b200212d66bff5f57d877ce70e4d2cd',
    );
  });

  it('scales the cell spacing through Enlarge and Shrink', () => {
    const edits: TerrainEdit[] = [
      { kind: 'enlargeAll', interpolate: false },
      { kind: 'smooth' },
      { kind: 'shrink', autoSize: true },
    ];
    expect(spacingFor(30, edits)).toBe(30);
    expect(spacingFor(30, edits.slice(0, 1))).toBe(15);
    expect(spacingFor(30, edits.slice(0, 2))).toBe(15);
  });
});

describe('replay cache', () => {
  it('replays from the longest cached prefix', async () => {
    const kernel = fakeKernel();
    const cache = new TerrainReplayCache({ dbName: 'test-prefix' });
    const edits: TerrainEdit[] = [{ kind: 'smooth' }, { kind: 'smooth' }, { kind: 'smooth' }];

    const first = await replayTerrain(source, edits, context(kernel, cache));
    expect(first.applied).toBe(3);
    expect(first.fromCache).toBe(false);
    expect(kernel.calls).toEqual([
      'generate:12345:small',
      'edit:smooth',
      'edit:smooth',
      'edit:smooth',
    ]);

    // The same log is fully cached: nothing runs.
    kernel.calls.length = 0;
    const second = await replayTerrain(source, edits, context(kernel, cache));
    expect(second.applied).toBe(0);
    expect(second.fromCache).toBe(true);
    expect(kernel.calls).toEqual([]);

    // A longer log replays only its tail.
    const longer = [...edits, { kind: 'smooth' } as TerrainEdit];
    const third = await replayTerrain(source, longer, context(kernel, cache));
    expect(third.applied).toBe(1);
    expect(kernel.calls).toEqual(['edit:smooth']);
  });

  it('undo is a lookup and redo is one edit', async () => {
    const kernel = fakeKernel();
    const cache = new TerrainReplayCache({ dbName: 'test-undo' });
    const edits: TerrainEdit[] = [{ kind: 'smooth' }, { kind: 'erode', iterations: 2 }];
    const full = await replayTerrain(source, edits, context(kernel, cache));

    kernel.calls.length = 0;
    const undone = await replayTerrain(source, edits.slice(0, 1), context(kernel, cache));
    expect(undone.applied).toBe(0);
    expect(undone.grid).not.toEqual(full.grid);

    const redone = await replayTerrain(source, edits, context(kernel, cache));
    expect(redone.applied).toBe(0);
    expect(redone.grid).toEqual(full.grid);
    expect(kernel.calls).toEqual([]);
  });

  it('keeps the memory cache bounded', async () => {
    const cache = new TerrainReplayCache({ memoryLimit: 2, dbName: 'test-lru' });
    for (let index = 0; index < 4; index += 1) {
      await cache.set(`key-${index}`, grid(2, 2, index));
    }
    expect(cache.peek('key-0')).toBeNull();
    expect(cache.peek('key-3')).not.toBeNull();
  });
});

describe('replay kernel-private chain', () => {
  const edits: TerrainEdit[] = [{ kind: 'smooth' }, { kind: 'smooth' }, { kind: 'smooth' }];

  it('copies the grid once and moves the chain through every edit', async () => {
    const kernel = relayKernel();
    const cache = new TerrainReplayCache({ dbName: 'test-relay-chain' });

    const result = await replayTerrain(source, edits, context(kernel, cache));

    // One private copy for the whole log — not one per edit.
    expect(kernel.copies).toHaveLength(1);
    const copy = kernel.copies[0]!;
    expect(copy).not.toBe(result.grid);
    // The first edit got the copy; the next two got the previous results.
    expect(kernel.inputs).toHaveLength(3);
    expect(kernel.inputs[0]).toBe(copy);
    expect(kernel.inputs[1]).not.toBe(copy);
    for (const input of kernel.inputs) expect(kernel.isPrivate(input)).toBe(true);
    // The chain's last result is private until the caller publishes it.
    expect(result.grid).not.toBe(kernel.inputs[2]);
    expect(kernel.isPrivate(result.grid)).toBe(true);

    // The samples are the base (1) plus one bump per edit.
    expect(result.applied).toBe(3);
    expect(result.fromCache).toBe(false);
    expect(result.grid.data[0]).toBe(4);
    expect(result.key).toBe(await terrainStateHash(source, edits));
    // Every state — the chain's results included — is in the cache.
    expect(cache.peek(result.key)).toBe(result.grid);
  });

  it('copies a cached start grid again instead of moving the cache entry', async () => {
    const kernel = relayKernel();
    const cache = new TerrainReplayCache({ dbName: 'test-relay-cache' });
    const first = await replayTerrain(source, edits.slice(0, 2), context(kernel, cache));
    expect(kernel.copies).toHaveLength(1);
    // Publish it, as the runtime does before the grid becomes `state.grid`.
    kernel.shareGrid(first.grid);
    expect(kernel.isPrivate(first.grid)).toBe(false);
    const cachedFirst = first.grid.data[0]!;
    expect(first.grid.data.length).toBe(100);

    kernel.copies.length = 0;
    kernel.inputs.length = 0;
    const longer = [...edits];
    const second = await replayTerrain(source, longer, context(kernel, cache));

    // The replay started from the cached two-edit state and copied it: the
    // cached grid is never the grid handed to the kernel.
    expect(second.applied).toBe(1);
    expect(kernel.copies).toHaveLength(1);
    expect(kernel.copies[0]).not.toBe(first.grid);
    expect(kernel.copies[0]!.data).not.toBe(first.grid.data);
    expect(kernel.inputs[0]).toBe(kernel.copies[0]);
    expect(kernel.inputs[0]).not.toBe(first.grid);
    // The cached entry (and the published grid) are intact after the replay.
    expect(first.grid.data.length).toBe(100);
    expect(first.grid.data[0]).toBe(cachedFirst);
    expect(cache.peek(first.key)?.data[0]).toBe(cachedFirst);
    expect(second.grid.data[0]).toBe(cachedFirst + 1);
  });

  it('copies nothing when the whole log is cached', async () => {
    const kernel = relayKernel();
    const cache = new TerrainReplayCache({ dbName: 'test-relay-hit' });
    await replayTerrain(source, edits, context(kernel, cache));
    kernel.copies.length = 0;
    kernel.inputs.length = 0;
    const again = await replayTerrain(source, edits, context(kernel, cache));
    expect(again.applied).toBe(0);
    expect(again.fromCache).toBe(true);
    expect(kernel.copies).toHaveLength(0);
    expect(kernel.inputs).toHaveLength(0);
  });

  it('hands out the replay slot one at a time and survives a rejection', async () => {
    const order: string[] = [];
    const first = withReplaySlot(async () => {
      order.push('a:start');
      await Promise.resolve();
      order.push('a:end');
    });
    const second = withReplaySlot(async () => {
      order.push('b:start');
      order.push('b:end');
    });
    await Promise.all([first, second]);
    expect(order).toEqual(['a:start', 'a:end', 'b:start', 'b:end']);

    // A failed step must not wedge the queue (a kernel error, a torn-down
    // worker): the next replay still runs.
    await expect(
      withReplaySlot(async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    await expect(withReplaySlot(async () => 'ok')).resolves.toBe('ok');
  });

  it('runs two replays one at a time (they share the moving cache entries)', async () => {
    const kernel = relayKernel();
    const cache = new TerrainReplayCache({ dbName: 'test-relay-serial' });
    const [a, b] = await Promise.all([
      replayTerrain(source, edits, context(kernel, cache)),
      replayTerrain(source, [...edits, { kind: 'smooth' }], context(kernel, cache)),
    ]);
    expect(kernel.maxActive).toBe(1);
    expect(a.applied).toBe(3);
    // The second replay found the first one's cache entries (it was queued
    // behind it) and applied only its new edit.
    expect(b.applied).toBe(1);
    expect(b.grid.data[0]).toBe(5);
  });
});

describe('imported source', () => {
  const imported: ImportedSource = {
    kind: 'imported',
    blobId: 'a'.repeat(64),
    width: 10,
    height: 10,
    minElevation: 100,
    maxElevation: 900,
  };

  it('decodes a buffer-sized int16 blob into a working grid', () => {
    const cells = new Int16Array(10 * 10);
    cells.fill(77);
    const grid = importedGrid(imported, new Uint8Array(cells.buffer));
    expect(grid.width).toBe(8);
    expect(grid.height).toBe(8);
    expect(grid.data).toHaveLength(100);
    expect(grid.data[0]).toBe(77);
  });

  it('rejects a blob whose size does not match the source', () => {
    expect(() => importedGrid(imported, new Uint8Array(8))).toThrow(/expected 200/);
  });

  it('keys the state by the blob id, not by generator parameters', () => {
    expect(terrainStateKey(imported, [])).toBe(`imported:${imported.blobId}:10:10|`);
    expect(terrainStateKey({ ...imported, blobId: 'b'.repeat(64) }, [])).not.toBe(
      terrainStateKey(imported, []),
    );
  });

  it('replays the log over a decoded base grid', async () => {
    const kernel = fakeKernel();
    const cache = new TerrainReplayCache({ dbName: 'test-imported' });
    const cells = new Int16Array(10 * 10);
    cells.fill(5);
    const base = importedGrid(imported, new Uint8Array(cells.buffer));

    const result = await replayTerrain(imported, [{ kind: 'smooth' }], {
      kernel,
      cache,
      seed: 7,
      loadBase: async () => base,
    });
    expect(kernel.calls).toEqual(['edit:smooth']);
    expect(result.grid.data[0]).toBe(6);
  });

  it('reads the grid tier from the buffer dimensions', () => {
    expect(gridSizeFor([258, 258])).toBe('small');
    expect(gridSizeFor([2050, 2050])).toBe('mega');
    expect(gridSizeFor([4098, 4098])).toBe('ohmygod');
  });
});
