/**
 * `landscape_size_mode` (, V4S `0x2b0`): whether loading a landscape
 * may pick the grid size itself.
 *
 * - `1` Automatic — the loader resizes the grid to the file (the startup mode).
 * - `2` Fixed — a file larger than the grid is rejected and a smaller one
 *   raises the Manual/Auto placement prompt (/).
 *
 * The renderer's Landscape Size Panel writes it from two places: *Automatic!*
 * (0x423) stores 1, and **every** size button also stores 2 — clicking the
 * button of the size already in use still flips Automatic to Fixed
 * (the test notes).
 * VistaScape's Creation screen mirrors both writes (`CreationScreen.tsx`).
 */
import type { SceneDocument } from './document';

export const LANDSCAPE_SIZE_AUTOMATIC = 1;
export const LANDSCAPE_SIZE_FIXED = 2;

export type LandscapeSizeMode = typeof LANDSCAPE_SIZE_AUTOMATIC | typeof LANDSCAPE_SIZE_FIXED;

/** A stored value is either of the two modes; anything else behaves as Automatic. */
export function normalizeLandscapeSizeMode(value: number): LandscapeSizeMode {
  return value === LANDSCAPE_SIZE_FIXED ? LANDSCAPE_SIZE_FIXED : LANDSCAPE_SIZE_AUTOMATIC;
}

/**
 * Fixed size mode (`the implementation = 2`) aborts a file larger than the grid
 *; a smaller one goes through the placement prompt. Shared by
 * the File ▸ Import height sources and File ▸ Open Region…
 */
export function assertFixedSizeFit(base: SceneDocument, width: number, height: number): void {
  const [currentW, currentH] = base.settings.grid_size;
  if (
    base.settings.landscape_size_mode === LANDSCAPE_SIZE_FIXED &&
    (width > currentW || height > currentH)
  ) {
    throw new Error(
      `the imported grid is ${width} × ${height} samples, larger than the fixed ` +
        `landscape (${currentW} × ${currentH}); switch Landscape size to Automatic ` +
        'or enlarge the grid first',
    );
  }
}
