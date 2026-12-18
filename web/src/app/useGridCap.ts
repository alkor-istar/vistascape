import { useLayoutModeContext } from '@/app/ui/layoutModeContext';
import { maxGridEdge } from '@/render/gpu/tier';
import { getActiveTier, isCoarsePointer } from '@/render/gpu/tierRuntime';

/**
 * The largest grid edge this device should create or keep (plan §5.1). The cap
 * applies in the touch layouts and on a coarse pointer; a desktop with a fine
 * pointer is never capped.
 */
export function deviceGridCap(touchLayout: boolean): number {
  if (!touchLayout && !isCoarsePointer()) return Number.POSITIVE_INFINITY;
  return maxGridEdge(getActiveTier());
}

/** The cap for the current layout (re-read on every render; tiers change rarely). */
export function useGridCap(): number {
  const mode = useLayoutModeContext();
  return deviceGridCap(mode === 'phone' || mode === 'tablet');
}
