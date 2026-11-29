// @vitest-environment node
/**
 * W8: the exported `.V4S` colour map cliff-slots a steep beach like the render.
 *
 * The save-time cliff pass skips only water1-5, so a **beach** cell (0x32)
 * steeper than `cliff_threshold` becomes a cliff slot (0x2e..=0x31). The
 * derived colour map already holds that post-cliff slot; the export must
 * prefer it over the runtime water overlay's beach byte instead of writing
 * 0x32 back (the pre-W8 symptom).
 */
import { describe, expect, it } from 'vitest';

import { MemoryBlobStore } from '@/io/blobStore';
import { createDefaultDocument } from '@/scene/document';
import type { TerrainGrid } from '@/scene/terrain';
import { containerBytesFromDocument, documentFromV4s, parseContainer } from '@/scene/v4s';

import { buildSyntheticScene, gridFrom } from './helpers/legacyScene';

const BEACH = 0x32;
const CLIFF = 0x2e;
const WATER = 0x33;
const LAND = 0x28;

/** The low bytes of a container's colour-map section. */
function savedSlots(container: Awaited<ReturnType<typeof containerBytesFromDocument>>): Uint8Array {
  const parsed = parseContainer(container);
  const colormap = parsed.grids.find((entry) => entry.name === 'colormap');
  if (!colormap) throw new Error('the file carries no colour map');
  const slots = new Uint8Array(colormap.width * colormap.height);
  for (let index = 0; index < slots.length; index += 1) {
    slots[index] = colormap.data[index * 2] ?? 0;
  }
  return slots;
}

/** A 4 × 4 landscape with 6 × 6 buffer samples. */
function terrain(): TerrainGrid {
  return gridFrom(4, 4, (col, row) => (row < 2 ? 0 : 100 + col * 20));
}

/** Index of a buffer cell in the colour map. */
function sample(col: number, row: number): number {
  return row * 6 + col;
}

/**
 * A scene whose imported colour map is the pre-save map: a flat beach, a steep
 * beach and a water cell, over land.
 */
async function importedScene() {
  const grid = terrain();
  const colorMap = new Uint8Array(6 * 6).fill(LAND);
  colorMap[sample(1, 2)] = BEACH;
  colorMap[sample(2, 2)] = BEACH;
  colorMap[sample(3, 3)] = WATER;
  const scene = await buildSyntheticScene({
    grid,
    colorMap,
    sections: { colormap: true },
  });
  const blobs = new MemoryBlobStore();
  const document = await documentFromV4s(scene.parsed, blobs);
  expect(document.importV4s?.colormapBlobId).toBeTruthy();
  return { grid, document, blobs };
}

describe('W8: the exported colour map cliff-slots a steep beach', () => {
  it('writes the derived cliff slot over the overlay’s beach byte', async () => {
    const { grid, document, blobs } = await importedScene();
    // The runtime overlay says "beach" on both shore cells; the derived map
    // already cliffed the steep one.
    const water = new Uint8Array(6 * 6);
    water[sample(1, 2)] = BEACH;
    water[sample(2, 2)] = BEACH;
    water[sample(3, 3)] = WATER;
    const derived = new Uint8Array(6 * 6).fill(LAND);
    derived[sample(1, 2)] = BEACH;
    derived[sample(2, 2)] = CLIFF;
    derived[sample(3, 3)] = WATER;

    const exported = savedSlots(
      await containerBytesFromDocument(document, blobs, {
        grid,
        waterSlots: water,
        colorMap: derived,
      }),
    );
    expect(exported[sample(1, 2)]).toBe(BEACH);
    expect(exported[sample(2, 2)]).toBe(CLIFF);
    expect(exported[sample(3, 3)]).toBe(WATER);
    expect(exported[sample(0, 0)]).toBe(LAND);
  });

  it('keeps the beach when no derived map is passed (the pre-W8 path)', async () => {
    const { grid, document, blobs } = await importedScene();
    const water = new Uint8Array(6 * 6);
    water[sample(2, 2)] = BEACH;

    const exported = savedSlots(
      await containerBytesFromDocument(document, blobs, { grid, waterSlots: water }),
    );
    expect(exported[sample(2, 2)]).toBe(BEACH);
  });

  it('keeps a beach whose derived slot is not a cliff', async () => {
    const { grid, document, blobs } = await importedScene();
    const water = new Uint8Array(6 * 6);
    water[sample(2, 2)] = BEACH;
    // A non-cliff derived slot (a land slot) does not win over the overlay.
    const derived = new Uint8Array(6 * 6).fill(LAND);

    const exported = savedSlots(
      await containerBytesFromDocument(document, blobs, {
        grid,
        waterSlots: water,
        colorMap: derived,
      }),
    );
    expect(exported[sample(2, 2)]).toBe(BEACH);
  });

  it('builds a fresh colour map with the derived slots when none is stored', async () => {
    // No imported colour map: the section is built from the live derived map,
    // the other export path.
    const grid = terrain();
    const document = createDefaultDocument();
    document.importV4s = null;
    const water = new Uint8Array(6 * 6);
    water[sample(1, 2)] = BEACH;
    water[sample(2, 2)] = BEACH;
    const derived = new Uint8Array(6 * 6).fill(LAND);
    derived[sample(1, 2)] = BEACH;
    derived[sample(2, 2)] = CLIFF;

    const exported = savedSlots(
      await containerBytesFromDocument(document, new MemoryBlobStore(), {
        grid,
        waterSlots: water,
        colorMap: derived,
      }),
    );
    expect(exported[sample(0, 0)]).toBe(derived[sample(0, 0)]);
    expect(exported[sample(1, 2)]).toBe(BEACH);
    expect(exported[sample(2, 2)]).toBe(CLIFF);
  });
});
