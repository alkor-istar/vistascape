// @vitest-environment node
/**
 * The water tools, the sea-level clicks and the `.V4S` water round trip with
 * the real kernel (M4–M7 review W2–W6, W9, W11).
 *
 * The renderer's G3 saves are not part of the published tree; these tests use
 * a small synthetic slope whose heights are known at every cell, then compare
 * the tools' output with a direct kernel run on the same grid. That pins the
 * replay convention (a tool result is recorded in raw metres and replays after
 * the sea) without depending on a reference render.
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import { MemoryBlobStore, setSceneBlobStore } from '@/io/blobStore';
import { applyWaterClick } from '@/screens/topo/placement';
import { createDefaultDocument, type SceneDocument } from '@/scene/document';
import { useSceneStore } from '@/scene/store';
import type { TerrainGrid, TerrainKernel } from '@/scene/terrain';
import {
  getTerrainRuntime,
  linesForGrid,
  resetTerrainRuntime,
  setSeaLevel,
  setTerrainKernel,
  terrainScriptHooks,
  whenTerrainSettled,
} from '@/scene/terrainRuntime';
import { makeLakeAt, resetWaterTools, setWaterToolPrompter } from '@/scene/waterTools';
import { containerBytesFromDocument, documentFromV4s, parseContainer } from '@/scene/v4s';

import { loadKernel, loadTerrainKernel } from './helpers/kernel';
import { buildSyntheticScene, gridFrom } from './helpers/legacyScene';

let kernel: TerrainKernel;

beforeAll(async () => {
  kernel = await loadTerrainKernel();
});

afterEach(() => {
  resetWaterTools();
  setTerrainKernel(null);
  setSceneBlobStore(null);
  useSceneStore.getState().replaceDocument(createDefaultDocument());
  resetTerrainRuntime();
});

function store() {
  return useSceneStore.getState();
}

/** Parse a `.V4S` into a document over a fresh blob store. */
async function importBytes(bytes: Uint8Array): Promise<{
  document: SceneDocument;
  blobs: MemoryBlobStore;
}> {
  const glue = await loadKernel();
  const blobs = new MemoryBlobStore();
  const document = await documentFromV4s(parseContainer(glue.parseV4s(bytes)), blobs);
  return { document, blobs };
}

const W = 12;
const H = 12;
const SPACING = 30;

/** A slope: columns 0..13 rise by 15 m each, rows are flat. */
function slope(): TerrainGrid {
  return gridFrom(W, H, (col) => 40 + col * 15);
}

/** The world point at the middle of a cell (30 m cells). */
function cellPoint(col: number, row: number): { x: number; y: number } {
  return { x: col * SPACING + 12, y: row * SPACING + 12 };
}

/** Write a synthetic `.V4S` slope with a land colour map. */
async function openSynthetic(): Promise<{
  document: SceneDocument;
  blobs: MemoryBlobStore;
  base: TerrainGrid;
}> {
  const grid = slope();
  const colorMap = new Uint8Array((W + 2) * (H + 2)).fill(0x28);
  const scene = await buildSyntheticScene({
    grid,
    colorMap,
    sections: { colormap: true },
  });
  const opened = await importBytes(scene.bytes);
  setSceneBlobStore(opened.blobs);
  setTerrainKernel(kernel);
  store().replaceDocument(opened.document);
  await whenTerrainSettled();
  return { ...opened, base: grid };
}

function yesToAll() {
  return {
    lakeLevel: async (level: number) => level,
    accept: async () => true,
    eraseOld: async () => true,
    acceptSea: async () => true,
  };
}

function grid(): TerrainGrid {
  const current = getTerrainRuntime().grid;
  if (!current) throw new Error('no grid');
  return current;
}

function waterCells(slots: Uint8Array | null, range: [number, number] = [0x33, 0x37]): number[] {
  const out: number[] = [];
  if (!slots) return out;
  slots.forEach((slot, index) => {
    if (slot >= range[0] && slot <= range[1]) out.push(index);
  });
  return out;
}

