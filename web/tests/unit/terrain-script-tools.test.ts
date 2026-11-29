// @vitest-environment node
/**
 * The terrain `.SCR` hooks added for T1: `Stretch`, `Enlarge`, `SetAltitude`,
 * `MakeRiver` and `MakeLake` (the script command table, "Terrain:
 * creation and manipulation", D7).
 *
 * Every hook must drive the same path as the UI: `Stretch`/`Enlarge` append one
 * entry to the document's edit log (so undo/redo and the derived spacing work,
 * terrain.md rule 8), `SetAltitude` records a `carve` in raw metres, and the
 * water tools run through `scene/waterTools.ts` with no prompt (a script has no
 * dialog to answer). The kernel here is the real one behind a thin `applyEdit`
 * dispatch, so the grids are the expected models.
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import { setSceneBlobStore } from '@/io/blobStore';
import { loadKernel } from './helpers/kernel';
import { createDefaultDocument } from '@/scene/document';
import { useSceneStore } from '@/scene/store';
import { lookupCommand } from '@/scene/script/commands';
import { runScript } from '@/scene/script/interpreter';
import {
  generateTerrain,
  getTerrainRuntime,
  resetTerrainRuntime,
  setTerrainKernel,
  terrainScriptHooks,
  whenTerrainSettled,
} from '@/scene/terrainRuntime';
import type {
  LakeOptions,
  RiverOptions,
  TerrainEdit,
  TerrainGrid,
  TerrainKernel,
  WaterToolGrid,
} from '@/scene/terrain';
import { resetWaterTools, setWaterToolPrompter } from '@/scene/waterTools';

type Glue = Awaited<ReturnType<typeof loadGlue>>;

/** The generated wasm-bindgen glue (already initialised by `loadKernel`). */
async function loadGlue() {
  return import('@/kernel/pkg/vistascape_kernel.js');
}

let glue: Glue;

