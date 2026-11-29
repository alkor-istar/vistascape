/**
 * The topo-map water tools: Create river / Create lake
 * (docs/user-guide.md, actions `MakeRiver` / `MakeLake`).
 *
 * The algorithms are the renderer's, verified cell for cell against its own
 * saves (D7 §6.1–6.3, G3). They
 * run in the kernel (`water_tools.rs`):
 *
 *  - **Create lake:** the click's cell elevation is the default of the
 *    "Desired lake level:" prompt; a scanline flood (recursion cap 3401) sets
 *    every 4-connected cell at or below the level to `level + 1`;
 *  - **Create river:** a walker raises each visited cell by 1 and moves to the
 *    lowest neighbour (strip-average tie-break), stopping at the grid edge or
 *    at existing water;
 *  - both: the  bank pass and slope-graded water slots, then an
 *    "Accept lake?" / "Accept river?" prompt (No restores the landscape).
 *
 * The tools run on the grid the user sees — the *sunk* grid, with the sea
 * level applied — exactly like the renderer. VistaScape keeps the sea level
 * non-destructive, so the result is recorded in the raw grid's metres: a
 * `carve` edit with `height + rawSea` for every changed cell and a `water` edit
 * with the marked cells' slots, where `rawSea` is the raw sink the sunk grid
 * took (`round(sea_level / vertical_scale)`, W10). The carve is **sealed to the
 * sunk frame**: a `carve` immediately followed by a `water` edit is one tool
 * result, replayed *after* the sea (`terrainRuntime.applySeaLevel` subtracts the
 * raw level without the sea's below-level clamp), so a lake whose floor is
 * below the sea surface
 * and the sea cells a tool's bank pass raised replay exactly. Changing the sea
 * later still moves the lake with the land (the recorded height is raw, so
 * every cell shifts by the level's change).
 *
 * A lake/river "Accept?" rejection no longer needs an undo: the dialog is
 * answered *before* the result reaches the store, so a rejected tool leaves the
 * document and the history exactly as they were (the renderer snapshots,
 * applies, and restores; the resulting state is the same, without a redo
 * entry).
 */
import type { TerrainEdit, TerrainGrid, WaterToolGrid } from './terrain';
import {
  getTerrainKernel,
  getTerrainRuntime,
  settleAppliedTerrain,
  whenTerrainSettled,
} from './terrainRuntime';
import { useSceneStore } from './store';
import { rawSeaLevel, settingVerticalScale } from './verticalScale';

export type WaterTool = 'lake' | 'river';

/** What the last tool run did, for the screen's status line. */
export interface WaterToolResult {
  ok: boolean;
  message: string;
}

/**
 * The prompts the renderer shows. The app routes them to `WaterToolPrompts` (a
 * dialog); headless callers (tests, scripts) take the defaults: the clicked
 * height and "Yes" to both confirmations.
 *
 * The two sea-level confirmations belong to  (D2 §3.2), which
 * snapshots the colour map, always shows "Erase old Rivers/Lakes/Seas?"
 * ( clears the colour map on Yes), applies the level, then shows
 * "Accept Sea?". Rivers/lakes (/) never show the erase
 * prompt. VistaScape only asks when there is old water to erase; in this model a
 * "No" to either aborts the change, so a rejection never touches the document
 * or the history.
 */
export interface WaterToolPrompter {
  /** "Desired lake level:" — null cancels the tool. */
  lakeLevel(defaultLevel: number): Promise<number | null>;
  /** "Accept lake?" / "Accept river?" — false leaves the landscape untouched. */
  accept(tool: WaterTool): Promise<boolean>;
  /** "Erase old Rivers/Lakes/Seas?" — false aborts the sea-level change. */
  eraseOld(): Promise<boolean>;
  /** "Accept Sea?" — false keeps the previous sea level. */
  acceptSea(): Promise<boolean>;
}

/** A prompt waiting for the dialog. */
export type WaterToolPrompt =
  | {
      kind: 'lake-level';
      /** Distinct per prompt (a dialog key). */
      serial: number;
      defaultLevel: number;
      resolve: (level: number | null) => void;
    }
  | { kind: 'accept'; serial: number; tool: WaterTool; resolve: (accepted: boolean) => void }
  | { kind: 'erase-old'; serial: number; resolve: (erase: boolean) => void }
  | { kind: 'accept-sea'; serial: number; resolve: (accepted: boolean) => void };

