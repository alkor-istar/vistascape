// @vitest-environment node
/**
 * Script `VerticalScale k` is the landscape's new total scale (pending T12).
 *
 * The renderer's action rescales the stored rows by `k / fec`,
 * where `fec` is the scale the rows already carry (copied from the file
 * header by the loader), so `VerticalScale 2` on Half Moon Bay — whose rows
 * are baked at 2 — changes nothing. VistaScape keeps those rows baked at
 * `importV4s.applied.verticalScale` and the renderer multiplies them by
 * `settings.vertical_scale`, so the setter stores `k / applied`
 * (docs/formats/v4s.md, "Non-destructive vertical scale").
 */
import { beforeAll, describe, expect, it } from 'vitest';

import { MemoryBlobStore } from '@/io/blobStore';
import { createDefaultDocument, type SceneDocument } from '@/scene/document';
import { runScript } from '@/scene/script/interpreter';
import { createSceneStore } from '@/scene/store';
import {
  containerBytesFromDocument,
  documentFromV4s,
  parseContainer,
  setTextureTableKernel,
} from '@/scene/v4s';
import { setTotalVerticalScale, totalVerticalScale } from '@/scene/verticalScale';

import { loadKernel } from './helpers/kernel';

const header = 'Vista Script File\n\n';

beforeAll(async () => {
  const kernel = await loadKernel();
  setTextureTableKernel({
    parseTextureTable: async (data) => kernel.parseTextureTable(data),
    decodeTextureBlob: async (data, slot, sectionStart) =>
      kernel.decodeTextureBlob(data, slot, sectionStart),
    textureMips: async (data, width, height) => kernel.textureMips(data, width, height),
  });
});
const VALUES = [10, -20, 30, 40, -0x8000, 60, 70, 80, 90];

/** A document whose rows are baked at `scale`, as opening such a `.V4S` gives. */
async function importedAt(
  scale: number,
): Promise<{ document: SceneDocument; blobs: MemoryBlobStore }> {
  const kernel = await loadKernel();
  const source = new MemoryBlobStore();
  const blobId = await source.put(new Uint8Array(new Int16Array(VALUES).buffer));
  const original = createDefaultDocument();
  original.settings.grid_size = [3, 3];
  original.terrain = {
    source: {
      kind: 'imported',
      blobId,
      width: 3,
      height: 3,
      minElevation: Math.min(...VALUES),
      maxElevation: Math.max(...VALUES),
    },
    edits: [],
  };
  // Export bakes the scale into the rows and records it in the header.
  original.settings.vertical_scale = scale;
  const bytes = kernel.writeV4s(await containerBytesFromDocument(original, source));
  const blobs = new MemoryBlobStore();
  const document = await documentFromV4s(parseContainer(kernel.parseV4s(bytes)), blobs);
  return { document, blobs };
}

async function headerScale(document: SceneDocument, blobs: MemoryBlobStore): Promise<number> {
  const kernel = await loadKernel();
  const bytes = kernel.writeV4s(await containerBytesFromDocument(document, blobs));
  return Number(parseContainer(kernel.parseV4s(bytes)).meta.header.vertical_scale);
}

describe('script VerticalScale (T12)', () => {
  it('is a no-op on a scene already baked at the same scale (HMB: VerticalScale 2)', async () => {
    const { document, blobs } = await importedAt(2);
    expect(document.importV4s?.applied?.verticalScale).toBe(2);
    expect(document.settings.vertical_scale).toBe(1);

    const store = createSceneStore(document);
    const result = await runScript(`${header}VerticalScale 2\n`, store);
    expect(result.errors).toBe(0);
    const after = store.getState().document;
    // The renderer's factor over the baked rows.
    expect(after.settings.vertical_scale).toBe(1);
    // The export still records the total the rows carry.
    expect(await headerScale(after, blobs)).toBe(2);
  });

  it('rescales relative to the baked scale (applied 2, VerticalScale 4 → factor 2)', async () => {
    const { document, blobs } = await importedAt(2);
    const store = createSceneStore(document);
    await runScript(`${header}VerticalScale 4\n`, store);
    const after = store.getState().document;
    expect(after.settings.vertical_scale).toBe(2);
    expect(await headerScale(after, blobs)).toBe(4);

    // A second set is again a total, not cumulative: 1.5 → factor 0.75.
    await runScript(`${header}VerticalScale 1.5\n`, store);
    expect(store.getState().document.settings.vertical_scale).toBe(0.75);

    // Each command is one undo step.
    store.getState().undo();
    expect(store.getState().document.settings.vertical_scale).toBe(2);
    store.getState().undo();
    expect(store.getState().document.settings.vertical_scale).toBe(1);
  });

  it('is absolute on a landscape with no baked scale (fresh fractal)', async () => {
    const store = createSceneStore();
    expect(store.getState().document.importV4s).toBeNull();
    await runScript(`${header}VerticalScale 2.5\n`, store);
    expect(store.getState().document.settings.vertical_scale).toBe(2.5);
  });
});

