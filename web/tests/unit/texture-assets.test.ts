/**
 * The texture library (M8 step 3): the document key, the resolution order
 * (embedded blob before the bundled library), the decode cache and the failure
 * reporting. The decoders are faked, so this runs without a browser or a
 * worker.
 */
import { beforeEach, describe, expect, it } from 'vitest';

import { MemoryBlobStore } from '@/io/blobStore';
import { buildTextureIndex, groupTextures } from '@/render/gpu/textures';
import { createDefaultDocument, type TextureRef } from '@/scene/document';
import {
  clearTextureCache,
  loadTextureAssets,
  textureAssetsKey,
  textureExtension,
  type TextureSources,
} from '@/scene/textureAssets';

function ref(patch: Partial<TextureRef> = {}): TextureRef {
  return {
    slot: 0x2d,
    name: 'Texture\\Ground\\Grass2.tga',
    blobId: null,
    width: 2,
    height: 2,
    deformation: 100,
    ...patch,
  };
}

/** Fake sources: every call is counted, and the decoders return solid pixels. */
function fakeSources(patch: Partial<TextureSources> = {}) {
  const calls = { blob: 0, bundledFile: 0, browserImage: 0, kernelImage: 0, mips: 0 };
  const sources: TextureSources = {
    blob: async () => {
      calls.blob += 1;
      return new Uint8Array(2 * 2 * 4).fill(9);
    },
    bundledFile: async () => {
      calls.bundledFile += 1;
      return new Uint8Array([1, 2, 3]);
    },
    browserImage: async () => {
      calls.browserImage += 1;
      return { width: 4, height: 4, pixels: new Uint8Array(4 * 4 * 4).fill(7) };
    },
    kernelImage: async () => {
      calls.kernelImage += 1;
      return { width: 3, height: 5, pixels: new Uint8Array(3 * 5 * 4).fill(5) };
    },
    mips: async (pixels, width, height) => {
      calls.mips += 1;
      return { widths: Uint32Array.from([width]), heights: Uint32Array.from([height]), pixels };
    },
    ...patch,
  };
  return { sources, calls };
}

beforeEach(() => {
  clearTextureCache();
});

describe('the texture key', () => {
  it('ignores everything outside the texture table', () => {
    const document = createDefaultDocument();
    const before = textureAssetsKey(document);
    document.settings.exposure += 1;
    expect(textureAssetsKey(document)).toBe(before);
  });

  it('changes with each field of a reference', () => {
    const document = createDefaultDocument();
    const keys = new Set<string>();
    for (const patch of [
      {},
      { slot: 0x2e },
      { name: 'other.tga' },
      { blobId: 'abc' },
      { width: 3 },
      { height: 3 },
      { deformation: 0 },
    ]) {
      document.textures = [ref(patch)];
      keys.add(textureAssetsKey(document));
    }
    expect(keys.size).toBe(7);
  });
});

