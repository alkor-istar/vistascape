/**
 * The browser's "unsaved changes" prompt for a tab close/reload (RV15).
 *
 * The autosave flushes the scene on `pagehide`, but that only protects the
 * restore path — closing the tab is still the user's last chance to notice
 * unsaved work. This registers one `beforeunload` listener for the app's whole
 * life; it reads the scene store at event time, so editing does not re-register
 * (or re-render) anything.
 *
 * Touch devices (a coarse pointer) never prompt: the prompt is unreliable on
 * Android, and the autosave (flushed on hide and when a long job starts) plus
 * the silent restore after a discard are the safety net there.
 */
import { useEffect } from 'react';

import { isCoarsePointer } from '@/render/gpu/tierRuntime';
import { useSceneStore } from '@/scene/store';

/** Prompt beforeunload while the scene has unsaved changes. */
export function useBeforeUnloadPrompt(): void {
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onBeforeUnload = (event: BeforeUnloadEvent): void => {
      if (isCoarsePointer()) return;
      if (!useSceneStore.getState().isDirty()) return;
      // Chrome needs both; `preventDefault()` is the standard signal and
      // `returnValue` the legacy one the browser's prompt keys off.
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, []);
}
