// @vitest-environment node
/**
 * The `.V4S` texture table (M8 step 3, M9 step 6): the "objects" section
 * imports into `document.textures`, a names-only export re-imports to the same
 * slots, names and Deformation values, and an "Embed textures" export writes
 * the table plus a mip chain the reader can resolve again
 * (docs/architecture.md rules 1–3, docs/formats/v4s.md §Textures section).
 */
import { describe, expect, it, vi } from 'vitest';

import { MemoryBlobStore } from '@/io/blobStore';
import { createDefaultDocument, type TextureRef } from '@/scene/document';
import {
  containerBytesFromDocument,
  documentFromV4s,
  objectsSectionFromTextures,
  parseContainer,
  setTextureTableKernel,
  TEXTURE_ENTRY_STRIDE,
  TEXTURE_TABLE_BYTES,
  texturesFromObjectsSection,
} from '@/scene/v4s';

import { loadKernel, type TestKernel } from './helpers/kernel';

/** Point the importer at the real kernel (the app uses the worker client). */
async function installKernel(): Promise<TestKernel> {
  const kernel = await loadKernel();
  setTextureTableKernel({
    parseTextureTable: async (data) => kernel.parseTextureTable(data),
    decodeTextureBlob: async (data, slot, sectionStart) =>
      kernel.decodeTextureBlob(data, slot, sectionStart),
    textureMips: async (data, width, height) => kernel.textureMips(data, width, height),
  });
  return kernel;
}

function decodeHex(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1)
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

/** An i32 field of the section (the level records' `size` and `offset`). */
function i32(section: Uint8Array, at: number): number {
  return new DataView(section.buffer, section.byteOffset, section.byteLength).getInt32(at, true);
}

const TABLE = TEXTURE_TABLE_BYTES;
const STRIDE = TEXTURE_ENTRY_STRIDE;

interface EntrySpec {
  slot: number;
  deform: number;
  name: string;
  width: number;
  height: number;
  /** Level-0 `size` (w·h·6 for an embedded texture, 0 for names-only). */
  size: number;
  /** Level-0 blob offset in the file; 0 for names-only. */
  offset: number;
}

/** The nine mip levels' sizes: dims halve with a floor of 1 (textures.md rule 1). */
function levelSizes(width: number, height: number): [number, number][] {
  return Array.from({ length: 9 }, (_unused, level) => [
    Math.max(1, width >> level),
    Math.max(1, height >> level),
  ]);
}

/**
 * A synthetic "objects" section: the table plus one embedded blob per entry
 * that carries pixels, with the nine level records and offsets the expected
 * saver writes (level 0's `size` is `w·h·6`, the blob offset its file offset).
 */
function objectsSection(entries: readonly EntrySpec[]): Uint8Array {
  const blobs = entries.map((entry) =>
    entry.size === 0
      ? null
      : levelSizes(entry.width, entry.height).map(([w, h]) => new Uint8Array(w * h * 4)),
  );
  const blobBytes = blobs.reduce(
    (sum, blob) => sum + (blob ? blob.reduce((n, l) => n + l.length, 0) : 0),
    0,
  );
  const section = new Uint8Array(TABLE + blobBytes);
  const view = new DataView(section.buffer);
  let at = TABLE;
  entries.forEach((entry, index) => {
    const base = entry.slot * STRIDE;
    section[base] = entry.slot;
    view.setInt16(base + 2, entry.deform, true);
    section.set(new TextEncoder().encode(entry.name), base + 4);
    const levels = levelSizes(entry.width, entry.height);
    let inside = 0;
    levels.forEach(([width, height], level) => {
      const record = base + 0x104 + level * 0x10;
      view.setInt32(record, width, true);
      view.setInt32(record + 4, height, true);
      view.setInt32(record + 8, level === 0 ? entry.size : 0, true);
      view.setInt32(record + 12, level === 0 ? entry.offset : inside, true);
      inside += width * height * 4;
    });
    const blob = blobs[index];
    if (blob) {
      // Level 0 is stored as A<<24|R<<16|G<<8|B words, i.e. B, G, R, A bytes.
      for (const [level, pixels] of blob.entries()) {
        for (let pixel = 0; pixel < pixels.length / 4; pixel += 1) {
          const value = (level + 1) * 10 + pixel;
          pixels.set([value, value + 1, value + 2, 255], pixel * 4);
        }
        section.set(pixels, at);
        at += pixels.length;
      }
    }
  });
  return section;
}

const GRASS: EntrySpec = {
  slot: 0x2d,
  deform: 100,
  name: 'Texture\\Ground\\Grass2.tga',
  width: 2,
  height: 2,
  size: 24,
  offset: TABLE,
};