function differing(a: ArrayLike<number>, b: ArrayLike<number>): number {
  expect(a.length).toBe(b.length);
  let count = 0;
  for (let index = 0; index < a.length; index += 1) if (a[index] !== b[index]) count += 1;
  return count;
}

/** The raw height the slope has at a cell. */
function rawHeight(col: number): number {
  return 40 + col * 15;
}

describe('Create lake / Create river from a topo click (D7 §6)', () => {
  it('floods a lake cell for cell, the level prompt defaulting to the clicked height', async () => {
    const { base } = await openSynthetic();
    const asked: number[] = [];
    setWaterToolPrompter({
      ...yesToAll(),
      lakeLevel: async (level) => {
        asked.push(level);
        return level;
      },
    });
    await applyWaterClick('lake', cellPoint(4, 4));
    await whenTerrainSettled();
    expect(asked).toEqual([rawHeight(4)]);
    const direct = await kernel.makeLake!(base, {
      col: 4,
      row: 4,
      level: rawHeight(4),
      cellX: SPACING,
      cellY: SPACING,
      seed: store().document.settings.random_seed,
    });
    expect(differing(grid().data, direct.heights)).toBe(0);
    expect(waterCells(getTerrainRuntime().waterSlots)).toEqual(waterCells(direct.slots));
    // The edits are undoable as one step.
    store().undo();
    await whenTerrainSettled();
    expect(differing(grid().data, base.data)).toBe(0);
  });

  it('walks a river cell for cell and stops arming the tool', async () => {
    const { base } = await openSynthetic();
    setWaterToolPrompter(yesToAll());
    await applyWaterClick('river', cellPoint(2, 2));
    await whenTerrainSettled();
    const direct = await kernel.makeRiver!(base, {
      col: 2,
      row: 2,
      water: new Uint8Array(0),
      cellX: SPACING,
      cellY: SPACING,
      seed: store().document.settings.random_seed,
    });
    expect(differing(grid().data, direct.heights)).toBe(0);
    expect(waterCells(getTerrainRuntime().waterSlots)).toEqual(waterCells(direct.slots));
  });

  it('restores the landscape when the lake is not accepted', async () => {
    const { base } = await openSynthetic();
    setWaterToolPrompter({ ...yesToAll(), accept: async () => false });
    await applyWaterClick('lake', cellPoint(4, 4));
    await whenTerrainSettled();
    expect(store().document.terrain.edits).toEqual([]);
    expect(differing(grid().data, base.data)).toBe(0);
    expect(store().past.length).toBe(0);
  });

  it('offers the clicked height in world metres at a non-1 vertical scale (T17)', async () => {
    const { base } = await openSynthetic();
    useSceneStore.getState().update((document) => {
      document.settings.vertical_scale = 0.5;
    });
    await whenTerrainSettled();
    const asked: number[] = [];
    setWaterToolPrompter({
      ...yesToAll(),
      lakeLevel: async (level) => {
        asked.push(level);
        return level;
      },
    });
    await applyWaterClick('lake', cellPoint(4, 4));
    await whenTerrainSettled();
    // The raw 100 m cell is the drawn 50 m at scale 0.5. The answer is
    // converted back to raw units, so the flood is the raw 100 m lake.
    expect(asked).toEqual([rawHeight(4) * 0.5]);
    const direct = await kernel.makeLake!(base, {
      col: 4,
      row: 4,
      level: rawHeight(4),
      cellX: SPACING,
      cellY: SPACING,
      seed: store().document.settings.random_seed,
    });
    expect(differing(grid().data, direct.heights)).toBe(0);
  });

  it('takes an explicit lake level in world metres at a non-1 scale (T17)', async () => {
    const { base } = await openSynthetic();
    useSceneStore.getState().update((document) => {
      document.settings.vertical_scale = 0.5;
    });
    await whenTerrainSettled();
    setWaterToolPrompter(yesToAll());
    // `MakeLake x y z` is in metres: 50 world is the raw 100 m level.
    await makeLakeAt([4, 4], rawHeight(4) * 0.5);
    await whenTerrainSettled();
    const direct = await kernel.makeLake!(base, {
      col: 4,
      row: 4,
      level: rawHeight(4),
      cellX: SPACING,
      cellY: SPACING,
      seed: store().document.settings.random_seed,
    });
    expect(differing(grid().data, direct.heights)).toBe(0);
  });

  it('replays a lake under a non-1 scale against a direct kernel run (W10)', async () => {
    await openSynthetic();
    useSceneStore.getState().update((document) => {
      document.settings.vertical_scale = 2;
    });
    await whenTerrainSettled();
    setWaterToolPrompter(yesToAll());
    await setSeaLevel(200, { shiftCamera: false });
    const sunk = grid();
    const stride = sunk.width + 2;
    const seaSlots = (getTerrainRuntime().waterSlots ?? new Uint8Array(0)).slice();
    const asked: number[] = [];
    setWaterToolPrompter({
      ...yesToAll(),
      lakeLevel: async (level) => {
        asked.push(level);
        return level;
      },
    });
    await applyWaterClick('lake', cellPoint(4, 4));
    await whenTerrainSettled();
    // The prompt offers the visible height in world metres (raw sunk · 2).
    const clicked = sunk.data[4 * stride + 4] ?? 0;
    expect(asked).toEqual([clicked * 2]);
    // The tool's raw level is the same world height; the sealed carve replays
    // after the raw sink, so the result is the direct run on the sunk grid.
    const direct = await kernel.makeLake!(sunk, {
      col: 4,
      row: 4,
      level: clicked,
      cellX: SPACING,
      cellY: SPACING,
      seed: store().document.settings.random_seed,
    });
    expect(differing(grid().data, direct.heights)).toBe(0);
    const expected = seaSlots.slice();
    for (let index = 0; index < direct.slots.length; index += 1) {
      if (direct.slots[index] !== 0) expected[index] = direct.slots[index]!;
    }
    expect(waterCells(getTerrainRuntime().waterSlots)).toEqual(waterCells(expected));
  });

  it('records a lake under a sea level in raw metres, so the sea is subtracted once', async () => {
    const { base } = await openSynthetic();
    await setSeaLevel(200, { shiftCamera: false });
    const asked: number[] = [];
    setWaterToolPrompter({
      ...yesToAll(),
      lakeLevel: async (level) => {
        asked.push(level);
        return level;
      },
    });
    // Column 12 (raw 220) is 20 m above the raw sea.
    await applyWaterClick('lake', cellPoint(12, 6));
    await whenTerrainSettled();
    // The prompt offers the visible (sunk) height.
    expect(asked).toEqual([rawHeight(12) - 200]);
    // Without the sea, the lake sits where the same raw level puts it.
    store().update((document) => {
      document.settings.sea_level = 0;
    });
    await whenTerrainSettled();
    const direct = await kernel.makeLake!(base, {
      col: 12,
      row: 6,
      level: rawHeight(12),
      cellX: SPACING,
      cellY: SPACING,
      seed: store().document.settings.random_seed,
    });
    expect(differing(grid().data, direct.heights)).toBe(0);
  });
});

