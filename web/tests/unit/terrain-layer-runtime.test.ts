import { afterEach, describe, expect, it } from 'vitest';

import { MemoryBlobStore, setSceneBlobStore } from '@/io/blobStore';
import { createDefaultDocument } from '@/scene/document';
import { documentFromNative, documentToNative } from '@/scene/native';
import { useSceneStore } from '@/scene/store';
import type { TerrainEdit, TerrainGrid, TerrainKernel } from '@/scene/terrain';
import {
  moveLayer,
  removeLayer,
  renameLayer,
  retuneLayer,
  setLayerEnabled,
} from '@/scene/terrainLayerActions';
import {
  applySolo,
  applyTerrainEdit,
  generateTerrain,
  getTerrainRuntime,
  resetTerrainRuntime,
  setSolo,
  setStretch,
  setTerrainKernel,
  whenTerrainSettled,
} from '@/scene/terrainRuntime';

/** One cell bump per applied edit, like the other runtime tests' stand-in. */
function fakeKernel(): TerrainKernel & { edits: TerrainEdit[] } {
  const edits: TerrainEdit[] = [];
  return {
    edits,
    async generate(source): Promise<TerrainGrid> {
      const data = new Int16Array(10 * 10);
      data.fill(source.seed);
      return { width: 8, height: 8, data };
    },
    async applyEdit(current, _seed, edit): Promise<TerrainGrid> {
      edits.push(edit);
      const data = current.data.slice();
      data[0] = (data[0] ?? 0) + (edit.kind === 'erode' ? 10 : 1);
      return { width: current.width, height: current.height, data };
    },
  };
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

async function stack(...edits: TerrainEdit[]) {
  const kernel = fakeKernel();
  setTerrainKernel(kernel);
  generateTerrain();
  await whenTerrainSettled();
  for (const edit of edits) {
    applyTerrainEdit(edit);
    await whenTerrainSettled();
  }
  kernel.edits.length = 0;
  return kernel;
}

const firstCell = (): number => getTerrainRuntime().grid!.data[0]!;

describe('terrain layer stack on the runtime', () => {
  it('replays only the tail when an early entry is switched off', async () => {
    const kernel = await stack(
      { kind: 'smooth' },
      { kind: 'erode', iterations: 2 },
      { kind: 'smooth' },
    );
    const before = firstCell();
    expect(setLayerEnabled(1, false)).toBe(true);
    await whenTerrainSettled();
    // [smooth, smooth] was never visited: its [smooth] prefix is cached, so one
    // edit is applied, not two, and the disabled erode never reaches the kernel.
    expect(kernel.edits).toEqual([{ kind: 'smooth' }]);
    expect(firstCell()).toBe(before - 10);
    expect(getTerrainRuntime().edits).toHaveLength(3);

    // Switching it back on is a cache hit: the grid returns to its old value.
    kernel.edits.length = 0;
    expect(setLayerEnabled(1, true)).toBe(true);
    await whenTerrainSettled();
    expect(kernel.edits).toEqual([]);
    expect(firstCell()).toBe(before);
  });

  it('switching off the last entry replays nothing and undo restores it', async () => {
    const kernel = await stack({ kind: 'smooth' }, { kind: 'erode', iterations: 2 });
    const before = getTerrainRuntime().hash;
    setLayerEnabled(1, false);
    await whenTerrainSettled();
    expect(kernel.edits).toEqual([]);
    expect(getTerrainRuntime().hash).not.toBe(before);
    expect(getTerrainRuntime().canUndo).toBe(true);
    store().undo();
    await whenTerrainSettled();
    expect(getTerrainRuntime().hash).toBe(before);
    expect(store().document.terrain.edits.some((entry) => entry.disabled)).toBe(false);
  });

  it('renaming never replays', async () => {
    const kernel = await stack({ kind: 'smooth' });
    const hash = getTerrainRuntime().hash;
    expect(renameLayer(0, 'Soften')).toBe(true);
    await whenTerrainSettled();
    expect(kernel.edits).toEqual([]);
    expect(getTerrainRuntime().hash).toBe(hash);
    expect(store().document.terrain.edits[0]).toMatchObject({ kind: 'smooth', label: 'Soften' });
  });

  it('re-tunes a parameter as one coalesced undo step per field', async () => {
    const kernel = await stack({ kind: 'erode', iterations: 2 });
    const stepsBefore = store().past.length;
    expect(retuneLayer(0, 'iterations', 3)).toBe(true);
    expect(retuneLayer(0, 'iterations', 4)).toBe(true);
    expect(retuneLayer(0, 'iterations', 5)).toBe(true);
    await whenTerrainSettled();
    expect(store().past.length).toBe(stepsBefore + 1);
    expect(store().document.terrain.edits[0]).toMatchObject({ kind: 'erode', iterations: 5 });
    expect(kernel.edits.at(-1)).toEqual({ kind: 'erode', iterations: 5 });
    expect(retuneLayer(0, 'nope', 1)).toBe(false);
  });

  it('reorders global entries and refuses a cell edit across a resize', async () => {
    await stack(
      { kind: 'brush', brush: 'raise', col: 1, row: 1 },
      { kind: 'enlargeAll', interpolate: true },
      { kind: 'smooth' },
    );
    // The brush stays below the resize...
    expect(moveLayer(0, 1)).toBe(false);
    // ...while the global Smooth moves under the resize.
    expect(moveLayer(2, 1)).toBe(true);
    expect(store().document.terrain.edits.map((entry) => entry.kind)).toEqual([
      'brush',
      'smooth',
      'enlargeAll',
    ]);
    // With only global edits above it, the resize can go.
    expect(removeLayer(2)).toBe(true);
  });

  it('refuses to delete a resize that cell edits depend on', async () => {
    await stack(
      { kind: 'enlargeAll', interpolate: true },
      { kind: 'brush', brush: 'raise', col: 1, row: 1 },
    );
    expect(setLayerEnabled(0, false)).toBe(false);
    expect(removeLayer(0)).toBe(false);
    expect(removeLayer(1)).toBe(true);
    expect(removeLayer(0)).toBe(true);
  });

  it('keeps the stretch gap after a delete', async () => {
    await stack({ kind: 'smooth' }, { kind: 'erode', iterations: 1 });
    setStretch(2);
    await whenTerrainSettled();
    expect(store().document.terrain.stretch?.afterEdit).toBe(2);
    expect(removeLayer(0)).toBe(true);
    await whenTerrainSettled();
    expect(store().document.terrain.stretch?.afterEdit).toBe(1);
  });

  it('shows a water layer on the colour overlay only while it is enabled', async () => {
    await stack({ kind: 'water', cells: [3, 2], slots: [0x34] });
    const index = 2 * 10 + 3;
    expect(getTerrainRuntime().waterSlots?.[index]).toBe(0x34);
    setLayerEnabled(0, false);
    await whenTerrainSettled();
    expect(getTerrainRuntime().waterSlots?.[index] ?? 0).toBe(0);
    setLayerEnabled(0, true);
    await whenTerrainSettled();
    expect(getTerrainRuntime().waterSlots?.[index]).toBe(0x34);
  });
});

describe('solo up to a layer', () => {
  it('shows a prefix without touching the document, then applies or cancels', async () => {
    const kernel = await stack(
      { kind: 'smooth' },
      { kind: 'erode', iterations: 2 },
      { kind: 'smooth' },
    );
    const full = getTerrainRuntime().hash;
    const fullCell = firstCell();
    const revision = store().revision;

    setSolo(1);
    await whenTerrainSettled();
    expect(getTerrainRuntime().solo).toBe(1);
    expect(getTerrainRuntime().hash).not.toBe(full);
    // smooth + erode(+10) + smooth minus the last two entries.
    expect(firstCell()).toBe(fullCell - 11);
    // Every prefix state is cached: nothing was replayed.
    expect(kernel.edits).toEqual([]);
    expect(store().revision).toBe(revision);
    expect(store().document.terrain.edits).toHaveLength(3);

    setSolo(null);
    await whenTerrainSettled();
    expect(getTerrainRuntime().solo).toBeNull();
    expect(getTerrainRuntime().hash).toBe(full);

    setSolo(1);
    await whenTerrainSettled();
    applySolo();
    await whenTerrainSettled();
    expect(getTerrainRuntime().solo).toBeNull();
    expect(store().document.terrain.edits.map((entry) => entry.disabled === true)).toEqual([
      false,
      true,
      true,
    ]);
  });

  it('ends when the log changes', async () => {
    await stack({ kind: 'smooth' }, { kind: 'smooth' });
    setSolo(1);
    await whenTerrainSettled();
    applyTerrainEdit({ kind: 'erode', iterations: 1 });
    await whenTerrainSettled();
    expect(getTerrainRuntime().solo).toBeNull();
  });
});

describe('persistence', () => {
  it('keeps names, ids and switches through the .vscape round trip', async () => {
    const document = createDefaultDocument();
    document.terrain.edits = [
      { kind: 'smooth', id: 'a', label: 'Soft', disabled: true },
      { kind: 'erode', iterations: 2, id: 'b' },
    ];
    const blobs = new MemoryBlobStore();
    const bytes = await documentToNative(document, blobs);
    const back = await documentFromNative(bytes, new MemoryBlobStore());
    expect(back.terrain.edits).toEqual(document.terrain.edits);
  });
});
