import { createContext, useContext } from 'react';

import type { LayoutMode } from '@/app/useLayoutMode';

/**
 * The layout mode the app shell is in. Wrappers that change shape per mode
 * (`Dialog` as a full-screen sheet on `phone`) read it; outside a provider the
 * mode is `desktop`, so existing screens and tests are unaffected.
 */
export const LayoutModeContext = createContext<LayoutMode>('desktop');

export function useLayoutModeContext(): LayoutMode {
  return useContext(LayoutModeContext);
}