describe('Set sea level (D2 §3.1)', () => {
  it('sinks by the clicked height, moves the camera and recomputes the lines', async () => {
    const { document, base } = await openSynthetic();
    const camera = document.settings.camera_position[2];
    const target = document.settings.target_position[2];
    await applyWaterClick('sea-level', cellPoint(2, 4));
    await whenTerrainSettled();
    const settings = store().document.settings;
    expect(settings.sea_level).toBe(rawHeight(2));
    const direct = await kernel.seaLevel!(base, rawHeight(2), settings.random_seed);
    expect(differing(grid().data, direct.heights)).toBe(0);
    expect(settings.camera_position[2]).toBe(camera - rawHeight(2));
    expect(settings.target_position[2]).toBe(target - rawHeight(2));
    const lines = linesForGrid({ ...grid(), data: direct.heights }, 1);
    expect([settings.tree_line, settings.snow_line]).toEqual([lines.treeLine, lines.snowLine]);
    // One undo step restores all of it.
    store().undo();
    expect(store().document.settings.sea_level).toBe(0);
    expect(store().document.settings.camera_position[2]).toBe(camera);
  });

  it('adds the sunk height of the clicked cell to the current level', async () => {
    const { base } = await openSynthetic();
    setWaterToolPrompter(yesToAll());
    await applyWaterClick('sea-level', cellPoint(2, 4));
    await whenTerrainSettled();
    // The sea cell is at the sea floor (0 or 1) now: the water barely moves.
    const shore = grid().data[4 * (grid().width + 2) + 2] ?? 0;
    expect(shore).toBeLessThanOrEqual(1);
    await applyWaterClick('sea-level', cellPoint(2, 4));
    await whenTerrainSettled();
    expect(store().document.settings.sea_level).toBe(rawHeight(2) + shore);

    // A land cell adds its height above the current sea.
    const col = 8;
    const current = store().document.settings.sea_level;
    const land = rawHeight(col) - current;
    expect(land).toBeGreaterThan(0);
    await applyWaterClick('sea-level', cellPoint(col, 6));
    await whenTerrainSettled();
    expect(store().document.settings.sea_level).toBe(rawHeight(col));
    // Still the direct sink the level asks for.
    const direct = await kernel.seaLevel!(
      base,
      rawHeight(col),
      store().document.settings.random_seed,
    );
    expect(differing(grid().data, direct.heights)).toBe(0);
  });

  it('adds the clicked world height at a non-1 scale (W10)', async () => {
    const { base } = await openSynthetic();
    useSceneStore.getState().update((doc) => {
      doc.settings.vertical_scale = 0.5;
    });
    await whenTerrainSettled();
    const cameraZ = store().document.settings.camera_position[2];
    await applyWaterClick('sea-level', cellPoint(2, 4));
    await whenTerrainSettled();
    const settings = store().document.settings;
    // The clicked raw 70 is world 35 at 0.5 — the baked row the expected
    // Scale would have written — so the click adds 35 m, not the raw 70.
    expect(settings.sea_level).toBe(35);
    // The kernel gets the raw sink: round(35 / 0.5) = 70.
    const direct = await kernel.seaLevel!(base, 70, settings.random_seed);
    expect(differing(grid().data, direct.heights)).toBe(0);
    // The camera shift is the world delta, and the recomputed lines are world
    // metres (the shader compares them with height · vertical_scale).
    expect(settings.camera_position[2]).toBe(cameraZ - 35);
    const lines = linesForGrid({ ...grid(), data: direct.heights }, 0.5);
    expect([settings.tree_line, settings.snow_line]).toEqual([lines.treeLine, lines.snowLine]);
  });

  it('applies a world sea level through the raw sink at vertical_scale 2 (W10)', async () => {
    const { base } = await openSynthetic();
    useSceneStore.getState().update((doc) => {
      doc.settings.vertical_scale = 2;
    });
    await whenTerrainSettled();
    const cameraZ = store().document.settings.camera_position[2];
    await setSeaLevel(500, { shiftCamera: true });
    await whenTerrainSettled();
    const settings = store().document.settings;
    // World 500 m is the raw sink 250: the kernel's flatten, depth bands and
    // slot pick all see the same units.
    expect(settings.sea_level).toBe(500);
    const direct = await kernel.seaLevel!(base, 250, settings.random_seed);
    expect(differing(grid().data, direct.heights)).toBe(0);
    expect(waterCells(getTerrainRuntime().waterSlots)).toEqual(waterCells(direct.slots));
    // The old sea surface is raw 0 (world 0); the camera drops by the world 500.
    let floor = 0x7fff;
    for (const value of direct.heights) floor = Math.min(floor, value);
    expect(floor).toBe(0);
    expect(settings.camera_position[2]).toBe(cameraZ - 500);
    const lines = linesForGrid({ ...grid(), data: direct.heights }, 2);
    expect([settings.tree_line, settings.snow_line]).toEqual([lines.treeLine, lines.snowLine]);
    // Doubling the scale halves the raw sink; the setting itself does not change.
    useSceneStore.getState().update((doc) => {
      doc.settings.vertical_scale = 4;
    });
    await whenTerrainSettled();
    expect(store().document.settings.sea_level).toBe(500);
    const quarter = await kernel.seaLevel!(base, 125, settings.random_seed);
    expect(differing(grid().data, quarter.heights)).toBe(0);
  });

  it('treats a sub-raw world sea as no sea, then sinks it after a scale change (W10)', async () => {
    await openSynthetic();
    useSceneStore.getState().update((doc) => {
      doc.settings.vertical_scale = 4;
    });
    await whenTerrainSettled();
    const before = grid().data.slice();
    const beforeSlots = getTerrainRuntime().waterSlots?.slice() ?? null;
    const storedBefore = getTerrainRuntime().storedColorMap;
    expect(storedBefore).not.toBeNull();
    const cameraZ = store().document.settings.camera_position[2];
    let seaCalls = 0;
    setTerrainKernel({
      ...kernel,
      seaLevel: async (g, sea, seed) => {
        seaCalls += 1;
        return kernel.seaLevel!(g, sea, seed);
      },
    });
    // World 1 m at scale 4 is round(0.25) = 0 raw: the kernel pass must not run
    // (a 0-level pass would still flatten cells below 0 and rewrite slots).
    await setSeaLevel(1, { shiftCamera: true, preserveOldWater: true });
    await whenTerrainSettled();
    const settings = store().document.settings;
    expect(settings.sea_level).toBe(1);
    expect(seaCalls).toBe(0);
    expect(differing(grid().data, before)).toBe(0);
    expect(differing(getTerrainRuntime().waterSlots ?? [], beforeSlots ?? [])).toBe(0);
    expect(getTerrainRuntime().storedColorMap).toBe(storedBefore);
    // The field/camera stay in world metres: the camera drops by the world 1.
    expect(settings.camera_position[2]).toBe(cameraZ - 1);
    // Back at scale 1 the same stored level is one raw sample, so the grid
    // re-derives through the now non-zero sink.
    useSceneStore.getState().update((doc) => {
      doc.settings.vertical_scale = 1;
    });
    await whenTerrainSettled();
    expect(store().document.settings.sea_level).toBe(1);
    const direct = await kernel.seaLevel!(
      { width: W, height: H, data: before },
      1,
      settings.random_seed,
    );
    expect(seaCalls).toBe(1);
    expect(differing(grid().data, direct.heights)).toBe(0);
  });

  it('the SeaLevel script command adds up, recomputes the lines and leaves the camera', async () => {
    const { base } = await openSynthetic();
    const camera = store().document.settings.camera_position;
    const target = store().document.settings.target_position;
    const report = () => undefined;
    await terrainScriptHooks().SeaLevel!([String(rawHeight(2))], { report });
    const settings = store().document.settings;
    expect(settings.sea_level).toBe(rawHeight(2));
    const direct = await kernel.seaLevel!(base, rawHeight(2), settings.random_seed);
    const lines = linesForGrid({ ...grid(), data: direct.heights }, 1);
    expect([settings.tree_line, settings.snow_line]).toEqual([lines.treeLine, lines.snowLine]);
    expect(settings.camera_position).toEqual(camera);
    expect(settings.target_position).toEqual(target);
    await terrainScriptHooks().SeaLevel!(['10'], { report });
    expect(store().document.settings.sea_level).toBe(rawHeight(2) + 10);
  });
});

