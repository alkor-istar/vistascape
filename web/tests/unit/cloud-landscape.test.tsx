/**
 * The Sky screen's *Landscape → Cloud* button (pending row A7): the Cloud
 * Texture dialog's `0x7d5` handler (docs/architecture.md rule 7.5), a
 * height-grid → density-bitmap resample with the stored elevation
 * range.
 *
 * The kernel's byte maths is pinned in Rust (`atmosphere::tests`,
 * `tests/m5_atmosphere.rs`) and through the wasm export in
 * `cloud-pattern.test.ts`; these cases cover the screen: the button lives
 * beside *Generate*, converts the derived landscape with the stored (loader)
 * range while it applies, stores the bytes as the pattern blob in one undo
 * step, and refreshes the pattern in use.
 */
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MemoryBlobStore, setSceneBlobStore } from '@/io/blobStore';
import { SkyScreen } from '@/screens/SkyScreen';
import { landscapeCloudRange } from '@/scene/cloudPattern';
import { createDefaultDocument, type SceneDocument, type V4sImport } from '@/scene/document';
import { useSceneStore } from '@/scene/store';
import type { TerrainGrid, TerrainKernel } from '@/scene/terrain';
import {
  generateTerrain,
  resetTerrainRuntime,
  setTerrainKernel,
  whenTerrainSettled,
} from '@/scene/terrainRuntime';

import { renderWithTheme } from './helpers';

/** The kernel calls the screen makes, recorded by the mocked client. */
const recorder = vi.hoisted(() => ({
  calls: [] as { width: number; height: number; min: number; max: number }[],
}));

vi.mock('@/kernel/singleton', () => ({
  getKernelClient: () => ({
    cloudFromLandscape: async (
      grid: { width: number; height: number },
      minElevation: number,
      maxElevation: number,
    ) => {
      recorder.calls.push({
        width: grid.width,
        height: grid.height,
        min: minElevation,
        max: maxElevation,
      });
      // A recognisable pattern: the screen only has to store these bytes.
      const pattern = new Uint8Array(256 * 256);
      pattern.fill(0x5a);
      return pattern;
    },
  }),
  installDebugHandle: () => {},
}));

/**
 * A deterministic landscape: a 2 × 2 working grid in a 4 × 4 buffer (stride
 * 4). Its non-zero heights are 5..200, so `gridRange` reports 5..200 (the
 * scan ignores 0 like the expected one).
 */
const terrainKernel: TerrainKernel = {
  async generate(): Promise<TerrainGrid> {
    const data = new Int16Array(4 * 4);
    data[0] = 10; // (0, 0)
    data[1] = 20; // (0, 1)
    data[4] = 5; // (1, 0)
    data[5] = 200; // (1, 1)
    return { width: 2, height: 2, data };
  },
  async applyEdit(grid: TerrainGrid): Promise<TerrainGrid> {
    return grid;
  },
};

/** A landscape imported from a `.V4S` with a settings block. */
function loadedDocument(loaderRange: [number, number] = [1, 240]): SceneDocument {
  const document = createDefaultDocument();
  document.terrain = {
    source: {
      kind: 'imported',
      blobId: 'grid',
      width: 560,
      height: 560,
      minElevation: 111,
      maxElevation: 2502,
    },
    edits: [],
  };
  // Only the range matters here; the rest is opaque `.V4S` round-trip state.
  document.importV4s = { loaderRange } as V4sImport;
  return document;
}

afterEach(() => {
  setTerrainKernel(null);
  setSceneBlobStore(null);
  resetTerrainRuntime();
  recorder.calls.length = 0;
  useSceneStore.getState().replaceDocument(createDefaultDocument());
});

describe('Landscape → Cloud elevation range', () => {
  it('uses the loader’s stale range while it applies, else the live range', () => {
    expect(landscapeCloudRange(loadedDocument(), [0, 100])).toEqual([1, 240]);
    // A vertical scale rescans the landscape (the globals are the scaled
    // grid's), so the live range applies.
    const scaled = loadedDocument();
    scaled.settings.vertical_scale = 2;
    expect(landscapeCloudRange(scaled, [0, 200])).toEqual([0, 200]);
    // A generated landscape was scanned: its own range.
    expect(landscapeCloudRange(createDefaultDocument(), [5, 200])).toEqual([5, 200]);
  });
});

describe('Sky screen: Landscape → Cloud (A7)', () => {
  it('sits beside Generate and is disabled until a landscape exists', () => {
    renderWithTheme(<SkyScreen />);
    const generate = screen.getByRole('button', { name: 'Generate' });
    const convert = screen.getByRole('button', { name: 'Landscape → Cloud' });
    expect(convert.parentElement).toBe(generate.parentElement);
    expect(generate.nextElementSibling).toBe(convert);
    // A fresh document has no derived grid yet.
    expect(convert).toBeDisabled();
  });

  it('stores the converted landscape as the pattern blob in one undo step', async () => {
    const blobs = new MemoryBlobStore();
    setSceneBlobStore(blobs);
    setTerrainKernel(terrainKernel);
    const user = userEvent.setup();
    renderWithTheme(<SkyScreen />);

    await act(async () => {
      generateTerrain();
      await whenTerrainSettled();
    });

    const convert = screen.getByRole('button', { name: 'Landscape → Cloud' });
    expect(convert).toBeEnabled();
    const pastBefore = useSceneStore.getState().past.length;

    await user.click(convert);
    await waitFor(() =>
      expect(useSceneStore.getState().document.cloudPatternBlobId).not.toBeNull(),
    );

    // The derived grid and its own range reached the kernel (no stored pair).
    expect(recorder.calls).toEqual([{ width: 2, height: 2, min: 5, max: 200 }]);

    // The bytes live in the blob store, 65 536 of them.
    const id = useSceneStore.getState().document.cloudPatternBlobId!;
    const density = await blobs.get(id);
    expect(density).toHaveLength(256 * 256);
    expect(new Set(density)).toEqual(new Set([0x5a]));

    // One undoable edit, and the pattern in use is the new blob.
    expect(useSceneStore.getState().past.length).toBe(pastBefore + 1);
    expect(screen.getByLabelText('Cloud pattern')).toHaveTextContent('Loaded pattern');

    act(() => useSceneStore.getState().undo());
    expect(useSceneStore.getState().document.cloudPatternBlobId).toBeNull();
    expect(screen.getByLabelText('Cloud pattern')).toHaveTextContent('Generated (startup pattern)');
  });
});
