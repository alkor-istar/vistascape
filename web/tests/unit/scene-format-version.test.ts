// @vitest-environment node
/**
 * The `vistascape/2` format bump: this build writes `vistascape/2`, still reads
 * `vistascape/1` (migrated, re-tagged on save), and refuses a newer version — or
 * a `vistascape/2` edit kind it does not know — with a clear message instead of
 * dropping data.
 */
import { strToU8, zipSync } from 'fflate';

import { describe, expect, it } from 'vitest';

import { MemoryBlobStore } from '@/io/blobStore';
import {
  READABLE_SCENE_FORMATS,
  SCENE_FORMAT,
  assertReadableSceneFormat,
  createDefaultDocument,
  migrateDocument,
} from '@/scene/document';
import { documentFromNative, documentToNative, sceneDocumentSchema } from '@/scene/native';

/** A `.vscape` archive holding `document` as its scene.json (no blobs). */
function archive(document: unknown): Uint8Array {
  return zipSync({ 'scene.json': strToU8(JSON.stringify(document)) });
}

/** The default document as a `vistascape/1` writer stored it. */
function versionOneDocument(): Record<string, unknown> {
  return { ...JSON.parse(JSON.stringify(createDefaultDocument())), format: 'vistascape/1' };
}

describe('scene format version', () => {
  it('writes vistascape/2', async () => {
    expect(SCENE_FORMAT).toBe('vistascape/2');
    expect(createDefaultDocument().format).toBe('vistascape/2');
    expect(READABLE_SCENE_FORMATS).toEqual(['vistascape/1', 'vistascape/2']);
    const document = createDefaultDocument();
    const bytes = await documentToNative(document, new MemoryBlobStore());
    const back = await documentFromNative(bytes, new MemoryBlobStore());
    expect(back.format).toBe('vistascape/2');
  });

  it('reads a vistascape/1 document unchanged apart from the tag', async () => {
    const old = versionOneDocument();
    (old.terrain as { edits: unknown[] }).edits = [
      { kind: 'smooth' },
      { kind: 'erode', iterations: 3 },
    ];
    expect(sceneDocumentSchema.safeParse(old).success).toBe(true);
    const migrated = migrateDocument(old);
    expect(migrated.format).toBe('vistascape/2');
    expect({ ...migrated, format: 'vistascape/1' }).toEqual(old);

    const fromArchive = await documentFromNative(archive(old), new MemoryBlobStore());
    expect(fromArchive).toEqual(migrated);
    // Saving it again writes the current format.
    const resaved = await documentFromNative(
      await documentToNative(fromArchive, new MemoryBlobStore()),
      new MemoryBlobStore(),
    );
    expect(resaved).toEqual(migrated);
  });

  it('still drops an unknown edit kind from a vistascape/1 document', () => {
    const old = versionOneDocument();
    (old.terrain as { edits: unknown[] }).edits = [{ kind: 'smooth' }, { kind: 'mystery' }];
    expect(migrateDocument(old).terrain.edits).toEqual([{ kind: 'smooth' }]);
  });

  it('refuses an unknown edit kind in a vistascape/2 document instead of dropping it', async () => {
    const document = JSON.parse(JSON.stringify(createDefaultDocument())) as Record<string, unknown>;
    (document.terrain as { edits: unknown[] }).edits = [{ kind: 'smooth' }, { kind: 'mystery' }];
    expect(() => migrateDocument(document)).toThrow(
      /unsupported terrain edit "mystery".*newer version/,
    );
    await expect(documentFromNative(archive(document), new MemoryBlobStore())).rejects.toThrow(
      /unsupported terrain edit "mystery"/,
    );
  });

  it('refuses a newer version clearly', async () => {
    const future = {
      ...JSON.parse(JSON.stringify(createDefaultDocument())),
      format: 'vistascape/3',
    };
    expect(() => migrateDocument(future)).toThrow(
      /^unsupported scene format vistascape\/3: the file was saved by a newer version/,
    );
    // The archive reader reports the version, not a schema mismatch.
    await expect(documentFromNative(archive(future), new MemoryBlobStore())).rejects.toThrow(
      /unsupported scene format vistascape\/3: the file was saved by a newer version/,
    );
  });

  it('refuses a foreign or missing tag', () => {
    for (const format of ['vistascape/0', 'something-else', undefined, 2]) {
      expect(() => assertReadableSceneFormat(format)).toThrow(
        /^unsupported scene format .* \(this build reads vistascape\/1, vistascape\/2\)$/,
      );
    }
    expect(() => migrateDocument({})).toThrow(/^unsupported scene format undefined/);
    expect(() => assertReadableSceneFormat('vistascape/1')).not.toThrow();
    expect(() => assertReadableSceneFormat('vistascape/2')).not.toThrow();
  });
});
