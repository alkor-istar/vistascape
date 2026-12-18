/**
 * The device's grid-size cap (plan §5.1 "Max grid offered"): which Creation
 * tiers a phone or tablet may pick, and how a larger loaded landscape is
 * brought under the cap with the kernel's `shrink`.
 */
import { GRID_SIZES, type GridSize } from './terrain';

const ORDER: readonly GridSize[] = ['small', 'large', 'huge', 'mega', 'ohmygod'];

/** The tiers whose working edge fits under `cap` (always at least Small). */
export function allowedGridSizes(cap: number): GridSize[] {
  const fit = ORDER.filter((size) => GRID_SIZES[size] <= cap);
  return fit.length > 0 ? fit : ['small'];
}

/** The largest tier under `cap`. */
export function largestGridSize(cap: number): GridSize {
  const fit = allowedGridSizes(cap);
  return fit[fit.length - 1] ?? 'small';
}

/** Working samples per side of a buffer grid (the buffer carries a 2-sample border). */
export function workingEdge(grid: { width: number; height: number }): number {
  return Math.max(Math.min(grid.width, grid.height) - 2, 0);
}

/** True when a loaded grid is larger than the cap allows. */
export function exceedsGridCap(grid: { width: number; height: number }, cap: number): boolean {
  return Number.isFinite(cap) && workingEdge(grid) > cap;
}

/** How many halving shrinks bring `edge` under `cap` (0 when it already fits). */
export function shrinkStepsFor(edge: number, cap: number): number {
  let steps = 0;
  let current = edge;
  while (current > cap && steps < 4 && current >= 64) {
    current = Math.floor(current / 2);
    steps += 1;
  }
  return steps;
}
