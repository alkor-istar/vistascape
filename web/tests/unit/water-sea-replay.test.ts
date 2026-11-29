// @vitest-environment node
/**
 * The water tools' prompts and the sea replay convention (W6):
 *
 *  - the `carve` of a water-tool result replays *after* the sea (a lake below
 *    the sea surface and the sea cells a bank pass raised are exact, not
 *    clamped/reclassified by the sea pass);
 *  - undo/redo and a later sea-level change replay deterministically;
 *  - "Erase old Rivers/Lakes/Seas?" / "Accept Sea?" rejections change neither
 *    the document nor the history (no redo entry), and the headless prompter
 *    takes the documented script defaults (Yes to both).
 *
 * The G3 saves cover the expected own lake/river grids; this file uses a
 * small synthetic slope so the shoreline cases are cheap and explicit.
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import { MemoryBlobStore, setSceneBlobStore } from '@/io/blobStore';
import { createDefaultDocument } from '@/scene/document';
import { useSceneStore } from '@/scene/store';
import type { TerrainGrid, TerrainKernel, WaterToolGrid } from '@/scene/terrain';
import {
  getTerrainRuntime,
  resetTerrainRuntime,
  setSeaLevel,
  setTerrainKernel,
  terrainScriptHooks,
  whenTerrainSettled,
} from '@/scene/terrainRuntime';
import {
  HEADLESS_WATER_PROMPTER,
  makeLakeAt,
  makeRiverAt,
  resetWaterTools,
  setWaterToolPrompter,
  type WaterToolPrompter,
} from '@/scene/waterTools';

import { loadTerrainKernel } from './helpers/kernel';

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

const W = 12;
const H = 12;
const SEA = 100;

/** A slope: columns 0..3 are sea floor, column 4 is the shore. */
function slope(): Int16Array {
  const stride = W + 2;
  const data = new Int16Array(stride * (H + 2));
  for (let row = 0; row < H + 2; row += 1) {
    for (let col = 0; col < W + 2; col += 1) data[row * stride + col] = 40 + col * 15;
  }
  return data;
}

/** Open the synthetic landscape and sink it to `sea` (0 leaves it dry). */
async function open(sea = SEA): Promise<void> {
  const blobs = new MemoryBlobStore();
  const cells = slope();
  const blobId = await blobs.put(new Uint8Array(cells.buffer));
  setSceneBlobStore(blobs);
  setTerrainKernel(kernel);
  const document = createDefaultDocument();
  document.terrain = {
    source: {
      kind: 'imported',
      blobId,
      width: W + 2,
      height: H + 2,
      minElevation: 40,
      maxElevation: 205,
    },
    edits: [],
  };
  useSceneStore.getState().replaceDocument(document);
  await whenTerrainSettled();
  setWaterToolPrompter(yesToAll());
  if (sea !== 0) await setSeaLevel(sea, { shiftCamera: false });
  await whenTerrainSettled();
}

function yesToAll(): WaterToolPrompter {
  return {
    lakeLevel: async (level) => level,
    accept: async () => true,
    eraseOld: async () => true,
    acceptSea: async () => true,
  };
}

function store() {
  return useSceneStore.getState();
}

function grid(): TerrainGrid {
  const current = getTerrainRuntime().grid;
  if (!current) throw new Error('no grid');
  return current;
}

function slots(): Uint8Array {
  const current = getTerrainRuntime().waterSlots;
  if (!current) throw new Error('no slots');
  return current;
}

/** The runtime's slots with the tool's own marks over the pre-tool sea slots. */
function expectedSlots(seaSlots: Uint8Array, tool: WaterToolGrid): Uint8Array {
  const out = seaSlots.slice();
  for (let index = 0; index < tool.slots.length; index += 1) {
    if (tool.slots[index] !== 0) out[index] = tool.slots[index]!;
  }
  return out;
}

function differing(a: ArrayLike<number>, b: ArrayLike<number>): number[] {
  const out: number[] = [];
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    if (a[index] !== b[index]) out.push(index);
  }
  return out;
}

function history(): { past: number; future: number } {
  return { past: store().past.length, future: store().future.length };
}

