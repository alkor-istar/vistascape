import { tabbedScreenIds, type ScreenId } from '@/screens';

/**
 * Window ▸ Next / Previous (S1). VistaScape has no MDI child windows: the
 * expected window list maps to the screen tabs, so the commands walk every
 * tab in tab order and cross group boundaries (View → Landscape → Edit →
 * Animate and back). An active screen that is not a tab (should not happen in
 * the shell) starts at the first / last tab.
 */
export function cycleScreenId(current: ScreenId, step: 1 | -1): ScreenId {
  const index = tabbedScreenIds.indexOf(current);
  if (index < 0) {
    return step === 1 ? tabbedScreenIds[0]! : tabbedScreenIds[tabbedScreenIds.length - 1]!;
  }
  return tabbedScreenIds[(index + step + tabbedScreenIds.length) % tabbedScreenIds.length]!;
}
