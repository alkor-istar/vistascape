// @vitest-environment node
/**
 * The native `.vscape` format (M1 step 8): a zip of `scene.json` plus
 * content-addressed blobs, validated with zod on the way in.
 */
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';

import { describe, expect, it } from 'vitest';

import { MemoryBlobStore } from '@/io/blobStore';
import { sha256Hex } from '@/io/sha256';
import {
  createDefaultDocument,
  EXTENSION_LIST_FIELDS,
  EXTENSION_RECORD_FIELDS,
} from '@/scene/document';
import {
  documentFromNative,
  documentToNative,
  referencedBlobIds,
  sceneDocumentSchema,
} from '@/scene/native';
import { documentFromV4s } from '@/scene/v4s';

import { loadKernel } from './helpers/kernel';
import { buildSyntheticScene, gridFrom } from './helpers/legacyScene';

describe('.vscape round-trip', () => {
  it('round-trips the default document', async () => {
    const blobs = new MemoryBlobStore();
    const document = createDefaultDocument();
    const bytes = await documentToNative(document, blobs);
    const back = await documentFromNative(bytes, new MemoryBlobStore());
    expect(back).toEqual(document);
  });

  it('stores the terrain grid as a blob and finds it again', async () => {
    const blobs = new MemoryBlobStore();
    const grid = new Uint8Array(8);
    const blobId = await blobs.put(grid);
    const document = createDefaultDocument();
    document.terrain.source = {
      kind: 'imported',
      blobId,
      width: 2,
      height: 2,
      minElevation: 1,
      maxElevation: 2,
    };
    expect(referencedBlobIds(document)).toEqual([blobId]);
    const bytes = await documentToNative(document, blobs);
    const restoredBlobs = new MemoryBlobStore();
    const back = await documentFromNative(bytes, restoredBlobs);
    expect(back.terrain.source).toEqual(document.terrain.source);
    expect(await restoredBlobs.get(blobId)).toEqual(grid);
  });

  it('carries the Image screen overlays with the document', async () => {
    const blobs = new MemoryBlobStore();
    const pixels = new Uint8Array(4 * 3 * 4).fill(5);
    const blobId = await blobs.put(pixels);
    const document = createDefaultDocument();
    document.images.background = { blobId, width: 4, height: 3, name: 'Texture\\BackGr\\Sky1.tga' };
    document.settings.background = 1;
    expect(referencedBlobIds(document)).toEqual([blobId]);
    const bytes = await documentToNative(document, blobs);
    const restoredBlobs = new MemoryBlobStore();
    const back = await documentFromNative(bytes, restoredBlobs);
    expect(back.images).toEqual(document.images);
    expect(back.settings.background).toBe(1);
    expect(await restoredBlobs.get(blobId)).toEqual(pixels);
  });

  it('carries the road cells with the document', async () => {
    const blobs = new MemoryBlobStore();
    const document = createDefaultDocument();
    document.roads = [
      { cell: [3, 4], slot: 0x58 },
      { cell: [5, 6], slot: 0x5b },
    ];
    const back = await documentFromNative(
      await documentToNative(document, blobs),
      new MemoryBlobStore(),
    );
    expect(back.roads).toEqual(document.roads);
  });

  it('carries the painted cells and the cloud pattern with the document', async () => {
    const blobs = new MemoryBlobStore();
    const pattern = new Uint8Array(256 * 256).fill(9);
    const cloudBlobId = await blobs.put(pattern);
    const document = createDefaultDocument();
    document.paints = [
      { cell: [3, 4], slot: 0x33 },
      { cell: [5, 6], slot: 0x32 },
      { cell: [7, 8], slot: 0 },
    ];
    document.cloudPatternBlobId = cloudBlobId;
    expect(referencedBlobIds(document)).toEqual([cloudBlobId]);
    const restoredBlobs = new MemoryBlobStore();
    const back = await documentFromNative(await documentToNative(document, blobs), restoredBlobs);
    expect(back.paints).toEqual(document.paints);
    expect(back.cloudPatternBlobId).toBe(cloudBlobId);
    expect(await restoredBlobs.get(cloudBlobId)).toEqual(pattern);
  });

  it('persists every top-level document key', () => {
    // `sceneDocumentSchema` is the gate a saved document passes through, and a
    // plain `z.object` silently strips a key it does not list. Pinning its keys
    // to a fresh document's makes a new `SceneDocument` field that was not added
    // to the schema fail here instead of being lost on the next round trip.
    // Optional fields are absent from a fresh document, so they are listed here
    // (the opaque editor extensions are covered by legacy-drop.test.ts).
    const optionalKeys = ['geo', 'materials', ...EXTENSION_RECORD_FIELDS, ...EXTENSION_LIST_FIELDS];
    expect(new Set(Object.keys(sceneDocumentSchema.shape))).toEqual(
      new Set([...Object.keys(createDefaultDocument()), ...optionalKeys]),
    );
  });

  it('opens a scene.json saved before the roads existed', async () => {
    const blobs = new MemoryBlobStore();
    const document = createDefaultDocument();
    document.roads = [{ cell: [3, 4], slot: 0x58 }];
    const entries = unzipSync(await documentToNative(document, blobs));
    const raw = JSON.parse(strFromU8(entries['scene.json']!)) as Record<string, unknown>;
    delete raw.roads;
    const stripped = zipSync({ 'scene.json': strToU8(JSON.stringify(raw)) });
    const back = await documentFromNative(stripped, new MemoryBlobStore());
    expect(back.roads).toEqual([]);
  });

  it('opens a scene.json saved before the overlays existed', async () => {
    const blobs = new MemoryBlobStore();
    const entries = unzipSync(await documentToNative(createDefaultDocument(), blobs));
    const raw = JSON.parse(strFromU8(entries['scene.json']!)) as Record<string, unknown>;
    delete raw.images;
    const stripped = zipSync({ 'scene.json': strToU8(JSON.stringify(raw)) });
    const back = await documentFromNative(stripped, new MemoryBlobStore());
    expect(back.images).toEqual({ background: null, foreground: null });
  });

  it('rejects an archive whose blob does not match its hash', async () => {
    const blobs = new MemoryBlobStore();
    const grid = new Uint8Array(4096).fill(7);
    const blobId = await blobs.put(grid);
    const document = createDefaultDocument();
    document.terrain.source = {
      kind: 'imported',
      blobId,
      width: 64,
      height: 32,
      minElevation: 0,
      maxElevation: 7,
    };
    const bytes = await documentToNative(document, blobs);
    // Flip a byte inside the stored blob entry itself: the SHA-256 no longer
    // matches its name. (Searching the raw archive for a 7 would hit the JSON.)
    const { unzipSync, zipSync } = await import('fflate');
    const entries = unzipSync(bytes);
    const name = Object.keys(entries).find((key) => key.includes(blobId));
    expect(name).toBeDefined();
    const blob = entries[name!]!.slice();
    blob[0] = 8;
    entries[name!] = blob;
    const corrupted = zipSync(entries);
    await expect(documentFromNative(corrupted, new MemoryBlobStore())).rejects.toThrow(
      /SHA-256|invalid|unexpected/i,
    );
  });

  it('rejects a scene.json that is not a vistascape document', async () => {
    const blobs = new MemoryBlobStore();
    const document = createDefaultDocument();
    const bytes = await documentToNative(document, blobs);
    expect(bytes.byteLength).toBeGreaterThan(0);
    const wrong = JSON.stringify({ ...document, format: 'something-else' });
    const { zipSync, strToU8 } = await import('fflate');
    await expect(
      documentFromNative(zipSync({ 'scene.json': strToU8(wrong) }), new MemoryBlobStore()),
    ).rejects.toThrow(/invalid scene\.json|unsupported scene format/);
  });
});

describe('.vscape from an imported scene', () => {
  it('keeps the scene byte-identical through the native format', async () => {
    const kernel = await loadKernel();
    const scene = await buildSyntheticScene({
      grid: gridFrom(6, 6, (col, row) => 100 + col * 5 + row * 3),
    });
    const blobs = new MemoryBlobStore();
    const document = await documentFromV4s(scene.parsed, blobs);

    const archive = await documentToNative(document, blobs);
    const restoredBlobs = new MemoryBlobStore();
    const restored = await documentFromNative(archive, restoredBlobs);
    expect(restored).toEqual(document);

    const container = await (
      await import('@/scene/v4s')
    ).containerBytesFromDocument(restored, restoredBlobs);
    expect(Buffer.from(kernel.writeV4s(container)).equals(Buffer.from(scene.bytes))).toBe(true);
    // And the blob ids are the SHA-256 of their bytes.
    const source = restored.terrain.source;
    if (source.kind === 'imported') {
      const data = await restoredBlobs.get(source.blobId);
      expect(sha256Hex(data!)).toBe(source.blobId);
    }
  });
});
