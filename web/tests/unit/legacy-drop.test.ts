// @vitest-environment node
/**
 * The legacy-drop guard: every optional editor field (usability plan) is
 * state the legacy `.V4S` writer never reads. For each field this exports a
 * `.V4S` with and without it and asserts identical bytes, and that the
 * `.vscape` round trip keeps it (`z.object` strips unknown keys, so a field
 * missing from `sceneDocumentSchema` would silently vanish).
 *
 * A milestone that adds an optional document field adds one row to `FIELDS`.
 */
import { describe, expect, it } from 'vitest';

import { MemoryBlobStore } from '@/io/blobStore';
import { createDefaultDocument, migrateDocument, type SceneDocument } from '@/scene/document';
import { documentFromNative, documentToNative } from '@/scene/native';

import { buildSyntheticScene, gridFrom } from './helpers/legacyScene';

interface OptionalField {
  name: keyof SceneDocument;
  /** A representative non-empty payload. */
  value: unknown;
}

const FIELDS: OptionalField[] = [
  {
    name: 'materials',
    value: { names: { '12': 'Moss' }, groups: [{ id: 'g1', name: 'Ground', slots: [12] }] },
  },
  {
    name: 'views',
    value: [
      {
        id: 'v1',
        name: 'Overlook',
        camera_position: [1, 2, 3],
        target_position: [4, 5, 6],
        bank: 0,
        focal_length: 1.5,
      },
    ],
  },
  { name: 'looks', value: { active: 'dusk', overrides: { haze: 220 } } },
  {
    name: 'renderQueue',
    value: [
      {
        id: 'job-1',
        view: 'v1',
        look: 'dusk',
        size: [640, 480],
        supersample: 2,
        mode: 'enhanced',
        format: 'png',
        name: 'overlook-dusk',
      },
    ],
  },
  {
    name: 'animation',
    value: {
      tracks: [
        {
          id: 'haze',
          target: { kind: 'setting', id: 'haze' },
          keys: [{ frame: 0, value: 1, ease: 'linear' }],
          enabled: true,
        },
      ],
    },
  },
  {
    name: 'geo',
    value: {
      lat: 46.2,
      lon: 10.5,
      crs: 'EPSG:4326',
      cellMetres: [30, 30],
      northUp: true,
      source: 'GeoTIFF',
    },
  },
];

const grid = gridFrom(6, 6, (col, row) => 100 + col * 5 + row * 3);

describe('legacy export drops the optional editor fields', () => {
  it('covers every optional extension field of the document', () => {
    // Guards the table itself: a new optional field must be listed here.
    const base = new Set(Object.keys(createDefaultDocument()));
    const extensions = FIELDS.map((field) => field.name);
    expect(new Set(extensions).size).toBe(FIELDS.length);
    for (const name of extensions) expect(base.has(name)).toBe(false);
  });

  it.each(FIELDS)('$name: .V4S bytes are identical with and without it', async (field) => {
    const without = await buildSyntheticScene({ grid });
    const withField = await buildSyntheticScene({
      grid,
      mutate: (document) => {
        (document as unknown as Record<string, unknown>)[field.name] = structuredClone(field.value);
      },
    });
    expect(withField.bytes.length).toBeGreaterThan(0);
    expect(Buffer.from(withField.bytes).equals(Buffer.from(without.bytes))).toBe(true);
  });

  it('all fields together still export the same bytes', async () => {
    const without = await buildSyntheticScene({ grid });
    const withAll = await buildSyntheticScene({
      grid,
      mutate: (document) => {
        for (const field of FIELDS) {
          (document as unknown as Record<string, unknown>)[field.name] = structuredClone(
            field.value,
          );
        }
      },
    });
    expect(Buffer.from(withAll.bytes).equals(Buffer.from(without.bytes))).toBe(true);
  });
});

describe('.vscape keeps the optional editor fields', () => {
  it.each(FIELDS)('$name survives the native round trip', async (field) => {
    const document = createDefaultDocument();
    (document as unknown as Record<string, unknown>)[field.name] = structuredClone(field.value);
    const archive = await documentToNative(document, new MemoryBlobStore());
    const back = await documentFromNative(archive, new MemoryBlobStore());
    expect((back as unknown as Record<string, unknown>)[field.name]).toEqual(field.value);
  });

  it('a scene without them reads back without them', async () => {
    const archive = await documentToNative(createDefaultDocument(), new MemoryBlobStore());
    const back = await documentFromNative(archive, new MemoryBlobStore());
    for (const field of FIELDS) expect(field.name in back).toBe(false);
  });

  it('migrateDocument drops a field of the wrong shape instead of keeping it', () => {
    const raw = { ...createDefaultDocument(), materials: [1], views: { a: 1 }, geo: 'x' };
    const migrated = migrateDocument(raw) as unknown as Record<string, unknown>;
    expect('materials' in migrated).toBe(false);
    expect('views' in migrated).toBe(false);
    expect('geo' in migrated).toBe(false);
  });
});