describe('the texture table import', () => {
  it('builds a TextureRef per named slot and stores embedded pixels', async () => {
    await installKernel();
    const blobs = new MemoryBlobStore();
    const section = objectsSection([GRASS]);
    const textures = await texturesFromObjectsSection(section, blobs);

    expect(textures).toHaveLength(1);
    const [grass] = textures;
    expect(grass).toMatchObject({
      slot: 0x2d,
      name: 'Texture\\Ground\\Grass2.tga',
      width: 2,
      height: 2,
      deformation: 100,
    });
    expect(grass!.blobId).toHaveLength(64);
    // The blob is the decoded RGBA level 0, not the stored ARGB words: the
    // words are B, G, R, A, so pixel 0 of level 1 (10, 11, 12) reads 12, 11, 10.
    const stored = (await blobs.get(grass!.blobId!))!;
    expect(stored.length).toBe(2 * 2 * 4);
    expect(Array.from(stored)).toEqual([
      12, 11, 10, 255, 13, 12, 11, 255, 14, 13, 12, 255, 15, 14, 13, 255,
    ]);
  });

  it('keeps a names-only entry without a blob and with its level-0 size', async () => {
    await installKernel();
    const blobs = new MemoryBlobStore();
    const section = objectsSection([
      {
        slot: 0x44,
        deform: 100,
        name: 'Texture\\House\\H1front.tga',
        width: 134,
        height: 70,
        size: 0,
        offset: 0,
      },
    ]);
    const [house] = await texturesFromObjectsSection(section, blobs);
    expect(house).toEqual({
      slot: 0x44,
      name: 'Texture\\House\\H1front.tga',
      blobId: null,
      width: 134,
      height: 70,
      deformation: 100,
    });
  });

  it('skips unnamed slots', async () => {
    await installKernel();
    const section = objectsSection([]);
    expect(await texturesFromObjectsSection(section, new MemoryBlobStore())).toEqual([]);
  });

  it('reads a names-only table with several named slots in table order', async () => {
    await installKernel();
    const section = objectsSection([
      {
        slot: 0x2d,
        deform: 0x4a54,
        name: 'Texture\\Ground\\Grass2.tga',
        width: 134,
        height: 70,
        size: 0,
        offset: 0,
      },
      {
        slot: 0x44,
        deform: 100,
        name: 'Texture\\House\\H1front.tga',
        width: 256,
        height: 171,
        size: 0,
        offset: 0,
      },
      {
        slot: 0x50,
        deform: 100,
        name: 'Texture\\House\\H1side.tga',
        width: 256,
        height: 256,
        size: 0,
        offset: 0,
      },
    ]);
    const textures = await texturesFromObjectsSection(section, new MemoryBlobStore());
    // G1's names-only save keeps the typed Deformation junk on a ground slot.
    expect(textures.map((texture) => texture.slot)).toEqual([0x2d, 0x44, 0x50]);
    expect(textures.map((texture) => [texture.width, texture.height])).toEqual([
      [134, 70],
      [256, 171],
      [256, 256],
    ]);
    expect(textures.every((texture) => texture.blobId === null)).toBe(true);
    expect(textures[0]!.name.endsWith('Grass2.tga')).toBe(true);
    expect(textures[0]!.deformation).toBe(0x4a54);
  });
});

