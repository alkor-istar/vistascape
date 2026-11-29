/**
 * The Stretch preview (T6): Stretch is a live, non-destructive render-time
 * parameter (`docs/architecture.md` rule 8).
 *
 * A preview appends one `stretch` edit to the *replayed* log only, so the grid
 * — and everything derived from it — is exactly the grid Apply commits, while
 * the document, its undo history and a saved scene stay untouched until Apply.
 * The valley globals are scene settings, so editing them (or the feature size)
 * re-derives an armed preview.
 */
import { afterEach, describe, expect, it } from 'vitest';

import {
  getColorMaps,
  resetColorMaps,
  setColorMapsKernel,
  whenColorMapsSettled,
  type ColorMapsKernel,
} from '@/scene/colorMaps';
import { createDefaultDocument } from '@/scene/document';
import { useSceneStore } from '@/scene/store';
import {
  DEFAULT_VALLEY,
  type TerrainEdit,
  type TerrainGrid,
  type TerrainKernel,
} from '@/scene/terrain';
import {
  applyStretchPreview,
  applyTerrainEdit,
  cancelStretchPreview,
  generateTerrain,
  getTerrainRuntime,
  previewStretch,
  redoTerrainEdit,
  resetTerrainRuntime,
  setTerrainKernel,
  undoTerrainEdit,
  updateSource,
  updateValley,
  whenTerrainSettled,
} from '@/scene/terrainRuntime';

/**
 * A deterministic kernel: the base grid is a ramp, a normal edit bumps cell 0
 * and a stretch bumps cell 1 — so a log with the stretch and a log without it
 * always hash differently, and the same log always gives the same grid. The
 * sea pass sinks by the level and marks the sunk cells as water, so the
 * derived water slots are part of what the two paths must agree on.
 */
function fakeKernel(): TerrainKernel & { edits: TerrainEdit[]; generations: number } {
  const edits: TerrainEdit[] = [];
  const record = {
    edits,
    generations: 0,
  };
  const base = (): TerrainGrid => {
    const data = new Int16Array(10 * 10);
    for (let index = 0; index < data.length; index += 1) data[index] = 100 + ((index * 7) % 50);
    return { width: 8, height: 8, data };
  };
  return {
    get edits() {
      return edits;
    },
    get generations() {
      return record.generations;
    },
    async generate(): Promise<TerrainGrid> {
      record.generations += 1;
      return base();
    },
    async applyEdit(current: TerrainGrid, _seed: number, edit: TerrainEdit): Promise<TerrainGrid> {
      edits.push(edit);
      const data = current.data.slice();
      // Carry the stretch's parameters into the grid so a parameter change is
      // observable (a Smoothed cell 0, a stretched cell 1).
      const cell = edit.kind === 'stretch' ? 1 : 0;
      const amount = edit.kind === 'stretch' ? edit.divisor + edit.valley.width : 1;
      data[cell] = (data[cell] ?? 0) + amount;
      return { width: current.width, height: current.height, data };
    },
    async seaLevel(
      grid: TerrainGrid,
      sea: number,
    ): Promise<{ heights: Int16Array; slots: Uint8Array }> {
      const heights = new Int16Array(grid.data.length);
      const slots = new Uint8Array(grid.data.length);
      for (let index = 0; index < heights.length; index += 1) {
        const sunk = (grid.data[index] ?? 0) - sea;
        heights[index] = sunk;
        slots[index] = sunk <= 0 ? 0x33 : 0;
      }
      return { heights, slots };
    },
  };
}

function store() {
  return useSceneStore.getState();
}

/** A fresh run: default document, kernel and runtime, one generated landscape. */
async function start(kernel: TerrainKernel): Promise<void> {
  setTerrainKernel(kernel);
  generateTerrain();
  await whenTerrainSettled();
}

/** A colour-map kernel whose grids the map contents record. */
function fakeColorKernel(): ColorMapsKernel & { colors: number } {
  const control = { colors: 0 };
  return {
    get colors() {
      return control.colors;
    },
    async colorMap(grid): Promise<Uint8Array> {
      control.colors += 1;
      const color = new Uint8Array((grid.width + 2) * (grid.height + 2));
      // Encode the grid's first cell so the map says which grid it came from.
      color[0] = (grid.data[0] ?? 0) & 0xff;
      return color;
    },
    async shadeMap(grid) {
      return new Uint16Array((grid.width + 2) * (grid.height + 2));
    },
    async strataPattern() {
      return new Uint8Array(256);
    },
    async treePlacement(grid) {
      return new Uint8Array((grid.width + 1) * (grid.height + 1));
    },
    async treeInstances() {
      return new Float32Array(0);
    },
    async treeTemplates() {
      return new Float32Array([1, 0]);
    },
    async houseInstances() {
      return new Float32Array(0);
    },
    async houseTemplates() {
      return new Float32Array([1, 0]);
    },
  };
}

