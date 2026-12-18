/**
 * Loading a landscape larger than the device's grid cap (plan §5.1): a toast
 * warns and offers to downsample with the kernel's Shrink, which halves the
 * grid per step. Declining (dismissing the toast) keeps the full scene.
 */
import { useEffect, useRef } from 'react';

import { useLayoutMode } from '@/app/useLayoutMode';
import { deviceGridCap } from '@/app/useGridCap';
import { pushToast } from '@/app/ui/toasts';
import { exceedsGridCap, shrinkStepsFor, workingEdge } from '@/scene/gridCap';
import { useSceneStore } from '@/scene/store';
import {
  applyTerrainEdit,
  getTerrainRuntime,
  useTerrainRuntime,
  whenTerrainSettled,
} from '@/scene/terrainRuntime';

/** Shrink the landscape (one undoable edit per halving) until it fits `cap`. */
export async function downsampleToCap(cap: number): Promise<void> {
  const grid = getTerrainRuntime().grid;
  if (!grid) return;
  const steps = shrinkStepsFor(workingEdge(grid), cap);
  for (let step = 0; step < steps; step += 1) {
    const current = getTerrainRuntime().grid;
    if (!current || !exceedsGridCap(current, cap)) return;
    applyTerrainEdit({ kind: 'shrink', autoSize: true });
    await whenTerrainSettled();
  }
}

/** Push the offer toast when `grid` is over `cap`; returns whether it did. */
export function offerGridDownsample(grid: { width: number; height: number }, cap: number): boolean {
  if (!exceedsGridCap(grid, cap)) return false;
  const edge = workingEdge(grid);
  pushToast({
    tone: 'info',
    sticky: true,
    message: `This landscape is ${edge}×${edge}; this device handles up to ${cap}×${cap}`,
    detail: 'Downsampling keeps it smooth. Dismiss to keep the full-size landscape.',
    action: { label: 'Downsample', onClick: () => void downsampleToCap(cap) },
  });
  return true;
}

/** Offers a downsample once per loaded scene whose grid exceeds the device cap. */
export function useGridCapOffer(): void {
  const mode = useLayoutMode();
  const cap = deviceGridCap(mode === 'phone' || mode === 'tablet');
  const loads = useSceneStore((state) => state.loads);
  const { grid, status } = useTerrainRuntime();
  const seen = useRef<{ loads: number; staleGrid: unknown } | null>(null);
  useEffect(() => {
    if (!Number.isFinite(cap)) return;
    // A load replaces the document before the runtime derives its grid: wait for
    // a grid that is not the one the load found.
    if (seen.current === null || seen.current.loads !== loads) {
      seen.current = { loads, staleGrid: seen.current === null && loads === 0 ? null : grid };
    }
    if (status !== 'idle' || !grid || grid === seen.current.staleGrid) return;
    const checked = seen.current.loads;
    seen.current = { loads: checked, staleGrid: grid };
    offerGridDownsample(grid, cap);
  }, [cap, grid, loads, status]);
}
