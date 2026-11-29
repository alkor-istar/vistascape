import { useCallback, useSyncExternalStore } from 'react';

const canMatch = () => typeof globalThis.matchMedia === 'function';

/**
 * Subscribe to a CSS media query (used for the <900 px drawer layout).
 * `useSyncExternalStore` keeps the value in sync with the browser without a
 * state-synchronising effect.
 */
export function useMediaQuery(query: string): boolean {
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!canMatch()) return () => undefined;
      const list = globalThis.matchMedia(query);
      list.addEventListener('change', onStoreChange);
      return () => list.removeEventListener('change', onStoreChange);
    },
    [query],
  );

  const getSnapshot = useCallback(
    () => (canMatch() ? globalThis.matchMedia(query).matches : false),
    [query],
  );

  return useSyncExternalStore(subscribe, getSnapshot, () => false);
}