describe('the texture loader', () => {
  it('prefers the embedded blob over the bundled file', async () => {
    const blobs = new MemoryBlobStore();
    const blobId = await blobs.put(new Uint8Array(2 * 2 * 4).fill(3));
    const { sources, calls } = fakeSources({
      blob: (id) => {
        calls.blob += 1;
        return blobs.get(id);
      },
    });
    const loaded = await loadTextureAssets([ref({ blobId })], sources);
    expect(loaded.failures).toEqual([]);
    expect(calls.blob).toBe(1);
    expect(calls.bundledFile).toBe(0);
    const asset = loaded.textures.get(0x2d)!;
    expect([asset.width, asset.height]).toEqual([2, 2]);
    expect(asset.pixels[0]).toBe(3);
    expect(asset.mips?.widths[0]).toBe(2);
  });

  it('reads the bundled file by legacy name and lets the browser decode it', async () => {
    const { sources, calls } = fakeSources();
    const loaded = await loadTextureAssets(
      [
        ref({ slot: 0x2d, name: 'Texture\\Ground\\Grass2.tga' }),
        ref({ slot: 0x44, name: 'Texture\\House\\H1front.tga' }),
        ref({ slot: 0x22, name: 'Texture\\Tree\\Palm.tga' }),
      ],
      sources,
    );
    expect(calls.bundledFile).toBe(3);
    // Every shipped file is WebP/JPEG, so the browser decodes the batch.
    expect(calls.browserImage).toBe(3);
    expect(calls.kernelImage).toBe(0);
    expect(loaded.textures.get(0x44)).toMatchObject({ width: 4, height: 4 });
    expect(loaded.textures.get(0x22)).toMatchObject({ width: 4, height: 4 });
  });

  it('skips a names-only slot the bundled library does not know', async () => {
    const { sources, calls } = fakeSources();
    const loaded = await loadTextureAssets(
      [ref({ name: 'Texture\\Ground\\NotBundled.tga' })],
      sources,
    );
    expect(loaded.textures.size).toBe(0);
    expect(loaded.failures).toEqual([]);
    expect(calls.bundledFile).toBe(0);
  });

  it('decodes a texture once and reuses it for a later load', async () => {
    const { sources, calls } = fakeSources();
    await loadTextureAssets([ref()], sources);
    await loadTextureAssets([ref()], sources);
    expect(calls.bundledFile).toBe(1);
    expect(calls.mips).toBe(1);
    // A second slot pointing at the same file shares the decode too, but the
    // asset is its own: the renderer places textures by `asset.slot`.
    const loaded = await loadTextureAssets([ref({ slot: 0x2e })], sources);
    expect(loaded.textures.get(0x2e)?.slot).toBe(0x2e);
    expect(calls.bundledFile).toBe(1);
  });

  it('gives every slot sharing one file its own index entry', async () => {
    // Under tree 4..1 with one map (the under-tree probe): before the fix the
    // shared decode carried the first slot, so only that slot was placed and
    // the other three drew untextured.
    const { sources, calls } = fakeSources();
    const refs = [0x38, 0x39, 0x3a, 0x3b].map((slot) => ref({ slot }));
    const loaded = await loadTextureAssets(refs, sources);
    expect(calls.bundledFile).toBe(1);
    expect([...loaded.textures.values()].map((asset) => asset.slot).sort()).toEqual([
      0x38, 0x39, 0x3a, 0x3b,
    ]);
    const index = buildTextureIndex(refs, groupTextures(loaded.textures.values()));
    for (const slot of [0x38, 0x39, 0x3a, 0x3b]) expect(index[slot * 4 + 3]).toBe(1);
  });

  it('reports a slot that fails to decode and keeps the others', async () => {
    const { sources } = fakeSources({
      bundledFile: async (path) => {
        if (path.includes('Grass2')) throw new Error(`${path} is missing from the bundle`);
        return new Uint8Array([1]);
      },
    });
    const loaded = await loadTextureAssets(
      [
        ref({ slot: 0x2d, name: 'Texture\\Ground\\Grass2.tga' }),
        ref({ slot: 0x2e, name: 'Texture\\Ground\\Stone4.tga' }),
      ],
      sources,
    );
    expect([...loaded.textures.keys()]).toEqual([0x2e]);
    expect(loaded.failures).toHaveLength(1);
    expect(loaded.failures[0]).toContain('Grass2');
  });

  it('reports a missing blob instead of rendering garbage', async () => {
    const { sources } = fakeSources({ blob: async () => null });
    const loaded = await loadTextureAssets([ref({ blobId: 'gone' })], sources);
    expect(loaded.textures.size).toBe(0);
    expect(loaded.failures[0]).toContain('blob gone is missing');
  });

  it('keeps the pixels when the kernel refuses the mip chain', async () => {
    const { sources } = fakeSources({ mips: async () => null });
    const loaded = await loadTextureAssets([ref()], sources);
    expect(loaded.textures.get(0x2d)?.mips).toBeNull();
    expect(loaded.textures.get(0x2d)?.pixels.length).toBeGreaterThan(0);
  });
});

describe('texture paths', () => {
  it('reads the extension past DOS and POSIX separators', () => {
    expect(textureExtension('Texture\\Ground\\Grass2.TGA')).toBe('tga');
    expect(textureExtension('Texture/Ground/grass.jpeg')).toBe('jpeg');
    expect(textureExtension('Texture\\Ground\\noext')).toBe('');
    expect(textureExtension('a.b\\noext')).toBe('');
  });
});
