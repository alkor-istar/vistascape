import { afterEach, describe, expect, it, vi } from 'vitest';

import { MemoryBlobStore, setSceneBlobStore } from '@/io/blobStore';
import { createDefaultDocument, type SceneDocument } from '@/scene/document';
import { useSceneStore } from '@/scene/store';
import {
  applyTerrainEdit,
  cancelStretchPreview,
  cancelTerrainGeneration,
  generateTerrain,
  getTerrainRuntime,
  previewStretch,
  redoTerrainEdit,
  resetTerrainRuntime,
  setBaseSpacing,
  setTerrainKernel,
  undoTerrainEdit,
  updateSource,
  whenTerrainSettled,
} from '@/scene/terrainRuntime';
import type { GeneratedSource, TerrainEdit, TerrainGrid, TerrainKernel } from '@/scene/terrain';

/** A kernel stand-in: a grid whose first cell is `seed`, one bump per edit. */
function fakeKernel(): TerrainKernel & {
  generates: number[];
  edits: TerrainEdit[];
  seeds: number[];
} {
  const generates: number[] = [];
  const edits: TerrainEdit[] = [];
  const seeds: number[] = [];
  return {
    generates,
    edits,
    seeds,
    async generate(source): Promise<TerrainGrid> {
      generates.push(source.seed);
      const data = new Int16Array(10 * 10);
      data.fill(source.seed);
      return { width: 8, height: 8, data };
    },
    async applyEdit(current, seed, edit): Promise<TerrainGrid> {
      seeds.push(seed);
      edits.push(edit);
      const data = current.data.slice();
      data[0] = (data[0] ?? 0) + 1;
      return { width: current.width, height: current.height, data };
    },
  };
}

/**
 * A kernel stand-in that mirrors `KernelClient`'s private-grid contract (copies,
 * edits on private grids stay private, `shareGrid` publishes) and records the
 * order of the calls, so a test can see *when* the runtime publishes a grid.
 */
function seaKernel(): TerrainKernel & { timeline: string[]; shared: TerrainGrid[] } {
  const timeline: string[] = [];
  const shared: TerrainGrid[] = [];
  const privateGrids = new WeakSet<TerrainGrid>();
  return {
    timeline,
    shared,
    async generate(): Promise<TerrainGrid> {
      timeline.push('generate');
      const data = new Int16Array(10 * 10);
      data.fill(100);
      return { width: 8, height: 8, data };
    },
    privateGrid(candidate: TerrainGrid): TerrainGrid {
      timeline.push('copy');
      const copy = {
        width: candidate.width,
        height: candidate.height,
        data: candidate.data.slice(),
      };
      privateGrids.add(copy);
      return copy;
    },
    shareGrid(candidate: TerrainGrid): void {
      timeline.push('share');
      privateGrids.delete(candidate);
      shared.push(candidate);
    },
    async applyEdit(current, _seed, _edit): Promise<TerrainGrid> {
      timeline.push('edit');
      const data = current.data.slice();
      data[0] = (data[0] ?? 0) + 1;
      const result = { width: current.width, height: current.height, data };
      if (privateGrids.has(current)) privateGrids.add(result);
      return result;
    },
    async seaLevel(grid, sea): Promise<{ heights: Int16Array; slots: Uint8Array }> {
      timeline.push('sea');
      const heights = new Int16Array(grid.data.length);
      for (let index = 0; index < heights.length; index += 1) {
        heights[index] = (grid.data[index] ?? 0) - sea;
      }
      return { heights, slots: new Uint8Array(heights.length) };
    },
  };
}

/** A 10×10 buffer (8×8 working samples) of one repeated elevation. */
function elevationBlob(value: number): Uint8Array {
  const cells = new Int16Array(10 * 10);
  cells.fill(value);
  return new Uint8Array(cells.buffer);
}

function store() {
  return useSceneStore.getState();
}

afterEach(() => {
  setTerrainKernel(null);
  setSceneBlobStore(null);
  store().replaceDocument(createDefaultDocument());
  resetTerrainRuntime();
});