beforeAll(async () => {
  await loadKernel();
  glue = await loadGlue();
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

function plain(grid: {
  width: number;
  height: number;
  take_data(): Int16Array;
  free(): void;
}): TerrainGrid {
  const out = { width: grid.width, height: grid.height, data: grid.take_data() };
  grid.free();
  return out;
}

function tool(result: {
  take_heights(): Int16Array;
  take_slots(): Uint8Array;
  steps: number;
  free(): void;
}): WaterToolGrid {
  const out = { heights: result.take_heights(), slots: result.take_slots(), steps: result.steps };
  result.free();
  return out;
}

/** The real kernel behind a `TerrainKernel`, recording the edits and tool calls. */
interface EditKernel extends TerrainKernel {
  edits: TerrainEdit[];
  lakes: LakeOptions[];
  rivers: RiverOptions[];
}

/** A 16×16 working grid with a monotone gradient (18×18 buffer samples). */
function editKernel(): EditKernel {
  const edits: TerrainEdit[] = [];
  const lakes: LakeOptions[] = [];
  const rivers: RiverOptions[] = [];
  const width = 16;
  const height = 16;
  const stride = width + 2;
  const base = new Int16Array(stride * (height + 2));
  for (let row = 0; row < height + 2; row += 1) {
    for (let col = 0; col < width + 2; col += 1)
      base[row * stride + col] = 100 + row * 10 + col * 3;
  }
  return {
    edits,
    lakes,
    rivers,
    async generate(): Promise<TerrainGrid> {
      return { width, height, data: base.slice() };
    },
    async applyEdit(grid, _seed, edit): Promise<TerrainGrid> {
      edits.push(edit);
      switch (edit.kind) {
        case 'carve':
          return plain(glue.carve(grid.data, grid.width, grid.height, Int32Array.from(edit.cells)));
        case 'water':
          return plain(glue.carve(grid.data, grid.width, grid.height, new Int32Array(0)));
        case 'smooth':
          return plain(glue.smooth(grid.data, grid.width, grid.height));
        case 'enlargeSection':
          return plain(
            glue.enlarge_section(
              grid.data,
              grid.width,
              grid.height,
              edit.x,
              edit.y,
              edit.interpolate,
            ),
          );
        case 'stretch':
          return plain(
            glue.stretch(
              grid.data,
              grid.width,
              grid.height,
              edit.divisor,
              edit.valley.effect,
              edit.valley.width,
              edit.valley.strength,
              edit.valley.cellX,
              edit.valley.cellY,
            ),
          );
        default:
          throw new Error(`the test kernel does not apply ${edit.kind}`);
      }
    },
    async seaLevel(grid, sea, seed) {
      const result = glue.sea_level(grid.data, grid.width, grid.height, sea, seed);
      const out = { heights: result.take_heights(), slots: result.take_slots() };
      result.free();
      return out;
    },
    async makeLake(grid, options) {
      lakes.push(options);
      return tool(
        glue.make_lake(
          grid.data,
          grid.width,
          grid.height,
          options.col,
          options.row,
          options.level,
          options.cellX,
          options.cellY,
          options.seed >>> 0,
        ),
      );
    },
    async makeRiver(grid, options) {
      rivers.push(options);
      return tool(
        glue.make_river(
          grid.data,
          grid.width,
          grid.height,
          options.water,
          options.col,
          options.row,
          options.cellX,
          options.cellY,
          options.seed >>> 0,
        ),
      );
    },
  };
}

/** Generate the test landscape and return the hook table and its log. */
async function start(): Promise<{
  hooks: ReturnType<typeof terrainScriptHooks>;
  kernel: EditKernel;
  reports: Array<{ level: string; text: string }>;
  report: (level: 'error' | 'warning' | 'info', text: string) => void;
}> {
  const kernel = editKernel();
  setTerrainKernel(kernel);
  generateTerrain();
  await whenTerrainSettled();
  const reports: Array<{ level: string; text: string }> = [];
  return {
    hooks: terrainScriptHooks(),
    kernel,
    reports,
    report: (level, text) => reports.push({ level, text }),
  };
}

function grid(): TerrainGrid {
  const current = getTerrainRuntime().grid;
  if (!current) throw new Error('no grid');
  return current;
}

function waterCells(): number {
  const slots = getTerrainRuntime().waterSlots;
  if (!slots) return 0;
  let count = 0;
  for (const slot of slots) if (slot !== 0) count += 1;
  return count;
}

describe('script Stretch', () => {
  it('appends the valley-model edit the UI makes, one undo step', async () => {
    const { hooks, kernel, report, reports } = await start();
    await hooks.Stretch!([], { report });
    expect(reports).toEqual([]);
    const expected: TerrainEdit = {
      kind: 'stretch',
      divisor: 1,
      valley: { effect: true, width: 200, strength: 100, cellX: 30, cellY: 30 },
    };
    expect(store().document.terrain.edits).toEqual([expected]);
    expect(kernel.edits).toEqual([expected]);
    // Stretch does not resize: the derived spacing is unchanged.
    expect(getTerrainRuntime().spacing).toBe(30);
    store().undo();
    await whenTerrainSettled();
    expect(store().document.terrain.edits).toEqual([]);
  });

  it('follows the feature size and valley settings it reads at run time', async () => {
    const { hooks, kernel, report } = await start();
    store().update((draft) => {
      draft.settings.fractal_divisor = 4;
      draft.settings.valley_effect = 0;
      draft.settings.valley_width = 500;
      draft.settings.valley_strength = 40;
    });
    await hooks.Stretch!([], { report });
    expect(kernel.edits.at(-1)).toEqual({
      kind: 'stretch',
      divisor: 4,
      valley: { effect: false, width: 500, strength: 40, cellX: 30, cellY: 30 },
    });
  });

  it('rejects a feature size the edit model does not carry', async () => {
    const { hooks, report, reports } = await start();
    store().update((draft) => {
      draft.settings.fractal_divisor = 3;
    });
    await hooks.Stretch!([], { report });
    expect(store().document.terrain.edits).toEqual([]);
    expect(reports).toEqual([
      { level: 'error', text: 'Stretch: feature size 3 is not 1, 2, 4 or 8' },
    ]);
  });
});

describe('script Enlarge', () => {
  it('enlarges the section under (x, y) through the log and halves the spacing', async () => {
    const { hooks, kernel, report, reports } = await start();
    await hooks.Enlarge!(['400', '120'], { report });
    expect(reports).toEqual([]);
    // 400/30 → col 13, clamped to W/2-1 = 7; 120/30 → row 4.
    const expected: TerrainEdit = { kind: 'enlargeSection', x: 7, y: 4, interpolate: true };
    expect(store().document.terrain.edits).toEqual([expected]);
    expect(kernel.edits).toEqual([expected]);
    // Enlarge section halves the cell size (terrain.md rule 8).
    expect(getTerrainRuntime().spacing).toBe(15);
    expect(grid().width).toBe(16);
    store().undo();
    await whenTerrainSettled();
    expect(getTerrainRuntime().spacing).toBe(30);
  });

  it('clamps the window corner like the renderer instead of rejecting it', async () => {
    const { hooks, kernel, report, reports } = await start();
    await hooks.Enlarge!(['-90', '-90'], { report });
    expect(reports).toEqual([]);
    expect(kernel.edits).toEqual([{ kind: 'enlargeSection', x: 0, y: 0, interpolate: true }]);
  });

  it('needs x and y', async () => {
    const { hooks, report, reports } = await start();
    await hooks.Enlarge!(['120'], { report });
    expect(reports).toEqual([{ level: 'error', text: 'Enlarge needs x y' }]);
    expect(store().document.terrain.edits).toEqual([]);
  });

  it('uses the derived spacing, not the base, for the cell', async () => {
    const { hooks, kernel, report } = await start();
    await hooks.Enlarge!(['120', '120'], { report });
    // The first enlarge halves the spacing to 15; 120/15 → col 8, clamped to 7.
    await hooks.Enlarge!(['120', '120'], { report });
    expect(kernel.edits.at(-1)).toEqual({ kind: 'enlargeSection', x: 7, y: 7, interpolate: true });
    expect(getTerrainRuntime().spacing).toBe(7.5);
  });
});

describe('script SetAltitude', () => {
  it('sets one cell through a carve edit', async () => {
    const { hooks, kernel, report, reports } = await start();
    await hooks.SetAltitude!(['35', '65', '500'], { report });
    expect(reports).toEqual([]);
    const expected: TerrainEdit = { kind: 'carve', cells: [1, 2, 500] };
    expect(store().document.terrain.edits).toEqual([expected]);
    expect(kernel.edits).toEqual([expected]);
    expect(grid().data[2 * (grid().width + 2) + 1]).toBe(500);
  });

  it('records raw metres, so the visible height is z under a sea level', async () => {
    const { hooks, report } = await start();
    store().update((draft) => {
      draft.settings.sea_level = 200;
    });
    await whenTerrainSettled();
    await hooks.SetAltitude!(['35', '65', '300'], { report });
    // The log is the raw grid: z + sea, or the sea would be subtracted twice.
    expect(store().document.terrain.edits.at(-1)).toEqual({ kind: 'carve', cells: [1, 2, 500] });
    expect(grid().data[2 * (grid().width + 2) + 1]).toBe(300);
  });

  it('converts world metres to the raw grid at a non-1 scale (W10)', async () => {
    const { hooks, report } = await start();
    store().update((draft) => {
      draft.settings.vertical_scale = 0.5;
      draft.settings.sea_level = 200;
    });
    await whenTerrainSettled();
    await hooks.SetAltitude!(['35', '65', '500'], { report });
    // World z 500 → raw 1000; the log stores the raw height plus the raw sink
    // round(200 / 0.5) = 400, and the sea pass subtracts it again, so the
    // visible height is the requested 500 m.
    expect(store().document.terrain.edits.at(-1)).toEqual({
      kind: 'carve',
      cells: [1, 2, 1400],
    });
    expect(grid().data[2 * (grid().width + 2) + 1]).toBe(1000);
  });

  it('ignores a cell outside the grid with a warning', async () => {
    const { hooks, report, reports } = await start();
    await hooks.SetAltitude!(['10000', '35', '5'], { report });
    expect(reports).toEqual([
      { level: 'warning', text: 'SetAltitude: (10000, 35) is outside the landscape — ignored' },
    ]);
    expect(store().document.terrain.edits).toEqual([]);
  });

  it('reports missing arguments instead of using stack garbage', async () => {
    const { hooks, report, reports } = await start();
    await hooks.SetAltitude!(['35', '65'], { report });
    expect(reports).toEqual([{ level: 'error', text: 'SetAltitude needs x y z' }]);
    expect(store().document.terrain.edits).toEqual([]);
  });

  it('reports no landscape instead of silently doing nothing', async () => {
    const hooks = terrainScriptHooks();
    const reports: string[] = [];
    await hooks.SetAltitude!(['35', '65', '5'], {
      report: (_level, text) => reports.push(text),
    });
    expect(reports).toEqual(['SetAltitude: no landscape to edit — load or generate one first']);
  });
});

describe('script MakeRiver', () => {
  it('runs the topo river tool at the cell and accepts it without a dialog', async () => {
    const { hooks, kernel, report, reports } = await start();
    // A mounted dialog would answer; the hook must not wait for one.
    setWaterToolPrompter({
      lakeLevel: () => Promise.reject(new Error('prompted')),
      accept: () => Promise.reject(new Error('prompted')),
      eraseOld: () => Promise.reject(new Error('prompted')),
      acceptSea: () => Promise.reject(new Error('prompted')),
    });
    await hooks.MakeRiver!(['35', '65'], { report });
    expect(reports).toEqual([]);
    expect(kernel.rivers).toHaveLength(1);
    expect(kernel.rivers[0]).toMatchObject({ col: 1, row: 2, cellX: 30, cellY: 30 });
    expect(kernel.rivers[0]!.water).toBeInstanceOf(Uint8Array);
    const edits = store().document.terrain.edits;
    expect(edits.map((edit) => edit.kind)).toEqual(['carve', 'water']);
    expect(waterCells()).toBeGreaterThan(0);
    // One undo step for both water entries.
    store().undo();
    await whenTerrainSettled();
    expect(store().document.terrain.edits).toEqual([]);
  });

  it('ignores a cell outside the grid with a warning', async () => {
    const { hooks, kernel, report, reports } = await start();
    await hooks.MakeRiver!(['-30', '65'], { report });
    expect(kernel.rivers).toEqual([]);
    expect(reports).toEqual([
      { level: 'warning', text: 'MakeRiver: (-30, 65) is outside the landscape — ignored' },
    ]);
  });

  it('needs x and y', async () => {
    const { hooks, report, reports } = await start();
    await hooks.MakeRiver!(['35'], { report });
    expect(reports).toEqual([{ level: 'error', text: 'MakeRiver needs x y' }]);
  });
});

describe('script MakeLake', () => {
  it('floods at the clicked height by default, through the water tool', async () => {
    const { hooks, kernel, report, reports } = await start();
    setWaterToolPrompter({
      lakeLevel: () => Promise.reject(new Error('prompted')),
      accept: () => Promise.reject(new Error('prompted')),
      eraseOld: () => Promise.reject(new Error('prompted')),
      acceptSea: () => Promise.reject(new Error('prompted')),
    });
    await hooks.MakeLake!(['35', '65'], { report });
    expect(reports).toEqual([]);
    // 100 + 2*10 + 1*3 = 123, the cell's height (the prompt's default).
    expect(kernel.lakes).toHaveLength(1);
    expect(kernel.lakes[0]).toMatchObject({ col: 1, row: 2, level: 123 });
    expect(store().document.terrain.edits.map((edit) => edit.kind)).toEqual(['carve', 'water']);
    expect(waterCells()).toBeGreaterThan(0);
  });

  it('takes an explicit level', async () => {
    const { hooks, kernel, report, reports } = await start();
    await hooks.MakeLake!(['35', '65', '120'], { report });
    expect(reports).toEqual([]);
    expect(kernel.lakes[0]).toMatchObject({ col: 1, row: 2, level: 120 });
  });

  it('ignores a cell outside the grid with a warning', async () => {
    const { hooks, kernel, report, reports } = await start();
    await hooks.MakeLake!(['35', '10000'], { report });
    expect(kernel.lakes).toEqual([]);
    expect(reports).toEqual([
      { level: 'warning', text: 'MakeLake: (35, 10000) is outside the landscape — ignored' },
    ]);
  });

  it('reports a non-numeric level', async () => {
    const { hooks, report, reports } = await start();
    await hooks.MakeLake!(['35', '65', 'deep'], { report });
    expect(reports).toEqual([{ level: 'error', text: 'MakeLake needs x y [level]' }]);
    expect(store().document.terrain.edits).toEqual([]);
  });
});

describe('the interpreter drives the five terrain commands', () => {
  it('classifies them as hooks with their action notes', () => {
    for (const name of ['Stretch', 'Enlarge', 'SetAltitude', 'MakeRiver', 'MakeLake']) {
      expect(lookupCommand(name)?.kind).toBe('hook');
      expect(lookupCommand(name)?.reason).toBeTruthy();
      expect(lookupCommand(name)?.reason).not.toMatch(/not in scripts yet|not implemented/);
    }
  });

  it('runs a script that sets an altitude and carves water', async () => {
    const { hooks } = await start();
    const text = [
      'Vista Script File',
      '',
      'SetAltitude 35 65 500',
      'MakeLake 35 65 120',
      'MakeRiver 95 65',
      '',
    ].join('\n');
    const result = await runScript(text, useSceneStore, { hooks });
    expect(result.errors).toBe(0);
    expect(result.warnings).toBe(0);
    const kinds = store().document.terrain.edits.map((edit) => edit.kind);
    expect(kinds).toEqual(['carve', 'carve', 'water', 'carve', 'water']);
  });
});
