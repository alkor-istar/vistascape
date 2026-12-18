/** Fullscreen API helpers (feature-detected; absent on some embedded browsers). */
import { useSyncExternalStore } from 'react';

export function fullscreenSupported(): boolean {
  const doc = globalThis.document;
  return Boolean(doc && doc.fullscreenEnabled && doc.documentElement?.requestFullscreen);
}

export function isFullscreen(): boolean {
  return Boolean(globalThis.document?.fullscreenElement);
}

/** Enter fullscreen, or leave it when already in it. Resolves once settled. */
export async function toggleFullscreen(): Promise<void> {
  const doc = globalThis.document;
  if (!fullscreenSupported()) return;
  try {
    if (doc.fullscreenElement) await doc.exitFullscreen();
    else await doc.documentElement.requestFullscreen();
  } catch {
    // Refused (no user activation, policy): the button simply does nothing.
  }
}

const subscribe = (onChange: () => void): (() => void) => {
  globalThis.document?.addEventListener('fullscreenchange', onChange);
  return () => globalThis.document?.removeEventListener('fullscreenchange', onChange);
};

/** True while the page is fullscreen. */
export function useIsFullscreen(): boolean {
  return useSyncExternalStore(subscribe, isFullscreen, () => false);
}