describe('terrain runtime — generated source', () => {
  it('does not generate when a non-terrain setting changes on a fresh document', async () => {
    const kernel = fakeKernel();
    setTerrainKernel(kernel);
    store().update((draft) => {
      draft.settings.haze = 250;
    });
    await whenTerrainSettled();
    expect(kernel.generates).toEqual([]);
    expect(getTerrainRuntime().grid).toBeNull();
  });

  it('re-derives a seeded edit when the scene seed changes', async () => {
    const kernel = fakeKernel();
    setTerrainKernel(kernel);
    generateTerrain();
    await whenTerrainSettled();
    applyTerrainEdit({ kind: 'erode', iterations: 1 } as TerrainEdit);
    await whenTerrainSettled();
    store().update((draft) => {
      draft.settings.random_seed = 777;
    });
    await whenTerrainSettled();
    expect(kernel.seeds.at(-1)).toBe(777);
    expect(kernel.edits).toHaveLength(2);
  });

  it('commits the draft on Generate and derives the grid', async () => {
    const kernel = fakeKernel();
    setTerrainKernel(kernel);

    updateSource({ seed: 4242 });
    // Typing a seed must not regenerate: the draft is not the document yet.
    expect(kernel.generates).toEqual([]);
    expect(store().document.terrain.source).toMatchObject({ seed: 0 });

    generateTerrain();
    await whenTerrainSettled();

    expect(kernel.generates).toEqual([4242]);
    expect(store().document.terrain.source).toMatchObject({ kind: 'generated', seed: 4242 });
    const runtime = getTerrainRuntime();
    expect(runtime.grid?.width).toBe(8);
    expect(runtime.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(runtime.minElevation).toBe(4242);
  });

  it('applies edits through the document log and reuses the cache on undo', async () => {
    const kernel = fakeKernel();
    setTerrainKernel(kernel);
    generateTerrain();
    await whenTerrainSettled();
    const generated = getTerrainRuntime().hash;

    applyTerrainEdit({ kind: 'smooth' });
    await whenTerrainSettled();
    expect(store().document.terrain.edits).toEqual([{ kind: 'smooth' }]);
    expect(getTerrainRuntime().edits).toHaveLength(1);
    expect(kernel.seeds).toEqual([store().document.settings.random_seed]);

    undoTerrainEdit();
    await whenTerrainSettled();
    expect(store().document.terrain.edits).toEqual([]);
    expect(getTerrainRuntime().hash).toBe(generated);
    // The edit was not replayed again: undo is a cache lookup.
    expect(kernel.edits).toHaveLength(1);

    redoTerrainEdit();
    await whenTerrainSettled();
    expect(store().document.terrain.edits).toHaveLength(1);
    expect(kernel.edits).toHaveLength(1);
  });

  it('takes the spacing from the document and follows Enlarge', async () => {
    setTerrainKernel(fakeKernel());
    generateTerrain();
    await whenTerrainSettled();
    expect(getTerrainRuntime().baseSpacing).toBe(30);

    setBaseSpacing(20);
    await whenTerrainSettled();
    expect(store().document.settings.grid_spacing[0]).toBe(20);
    expect(getTerrainRuntime().spacing).toBe(20);

    applyTerrainEdit({ kind: 'enlargeAll', interpolate: false });
    await whenTerrainSettled();
    expect(getTerrainRuntime().spacing).toBe(10);
  });

  it('does not offer undo for a non-terrain edit', async () => {
    setTerrainKernel(fakeKernel());
    generateTerrain();
    await whenTerrainSettled();
    // Undoing the Generate itself is a terrain change.
    expect(getTerrainRuntime().canUndo).toBe(true);

    // A settings edit on top is not: the tools' Undo must not offer it.
    store().update((document) => {
      document.settings.focal_length = 50;
    });
    expect(getTerrainRuntime().canUndo).toBe(false);

    applyTerrainEdit({ kind: 'smooth' });
    await whenTerrainSettled();
    expect(getTerrainRuntime().canUndo).toBe(true);
  });
});

describe('terrain runtime — a cancelled generation', () => {
  /**
   * A kernel whose *next* generate hangs until `cancelGeneration` rejects it
   * with the runtime's `cancelled` marker; later ones resolve normally.
   */
  function cancelableKernel() {
    const generates: number[] = [];
    const cancelled: number[] = [];
    let hang = false;
    let rejectPending: ((error: unknown) => void) | null = null;
    return {
      generates,
      cancelled,
      hangNext() {
        hang = true;
      },
      async generate(source: GeneratedSource): Promise<TerrainGrid> {
        generates.push(source.seed);
        if (hang) {
          hang = false;
          return new Promise<TerrainGrid>((_resolve, reject) => {
            rejectPending = reject;
          });
        }
        const data = new Int16Array(10 * 10);
        data.fill(source.seed);
        return { width: 8, height: 8, data };
      },
      async applyEdit(current: TerrainGrid): Promise<TerrainGrid> {
        const data = current.data.slice();
        data[0] = (data[0] ?? 0) + 1;
        return { width: current.width, height: current.height, data };
      },
      async cancelGeneration(token: number): Promise<void> {
        cancelled.push(token);
        rejectPending?.(new Error('cancelled'));
      },
    };
  }

  it('returns to idle so edits, undo and the preview are accepted again', async () => {
    const kernel = cancelableKernel();
    setTerrainKernel(kernel);

    // A first landscape, so there is a grid and an undo step to return to.
    generateTerrain();
    await whenTerrainSettled();
    expect(getTerrainRuntime().status).toBe('idle');

    // Generate again, hanging until the user cancels.
    kernel.hangNext();
    updateSource({ seed: 5150 });
    generateTerrain();
    await vi.waitFor(() => expect(getTerrainRuntime().status).toBe('generating'));
    cancelTerrainGeneration();
    await whenTerrainSettled();

    const runtime = getTerrainRuntime();
    expect(kernel.cancelled).toHaveLength(1);
    expect(runtime.status).toBe('idle');
    expect(runtime.error).toBeNull();
    expect(runtime.message).toMatch(/cancelled/i);

    // The tools are live again: an edit is accepted and re-derives...
    applyTerrainEdit({ kind: 'smooth' });
    await whenTerrainSettled();
    expect(store().document.terrain.edits).toHaveLength(1);
    expect(getTerrainRuntime().status).toBe('idle');

    // ... undo goes through the same idle path ...
    undoTerrainEdit();
    await whenTerrainSettled();
    expect(store().document.terrain.edits).toHaveLength(0);

    // ... and the Stretch preview arms.
    previewStretch(2);
    await whenTerrainSettled();
    expect(getTerrainRuntime().stretchPreview).toBe(2);
    cancelStretchPreview();
    await whenTerrainSettled();
    expect(getTerrainRuntime().stretchPreview).toBeNull();
  });
});

describe('terrain runtime — imported source', () => {
  async function openImported(): Promise<SceneDocument> {
    const blobs = new MemoryBlobStore();
    const blobId = await blobs.put(elevationBlob(512));
    setSceneBlobStore(blobs);
    const document = createDefaultDocument();
    document.terrain = {
      source: {
        kind: 'imported',
        blobId,
        width: 10,
        height: 10,
        minElevation: 512,
        maxElevation: 512,
      },
      edits: [],
    };
    store().replaceDocument(document);
    await whenTerrainSettled();
    return document;
  }

  it('decodes the elevation blob and applies the log with the scene seed', async () => {
    const kernel = fakeKernel();
    setTerrainKernel(kernel);
    await openImported();

    const runtime = getTerrainRuntime();
    expect(runtime.grid).not.toBeNull();
    expect(runtime.grid?.width).toBe(8);
    expect(runtime.grid?.height).toBe(8);
    expect(runtime.grid?.data[0]).toBe(512);
    expect(runtime.minElevation).toBe(512);
    // No fractal generation happened: the blob is the base grid.
    expect(kernel.generates).toEqual([]);

    applyTerrainEdit({ kind: 'smooth' });
    await whenTerrainSettled();
    expect(kernel.edits).toEqual([{ kind: 'smooth' }]);
    expect(kernel.seeds).toEqual([store().document.settings.random_seed]);
    expect(getTerrainRuntime().grid?.data[0]).toBe(513);
  });

  it('copies the chain once and publishes the raw grid after the sea pass', async () => {
    const kernel = seaKernel();
    setTerrainKernel(kernel);
    generateTerrain();
    await whenTerrainSettled();
    expect(kernel.timeline).toEqual(['generate', 'share']);

    // One edit and a sea level: the replay's single private copy is made after
    // the base grid, the kernel sees the edit, and only then is the raw grid
    // published — so the sea pass moved the chain's grid rather than cloning it.
    kernel.timeline.length = 0;
    kernel.shared.length = 0;
    applyTerrainEdit({ kind: 'smooth' });
    await whenTerrainSettled();
    store().update((draft) => {
      draft.settings.sea_level = 10;
    });
    await whenTerrainSettled();

    // Two derives: the edit's (copy, edit, share) and the sea level's (the raw
    // grid is a cache hit, so no second copy: sea, share).
    expect(kernel.timeline).toEqual(['copy', 'edit', 'share', 'sea', 'share']);
    // Both derives publish the same raw grid, and the sea pass ran before each
    // publication — while the grid was still the chain's private result.
    expect(kernel.shared).toHaveLength(2);
    expect(kernel.shared[0]).toBe(kernel.shared[1]);
    // Sea != 0, so the raw grid is the sunk grid's input, not the published one.
    expect(kernel.shared[0]).not.toBe(getTerrainRuntime().grid);
    expect(getTerrainRuntime().grid?.data[0]).toBe(91);
    // The published grid is `rawGrid` for later sea changes: it is intact.
    expect(kernel.shared[0]?.data.length).toBe(100);
  });

  it('reports a missing blob instead of rendering nothing', async () => {
    setTerrainKernel(fakeKernel());
    setSceneBlobStore(new MemoryBlobStore());
    const document = createDefaultDocument();
    document.terrain = {
      source: {
        kind: 'imported',
        blobId: 'f'.repeat(64),
        width: 10,
        height: 10,
        minElevation: 0,
        maxElevation: 0,
      },
      edits: [],
    };
    store().replaceDocument(document);
    await whenTerrainSettled();
    expect(getTerrainRuntime().status).toBe('error');
    expect(getTerrainRuntime().error).toMatch(/missing/);
  });
});
