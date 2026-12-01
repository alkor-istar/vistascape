/**
 * Enhanced, non-destructive Stretch (`nonDestructiveStretch`).
 *
 * A persistent `terrain.stretch` parameter is replayed as one temporary
 * `stretch` edit at the log position it was set at, so the derived grid (and every map,
 * export and tool that reads it) is warped while `terrain.edits` and Undo stay
 * untouched. It applies in Classic too, where the destructive preview is
 * refused while it is set.
 */
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';

import { DEFAULT_FEATURE_SETTINGS, setFeatureSettings } from '@/app/featureSettings';
import { MemoryBlobStore } from '@/io/blobStore';
import { resolveFeatures } from '@/render/features';
import { createDefaultDocument, migrateDocument } from '@/scene/document';
import { documentFromNative, documentToNative } from '@/scene/native';
import { useSceneStore } from '@/scene/store';
import type { TerrainEdit, TerrainGrid, TerrainKernel } from '@/scene/terrain';
import {
  clearStretch,
  applyTerrainEdit,
  generateTerrain,
  getTerrainRuntime,
  previewStretch,
  redoTerrainEdit,
  resetTerrainRuntime,
  setStretch,
  setTerrainFeatureOverride,
  setTerrainKernel,
  undoTerrainEdit,
  updateValley,
  whenTerrainSettled,
} from '@/scene/terrainRuntime';
import { CreationScreen } from '@/screens/CreationScreen';
import { ManipulationScreen } from '@/screens/ManipulationScreen';

import { renderWithTheme } from './helpers';

/** A kernel whose grid records every edit, with a distinct cell per kind. */
function fakeKernel(): TerrainKernel & { edits: TerrainEdit[] } {
  const edits: TerrainEdit[] = [];
  const base = (): TerrainGrid => {
    const data = new Int16Array(10 * 10);
    for (let index = 0; index < data.length; index += 1) data[index] = 100 + ((index * 7) % 50);
    return { width: 8, height: 8, data };
  };
  return {
    edits,
    async generate(): Promise<TerrainGrid> {
      return base();
    },
    async applyEdit(current: TerrainGrid, _seed: number, edit: TerrainEdit): Promise<TerrainGrid> {
      edits.push(edit);
      const data = current.data.slice();
      if (edit.kind === 'stretch') {
        data[1] = (data[1] ?? 0) + edit.divisor + edit.valley.width;
      } else {
        data[0] = (data[0] ?? 0) + 1;
      }
      return { width: current.width, height: current.height, data };
    },
  };
}

const ENABLED = resolveFeatures(true, { nonDestructiveStretch: true });

function store() {
  return useSceneStore.getState();
}

async function start(kernel: TerrainKernel): Promise<void> {
  setTerrainKernel(kernel);
  generateTerrain();
  await whenTerrainSettled();
}

afterEach(() => {
  setTerrainKernel(null);
  setTerrainFeatureOverride(null);
  setFeatureSettings(DEFAULT_FEATURE_SETTINGS);
  store().replaceDocument(createDefaultDocument());
  resetTerrainRuntime();
});

