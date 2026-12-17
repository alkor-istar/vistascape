/**
 * The settings a colour-map precompute reads (docs/architecture.md rules 1–2), as one
 * comparable key.
 *
 * The renderer renders a loaded scene with the colour map the file stored: the
 * loader marks the maps current, so `render_image` does not rerun
 * the colour pass (docs/architecture.md rule 8). Checked on `mountain4.v4s`:
 * the same file with every land slot rewritten to under-tree 1 renders all
 * green, cliffs and summit included. Only after a colouring parameter changes
 * does the next render recompute (`SnowLine 1000` on that scene does). VistaScape
 * records this key at import and keeps using the stored map while it matches.
 */
import type { SceneDocument } from './document';
import type { SceneSettings } from './schema.gen';
import { activeEdits } from './terrain';
import { rawSeaLevel } from './verticalScale';

export function colorInputsKey(settings: SceneSettings): string {
  return JSON.stringify([
    settings.tree_line,
    settings.snow_line,
    settings.dither,
    settings.valley_effect,
    settings.valley_width,
    settings.valley_strength,
    settings.cliffs,
    settings.cliff_threshold,
    settings.cliff_strata,
    settings.cliff_strata_thickness,
    settings.cliff_strata_warp,
    settings.strata_dir,
    settings.random_seed,
    settings.grid_spacing,
    settings.vertical_scale,
  ]);
}

/**
 * The elevation range ( min,  max) the renderer holds
 * right after a script starts: the scan of the compiled-in "Flatland"
 * placeholder (docs/architecture.md rule 14: rings up to 240 m on a 1..4 floor),
 * read with `vp_globals.py --lines Render`.
 *
 * Only the post-scan  writes those globals, and the `.V4S` loader
 * does not call it when the file has a settings block (the lines then come
 * from the file), so a loaded landscape keeps the *previous* landscape's
 * range: `LoadLandscape mountain4.v4s` (max 482 m) and
 * `…/mountain1.v4s` (max ~2500 m) both leave 1 / 240. The leaf zone picker's
 * band table, the snow picker's top and the valley
 * term all read them. A generate, a terrain edit or a sea level
 * rescans ( in the sea-level driver, and the script dispatcher's
 *  after every edit), after which the grid's real range applies.
 */
export const SCRIPT_START_RANGE: readonly [number, number] = [1, 240];

/** The document fields the range globals' model reads. */
export interface ElevationRangeInputs {
  /** `V4sImport.loaderRange` (or null: a native document / no import). */
  importV4s: { loaderRange?: [number, number] } | null;
  terrain: Pick<SceneDocument['terrain'], 'source' | 'edits'>;
  settings: Pick<SceneSettings, 'sea_level' | 'vertical_scale'>;
}

/**
 * The range the renderer's two globals hold for this document, when it is not
 * the grid's own: the value the loader left there at import and that the colour
 * pass keeps using until something rescans. Null means "use the grid's own
 * range".
 *
 * `V4sImport.loaderRange` is what the globals held when the file was opened
 * (`readSceneDocument` captures the previous landscape's scan; a session that
 * starts on the placeholder has 1/240). It stops applying as soon as the
 * landscape is re-scanned:
 *
 * - a **terrain edit** (Smooth/Erode/Stretch/Enlarge/brushes) rescans;
 * - a **generate** derives a new grid and rescans;
 * - a **sea level** shifts the grid in the sea driver, which rescans;
 * - a **vertical scale** is destructive and the dispatcher calls
 *   after  (scripts: case `0x405`, GUI: ), so the global is
 *   the scaled grid's range, which the kernel derives from the scaled copy.
 */
export function storedElevationRange(
  document: ElevationRangeInputs,
  /** True when a Stretch has warped the derived grid (preview or persistent). */
  stretched = false,
): readonly [number, number] | null {
  const loader = document.importV4s?.loaderRange;
  if (!loader) return null;
  if (stretched) return null;
  if (document.terrain.source.kind !== 'imported') return null;
  if (activeEdits(document.terrain.edits).length > 0) return null;
  // A sea level rescans only when its raw sink is non-zero (W10); a non-1 scale
  // returns null below anyway, but keep the gate in the same units as the
  // runtime's pass.
  if (rawSeaLevel(document.settings.sea_level, document.settings.vertical_scale) !== 0) return null;
  if (document.settings.vertical_scale !== 1) return null;
  const [min, max] = loader;
  if (!Number.isFinite(min) || !Number.isFinite(max)) return null;
  return [Math.trunc(min), Math.trunc(max)];
}

/**
 * The values / hold *right now*, which is what a load of
 * the next landscape inherits. `liveGridRange` is the derived grid's own range
 * (the runtime's `minElevation`/`maxElevation`), or null before the first
 * landscape is derived.
 *
 * A grid the session generated or edited was rescanned, so its range is the
 * live one — with the destructive vertical scale applied ( scales
 * every sample and the dispatcher rescans; the scan skips 0 and `-0x8000`, but
 * a scaled 0 stays 0 and the sentinel stays itself, so only the truncation and
 * the sign of `k` matter here).
 */
export function currentElevationRange(
  document: ElevationRangeInputs,
  liveGridRange: readonly [number, number] | null,
  stretched = false,
): [number, number] {
  const stored = storedElevationRange(document, stretched);
  if (stored) return [stored[0], stored[1]];
  if (!liveGridRange) return [SCRIPT_START_RANGE[0], SCRIPT_START_RANGE[1]];
  const factor = document.settings.vertical_scale;
  const [min, max] = liveGridRange;
  if (!Number.isFinite(factor) || factor === 1) return [min, max];
  if (factor === 0) return [0, 0];
  const a = Math.trunc(min * factor);
  const b = Math.trunc(max * factor);
  return [Math.min(a, b), Math.max(a, b)];
}

/**
 * Record what the globals hold for a landscape that is being opened: call on
 * the freshly decoded document, before it replaces the open one, with the
 * *current* document and the derived grid's range (`currentElevationRange`).
 * A file whose load rescans carries no `loaderRange`, so this is a no-op for it.
 */
export function applyLoadRange(
  document: SceneDocument,
  current: ElevationRangeInputs,
  liveGridRange: readonly [number, number] | null,
  stretched = false,
): void {
  if (!document.importV4s?.loaderRange) return;
  document.importV4s.loaderRange = currentElevationRange(current, liveGridRange, stretched);
}
