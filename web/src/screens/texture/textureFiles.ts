/**
 * Where a texture slot's map comes from (docs/user-guide.md): a map of the
 * bundled library, or the user's own image file.
 *
 * Two kinds of reference, both `TextureRef` (scene/document.ts):
 *
 *  - **bundled** — a names-only ref (the manifest `file` path,
 *    `Ground/Grass2.webp`, no blob), so `scene/textureAssets.ts` resolves it
 *    from the bundled library and the manifest at render time. The gallery
 *    writes these.
 *  - **user file** — decoded here (browser for PNG/JPEG/WebP, kernel for
 *    BMP/TGA/PCX), stored in the blob store, and referenced by
 *    blob id so the scene keeps its pixels.
 *
 * Every write goes through the scene store, so a texture choice is one
 * undoable edit and the preview reloads the library.
 */
import { sceneBlobStore } from '@/io/blobStore';
import { openFile } from '@/io/fileAccess';
import type { BundledTexture } from '@/scene/bundledAssets';
import type { TextureRef } from '@/scene/document';
import { IMAGE_FILE_ACCEPT } from '@/scene/imageAssets';
import { useSceneStore } from '@/scene/store';
import { decodeTextureFile } from '@/scene/textureAssets';

import {
  DEFAULT_DEFORMATION,
  TREE_TEXTURE_SLOTS,
  clearTextureSlot,
  setTextureRef,
  textureRefOf,
} from './textureSlots';

/** One decoded image: RGBA8 level 0, top-down. */
export interface DecodedTextureFile {
  width: number;
  height: number;
  pixels: Uint8Array;
}

/** The decoder the picker uses (a test seam; the app decodes in the browser/kernel). */
export type TextureFileDecoder = (bytes: Uint8Array, name: string) => Promise<DecodedTextureFile>;

let decoder: TextureFileDecoder | null = null;

/** Test seam: swap the decoder (`null` restores the app's). */
export function setTextureFileDecoder(next: TextureFileDecoder | null): void {
  decoder = next;
}

/** Drop the listing cache (tests). */
export function clearTextureFileListings(): void {
  // The manifest is static; kept as a no-op seam for callers that used to
  // clear an external directory cache.
}

/** The slot's current Deformation, so a new map keeps it (default 100). */
function deformationOf(slot: number): number {
  const textures = useSceneStore.getState().document.textures;
  return textures.find((texture) => texture.slot === slot)?.deformation ?? DEFAULT_DEFORMATION;
}

/**
 * `tree_texture`'s on value: the renderer's `TreeTextureOn` writes 2
 * (docs/parameters.md §Trees, ).
 */
const TREE_TEXTURE_ON = 2;

/** True when any of the four 2D tree slots carries a map. */
function anyTreeTexture(textures: readonly TextureRef[]): boolean {
  return TREE_TEXTURE_SLOTS.some((slot) => textureRefOf(textures, slot) !== null);
}

/**
 * Write a slot's reference. Choosing a species' 2D tree map also turns
 * `tree_texture` on, which is how the renderer's tree dialog switches the 2D
 * path from blades to billboards (docs/architecture.md rule 6: the flag follows the
 * textures, it is not a separate switch).
 */
function writeTextureRef(ref: TextureRef): void {
  useSceneStore.getState().update((draft) => {
    draft.textures = setTextureRef(draft.textures, ref);
    if (TREE_TEXTURE_SLOTS.includes(ref.slot)) draft.settings.tree_texture = TREE_TEXTURE_ON;
  });
}

/** Point a slot at a bundled map: names only, resolved from `public/textures/`. */
export function applyBundledTexture(slot: number, texture: BundledTexture): TextureRef {
  const ref: TextureRef = {
    slot,
    name: texture.file,
    blobId: null,
    width: texture.width,
    height: texture.height,
    deformation: deformationOf(slot),
  };
  writeTextureRef(ref);
  return ref;
}

/** Decode a picked file, store its pixels and point the slot at them. */
export async function applyTextureFile(
  slot: number,
  file: {
    name: string;
    bytes: Uint8Array;
  },
): Promise<TextureRef> {
  const decode = decoder ?? decodeTextureFile;
  const image = await decode(file.bytes, file.name);
  const blobId = await sceneBlobStore().put(image.pixels);
  const ref: TextureRef = {
    slot,
    name: file.name,
    blobId,
    width: image.width,
    height: image.height,
    deformation: deformationOf(slot),
  };
  writeTextureRef(ref);
  return ref;
}

/**
 * Ask for an image file and point the slot at it. Resolves to the file name, or
 * null when the picker was cancelled.
 */
export async function chooseTextureFile(slot: number): Promise<string | null> {
  const file = await openFile(IMAGE_FILE_ACCEPT, 'Texture map');
  if (!file) return null;
  await applyTextureFile(slot, file);
  return file.name;
}

/**
 * Untexture a slot (docs/architecture.md rule 3: the entry flag is the only gate).
 * Clearing the last of the four 2D tree maps turns `tree_texture` off, so the
 * 2D path falls back to the procedural blades.
 */
export function clearTexture(slot: number): void {
  useSceneStore.getState().update((draft) => {
    draft.textures = clearTextureSlot(draft.textures, slot);
    if (TREE_TEXTURE_SLOTS.includes(slot) && !anyTreeTexture(draft.textures)) {
      draft.settings.tree_texture = 0;
    }
  });
}

/** Set a slot's UV-jitter amplitude (ground and water slots only). */
export function setTextureDeformation(slot: number, deformation: number): void {
  useSceneStore.getState().update(
    (draft) => {
      const entry = draft.textures.find((texture) => texture.slot === slot);
      if (entry) entry.deformation = Math.round(deformation);
    },
    { coalesce: `texture-deformation-${slot}` },
  );
}