let nextSerial = 1;

let lastResult: WaterToolResult | null = null;
let prompt: WaterToolPrompt | null = null;
/** True while a `WaterToolPrompts` dialog is mounted to answer prompts. */
let dialogMounted = 0;
let prompter: WaterToolPrompter | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function getWaterToolResult(): WaterToolResult | null {
  return lastResult;
}

/** The prompt the dialog should show, or null. */
export function getWaterToolPrompt(): WaterToolPrompt | null {
  return prompt;
}

export function subscribeWaterTools(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The mounted dialogs, oldest first: only the first one shows a prompt. */
const hosts: number[] = [];
let nextHost = 1;

/** A fresh host id for a prompt dialog (it registers with it on mount). */
export function nextWaterToolPromptHost(): number {
  const id = nextHost;
  nextHost += 1;
  return id;
}

/**
 * A dialog registers itself so prompts go to it; returns the unregister. Only
 * the first registered dialog shows a prompt (`isWaterToolPromptHost`), since
 * two topo maps can be mounted at once.
 */
export function registerWaterToolPromptHost(id: number): () => void {
  hosts.push(id);
  dialogMounted += 1;
  emit();
  return () => {
    const at = hosts.indexOf(id);
    if (at >= 0) hosts.splice(at, 1);
    dialogMounted -= 1;
    // A prompt left open when its dialog goes away cancels the tool.
    if (dialogMounted === 0 && prompt) answer(prompt.kind === 'lake-level' ? null : false);
    emit();
  };
}

/** True for the dialog that shows the prompts. */
export function isWaterToolPromptHost(id: number): boolean {
  return hosts[0] === id;
}

/** Answer the open prompt (the dialog's buttons). */
export function answerWaterToolPrompt(value: number | boolean | null): void {
  answer(value);
}

function answer(value: number | boolean | null): void {
  const open = prompt;
  if (!open) return;
  prompt = null;
  emit();
  if (open.kind === 'lake-level') open.resolve(typeof value === 'number' ? value : null);
  else open.resolve(value === true);
}

/** The prompts through the dialog, or the defaults when none is mounted. */
const dialogPrompter: WaterToolPrompter = {
  lakeLevel: (defaultLevel) =>
    dialogMounted === 0
      ? Promise.resolve(defaultLevel)
      : new Promise((resolve) => {
          prompt = { kind: 'lake-level', serial: nextSerial++, defaultLevel, resolve };
          emit();
        }),
  accept: (tool) =>
    dialogMounted === 0
      ? Promise.resolve(true)
      : new Promise((resolve) => {
          prompt = { kind: 'accept', serial: nextSerial++, tool, resolve };
          emit();
        }),
  eraseOld: () =>
    dialogMounted === 0
      ? Promise.resolve(true)
      : new Promise((resolve) => {
          prompt = { kind: 'erase-old', serial: nextSerial++, resolve };
          emit();
        }),
  acceptSea: () =>
    dialogMounted === 0
      ? Promise.resolve(true)
      : new Promise((resolve) => {
          prompt = { kind: 'accept-sea', serial: nextSerial++, resolve };
          emit();
        }),
};

/** Test seam: answer the prompts programmatically (null restores the dialog). */
export function setWaterToolPrompter(next: WaterToolPrompter | null): void {
  prompter = next;
}

/**
 * The prompts a caller uses: its own override (a script), the test seam, or
 * the mounted dialog (defaults when no dialog is up).
 */
export function waterToolPrompter(override?: WaterToolPrompter): WaterToolPrompter {
  return override ?? prompter ?? dialogPrompter;
}

/**
 * The prompts a caller with no user takes: the clicked height, "Yes" to
 * "Accept lake/river?" and "Accept Sea?", and "Yes" to "Erase old
 * Rivers/Lakes/Seas?". The `.SCR` hooks pass this so a mounted
 * `WaterToolPrompts` dialog cannot block a script (the tool would otherwise
 * wait for a click that never comes). The `SeaLevel` script command also sets
 * `preserveOldWater`, because the renderer's script path calls
 * directly with no colour-map clear; a headless caller that does not set it
 * takes the documented "Yes, erase" default.
 */
export const HEADLESS_WATER_PROMPTER: WaterToolPrompter = {
  lakeLevel: (defaultLevel) => Promise.resolve(defaultLevel),
  accept: () => Promise.resolve(true),
  eraseOld: () => Promise.resolve(true),
  acceptSea: () => Promise.resolve(true),
};

/** Per-call prompt override (a script passes `HEADLESS_WATER_PROMPTER`). */
export interface WaterToolRunOptions {
  prompter?: WaterToolPrompter;
}

function report(result: WaterToolResult): WaterToolResult {
  lastResult = result;
  emit();
  return result;
}

/**
 * The cell under a world point (, then `ftol(x / cellX)`): the
 * original truncates toward zero, and only clicks inside `0..=w × 0..=h` act.
 */
export function cellAt(
  grid: TerrainGrid,
  spacing: number,
  point: { x: number; y: number },
): [number, number] | null {
  const col = Math.trunc(point.x / spacing);
  const row = Math.trunc(point.y / spacing);
  if (!(col >= 0 && row >= 0 && col <= grid.width && row <= grid.height)) return null;
  return [col, row];
}

/**
 * The two edits a tool result becomes, in the raw grid's metres: `carve` for
 * every cell whose height changed (`new + rawSea`), `water` for every marked
 * cell with its slot.
 *
 * `rawSea` is the **raw** sink the derived grid already took, not the world
 * sea level (`verticalScale.rawSeaLevel`, W10): the tool ran on the sunk grid,
 * so adding the raw sink back puts the carve in the raw frame the log replays.
 */
export function waterToolEdits(
  grid: TerrainGrid,
  result: Pick<WaterToolGrid, 'heights' | 'slots'>,
  rawSea: number,
): { carve: TerrainEdit & { kind: 'carve' }; water: TerrainEdit & { kind: 'water' } } {
  const stride = grid.width + 2;
  const carve: number[] = [];
  const cells: number[] = [];
  const slots: number[] = [];
  for (let index = 0; index < grid.data.length; index += 1) {
    const col = index % stride;
    const row = (index - col) / stride;
    const after = result.heights[index] ?? 0;
    if (after !== grid.data[index]) carve.push(col, row, after + rawSea);
    const slot = result.slots[index] ?? 0;
    if (slot !== 0) {
      cells.push(col, row);
      slots.push(slot);
    }
  }
  return { carve: { kind: 'carve', cells: carve }, water: { kind: 'water', cells, slots } };
}

/** Commit a tool's result as one undoable step. */
function commit(grid: TerrainGrid, result: WaterToolGrid): void {
  const store = useSceneStore.getState();
  const document = store.document;
  // The tool read and wrote the sunk grid: its raw heights need the same raw
  // sink `applySeaLevel` produced, not the world sea level (W10).
  const rawSea = rawSeaLevel(document.settings.sea_level, settingVerticalScale(document));
  const { carve, water } = waterToolEdits(grid, result, rawSea);
  // A tool that changed nothing is not a history step (and an empty `water`
  // edit is the erase-marker convention, `terrainRuntime.waterMarks`).
  const edits: TerrainEdit[] = [];
  if (carve.cells.length > 0) edits.push(carve);
  if (water.cells.length > 0) edits.push(water);
  if (edits.length === 0) return;
  store.update((document) => {
    document.terrain.edits = [...document.terrain.edits, ...edits];
  });
}

/** The grid, spacing and seed a tool reads, or a failure message. */
function toolInputs(name: string): { grid: TerrainGrid; spacing: number; seed: number } | string {
  const runtime = getTerrainRuntime();
  if (!runtime.grid) return `${name}: no landscape to edit.`;
  if (runtime.status !== 'idle') return `${name}: the landscape is still being built.`;
  return {
    grid: runtime.grid,
    spacing: runtime.spacing,
    seed: useSceneStore.getState().document.settings.random_seed >>> 0,
  };
}

/**
 * Create lake at a grid cell; `level` skips the prompt and is a **world**
 * height like a script's `MakeLake x y z` (metres, per the manual).
 *
 * The prompt's default is the clicked cell's world height
 * (`settings.vertical_scale` applied, T17), matching the topo readout. Both the
 * prompt's answer and an explicit level are converted to the raw units the
 * kernel works in.
 */
export async function makeLakeAt(
  cell: [number, number],
  level?: number,
  options: WaterToolRunOptions = {},
): Promise<WaterToolResult> {
  // The tool records raw heights computed from what it reads, so it must run on
  // the applied grid: an armed Stretch preview is dropped first.
  await settleAppliedTerrain();
  const inputs = toolInputs('Create lake');
  if (typeof inputs === 'string') return report({ ok: false, message: inputs });
  const { grid, spacing, seed } = inputs;
  const [col, row] = cell;
  if (col < 0 || row < 0 || col > grid.width || row > grid.height) {
    return report({ ok: false, message: 'Create lake: click inside the landscape.' });
  }
  const prompts = waterToolPrompter(options.prompter);
  const document = useSceneStore.getState().document;
  // The prompt shows the same world height as the topo readout, so the raw
  // sample is scaled (T17). The kernel `makeLake` works on the raw grid, so
  // both the prompt answer and an explicit `level` (the manual's
  // `MakeLake x y z` is in metres) are converted back before they are passed on.
  const scale = settingVerticalScale(document);
  const clicked = grid.data[row * (grid.width + 2) + col] ?? 0;
  const chosen = level ?? (await prompts.lakeLevel(clicked * scale));
  if (chosen === null || !Number.isFinite(chosen)) {
    return report({ ok: false, message: 'Create lake: cancelled.' });
  }
  const kernel = getTerrainKernel();
  if (!kernel.makeLake) return report({ ok: false, message: 'Create lake: not available.' });
  const lakeLevel = Math.trunc(chosen / (scale || 1));
  const result = await kernel.makeLake(grid, {
    col,
    row,
    level: lakeLevel,
    cellX: spacing,
    cellY: spacing,
    seed,
  });
  if (getTerrainRuntime().grid !== grid) {
    return report({ ok: false, message: 'Create lake: the landscape changed meanwhile.' });
  }
  const cells = countMarked(result.slots);
  // "Accept lake?" before the store sees the result: a rejection leaves no
  // document change and no redo entry (the renderer snapshots and restores).
  if (!(await prompts.accept('lake'))) {
    return report({ ok: false, message: 'Create lake: not accepted.' });
  }
  if (getTerrainRuntime().grid !== grid) {
    return report({ ok: false, message: 'Create lake: the landscape changed meanwhile.' });
  }
  commit(grid, result);
  await whenTerrainSettled();
  return report({
    ok: true,
    message: `Create lake: flooded ${cells} cell${cells === 1 ? '' : 's'} at ${Math.round((lakeLevel + 1) * scale)} m.`,
  });
}

/** Create river at a grid cell. */
export async function makeRiverAt(
  cell: [number, number],
  options: WaterToolRunOptions = {},
): Promise<WaterToolResult> {
  // As in `makeLakeAt`: the recorded heights must come from the applied grid.
  await settleAppliedTerrain();
  const inputs = toolInputs('Create river');
  if (typeof inputs === 'string') return report({ ok: false, message: inputs });
  const { grid, spacing, seed } = inputs;
  const [col, row] = cell;
  if (col < 0 || row < 0 || col > grid.width || row > grid.height) {
    return report({ ok: false, message: 'Create river: click inside the landscape.' });
  }
  const kernel = getTerrainKernel();
  if (!kernel.makeRiver) return report({ ok: false, message: 'Create river: not available.' });
  const result = await kernel.makeRiver(grid, {
    col,
    row,
    water: getTerrainRuntime().waterSlots ?? new Uint8Array(0),
    cellX: spacing,
    cellY: spacing,
    seed,
  });
  if (getTerrainRuntime().grid !== grid) {
    return report({ ok: false, message: 'Create river: the landscape changed meanwhile.' });
  }
  const cells = countMarked(result.slots);
  const prompts = waterToolPrompter(options.prompter);
  if (!(await prompts.accept('river'))) {
    return report({ ok: false, message: 'Create river: not accepted.' });
  }
  if (getTerrainRuntime().grid !== grid) {
    return report({ ok: false, message: 'Create river: the landscape changed meanwhile.' });
  }
  commit(grid, result);
  await whenTerrainSettled();
  return report({
    ok: true,
    message: `Create river: ${cells} cell${cells === 1 ? '' : 's'} (${result.steps} walker steps).`,
  });
}

function countMarked(slots: Uint8Array): number {
  let count = 0;
  for (const slot of slots) if (slot !== 0) count += 1;
  return count;
}

/** Back to the initial state (tests). */
export function resetWaterTools(): void {
  if (prompt) answer(prompt.kind === 'lake-level' ? null : false);
  lastResult = null;
  prompter = null;
  emit();
}
