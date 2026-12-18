/**
 * Service worker registration and the app-side PWA glue.
 *
 * Does nothing in `npm run dev` or the unit tests (no worker is built there).
 * A built app registers `sw.js`, asks for persistent storage once it is
 * installed and after the first explicit save, fetches the offline texture pack
 * when the preference says so, and offers a Reload toast for a waiting update.
 */
import { Workbox } from 'workbox-window';

import { flushAutosave } from '@/io/autosave';
import { finalRenderBusy } from '@/app/renderHook';
import { getAnimationRun } from '@/app/animationRun';
import { pushToast } from '@/app/ui/toasts';
import { useSceneStore } from '@/scene/store';

import { startOfflineDownload } from './offlineJob';
import { offlinePackWanted, readOfflineEnvironment, readOfflinePref } from './offlinePack';
import { requestPersistentStorage } from './storage';
import { applyUpdate } from './updateFlow';

/** Where the worker is served, relative to the page (sub-path safe). */
const WORKER_URL = `${import.meta.env.BASE_URL}sw.js`;

export function pwaSupported(): boolean {
  return (
    !import.meta.env.DEV &&
    typeof navigator !== 'undefined' &&
    'serviceWorker' in navigator &&
    typeof window !== 'undefined' &&
    window.isSecureContext
  );
}

function persistAfterFirstSave(): void {
  const unsubscribe = useSceneStore.subscribe((state, previous) => {
    if (state.savedRevision === previous.savedRevision) return;
    unsubscribe();
    void requestPersistentStorage();
  });
}

function maybeDownloadOfflinePack(): void {
  const wanted = offlinePackWanted(
    readOfflinePref(globalThis.localStorage),
    readOfflineEnvironment(),
  );
  if (!wanted) return;
  // Let the first render and the startup scene finish before using the network.
  globalThis.setTimeout(() => void startOfflineDownload(), 5000);
}

export function registerPwa(): void {
  if (!pwaSupported()) return;
  const wb = new Workbox(WORKER_URL, { scope: `${import.meta.env.BASE_URL}` });

  wb.addEventListener('waiting', () => {
    pushToast({
      tone: 'info',
      sticky: true,
      message: 'A new version of VistaScape is ready',
      detail: 'Reload to update. Your work is saved first.',
      action: {
        label: 'Reload',
        onClick: () => {
          void applyUpdate({
            isBusy: () => finalRenderBusy() || getAnimationRun().running,
            flushAutosave,
            activate: () => {
              wb.addEventListener('controlling', () => window.location.reload());
              wb.messageSkipWaiting();
            },
          }).then((outcome) => {
            if (outcome === 'busy') {
              pushToast({
                tone: 'info',
                message: 'Finish or cancel the running render before updating',
              });
            }
          });
        },
      },
    });
  });

  window.addEventListener('appinstalled', () => void requestPersistentStorage());
  persistAfterFirstSave();
  wb.register().then(
    () => maybeDownloadOfflinePack(),
    () => undefined,
  );
}
