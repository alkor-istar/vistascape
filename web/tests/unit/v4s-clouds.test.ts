// @vitest-environment node
/**
 * The `.V4S` cloud sections (M4–M7 review A4): the `cloud_colors` table follows
 * the cloud settings, a generated pattern is written as the `clouds` section,
 * and both survive a write → read round trip. Unedited bundled scenes keep
 * their byte identity (v4s.test.ts).
 */
import { beforeAll, describe, expect, it } from 'vitest';

import { MemoryBlobStore } from '@/io/blobStore';
import { createDefaultDocument, type SceneDocument } from '@/scene/document';
import { cloudColourTable } from '@/scene/derived';
import {
  cloudColoursForExport,
  containerBytesFromDocument,
  containerFromDocument,
  documentFromV4s,
  parseContainer,
  setTextureTableKernel,
} from '@/scene/v4s';

import { loadKernel } from './helpers/kernel';
import { buildSyntheticScene, gridFrom } from './helpers/legacyScene';

async function glue() {
  await loadKernel();
  return import('@/kernel/pkg/vistascape_kernel.js');
}

beforeAll(async () => {
  const kernel = await loadKernel();
  setTextureTableKernel({
    parseTextureTable: async (data) => kernel.parseTextureTable(data),
    decodeTextureBlob: async (data, slot, sectionStart) =>
      kernel.decodeTextureBlob(data, slot, sectionStart),
    textureMips: async (data, width, height) => kernel.textureMips(data, width, height),
  });
});

/** The kernel's `R, G, B, A` table as the file's `[B, G, R, A]` entries. */
function fileEntries(table: Uint8Array): number[][] {
  const entries: number[][] = [];
  for (let i = 0; i < 256; i += 1) {
    entries.push([table[i * 4 + 2]!, table[i * 4 + 1]!, table[i * 4]!, table[i * 4 + 3]!]);
  }
  return entries;
}

async function roundTrip(
  document: SceneDocument,
  blobs: MemoryBlobStore,
  cloudPattern?: Uint8Array | null,
) {
  const kernel = await loadKernel();
  const bytes = kernel.writeV4s(
    await containerBytesFromDocument(document, blobs, { cloudPattern: cloudPattern ?? null }),
  );
  const parsed = parseContainer(kernel.parseV4s(bytes));
  const back = await documentFromV4s(parsed, blobs);
  return { parsed, back };
}

describe('cloud colour table', () => {
  it('matches the kernel table the renderer uploads', async () => {
    const k = await glue();
    for (const coverage of [0, 20, 35, 60, 100]) {
      for (const sharpness of [0, 1, 50, 100]) {
        for (const edge of [0, 20, 255]) {
          for (const rgb of [
            [255, 255, 255],
            [255, 235, 175],
            [0, 10, 200],
          ] as const) {
            const expected = k.cloud_table(coverage, sharpness, edge, rgb[0], rgb[1], rgb[2]);
            expect(cloudColourTable(coverage, sharpness, edge, rgb)).toEqual(expected);
          }
        }
      }
    }
  });

  it('is rebuilt from the current settings for a new document', async () => {
    const k = await glue();
    const document = createDefaultDocument();
    document.settings.cloud_coverage = 55;
    document.settings.cloud_sharpness = 30;
    document.settings.cloud_edge_brightness = 40;
    document.colours.slots[0x4c]!.rgb = [200, 180, 160];
    expect(cloudColoursForExport(document)).toEqual(
      fileEntries(k.cloud_table(55, 30, 40, 200, 180, 160)),
    );
  });
});

