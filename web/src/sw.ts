/// <reference lib="webworker" />
/**
 * VistaScape service worker (Workbox `injectManifest`).
 *
 *  - Precache: the shell (HTML, JS, worker, WASM, fonts, icons, guide, startup
 *    scene and the textures it uses). The list is injected at build time.
 *  - Runtime: every other bundled texture is CacheFirst in a cache named after
 *    the texture manifest hash (`pwa/cacheNames.ts`).
 *  - Navigation falls back to the precached `index.html`, so any query string
 *    (`?shared=`, `?test=`) still opens the app offline.
 *  - `/.well-known/*` is network-only (assetlinks.json for the TWA).
 *  - Share target: `POST ./share-target` parks the file in IndexedDB and
 *    redirects to `./?shared=<id>` (`pwa/shareTarget.ts`).
 *  - Updates are applied only when the page asks (`SKIP_WAITING`): never
 *    automatically, so an open session is not swapped under the user.
 */
import { clientsClaim } from 'workbox-core';
import {
  cleanupOutdatedCaches,
  createHandlerBoundToURL,
  precacheAndRoute,
} from 'workbox-precaching';
import { NavigationRoute, registerRoute } from 'workbox-routing';
import { CacheFirst } from 'workbox-strategies';

import { TEXTURE_CACHE_NAME, TEXTURE_CACHE_PREFIX } from './pwa/cacheNames';
import { SHARE_ACTION_PATH, createIdbSharedFileStore, handleShareTarget } from './pwa/shareTarget';

declare const self: ServiceWorkerGlobalScope;

precacheAndRoute(self.__WB_MANIFEST);
cleanupOutdatedCaches();
// `/.well-known/` (Digital Asset Links for the Play Store wrapper) must reach
// the network, never the app shell. It is not precached either: the globs only
// match js/css/html/wasm/fonts/images/webmanifest.
registerRoute(
  new NavigationRoute(createHandlerBoundToURL('index.html'), {
    denylist: [/\/\.well-known\//],
  }),
);

const scopeUrl = new URL(self.registration.scope);
const texturePrefix = new URL('./textures/', scopeUrl).pathname;
const sharePath = new URL(`./${SHARE_ACTION_PATH}`, scopeUrl).pathname;

registerRoute(
  ({ url }) => url.origin === scopeUrl.origin && url.pathname.startsWith(texturePrefix),
  new CacheFirst({ cacheName: TEXTURE_CACHE_NAME }),
);

registerRoute(
  ({ url }) => url.origin === scopeUrl.origin && url.pathname === sharePath,
  ({ request }) =>
    handleShareTarget(request, {
      store: createIdbSharedFileStore(),
      scope: self.registration.scope,
    }),
  'POST',
);

self.addEventListener('message', (event) => {
  if (event.data && (event.data as { type?: unknown }).type === 'SKIP_WAITING') {
    void self.skipWaiting();
  }
});

self.addEventListener('activate', (event) => {
  // Drop texture caches of an older manifest.
  event.waitUntil(
    caches
      .keys()
      .then((names) =>
        Promise.all(
          names
            .filter((name) => name.startsWith(TEXTURE_CACHE_PREFIX) && name !== TEXTURE_CACHE_NAME)
            .map((name) => caches.delete(name)),
        ),
      ),
  );
});

clientsClaim();
