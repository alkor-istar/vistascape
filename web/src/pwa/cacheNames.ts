/**
 * Cache names shared by the service worker and the page.
 *
 * The bundled-texture runtime cache is named after a hash of the texture
 * manifest, so shipping different art (a manifest change) starts a fresh cache
 * and the activate step of the worker drops the old one.
 */
import manifest from '@/scene/textureManifest.json';

/** FNV-1a (32-bit) of a string, as 8 hex digits. */
export function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

export const TEXTURE_CACHE_PREFIX = 'vistascape-textures-';

/** The runtime texture cache name for a manifest. */
export function textureCacheNameFor(textureManifest: unknown): string {
  return `${TEXTURE_CACHE_PREFIX}${fnv1a(JSON.stringify(textureManifest))}`;
}

/** The cache the current build's textures live in. */
export const TEXTURE_CACHE_NAME = textureCacheNameFor(manifest);
