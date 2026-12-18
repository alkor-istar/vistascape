/**
 * Layout mode (plan §4.1): which shell the app shows.
 *
 * | mode      | rule                                            |
 * |-----------|-------------------------------------------------|
 * | `desktop` | fine pointer, width >= 900 (unchanged)          |
 * | `narrow`  | fine pointer, width < 900 (today's drawers)     |
 * | `tablet`  | coarse pointer, shortest side >= 600 px         |
 * | `phone`   | coarse pointer, shortest side < 600 px          |
 *
 * A Settings override (Auto / Desktop / Tablet / Phone) wins over detection.
 */
import type { Density } from '@/app/theme';
import { useLayoutOverride, type LayoutOverride } from '@/app/layoutOverride';
import { useMediaQuery } from '@/app/useMediaQuery';

export type LayoutMode = 'desktop' | 'narrow' | 'tablet' | 'phone';

export const NARROW_QUERY = '(min-width: 900px)';
export const COARSE_QUERY = '(pointer: coarse)';
/** Both sides at least 600 px, i.e. the shortest side is. */
export const TABLET_SIZE_QUERY = '(min-width: 600px) and (min-height: 600px)';

export interface LayoutInputs {
  /** `(pointer: coarse)` matches. */
  coarse: boolean;
  /** The shortest viewport side is at least 600 px. */
  tabletSized: boolean;
  /** The viewport is at least 900 px wide. */
  wide: boolean;
}

/** The mode for the detected inputs and the user's override. Pure. */
export function layoutModeFor(inputs: LayoutInputs, override: LayoutOverride = 'auto'): LayoutMode {
  if (override === 'tablet' || override === 'phone') return override;
  if (override === 'desktop') return inputs.wide ? 'desktop' : 'narrow';
  if (inputs.coarse) return inputs.tabletSized ? 'tablet' : 'phone';
  return inputs.wide ? 'desktop' : 'narrow';
}

/** Tablet and phone use touch density; desktop and narrow keep compact. */
export function densityForMode(mode: LayoutMode): Density {
  return mode === 'tablet' || mode === 'phone' ? 'touch' : 'compact';
}

/** The live layout mode (detected inputs plus the Settings override). */
export function useLayoutMode(): LayoutMode {
  const coarse = useMediaQuery(COARSE_QUERY);
  const tabletSized = useMediaQuery(TABLET_SIZE_QUERY);
  const wide = useMediaQuery(NARROW_QUERY);
  const override = useLayoutOverride();
  return layoutModeFor({ coarse, tabletSized, wide }, override);
}