describe('sea replay with a lake on the shoreline (W6)', () => {
  it('replays a below-sea lake exactly, through undo/redo and a sea change', async () => {
    await open();
    const sunk = grid();
    const seaSlots = slots().slice();
    const direct = await kernel.makeLake!(sunk, {
      col: 4,
      row: 5,
      level: -10,
      cellX: 30,
      cellY: 30,
      seed: store().document.settings.random_seed,
    });
    setWaterToolPrompter({ ...yesToAll(), lakeLevel: async () => -10 });
    const result = await makeLakeAt([4, 5]);
    await whenTerrainSettled();
    expect(result.ok).toBe(true);

    // The tool ran on the sunk grid: its floor is below the sea surface, which
    // the sea pass would clamp to 0 if the carve were in the raw frame.
    const after = { data: grid().data.slice(), slots: slots().slice() };
    expect(differing(grid().data, direct.heights)).toEqual([]);
    expect(differing(slots(), expectedSlots(seaSlots, direct))).toEqual([]);
    expect(grid().data[5 * (W + 2) + 4]).toBe(-9);

    // Undo returns to the sunk base; redo returns the exact same grid.
    store().undo();
    await whenTerrainSettled();
    expect(store().document.terrain.edits).toEqual([]);
    expect(slots()[5 * (W + 2) + 4]).toBe(seaSlots[5 * (W + 2) + 4]);
    store().redo();
    await whenTerrainSettled();
    expect(differing(grid().data, after.data)).toEqual([]);
    expect(differing(slots(), after.slots)).toEqual([]);

    // A sea change moves the sealed lake with the land (raw heights are kept):
    // every carved cell shifts by the level's change. "Erase old water" Yes
    // also drops the old marks, like the expected colour-map clear.
    await setSeaLevel(SEA - 60, { shiftCamera: false, prompter: yesToAll() });
    await whenTerrainSettled();
    const lower = grid().data[5 * (W + 2) + 4];
    expect(lower).toBe(-9 + 60);
    // One undo step: the level, the lines and the erase marker go together.
    store().undo();
    await whenTerrainSettled();
    expect(differing(grid().data, after.data)).toEqual([]);
    expect(differing(slots(), after.slots)).toEqual([]);
    store().redo();
    await whenTerrainSettled();
    expect(grid().data[5 * (W + 2) + 4]).toBe(lower);
    // Back to the renderer level reproduces the heights exactly.
    await setSeaLevel(SEA, { shiftCamera: false, prompter: yesToAll() });
    await whenTerrainSettled();
    expect(differing(grid().data, after.data)).toEqual([]);
  });

  it('replays the sea cells a river bank pass raised, without losing their water slot', async () => {
    await open();
    const sunk = grid();
    const seaSlots = slots().slice();
    const direct = await kernel.makeRiver!(sunk, {
      water: getTerrainRuntime().waterSlots ?? new Uint8Array(0),
      col: 8,
      row: 5,
      cellX: 30,
      cellY: 30,
      seed: store().document.settings.random_seed,
    });
    setWaterToolPrompter(yesToAll());
    const result = await makeRiverAt([8, 5]);
    await whenTerrainSettled();
    expect(result.ok).toBe(true);
    expect(differing(grid().data, direct.heights)).toEqual([]);
    expect(differing(slots(), expectedSlots(seaSlots, direct))).toEqual([]);
    const after = { data: grid().data.slice(), slots: slots().slice() };
    store().undo();
    await whenTerrainSettled();
    store().redo();
    await whenTerrainSettled();
    expect(differing(grid().data, after.data)).toEqual([]);
    expect(differing(slots(), after.slots)).toEqual([]);
  });
});

