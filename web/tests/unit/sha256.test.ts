import { createHash } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { MemoryBlobStore } from '@/io/blobStore';
import { sha256Hex } from '@/io/sha256';
import { hashGrid, terrainStateHash, type TerrainGrid } from '@/scene/terrain';

const reference = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');

function pattern(length: number): Uint8Array {
  return Uint8Array.from({ length }, (_, index) => (index * 167 + (index >> 8)) & 0xff);
}

describe('sha256Hex', () => {
  it('matches the published vectors', () => {
    expect(sha256Hex(new Uint8Array())).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
    expect(sha256Hex(new TextEncoder().encode('abc'))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  it('matches Node at every padding length', () => {
    for (let length = 0; length <= 200; length += 1) {
      const data = pattern(length);
      expect(sha256Hex(data), `length ${length}`).toBe(reference(data));
    }
  });

  it('matches Node on a large buffer and on an offset view', () => {
    const data = pattern(1_000_003);
    expect(sha256Hex(data)).toBe(reference(data));
    expect(sha256Hex(data.subarray(5, 70_000))).toBe(reference(data.subarray(5, 70_000)));
  });
});

describe('hashing without Web Crypto (plain HTTP from a LAN address)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('still hashes terrain states, grids and blobs', async () => {
    vi.stubGlobal('crypto', {});
    const grid = { width: 2, height: 2, data: new Int16Array(16).fill(7) } as TerrainGrid;
    const cells = new Uint8Array(new Int16Array(9).fill(7).buffer);
    await expect(hashGrid(grid)).resolves.toBe(reference(cells));
    await expect(terrainStateHash({ kind: 'imported', blobId: 'x' } as never, [])).resolves.toMatch(
      /^[0-9a-f]{64}$/,
    );
    await expect(new MemoryBlobStore().put(pattern(10))).resolves.toBe(reference(pattern(10)));
  });
});