describe('.V4S water round trip (review W3)', () => {
  /** Write the live scene, then re-open it from scratch. */
  async function roundTrip(blobs: MemoryBlobStore): Promise<{
    grid: TerrainGrid;
    slots: Uint8Array | null;
  }> {
    const glue = await loadKernel();
    const runtime = getTerrainRuntime();
    const bytes = glue.writeV4s(
      await containerBytesFromDocument(store().document, blobs, {
        grid: runtime.grid,
        waterSlots: runtime.waterSlots,
      }),
    );
    resetTerrainRuntime();
    const reopened = await importBytes(bytes);
    setSceneBlobStore(reopened.blobs);
    setTerrainKernel(kernel);
    store().replaceDocument(reopened.document);
    await whenTerrainSettled();
    expect(reopened.document.settings.sea_level).toBe(0);
    return { grid: grid(), slots: getTerrainRuntime().waterSlots };
  }

  it('keeps the sea of an unedited import', async () => {
    const { blobs } = await openSynthetic();
    await setSeaLevel(200, { shiftCamera: true });
    const before = grid();
    const water = waterCells(getTerrainRuntime().waterSlots, [0x32, 0x37]);
    expect(water.length).toBeGreaterThan(0);
    const glue = await loadKernel();
    const runtime = getTerrainRuntime();
    const bytes = glue.writeV4s(
      await containerBytesFromDocument(store().document, blobs, {
        grid: runtime.grid,
        waterSlots: runtime.waterSlots,
      }),
    );
    resetTerrainRuntime();
    const reopened = await importBytes(bytes);
    expect(reopened.document.importV4s?.applied?.seaLevel).toBe(200);
    setSceneBlobStore(reopened.blobs);
    setTerrainKernel(kernel);
    store().replaceDocument(reopened.document);
    await whenTerrainSettled();
    expect(differing(grid().data, before.data)).toBe(0);
    expect(waterCells(getTerrainRuntime().waterSlots, [0x32, 0x37])).toEqual(water);
  });

  it('keeps a non-1 vertical scale and a world sea level through a round trip (W10)', async () => {
    const { blobs } = await openSynthetic();
    useSceneStore.getState().update((doc) => {
      doc.settings.vertical_scale = 0.5;
    });
    await whenTerrainSettled();
    await setSeaLevel(100, { shiftCamera: false });
    const before = grid();
    const glue = await loadKernel();
    const runtime = getTerrainRuntime();
    const bytes = glue.writeV4s(
      await containerBytesFromDocument(store().document, blobs, {
        grid: runtime.grid,
        waterSlots: runtime.waterSlots,
      }),
    );
    // The header records what the rows encode: the total scale (0.5) and the
    // world sea level (100). The rows are the sunk grid baked at 0.5.
    const header = parseContainer(glue.parseV4s(bytes)).meta.header;
    expect(header.vertical_scale).toBe(0.5);
    expect(header.sea_level).toBe(100);
    resetTerrainRuntime();
    const reopened = await importBytes(bytes);
    expect(reopened.document.importV4s?.applied).toEqual({ verticalScale: 0.5, seaLevel: 100 });
    setSceneBlobStore(reopened.blobs);
    setTerrainKernel(kernel);
    store().replaceDocument(reopened.document);
    await whenTerrainSettled();
    // Re-importing restarts both settings at identity over the baked rows, so
    // the world surface is the exported one within the int16 bake (< 1 m).
    const after = grid();
    for (let index = 0; index < before.data.length; index += 1) {
      const exported = Math.trunc(before.data[index]! * 0.5);
      expect(after.data[index]).toBe(exported);
    }
    // Re-exporting neither bakes the rows again nor adds the header twice.
    const again = glue.writeV4s(
      await containerBytesFromDocument(store().document, reopened.blobs, {
        grid: after,
        waterSlots: getTerrainRuntime().waterSlots,
      }),
    );
    const second = parseContainer(glue.parseV4s(again));
    expect(second.meta.header.vertical_scale).toBe(0.5);
    expect(second.meta.header.sea_level).toBe(100);
    const rows = second.grids.find((entry) => entry.name === 'heights')!;
    const written = new Int16Array(
      rows.data.buffer,
      rows.data.byteOffset,
      rows.data.byteLength >> 1,
    );
    expect([...written]).toEqual([...after.data]);
  });

  it('keeps a lake on an edited landscape', async () => {
    const { blobs } = await openSynthetic();
    setWaterToolPrompter(yesToAll());
    await applyWaterClick('lake', cellPoint(4, 4));
    await whenTerrainSettled();
    const before = grid();
    const water = waterCells(getTerrainRuntime().waterSlots);
    expect(water.length).toBeGreaterThan(0);
    const after = await roundTrip(blobs);
    expect(differing(after.grid.data, before.data)).toBe(0);
    expect(waterCells(after.slots)).toEqual(water);
  });
});
