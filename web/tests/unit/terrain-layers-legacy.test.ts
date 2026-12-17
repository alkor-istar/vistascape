// @vitest-environment node
/**
 * The layer metadata and disabled entries are scene-file state only: a `.V4S`
 * export writes the replayed grid, so it must not change with them.
 */
import { describe, expect, it } from 'vitest';

import { MemoryBlobStore } from '@/io/blobStore';
import { documentFromV4s, containerBytesFromDocument } from '@/scene/v4s';

import { loadKernel } from './helpers/kernel';
import { buildSyntheticScene, gridFrom } from './helpers/legacyScene';

describe('legacy export ignores layer metadata', () => {
  it('writes the same bytes with disabled, named and tagged entries', async () => {
    const kernel = await loadKernel();
    const scene = await buildSyntheticScene({
      grid: gridFrom(6, 6, (col, row) => 100 + col * 5 + row * 3),
    });
    const blobs = new MemoryBlobStore();
    const plain = await documentFromV4s(scene.parsed, blobs);
    const tagged = structuredClone(plain);
    tagged.terrain.edits = [
      { kind: 'smooth', id: 'a', label: 'Soft', disabled: true },
      { kind: 'enlargeAll', interpolate: true, id: 'b', disabled: true },
    ];

    const write = async (document: typeof plain) =>
      Buffer.from(kernel.writeV4s(await containerBytesFromDocument(document, blobs)));
    const expected = await write(plain);
    expect(expected.equals(Buffer.from(scene.bytes))).toBe(true);
    expect((await write(tagged)).equals(expected)).toBe(true);
  });
});