describe('erase/accept-sea prompts (W6)', () => {
  async function withOldWater(): Promise<void> {
    await open();
    // A lake above the sea level gives the sea change old water to erase.
    setWaterToolPrompter({
      ...yesToAll(),
      lakeLevel: async () => 40,
    });
    await makeLakeAt([6, 5]);
    await whenTerrainSettled();
    expect(store().document.terrain.edits.length).toBeGreaterThan(0);
  }

  it('asks "Erase old Rivers/Lakes/Seas?" and aborts on No without touching history', async () => {
    await withOldWater();
    const before = history();
    const edits = store().document.terrain.edits;
    let eraseAsked = 0;
    let acceptAsked = 0;
    const prompter: WaterToolPrompter = {
      ...yesToAll(),
      eraseOld: async () => {
        eraseAsked += 1;
        return false;
      },
      acceptSea: async () => {
        acceptAsked += 1;
        return true;
      },
    };
    await setSeaLevel(SEA - 40, { shiftCamera: false, prompter });
    await whenTerrainSettled();
    expect(eraseAsked).toBe(1);
    expect(acceptAsked).toBe(0);
    expect(store().document.settings.sea_level).toBe(SEA);
    expect(store().document.terrain.edits).toEqual(edits);
    expect(history()).toEqual(before);
  });

  it('proceeds on Yes and records the erase as one undoable step', async () => {
    await withOldWater();
    const before = history();
    let acceptAsked = 0;
    const prompter: WaterToolPrompter = {
      ...yesToAll(),
      acceptSea: async () => {
        acceptAsked += 1;
        return true;
      },
    };
    await setSeaLevel(SEA - 40, { shiftCamera: false, prompter });
    await whenTerrainSettled();
    expect(acceptAsked).toBe(1);
    expect(store().document.settings.sea_level).toBe(SEA - 40);
    expect(history()).toEqual({ past: before.past + 1, future: 0 });
    // The erase marker is the empty `water` edit (the colour-map clear).
    expect(store().document.terrain.edits.at(-1)).toEqual({ kind: 'water', cells: [] });
    store().undo();
    await whenTerrainSettled();
    expect(store().document.settings.sea_level).toBe(SEA);
    expect(store().document.terrain.edits.at(-1)).not.toEqual({ kind: 'water', cells: [] });
  });

  it('"Accept Sea?" No keeps the previous level with no redo entry', async () => {
    await withOldWater();
    const before = history();
    const edits = store().document.terrain.edits;
    let acceptAsked = 0;
    const prompter: WaterToolPrompter = {
      ...yesToAll(),
      acceptSea: async () => {
        acceptAsked += 1;
        return false;
      },
    };
    await setSeaLevel(SEA - 40, { shiftCamera: false, prompter });
    await whenTerrainSettled();
    expect(acceptAsked).toBe(1);
    expect(store().document.settings.sea_level).toBe(SEA);
    expect(store().document.terrain.edits).toEqual(edits);
    expect(history()).toEqual(before);
    expect(store().future).toEqual([]);
  });

  it('does not ask when there is no landscape or no old water', async () => {
    // Fresh document: only the value changes.
    let asked = 0;
    const prompter: WaterToolPrompter = {
      ...yesToAll(),
      eraseOld: async () => {
        asked += 1;
        return true;
      },
      acceptSea: async () => {
        asked += 1;
        return true;
      },
    };
    await setSeaLevel(300, { shiftCamera: false, prompter });
    expect(asked).toBe(0);
    expect(store().document.settings.sea_level).toBe(300);

    // A dry landscape has nothing to erase: only "Accept Sea?" is asked.
    await open(0);
    let erase = 0;
    let accept = 0;
    await setSeaLevel(50, {
      shiftCamera: false,
      prompter: {
        ...yesToAll(),
        eraseOld: async () => {
          erase += 1;
          return true;
        },
        acceptSea: async () => {
          accept += 1;
          return true;
        },
      },
    });
    await whenTerrainSettled();
    expect(erase).toBe(0);
    expect(accept).toBe(1);
    expect(store().document.settings.sea_level).toBe(50);

    // Once the sea put water in the overlay, the next change does erase.
    await setSeaLevel(60, {
      shiftCamera: false,
      prompter: {
        ...yesToAll(),
        eraseOld: async () => {
          erase += 1;
          return true;
        },
        acceptSea: async () => {
          accept += 1;
          return true;
        },
      },
    });
    await whenTerrainSettled();
    expect(erase).toBe(1);
    expect(accept).toBe(2);
  });

  it('the script SeaLevel hook takes the headless defaults (no dialog, Yes to both)', async () => {
    await open();
    // A mounted dialog would block; the hook passes HEADLESS_WATER_PROMPTER.
    setWaterToolPrompter({
      lakeLevel: () => Promise.reject(new Error('prompted')),
      accept: () => Promise.reject(new Error('prompted')),
      eraseOld: () => Promise.reject(new Error('prompted')),
      acceptSea: () => Promise.reject(new Error('prompted')),
    });
    const before = history();
    await terrainScriptHooks().SeaLevel!([String(SEA - 40)], { report: () => undefined });
    await whenTerrainSettled();
    expect(store().document.settings.sea_level).toBe(SEA + SEA - 40);
    expect(history().past).toBe(before.past + 1);
    // The script path has no "Erase old Rivers/Lakes/Seas?" step (it runs the
    // tool directly), so no erase marker is appended.
    expect(store().document.terrain.edits.some((edit) => edit.kind === 'water')).toBe(false);
    store().undo();
    await whenTerrainSettled();
    expect(store().document.settings.sea_level).toBe(SEA);
    expect(HEADLESS_WATER_PROMPTER.eraseOld).toBeTypeOf('function');
  });
});

describe('water tool Accept rejection (W6)', () => {
  it('leaves no redo entry when a lake is not accepted', async () => {
    await open();
    const before = history();
    setWaterToolPrompter({
      ...yesToAll(),
      lakeLevel: async () => 40,
      accept: async () => false,
    });
    const result = await makeLakeAt([8, 5]);
    await whenTerrainSettled();
    expect(result.ok).toBe(false);
    expect(store().document.terrain.edits).toEqual([]);
    expect(history()).toEqual(before);
    expect(store().future).toEqual([]);
  });

  it('leaves no redo entry when a river is not accepted', async () => {
    await open();
    const before = history();
    setWaterToolPrompter({ ...yesToAll(), accept: async () => false });
    const result = await makeRiverAt([8, 5]);
    await whenTerrainSettled();
    expect(result.ok).toBe(false);
    expect(store().document.terrain.edits).toEqual([]);
    expect(history()).toEqual(before);
    expect(store().future).toEqual([]);
  });
});
