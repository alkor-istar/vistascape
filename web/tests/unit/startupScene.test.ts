/**
 * The bundled startup scene loader: `public/scenes/startup.vscape` fetched at
 * runtime and decoded through the native `.vscape` reader, with the
 * compiled-in default document as the fallback when the bundle cannot be read.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MemoryBlobStore, setSceneBlobStore } from '@/io/blobStore';
import { createDefaultDocument } from '@/scene/document';
import { documentToNative } from '@/scene/native';
import {
  STARTUP_SCENE_NAME,
  bundledStartupSceneUrl,
  loadStartupSceneDocument,
  startupSceneOrDefault,
} from '@/scene/startupScene';

beforeEach(() => {
  setSceneBlobStore(new MemoryBlobStore());
});

afterEach(() => {
  vi.unstubAllGlobals();
  setSceneBlobStore(null);
});

async function vscapeBytes(heading: number): Promise<Uint8Array<ArrayBuffer>> {
  const document = createDefaultDocument();
  document.settings.heading = heading;
  // `slice` re-types the fresh array as Uint8Array<ArrayBuffer> for `Response`.
  return (await documentToNative(document, new MemoryBlobStore())).slice();
}

describe('bundledStartupSceneUrl', () => {
  it('points at the bundled scene under the Vite base path', () => {
    expect(bundledStartupSceneUrl().endsWith(`scenes/${STARTUP_SCENE_NAME}`)).toBe(true);
  });
});

describe('loadStartupSceneDocument', () => {
  it('fetches and decodes the bundled scene', async () => {
    const bytes = await vscapeBytes(321);
    const fetchMock = vi.fn(async () => new Response(bytes));
    vi.stubGlobal('fetch', fetchMock);

    const document = await loadStartupSceneDocument();

    expect(fetchMock).toHaveBeenCalledWith(bundledStartupSceneUrl());
    expect(document?.settings.heading).toBe(321);
  });

  it('returns null when the bundle answers with an error status', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('nope', { status: 404 })),
    );
    expect(await loadStartupSceneDocument()).toBeNull();
  });

  it('returns null when the bundle cannot be fetched or decoded', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Promise.reject(new Error('offline'))),
    );
    expect(await loadStartupSceneDocument()).toBeNull();

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new Uint8Array([1, 2, 3]))),
    );
    expect(await loadStartupSceneDocument()).toBeNull();
  });
});

describe('startupSceneOrDefault', () => {
  it('returns the bundled scene when it can be read', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(await vscapeBytes(654))),
    );
    expect((await startupSceneOrDefault()).settings.heading).toBe(654);
  });

  it('falls back to the compiled-in default document', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Promise.reject(new Error('offline'))),
    );
    const document = await startupSceneOrDefault();
    expect(document.settings.heading).toBe(createDefaultDocument().settings.heading);
  });
});