describe('the names-only export', () => {
  const textures: TextureRef[] = [
    {
      slot: 0x2d,
      name: 'Texture\\Ground\\Grass2.tga',
      blobId: 'abc',
      width: 128,
      height: 128,
      deformation: 100,
    },
    {
      slot: 0x00,
      name: 'Texture\\Ground\\Floor.tga',
      blobId: null,
      width: 64,
      height: 32,
      deformation: 0,
    },
  ];

  it('writes the names-only entry: flag 0, Deformation, name and dims, no blob', async () => {
    const section = await objectsSectionFromTextures(textures);
    expect(section.length).toBe(TABLE);
    const view = new DataView(section.buffer);
    const base = 0x2d * STRIDE;
    expect(section[base]).toBe(0);
    expect(view.getInt16(base + 2, true)).toBe(100);
    const name = new TextDecoder().decode(section.subarray(base + 4, base + 4 + 25));
    expect(name).toBe('Texture\\Ground\\Grass2.tga');
    // NUL-terminated inside the 0x100-byte field.
    expect(section[base + 4 + 25]).toBe(0);
    expect(view.getInt32(base + 0x104, true)).toBe(128);
    expect(view.getInt32(base + 0x108, true)).toBe(128);
    // Names only: the level-0 size and the blob offset are zeroed.
    expect(view.getInt32(base + 0x10c, true)).toBe(0);
    expect(view.getInt32(base + 0x110, true)).toBe(0);
    // Slot 0 is a normal names-only entry too: the flag is 0 for every slot.
    expect(section[0]).toBe(0);
    expect(view.getInt16(2, true)).toBe(0);
  });

  it('re-imports to the same slot, name and Deformation', async () => {
    await installKernel();
    const section = await objectsSectionFromTextures(textures);
    const imported = await texturesFromObjectsSection(section, new MemoryBlobStore());
    // Slots come back in table order, which is what a re-import produces.
    expect(imported).toEqual([{ ...textures[1]! }, { ...textures[0]!, blobId: null }]);
  });

  it('writes names as Latin-1 and reads them back the same', async () => {
    await installKernel();
    const latin = { ...textures[1]!, name: 'Texture\\Caféÿ.tga' };
    // U+0416 and an astral char are not Latin-1: one `?` per code point.
    const wide = { ...textures[0]!, name: 'aЖ\u{1F332}b.tga' };
    const section = await objectsSectionFromTextures([latin, wide]);
    const bytes = (slot: number, length: number) =>
      Array.from(section.subarray(slot * STRIDE + 4, slot * STRIDE + 4 + length));
    expect(bytes(0x00, 14)).toEqual([...Buffer.from('Texture\\Caf', 'latin1'), 0xe9, 0xff, 0x2e]);
    expect(bytes(0x2d, 9)).toEqual([...Buffer.from('a??b.tga', 'latin1'), 0]);
    const imported = await texturesFromObjectsSection(section, new MemoryBlobStore());
    expect(imported.map((texture) => texture.name)).toEqual([latin.name, 'a??b.tga']);
  });

  it('writes names only for a reference whose pixels are gone', async () => {
    await installKernel();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const textures: TextureRef[] = [
      {
        slot: 0x2d,
        name: 'Texture\\Ground\\Grass2.tga',
        blobId: 'not-in-the-store',
        width: 4,
        height: 4,
        deformation: 100,
      },
    ];
    const section = await objectsSectionFromTextures(textures, new Map());
    expect(section.length).toBe(TABLE);
    expect(section[0x2d * STRIDE]).toBe(0);
    expect(i32(section, 0x2d * STRIDE + 0x10c)).toBe(0);
    expect(i32(section, 0x2d * STRIDE + 0x110)).toBe(0);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('slot 0x2d'));
    warn.mockRestore();

    const [imported] = await texturesFromObjectsSection(section, new MemoryBlobStore());
    expect(imported).toEqual({
      slot: 0x2d,
      name: 'Texture\\Ground\\Grass2.tga',
      blobId: null,
      width: 4,
      height: 4,
      deformation: 100,
    });
  });
});

