/**
 * The bundled startup scene.
 *
 * `test-scenes/startup.vscape` ships in the bundle as
 * `public/scenes/startup.vscape`, so a static host serves it like the texture
 * library and no install directory is needed. It is the scene File ▸ New
 * Landscape resets to and the scene a first run (no autosave to restore)
 * starts from, in place of the compiled-in placeholder document.
 */
import { sceneBlobStore } from '@/io/blobStore';

import { createDefaultDocument, type SceneDocument } from './document';
import { documentFromNative } from './native';

/** The bundled scene's file name (also the name the open scene reports). */
export const STARTUP_SCENE_NAME = 'startup.vscape';

/** The URL of the bundled startup scene, respecting the configured Vite base path. */
export function bundledStartupSceneUrl(): string {
  const base = import.meta.env.BASE_URL ?? './';
  return `${base}scenes/${STARTUP_SCENE_NAME}`;
}

/**
 * Decode the bundled startup scene, or null when the bundle cannot be read.
 * A missing or corrupt asset never blocks startup: the callers either keep
 * the compiled-in placeholder or fall back to the default document.
 */
export async function loadStartupSceneDocument(): Promise<SceneDocument | null> {
  try {
    const response = await fetch(bundledStartupSceneUrl());
    if (!response.ok) return null;
    const bytes = new Uint8Array(await response.arrayBuffer());
    return await documentFromNative(bytes, sceneBlobStore());
  } catch {
    return null;
  }
}

/** The startup scene, or the compiled-in default document when the bundle is unreadable. */
export async function startupSceneOrDefault(): Promise<SceneDocument> {
  return (await loadStartupSceneDocument()) ?? createDefaultDocument();
}