/** The exported elevation rows and header scale, optionally from a derived grid. */
async function exported(
  document: SceneDocument,
  blobs: MemoryBlobStore,
  grid?: { width: number; height: number; data: Int16Array },
): Promise<{ scale: number; rows: number[] }> {
  const kernel = await loadKernel();
  const bytes = kernel.writeV4s(
    await containerBytesFromDocument(document, blobs, grid ? { grid } : undefined),
  );
  const parsed = parseContainer(kernel.parseV4s(bytes));
  const heights = parsed.grids.find((entry) => entry.name === 'heights');
  const data = heights ? heights.data : new Uint8Array();
  const rows = Array.from(new Int16Array(data.slice().buffer, 0, data.byteLength >> 1));
  return { scale: Number(parsed.meta.header.vertical_scale), rows };
}

describe('Manipulation Vertical scale field (T12 residual)', () => {
  it('shows the total and makes a typed value the new total, like 0x4c1', async () => {
    const { document, blobs } = await importedAt(2);
    // The rows the loaded file carries (already baked at 2).
    const loaded = (await exported(document, blobs)).rows;
    expect(totalVerticalScale(document)).toBe(2);

    // Typing the current total is a no-op: the export stays byte-identical.
    const store = createSceneStore(document);
    store.getState().update((draft) => setTotalVerticalScale(draft, 2));
    expect(store.getState().document.settings.vertical_scale).toBe(1);

    // Typing 3 rescales the stored rows by 3/2 (the renderer's k/fec) and the
    // header records the total 3; the edit log is untouched.
    store.getState().update((draft) => setTotalVerticalScale(draft, 3));
    const after = store.getState().document;
    expect(after.settings.vertical_scale).toBe(1.5);
    expect(after.terrain.edits).toHaveLength(0);
    expect(totalVerticalScale(after)).toBe(3);
    const saved = await exported(after, blobs);
    expect(saved.scale).toBe(3);
    expect(saved.rows).toEqual(loaded.map((z) => (z === -0x8000 ? z : Math.trunc(z * 1.5))));

    // Save → reopen: the rows are not rescaled again and the field shows 3.
    const kernel = await loadKernel();
    const reopenedBlobs = new MemoryBlobStore();
    const reopened = await documentFromV4s(
      parseContainer(
        kernel.parseV4s(kernel.writeV4s(await containerBytesFromDocument(after, blobs))),
      ),
      reopenedBlobs,
    );
    expect(reopened.settings.vertical_scale).toBe(1);
    expect(totalVerticalScale(reopened)).toBe(3);
    const again = await exported(reopened, reopenedBlobs);
    expect(again).toEqual(saved);
  });

  it('folds a legacy destructive verticalScale edit into the header total', async () => {
    const { document, blobs } = await importedAt(2);
    const loaded = (await exported(document, blobs)).rows;
    // A document saved before the field became the setting: the edit log
    // carries a ×2 rescale, already replayed into the derived grid.
    document.terrain.edits = [{ kind: 'verticalScale', factor: 2 }];
    const derived = {
      width: 1,
      height: 1,
      data: Int16Array.from(loaded, (z) => (z === -0x8000 ? z : Math.trunc(z * 2))),
    };
    expect(totalVerticalScale(document)).toBe(4);
    const legacy = await exported(document, blobs, derived);
    expect(legacy.scale).toBe(4);
    expect(legacy.rows).toEqual(Array.from(derived.data));

    // Setting a total divides the edit out too: 8 → render factor 2.
    setTotalVerticalScale(document, 8);
    expect(document.settings.vertical_scale).toBe(2);
    const scaled = await exported(document, blobs, derived);
    expect(scaled.scale).toBe(8);
    expect(scaled.rows).toEqual(
      Array.from(derived.data, (z) => (z === -0x8000 ? z : Math.trunc(z * 2))),
    );
  });
});