describe('non-destructive Stretch — Enhanced derived parameter', () => {
  it('warps the derived grid without touching the edit log or undo history', async () => {
    setTerrainFeatureOverride(ENABLED);
    const kernel = fakeKernel();
    await start(kernel);
    const edits = store().document.terrain.edits;
    const baseline = getTerrainRuntime().hash;
    const history = store().past.length;

    setStretch(4);
    await whenTerrainSettled();

    const runtime = getTerrainRuntime();
    expect(store().document.terrain.stretch).toMatchObject({ divisor: 4 });
    // The document's log is the same array and stays empty.
    expect(store().document.terrain.edits).toBe(edits);
    expect(edits).toHaveLength(0);
    // The kernel replayed the temporary stretch; the runtime mirrors it.
    expect(kernel.edits.at(-1)).toMatchObject({ kind: 'stretch', divisor: 4 });
    expect(runtime.stretch).toMatchObject({ divisor: 4 });
    expect(runtime.stretchApplied).toBe(true);
    expect(runtime.hash).not.toBe(baseline);
    // One undoable document edit, not a log entry.
    expect(store().past).toHaveLength(history + 1);
  });

  it('re-derives when the divisor changes and when the field is cleared', async () => {
    setTerrainFeatureOverride(ENABLED);
    const kernel = fakeKernel();
    await start(kernel);
    const baseline = getTerrainRuntime().hash;

    setStretch(4);
    await whenTerrainSettled();
    const four = getTerrainRuntime().hash;

    setStretch(8);
    await whenTerrainSettled();
    const eight = getTerrainRuntime().hash;
    expect(eight).not.toBe(four);
    expect(kernel.edits.at(-1)).toMatchObject({ kind: 'stretch', divisor: 8 });

    // The valley model is a live scene setting: its change re-warps the same
    // landscape without another edit-log entry.
    updateValley({ width: 500 });
    await whenTerrainSettled();
    const wider = getTerrainRuntime().hash;
    expect(wider).not.toBe(eight);
    expect(kernel.edits.at(-1)).toMatchObject({
      kind: 'stretch',
      divisor: 8,
      valley: { width: 500 },
    });
    expect(store().document.terrain.edits).toHaveLength(0);

    clearStretch();
    await whenTerrainSettled();
    const restored = getTerrainRuntime();
    expect(store().document.terrain.stretch).toBeUndefined();
    expect(restored.stretch).toBeNull();
    expect(restored.stretchApplied).toBe(false);
    expect(restored.hash).toBe(baseline);
    expect(store().document.terrain.edits).toHaveLength(0);
  });

  it('undoes and redoes the parameter as one history step', async () => {
    setTerrainFeatureOverride(ENABLED);
    const kernel = fakeKernel();
    await start(kernel);
    const baseline = getTerrainRuntime().hash;
    const history = store().past.length;

    setStretch(4);
    await whenTerrainSettled();
    const stretched = getTerrainRuntime().hash;
    expect(store().past).toHaveLength(history + 1);

    undoTerrainEdit();
    await whenTerrainSettled();
    expect(store().document.terrain.stretch).toBeUndefined();
    expect(getTerrainRuntime().hash).toBe(baseline);
    expect(getTerrainRuntime().stretchApplied).toBe(false);
    expect(store().past).toHaveLength(history);

    redoTerrainEdit();
    await whenTerrainSettled();
    expect(store().document.terrain.stretch).toMatchObject({ divisor: 4 });
    expect(getTerrainRuntime().hash).toBe(stretched);
    expect(getTerrainRuntime().stretchApplied).toBe(true);
  });

  it('applies the stored field in Classic too, so a file shows one landscape', async () => {
    const kernel = fakeKernel();
    await start(kernel);
    const baseline = getTerrainRuntime().hash;

    // A Classic session opening a document saved in Enhanced.
    store().update((draft) => {
      draft.terrain.stretch = { divisor: 4 };
    });
    await whenTerrainSettled();

    expect(getTerrainRuntime().hash).not.toBe(baseline);
    expect(getTerrainRuntime().stretchApplied).toBe(true);
    expect(kernel.edits.at(-1)).toMatchObject({ kind: 'stretch', divisor: 4 });
  });

  it('refuses a Classic stretch preview while a persistent stretch is set', async () => {
    const kernel = fakeKernel();
    await start(kernel);
    store().update((draft) => {
      draft.terrain.stretch = { divisor: 4 };
    });
    await whenTerrainSettled();
    previewStretch(8);
    expect(getTerrainRuntime().stretchPreview).toBeNull();
    clearStretch();
    await whenTerrainSettled();
    previewStretch(8);
    expect(getTerrainRuntime().stretchPreview).toBe(8);
  });

  it('drops an armed Classic preview when the non-destructive mode turns on', async () => {
    await start(fakeKernel());
    previewStretch(4);
    await whenTerrainSettled();
    expect(getTerrainRuntime().stretchPreview).toBe(4);
    setTerrainFeatureOverride(ENABLED);
    expect(getTerrainRuntime().stretchPreview).toBeNull();
    await whenTerrainSettled();
  });

  it('replays the stretch at its log position, not after later edits', async () => {
    setTerrainFeatureOverride(ENABLED);
    const kernel = fakeKernel();
    await start(kernel);
    applyTerrainEdit({ kind: 'smooth' } as TerrainEdit);
    await whenTerrainSettled();
    setStretch(4);
    expect(store().document.terrain.stretch).toEqual({ divisor: 4, afterEdit: 1 });
    applyTerrainEdit({ kind: 'erode' } as TerrainEdit);
    await whenTerrainSettled();

    const kinds = kernel.edits.slice(-3).map((edit) => edit.kind);
    expect(kinds).toEqual(['smooth', 'stretch', 'erode']);
    expect(store().document.terrain.edits.map((edit) => edit.kind)).toEqual(['smooth', 'erode']);
  });

  it('reads a stretch without a position as after every edit', async () => {
    const kernel = fakeKernel();
    await start(kernel);
    applyTerrainEdit({ kind: 'smooth' } as TerrainEdit);
    store().update((draft) => {
      draft.terrain.stretch = { divisor: 2 };
    });
    await whenTerrainSettled();
    expect(kernel.edits.slice(-2).map((edit) => edit.kind)).toEqual(['smooth', 'stretch']);
  });

  it('round-trips the parameter through .vscape and drops junk on load', async () => {
    const document = createDefaultDocument();
    document.terrain.stretch = { divisor: 8 };

    const bytes = await documentToNative(document, new MemoryBlobStore());
    const parsed = await documentFromNative(bytes, new MemoryBlobStore());
    expect(parsed.terrain.stretch).toEqual({ divisor: 8 });

    document.terrain.stretch = { divisor: 8, afterEdit: 2 };
    const positioned = await documentFromNative(
      await documentToNative(document, new MemoryBlobStore()),
      new MemoryBlobStore(),
    );
    expect(positioned.terrain.stretch).toEqual({ divisor: 8, afterEdit: 2 });

    // A malformed divisor is not a feature size: migration drops it.
    const junk = migrateDocument({
      ...document,
      terrain: { ...document.terrain, stretch: { divisor: 3 } },
    });
    expect(junk.terrain.stretch).toBeUndefined();
  });
});

describe('non-destructive Stretch — UI', () => {
  it('writes and clears the document field from the Stretch control', async () => {
    setTerrainFeatureOverride(ENABLED);
    const kernel = fakeKernel();
    setTerrainKernel(kernel);
    const user = userEvent.setup();
    const creation = renderWithTheme(<CreationScreen />);
    await user.click(screen.getByTestId('generate'));
    await waitFor(() => expect(getTerrainRuntime().grid).not.toBeNull());
    creation.unmount();

    renderWithTheme(<ManipulationScreen />);
    await user.click(screen.getByTestId('feature-size-4'));
    await user.click(screen.getByTestId('stretch-set'));

    expect(store().document.terrain.stretch).toMatchObject({ divisor: 4 });
    expect(store().document.terrain.edits).toHaveLength(0);
    await waitFor(() => expect(screen.getByTestId('stretch-note')).toBeInTheDocument());
    await whenTerrainSettled();
    expect(kernel.edits.at(-1)).toMatchObject({ kind: 'stretch', divisor: 4 });

    await user.click(screen.getByTestId('stretch-clear'));
    expect(store().document.terrain.stretch).toBeUndefined();
    expect(screen.queryByTestId('stretch-note')).toBeNull();
  });
});