/** Tear everything down so the "direct apply" run starts from the same state. */
function reset(): void {
  setTerrainKernel(null);
  setColorMapsKernel(null);
  store().replaceDocument(createDefaultDocument());
  resetTerrainRuntime();
  resetColorMaps();
}

afterEach(reset);

describe('Stretch preview — non-destructive, byte-identical to Apply (T6)', () => {
  it('previews without touching the document, the undo stack or the dirty flag', async () => {
    const kernel = fakeKernel();
    await start(kernel);
    applyTerrainEdit({ kind: 'smooth' });
    await whenTerrainSettled();

    const before = store();
    const document = before.document;
    const revision = before.revision;
    const history = before.past.length;
    const future = before.future.length;
    const edits = getTerrainRuntime().edits;
    const canUndo = getTerrainRuntime().canUndo;
    const committedHash = getTerrainRuntime().hash;
    const committedData = getTerrainRuntime().grid!.data.slice();

    previewStretch(4);
    await whenTerrainSettled();

    const runtime = getTerrainRuntime();
    expect(runtime.stretchPreview).toBe(4);
    expect(runtime.hash).not.toBe(committedHash);
    expect(runtime.grid!.data).not.toEqual(committedData);
    // The kernel did replay the stretch…
    expect(kernel.edits.at(-1)).toMatchObject({ kind: 'stretch', divisor: 4 });

    // …but the document did not move: same object, same history, same log.
    expect(store().document).toBe(document);
    expect(store().revision).toBe(revision);
    expect(store().past).toHaveLength(history);
    expect(store().future).toHaveLength(future);
    expect(runtime.edits).toBe(edits);
    expect(runtime.edits).toHaveLength(1);
    expect(runtime.canUndo).toBe(canUndo);
    expect(store().isDirty()).toBe(before.isDirty());
  });

  it('applies the very grid the preview showed, and undo/redo step over it', async () => {
    const kernel = fakeKernel();
    await start(kernel);
    // A sea level makes the grid's derived (sunk) form part of the comparison.
    store().update((draft) => {
      draft.settings.sea_level = 2;
    });
    await whenTerrainSettled();
    const committedHash = getTerrainRuntime().hash;

    previewStretch(4);
    await whenTerrainSettled();
    const previewHash = getTerrainRuntime().hash;
    const previewData = getTerrainRuntime().grid!.data.slice();
    const previewSlots = getTerrainRuntime().waterSlots;
    const previewRange = [
      getTerrainRuntime().minElevation,
      getTerrainRuntime().maxElevation,
    ] as const;
    expect(previewHash).not.toBe(committedHash);
    expect(previewSlots).not.toBeNull();

    applyStretchPreview();
    await whenTerrainSettled();

    // Apply commits the preview: the same grid object, bytes, hash and slots.
    const applied = getTerrainRuntime();
    expect(applied.stretchPreview).toBeNull();
    expect(applied.hash).toBe(previewHash);
    expect(applied.grid!.data).toEqual(previewData);
    expect(applied.waterSlots).toBe(previewSlots);
    expect([applied.minElevation, applied.maxElevation]).toEqual(previewRange);
    expect(store().document.terrain.edits.at(-1)).toEqual({
      kind: 'stretch',
      divisor: 4,
      valley: DEFAULT_VALLEY,
    });

    // Undo pops the stretch and returns to the committed landscape.
    undoTerrainEdit();
    await whenTerrainSettled();
    expect(getTerrainRuntime().hash).toBe(committedHash);
    redoTerrainEdit();
    await whenTerrainSettled();
    expect(getTerrainRuntime().hash).toBe(previewHash);
  });

  it('equals a direct apply of the same stretch edit (grid and derived state)', async () => {
    // A: preview then apply.
    const previewKernel = fakeKernel();
    await start(previewKernel);
    applyTerrainEdit({ kind: 'smooth' });
    await whenTerrainSettled();
    previewStretch(4);
    await whenTerrainSettled();
    applyStretchPreview();
    await whenTerrainSettled();
    const previewed = getTerrainRuntime();
    const previewedHash = previewed.hash;
    const previewedData = previewed.grid!.data.slice();
    const previewedRange = [previewed.minElevation, previewed.maxElevation] as const;

    // B: the same log built by applying the edit directly (today's path).
    reset();
    const directKernel = fakeKernel();
    await start(directKernel);
    applyTerrainEdit({ kind: 'smooth' });
    await whenTerrainSettled();
    applyTerrainEdit({
      kind: 'stretch',
      divisor: 4,
      valley: { ...DEFAULT_VALLEY, cellX: 30, cellY: 30 },
    });
    await whenTerrainSettled();

    expect(getTerrainRuntime().hash).toBe(previewedHash);
    expect(getTerrainRuntime().grid!.data).toEqual(previewedData);
    expect([getTerrainRuntime().minElevation, getTerrainRuntime().maxElevation]).toEqual(
      previewedRange,
    );
    expect(store().document.terrain.edits.at(-1)?.kind).toBe('stretch');
  });

  it('discards the preview on Cancel, leaving the applied grid and history alone', async () => {
    const kernel = fakeKernel();
    await start(kernel);
    applyTerrainEdit({ kind: 'smooth' });
    await whenTerrainSettled();
    const document = store().document;
    const committedHash = getTerrainRuntime().hash;
    const committedData = getTerrainRuntime().grid!.data.slice();
    const history = store().past.length;

    previewStretch(8);
    await whenTerrainSettled();
    expect(getTerrainRuntime().hash).not.toBe(committedHash);

    cancelStretchPreview();
    await whenTerrainSettled();

    const restored = getTerrainRuntime();
    expect(restored.stretchPreview).toBeNull();
    expect(restored.hash).toBe(committedHash);
    expect(restored.grid!.data).toEqual(committedData);
    expect(store().document).toBe(document);
    expect(store().past).toHaveLength(history);
    // The applied history still works: Undo removes the Smooth, not a preview.
    undoTerrainEdit();
    await whenTerrainSettled();
    expect(getTerrainRuntime().edits).toHaveLength(0);
  });

  it('re-derives live from the valley globals and the feature size', async () => {
    const kernel = fakeKernel();
    await start(kernel);

    previewStretch(4);
    await whenTerrainSettled();
    const first = getTerrainRuntime().hash;

    // Feature size is the draft's (the screens' Stretch reads it).
    updateSource({ featureSize: 8 });
    await whenTerrainSettled();
    expect(getTerrainRuntime().stretchPreview).toBe(8);
    expect(kernel.edits.at(-1)).toMatchObject({ kind: 'stretch', divisor: 8 });
    const stretched = getTerrainRuntime().hash;
    expect(stretched).not.toBe(first);

    // The valley globals are scene settings: editing one updates the preview
    // and the document edit it would commit.
    updateValley({ width: 500 });
    await whenTerrainSettled();
    expect(store().document.settings.valley_width).toBe(500);
    expect(getTerrainRuntime().valley.width).toBe(500);
    expect(kernel.edits.at(-1)).toMatchObject({
      kind: 'stretch',
      divisor: 8,
      valley: { width: 500 },
    });
    expect(getTerrainRuntime().hash).not.toBe(stretched);

    // Apply commits the latest parameters.
    applyStretchPreview();
    await whenTerrainSettled();
    expect(store().document.terrain.edits.at(-1)).toMatchObject({
      kind: 'stretch',
      divisor: 8,
      valley: { width: 500 },
    });
  });

  it('derives the colour map from the preview grid, and Apply does not rebuild it', async () => {
    const colors = fakeColorKernel();
    setColorMapsKernel(colors);
    await start(fakeKernel());
    await whenColorMapsSettled();
    const committedMaps = getColorMaps().maps;
    expect(committedMaps?.grid).toBe(getTerrainRuntime().grid);
    const callsBefore = colors.colors;

    previewStretch(4);
    await whenTerrainSettled();
    await whenColorMapsSettled();

    const previewMaps = getColorMaps().maps;
    expect(previewMaps?.grid).toBe(getTerrainRuntime().grid);
    expect(previewMaps).not.toBe(committedMaps);
    // The colour pass ran again, for the stretched grid.
    expect(colors.colors).toBe(callsBefore + 1);

    applyStretchPreview();
    await whenTerrainSettled();
    await whenColorMapsSettled();

    // Apply keeps the very maps the preview showed: the grid did not change.
    expect(getColorMaps().maps).toBe(previewMaps);
    expect(colors.colors).toBe(callsBefore + 1);
  });

  it('ends a preview when another terrain edit runs', async () => {
    const kernel = fakeKernel();
    await start(kernel);
    previewStretch(4);
    await whenTerrainSettled();
    expect(getTerrainRuntime().stretchPreview).toBe(4);

    applyTerrainEdit({ kind: 'smooth' });
    await whenTerrainSettled();
    expect(getTerrainRuntime().stretchPreview).toBeNull();
    // Only the Smooth is in the log: the preview was never committed.
    expect(store().document.terrain.edits).toEqual([{ kind: 'smooth' }]);
  });
});
