import { useEffect, useState } from 'react';

/** `#/gallery` → `/gallery`; empty or `#` → `/`. */
export function normalizeHash(hash: string): string {
  const path = hash.replace(/^#/, '');
  if (!path) return '/';
  return path.startsWith('/') ? path : `/${path}`;
}

/**
 * Minimal hash router: the app has two routes (`/` and `/#/gallery`), so a
 * dependency-free hook beats pulling in a router.
 */
export function useHashRoute(): string {
  const [route, setRoute] = useState(() =>
    normalizeHash(typeof globalThis.location === 'undefined' ? '' : globalThis.location.hash),
  );

  useEffect(() => {
    const onHashChange = () => setRoute(normalizeHash(globalThis.location.hash));
    globalThis.addEventListener('hashchange', onHashChange);
    return () => globalThis.removeEventListener('hashchange', onHashChange);
  }, []);

  return route;
}
