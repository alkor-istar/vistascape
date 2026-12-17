/**
 * The landscape's total vertical scale — the value the renderer's Scale field
 * (Manipulation `0x4c1`) and script `VerticalScale` both set and show.
 *
 * The renderer keeps one number: `fec`, the scale its stored rows
 * already carry. A loader copies the file header's value into it, and the
 * Scale action rewrites the rows by `k / fec` and then sets
 * `fec = k`, so whatever the user types is the new **total** and the saver
 * writes it to the header.
 *
 * VistaScape splits that total into three factors over a raw grid
 * (terrain.md rule 2, formats/v4s.md "Non-destructive vertical scale"):
 *
 *  - `importV4s.applied.verticalScale` — the scale the imported `.V4S` rows are
 *    already baked at (a header 0 means 1.0);
 *  - the product of any `verticalScale` entries in the edit log — destructive
 *    rescales of the derived grid. No UI creates them any more (the field is a
 *    setting since the T12 residual fix), but documents saved earlier may
 *    carry them, and the derived grid replays them;
 *  - `settings.vertical_scale` — the render-time factor the renderer and the
 *    export bake apply over the derived grid.
 *
 * Setting a total `k` therefore stores `k / (applied · edits)` in the setting,
 * and the export header records `applied · edits · setting`.
 */
import type { SceneDocument } from './document';
import { activeEdits } from './terrain';

type ScaleDocument = Pick<SceneDocument, 'importV4s' | 'settings' | 'terrain'>;

/**
 * A stored scale guarded to a finite factor (1 for NaN/infinity).
 *
 * The CPU-side world samplers take this as their `scale` parameter: a document
 * with a corrupt setting must sample at 1 instead of poisoning every readout
 * with `NaN`.
 */
export function finiteVerticalScale(value: number | null | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 1;
}

/** Product of the edit log's destructive `verticalScale` factors (1 if none). */
export function editVerticalScale(document: Pick<SceneDocument, 'terrain'>): number {
  let factor = 1;
  for (const edit of activeEdits(document.terrain.edits)) {
    if (edit.kind === 'verticalScale' && Number.isFinite(edit.factor)) factor *= edit.factor;
  }
  return factor;
}

/**
 * The scale the derived grid already carries before the render-time setting:
 * the imported file's baked value times the edit log's factors. A zero (a
 * header 0, or a degenerate edit) counts as 1 so the setting stays finite.
 */
export function baseVerticalScale(document: Pick<SceneDocument, 'importV4s' | 'terrain'>): number {
  const applied = document.importV4s?.applied?.verticalScale || 1;
  return applied * editVerticalScale(document) || 1;
}

/** The total scale the field shows and the export header records. */
export function totalVerticalScale(document: ScaleDocument): number {
  const setting = document.settings.vertical_scale;
  return baseVerticalScale(document) * (Number.isFinite(setting) ? setting : 1);
}

/**
 * The factor a CPU-side **world-space** read of the derived grid must apply:
 * `settings.vertical_scale`, guarded to a finite value.
 *
 * Deliberately **not** [`totalVerticalScale`]: the derived rows already carry
 * the import's baked value (`importV4s.applied.verticalScale`) and the edit
 * log's factors, so the render-time setting is the only factor left between a
 * stored sample and world metres. The mesh applies exactly this one factor
 * (`renderer.ts` → `terrainMesh`/`detailMesh`); the topo readout, placement,
 * the hypsometric image, navigation, the water tools and the path node
 * altitude must agree with it (T17, terrain.md rule 2).
 */
export function settingVerticalScale(document: Pick<SceneDocument, 'settings'>): number {
  return finiteVerticalScale(document.settings.vertical_scale);
}

/**
 * A **world** sea level in metres → the sink the raw derived rows take
 * (`round(sea / scale)`, W10).
 *
 * The renderer bakes the vertical scale into the rows *before* the sea runs
 * (, then ), so its sea level, its camera shift, the
 * sea-level click, `SeaLevel N` / `SetAltitude z` and the tree/snow lines are
 * all whole world metres. VistaScape keeps the rows raw and applies
 * `settings.vertical_scale` at render time, so the kernel's sea pass — which
 * compares the level with raw heights and takes `(sea − min)/6` depth bands —
 * needs the level in raw units.
 *
 * `Math.round` picks the nearest raw sample, so the cells the pass flattens
 * and gives water slots are those at or below a level within 0.5 raw sample
 * (`0.5 · scale` world metres) of the request — the shoreline quantisation
 * residual; the water surface itself is raw 0 after the shift (see decisions
 * W10). A result of 0 is a **no-op**: the runtime skips the kernel pass (a
 * zero-level pass would still flatten and rewrite slots), so a world level
 * below half a raw sample leaves the grid untouched. A non-finite level or a
 * zero scale yields 0 — a zero scale flattens every world height to 0, where a
 * sea can only sit at 0 too.
 */
export function rawSeaLevel(sea: number, scale: number): number {
  const factor = finiteVerticalScale(scale);
  if (!Number.isFinite(sea) || factor === 0) return 0;
  return Math.round(sea / factor);
}

/**
 * Make `total` the landscape's vertical scale ('s `k`): store the
 * render-time factor relative to what the rows already carry. Mutates `draft`
 * (an immer draft or a plain document).
 */
export function setTotalVerticalScale(draft: ScaleDocument, total: number): void {
  draft.settings.vertical_scale = total / baseVerticalScale(draft);
}