describe('generated cloud pattern export', () => {
  it('writes the generated pattern and its table, and reads them back', async () => {
    const k = await glue();
    const blobs = new MemoryBlobStore();
    const document = createDefaultDocument();
    document.settings.clouds = 1;
    document.settings.cloud_size = 4;
    const pattern = k.cloud_pattern(4, 123456);

    const container = await containerFromDocument(document, blobs, { cloudPattern: pattern });
    expect(container.grids.find((grid) => grid.name === 'clouds')?.data).toEqual(pattern);
    expect(container.meta.cloud_colors).toBeDefined();

    const { parsed, back } = await roundTrip(document, blobs, pattern);
    expect(parsed.grids.find((grid) => grid.name === 'clouds')?.data).toEqual(pattern);
    const s = document.settings;
    const rgb = document.colours.slots[0x4c]!.rgb;
    expect(parsed.meta.cloud_colors).toEqual(
      fileEntries(
        k.cloud_table(
          s.cloud_coverage,
          s.cloud_sharpness,
          s.cloud_edge_brightness,
          rgb[0],
          rgb[1],
          rgb[2],
        ),
      ),
    );
    const blobId = back.importV4s?.cloudBlobId;
    expect(blobId).toBeTruthy();
    expect(await blobs.get(blobId!)).toEqual(pattern);
  });

  it('writes no clouds section when the clouds are off or no pattern is given', async () => {
    const blobs = new MemoryBlobStore();
    const document = createDefaultDocument();
    document.settings.clouds = 0;
    const off = await containerFromDocument(document, blobs, {
      cloudPattern: new Uint8Array(65536),
    });
    expect(off.grids.some((grid) => grid.name === 'clouds')).toBe(false);
    document.settings.clouds = 1;
    const none = await containerFromDocument(document, blobs);
    expect(none.grids.some((grid) => grid.name === 'clouds')).toBe(false);
  });

  it('writes a pattern the user loaded or generated into the document', async () => {
    const blobs = new MemoryBlobStore();
    const document = createDefaultDocument();
    document.settings.clouds = 0;
    const pattern = new Uint8Array(65536).map((_, i) => i & 0xff);
    document.cloudPatternBlobId = await blobs.put(pattern);
    const out = await containerFromDocument(document, blobs);
    expect(out.grids.find((grid) => grid.name === 'clouds')?.data).toEqual(pattern);
    expect(out.meta.cloud_colors).toBeDefined();
  });

  it('rejects a wrongly sized generated pattern', async () => {
    const document = createDefaultDocument();
    document.settings.clouds = 1;
    await expect(
      containerFromDocument(document, new MemoryBlobStore(), { cloudPattern: new Uint8Array(10) }),
    ).rejects.toThrow(/65536/);
  });
});

describe('imported scene cloud sections', { timeout: 30_000 }, () => {
  async function importScene() {
    const k = await glue();
    const pattern = k.cloud_pattern(8, 123456);
    const scene = await buildSyntheticScene({
      grid: gridFrom(6, 6, (col, row) => 100 + col * 5 + row * 3),
      cloudPattern: pattern,
      sections: { clouds: true, cloud_colors: true },
    });
    const blobs = new MemoryBlobStore();
    const document = await documentFromV4s(scene.parsed, blobs);
    expect(document.importV4s?.cloudBlobId).toBeTruthy();
    return { blobs, parsed: scene.parsed, document, pattern };
  }

  it('keeps the file table while the cloud inputs are unchanged', async () => {
    const { parsed, document } = await importScene();
    expect(cloudColoursForExport(document)).toBe(document.importV4s!.cloudColours);
    expect(cloudColoursForExport(document)).toEqual(parsed.meta.cloud_colors);
  });

  for (const [label, edit] of [
    ['coverage', (d: SceneDocument) => (d.settings.cloud_coverage = 80)],
    ['sharpness', (d: SceneDocument) => (d.settings.cloud_sharpness = 90)],
    ['edge brightness', (d: SceneDocument) => (d.settings.cloud_edge_brightness = 0)],
    ['cloud colour', (d: SceneDocument) => (d.colours.slots[0x4c]!.rgb = [10, 20, 30])],
  ] as const) {
    it(`rebuilds the table after a ${label} edit and round-trips it`, async () => {
      const k = await glue();
      const { blobs, parsed, document } = await importScene();
      edit(document);
      const { parsed: written, back } = await roundTrip(document, blobs);
      const s = document.settings;
      const rgb = document.colours.slots[0x4c]!.rgb;
      const expected = fileEntries(
        k.cloud_table(
          s.cloud_coverage,
          s.cloud_sharpness,
          s.cloud_edge_brightness,
          rgb[0],
          rgb[1],
          rgb[2],
        ),
      );
      expect(written.meta.cloud_colors).toEqual(expected);
      expect(written.meta.cloud_colors).not.toEqual(parsed.meta.cloud_colors);
      // Re-imported, the table is the file's own again and stays as written.
      expect(cloudColoursForExport(back)).toEqual(expected);
    });
  }

  it('writes the generated pattern when "Generated" replaced the imported one', async () => {
    const k = await glue();
    const { blobs, document } = await importScene();
    document.importV4s!.cloudBlobId = null;
    const pattern = k.cloud_pattern(document.settings.cloud_size || 8, 123456);
    const { parsed } = await roundTrip(document, blobs, pattern);
    expect(parsed.grids.find((grid) => grid.name === 'clouds')?.data).toEqual(pattern);
  });
});