describe('the embedded export', () => {
  /** An i32 field of the section (the level records' `size` and `offset`). */
  function i32(section: Uint8Array, at: number): number {
    return new DataView(section.buffer, section.byteOffset, section.byteLength).getInt32(at, true);
  }

  /** Two textures with 4 × 4 RGBA level-0 pixels in a blob store. */
  async function authored() {
    await installKernel();
    const blobs = new MemoryBlobStore();
    const pixels = (seed: number): Uint8Array => {
      const bytes = new Uint8Array(4 * 4 * 4);
      for (let index = 0; index < 16; index += 1) {
        bytes.set([seed + index, seed + index + 1, seed + index + 2, 255], index * 4);
      }
      return bytes;
    };
    const grassPixels = pixels(10);
    const housePixels = pixels(90);
    const textures: TextureRef[] = [
      {
        slot: 0x2d,
        name: 'Texture\\Ground\\Grass2.tga',
        blobId: await blobs.put(grassPixels),
        width: 4,
        height: 4,
        deformation: 0x4a54,
      },
      {
        slot: 0x44,
        name: 'Texture\\House\\H1front.tga',
        blobId: await blobs.put(housePixels),
        width: 4,
        height: 4,
        deformation: 100,
      },
    ];
    return { blobs, textures, grassPixels, housePixels };
  }

  /** A document carrying `textures`, with no elevation section. */
  function documentWith(textures: TextureRef[]) {
    const document = createDefaultDocument();
    document.textures = textures;
    return document;
  }

  it('imports references with their pixels, Deformation and dimensions', async () => {
    const { blobs, textures } = await authored();
    const embed = new Map<number, Uint8Array>();
    for (const texture of textures) {
      embed.set(texture.slot, (await blobs.get(texture.blobId!))!);
    }
    const embedded = await objectsSectionFromTextures(textures, embed);
    expect(embedded.length).toBeGreaterThan(TABLE);

    const imported = await texturesFromObjectsSection(embedded, new MemoryBlobStore());
    expect(imported.map((texture) => texture.slot)).toEqual([0x2d, 0x44]);
    expect(imported.map((texture) => [texture.width, texture.height])).toEqual([
      [4, 4],
      [4, 4],
    ]);
    expect(imported.map((texture) => texture.deformation)).toEqual([0x4a54, 100]);
    expect(imported.every((texture) => texture.blobId !== null)).toBe(true);
  });

  it('writes the imported section back with resolved level-0 pointers', async () => {
    const { blobs, textures, grassPixels } = await authored();
    const document = documentWith(textures);
    const kernel = await installKernel();
    const written = kernel.writeV4s(
      await containerBytesFromDocument(document, blobs, {
        embedTextures: true,
        sections: { heights: false },
      }),
    );
    const reread = parseContainer(kernel.parseV4s(written));
    expect(Number(reread.meta.header.ofs_objects)).toBe(0xd00);

    const section = decodeHex(reread.meta.objects_raw!);
    expect(section.length).toBeGreaterThan(TABLE);
    // The writer's section-relative pointer plus the section's own offset.
    expect(i32(section, 0x2d * STRIDE + 0x110)).toBe(0xd00 + TABLE);
    expect(i32(section, 0x44 * STRIDE + 0x110)).toBeGreaterThan(0xd00 + TABLE);

    const fresh = new MemoryBlobStore();
    const redocument = await documentFromV4s(reread, fresh);
    expect(redocument.textures.map((texture) => texture.slot)).toEqual([0x2d, 0x44]);
    const after = await fresh.get(redocument.textures[0]!.blobId!);
    // The reader decodes level 0 back to the same RGBA pixels the export
    // started from (the ARGB words are an encoding detail).
    expect(Array.from(after!.subarray(0, 16))).toEqual(Array.from(grassPixels.subarray(0, 16)));
  });

  it('moves the level-0 pointers to wherever the section lands', async () => {
    const { blobs, textures } = await authored();
    const document = documentWith(textures);
    // No colour/attribute tables first, so the section starts at 0x400.
    const kernel = await installKernel();
    const written = kernel.writeV4s(
      await containerBytesFromDocument(document, blobs, {
        embedTextures: true,
        sections: { colors: false, attributes: false, heights: false },
      }),
    );
    const reread = parseContainer(kernel.parseV4s(written));
    expect(Number(reread.meta.header.ofs_objects)).toBe(0x400);
    const section = decodeHex(reread.meta.objects_raw!);
    expect(i32(section, 0x2d * STRIDE + 0x110)).toBe(0x400 + TABLE);

    // The reader subtracts it again: slot 0x44's pixels come back as stored,
    // not as the first blob's (the bug a multi-texture section exposed).
    const fresh = new MemoryBlobStore();
    const redocument = await documentFromV4s(reread, fresh);
    for (const [index, texture] of redocument.textures.entries()) {
      const before = await blobs.get(textures[index]!.blobId!);
      const after = await fresh.get(texture.blobId!);
      expect(Buffer.from(after!).equals(Buffer.from(before!)), `slot ${index} pixels`).toBe(true);
    }
  });

  it('re-exports its own output unchanged', async () => {
    const { blobs, textures } = await authored();
    const document = documentWith(textures);
    const kernel = await installKernel();
    const written = kernel.writeV4s(
      await containerBytesFromDocument(document, blobs, {
        embedTextures: true,
        sections: { heights: false },
      }),
    );
    const fresh = new MemoryBlobStore();
    const redocument = await documentFromV4s(parseContainer(kernel.parseV4s(written)), fresh);
    const again = kernel.writeV4s(
      await containerBytesFromDocument(redocument, fresh, {
        embedTextures: true,
        sections: { heights: false },
      }),
    );
    expect(Buffer.from(again).equals(Buffer.from(written))).toBe(true);
  });

  it('saves the names-only layout when the export does not embed', async () => {
    const { blobs, textures } = await authored();
    const document = documentWith(textures);
    const kernel = await installKernel();
    const written = kernel.writeV4s(
      await containerBytesFromDocument(document, blobs, {
        sections: { heights: false },
      }),
    );
    const reread = parseContainer(kernel.parseV4s(written));
    const section = decodeHex(reread.meta.objects_raw!);
    // No blobs: the section is the table alone.
    expect(section.length).toBe(TABLE);

    const redocument = await documentFromV4s(reread, new MemoryBlobStore());
    expect(redocument.textures.map((texture) => texture.slot)).toEqual([0x2d, 0x44]);
    expect(redocument.textures.every((texture) => texture.blobId === null)).toBe(true);
    expect(redocument.textures.map((texture) => texture.deformation)).toEqual([0x4a54, 100]);
    expect(redocument.textures.map((texture) => texture.name)).toEqual(
      textures.map((texture) => texture.name),
    );
  });
});
