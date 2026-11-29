import { groupedScreenIds, type ScreenId } from '@/screens';

/**
 * Window ▸ Next / Previous (S1). VistaScape has no MDI child windows: the
 * expected window list maps to the screen sections, so the commands walk every
 * section in page order and cross group boundaries (Terrain → Landscape →
 * Render and back). An active screen that is not grouped (should not happen in
 * the shell) starts at the first / last section.
 */
export function cycleScreenId(current: ScreenId, step: 1 | -1): ScreenId {
  const index = groupedScreenIds.indexOf(current);
  if (index < 0) {
    return step === 1 ? groupedScreenIds[0]! : groupedScreenIds[groupedScreenIds.length - 1]!;
  }
  return groupedScreenIds[(index + step + groupedScreenIds.length) % groupedScreenIds.length]!;
}
