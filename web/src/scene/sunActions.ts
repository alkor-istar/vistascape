/**
 * Store action for the computed sun (plan section 3): one call is one undo
 * entry, because the time/location fields and the `sun_azimuth` /
 * `sun_declination` they produce are written in a single `update`.
 */
import { sunAnglesFromSettings } from '@/render/sunPosition';

import type { SceneSettings } from './schema.gen';
import { useSceneStore } from './store';

/**
 * Apply `patch` to the settings. When `sun_from_time` is on afterwards (or the
 * patch turns it on) the sun angles are recomputed in the same patch. A patch
 * that sets the angles itself switches `sun_from_time` off: a manual
 * direction wins.
 */
export function applySunSettings(
  patch: Partial<SceneSettings>,
  coalesce?: string,
  store: Pick<typeof useSceneStore, 'getState'> = useSceneStore,
): void {
  store.getState().update(
    (draft) => {
      const manual = 'sun_azimuth' in patch || 'sun_declination' in patch;
      Object.assign(draft.settings, patch);
      if (manual && !('sun_from_time' in patch)) draft.settings.sun_from_time = 0;
      if (draft.settings.sun_from_time !== 0) {
        Object.assign(draft.settings, sunAnglesFromSettings(draft.settings));
      }
    },
    coalesce === undefined ? undefined : { coalesce },
  );
}
