/**
 * The native scene format `.vscape`: a zip holding
 * `scene.json` (the document) and `blobs/<sha-256>.bin` for every binary
 * section it references.
 *
 * Blobs are stored uncompressed (the elevation grids are already PackBits
 * compressed); `scene.json` is deflated. Reading verifies each blob's name
 * against its SHA-256, so a corrupted archive is rejected instead of silently
 * producing a wrong landscape.
 */
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { z } from 'zod';

import type { BlobStore } from '@/io/blobStore';
import { sha256Hex } from '@/io/blobStore';

import { migrateDocument, type SceneDocument } from './document';

export const NATIVE_SCENE_ENTRY = 'scene.json';
export const NATIVE_BLOB_PREFIX = 'blobs/';

/** Blob ids the document references. */
export function referencedBlobIds(document: SceneDocument): string[] {
  const ids = new Set<string>();
  if (document.terrain.source.kind === 'imported') ids.add(document.terrain.source.blobId);
  const imported = document.importV4s;
  if (imported) {
    for (const id of [imported.colormapBlobId, imported.shademapBlobId, imported.cloudBlobId]) {
      if (id) ids.add(id);
    }
  }
  if (document.cloudPatternBlobId) ids.add(document.cloudPatternBlobId);
  for (const image of [document.images.background, document.images.foreground]) {
    if (image) ids.add(image.blobId);
  }
  for (const texture of document.textures) if (texture.blobId) ids.add(texture.blobId);
  return [...ids];
}

const colourSlotSchema = z.object({
  rgb: z.tuple([z.number(), z.number(), z.number()]),
  attributes: z.object({
    phong_intensity: z.number(),
    phong_sharpness: z.number(),
    flare_intensity: z.number(),
    flare_radius: z.number(),
    roughness: z.number(),
  }),
});

const settingValueSchema = z.union([
  z.number(),
  z.string(),
  z.array(z.union([z.number(), z.string()])),
]);

const pathNodeSchema = z.object({
  x: z.number(),
  y: z.number(),
  z: z.number(),
  targetX: z.number(),
  targetY: z.number(),
  targetZ: z.number(),
  speed: z.number(),
  targetState: z.number(),
  roll: z.number(),
  rollAux: z.number(),
});

/**
 * Runtime shape of `scene.json`. Settings are validated as "number, string or
 * an array of those" and merged over the catalog defaults by
 * `migrateDocument`, which is where a missing or renamed field is handled.
 * A field that later milestones add is optional here, so an older file still
 * opens (`images`, `roads`).
 */
export const sceneDocumentSchema = z.object({
  format: z.literal('vistascape/1'),
  settings: z.record(z.string(), settingValueSchema),
  colours: z.object({ slots: z.array(colourSlotSchema) }),
  // The terrain block is validated loosely on purpose: `migrateDocument` fills
  // in a source's newer fields and drops edits it does not understand, so an
  // older `.vscape` still opens.
  terrain: z.object({
    source: z.discriminatedUnion('kind', [
      z.looseObject({ kind: z.literal('generated') }),
      z.looseObject({ kind: z.literal('imported'), blobId: z.string() }),
    ]),
    edits: z.array(z.looseObject({ kind: z.string() })),
    // The Enhanced, non-destructive Stretch parameter. Optional: a `.vscape`
    // saved before the field, or a Classic scene, has none.
    stretch: z.object({ divisor: z.number(), afterEdit: z.number().optional() }).optional(),
    // The manual-placement origin (T2). Optional: a `.vscape` saved before the
    // field, or a scene that never placed anything, has none and reads as the
    // whole-grid origin `[0, 0]` (`terrainOrigin`).
    origin: z.tuple([z.number(), z.number()]).optional(),
  }),
  objects: z.array(
    z.object({
      type: z.enum(['house1', 'house2', 'house3', 'house4', 'palm', 'oak', 'cactus', 'pine']),
      cell: z.tuple([z.number(), z.number()]),
      rotation: z.number(),
    }),
  ),
  // The road cells: optional so a `.vscape` saved before they existed
  // still opens (`migrateDocument` fills them in).
  roads: z
    .array(
      z.object({
        cell: z.tuple([z.number(), z.number()]),
        slot: z.number(),
      }),
    )
    .optional(),
  // The Placement Water/Beach paints: optional for the same reason as `roads`
  // (`migrateDocument` drops slots the tools do not write).
  paints: z
    .array(
      z.object({
        cell: z.tuple([z.number(), z.number()]),
        slot: z.number(),
      }),
    )
    .optional(),
  trees: z.object({ zoneLists: z.array(z.number()) }),
  path: z.object({
    settingsWords: z.array(z.number()),
    nodes: z.array(pathNodeSchema),
  }),
  textures: z.array(
    z.object({
      slot: z.number(),
      name: z.string(),
      blobId: z.string().nullable(),
      width: z.number(),
      height: z.number(),
      deformation: z.number(),
    }),
  ),
  // The cloud density bitmap loaded or generated on the Sky screen; optional
  // so a `.vscape` saved before it existed still opens.
  cloudPatternBlobId: z.string().nullable().optional(),
  // The Image screen's overlay images. Optional so a `.vscape`
  // saved before they existed still opens (`migrateDocument` fills them in).
  images: z
    .object({
      background: z
        .object({ blobId: z.string(), width: z.number(), height: z.number(), name: z.string() })
        .nullable(),
      foreground: z
        .object({ blobId: z.string(), width: z.number(), height: z.number(), name: z.string() })
        .nullable(),
    })
    .optional(),
  importV4s: z.unknown().nullable(),
});

/** Serialise a document and its blobs to `.vscape` bytes. */
export async function documentToNative(
  document: SceneDocument,
  blobs: BlobStore,
): Promise<Uint8Array> {
  const files: Record<string, Uint8Array | [Uint8Array, { level: 0 }]> = {
    [NATIVE_SCENE_ENTRY]: strToU8(JSON.stringify(document)),
  };
  for (const id of referencedBlobIds(document)) {
    const data = await blobs.get(id);
    if (!data) throw new Error(`missing blob ${id} for the native scene`);
    files[`${NATIVE_BLOB_PREFIX}${id}.bin`] = [data, { level: 0 }];
  }
  return zipSync(files);
}

/** Parse `.vscape` bytes into a document, storing its blobs. */
export async function documentFromNative(
  bytes: Uint8Array,
  blobs: BlobStore,
): Promise<SceneDocument> {
  const entries = unzipSync(bytes);
  const sceneEntry = entries[NATIVE_SCENE_ENTRY];
  if (!sceneEntry) throw new Error(`not a .vscape archive: no ${NATIVE_SCENE_ENTRY}`);
  for (const [name, data] of Object.entries(entries)) {
    if (!name.startsWith(NATIVE_BLOB_PREFIX)) continue;
    const id = name.slice(NATIVE_BLOB_PREFIX.length).replace(/\.bin$/, '');
    const actual = await sha256Hex(data);
    if (actual !== id) {
      throw new Error(`blob ${name} does not match its SHA-256 (${actual})`);
    }
    await blobs.put(data);
  }
  const raw: unknown = JSON.parse(strFromU8(sceneEntry));
  const parsed = sceneDocumentSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`invalid scene.json: ${parsed.error.issues[0]?.message ?? 'unknown error'}`);
  }
  return migrateDocument(parsed.data);
}
