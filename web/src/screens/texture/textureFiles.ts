/**
 * Where a texture slot's map comes from (docs/user-guide.md):
 * the bundled maps in the install directory, or the user's own image file.
 *
 * Two kinds of reference, both `TextureRef` (scene/document.ts):
 *
 *  - **install** — a names-only ref (`Texture\Ground\Grass2.tga`, no blob), so
 *    `scene/textureAssets.ts` resolves it from the dev install route at render
 *    time. Only development has that route; in a
 *    production build the listing is empty and the picker offers the file path
 *    alone.
 *  - **user file** — decoded here (browser for PNG/JPEG/WebP, kernel for
 *    BMP/TGA/PCX), stored in the blob store, and referenced by
 *    blob id so the scene keeps its pixels.
 *
 * Every write goes through the scene store, so a texture choice is one
 * undoable edit and the preview reloads the library.
 */
import { sceneBlobStore } from '@/io/blobStore';
import { openFile, saveFile, withExtension } from '@/io/fileAccess';
import { encodeTga24 } from '@/io/imageEncode';
import { dataUrlBytes, rgbaToPngDataUrl } from '@/render/final';
import {
  fetchBundledTexture,
  bundledTexture,
  bundledTexturesIn,
  type BundledTexture,
} from '@/scene/bundledAssets';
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

/**
 * Encode a slot's RGBA rows as a PNG data URL. The app uses the browser's
 * canvas encoder (`render/final.ts`); a test without a canvas swaps this seam.
 */
export type TexturePngEncoder = (pixels: Uint8Array, width: number, height: number) => string;

let pngEncoder: TexturePngEncoder | null = null;

/** Test seam: swap the PNG encoder (`null` restores the canvas one). */
export function setTexturePngEncoder(next: TexturePngEncoder | null): void {
  pngEncoder = next;
}

/** A slot's level-0 image: top-down RGBA8. */
export interface TextureImage {
  width: number;
  height: number;
  pixels: Uint8Array;
}

/**
 * Resolve a slot's level-0 pixels: the embedded blob when the `.V4S` carried
 * one, otherwise the install file the reference names. Null when the slot has
 * no texture at all; a missing source is an error (the caller reports it).
 */
export async function textureImageOf(slot: number): Promise<TextureImage | null> {
  const ref = textureRefOf(useSceneStore.getState().document.textures, slot);
  if (!ref) return null;
  if (ref.blobId) {
    const pixels = await sceneBlobStore().get(ref.blobId);
    if (!pixels) {
      throw new Error(`${ref.name || `slot ${slot}`}: the embedded pixels are missing`);
    }
    if (ref.width <= 0 || ref.height <= 0 || pixels.length !== ref.width * ref.height * 4) {
      throw new Error(
        `slot ${slot}: embedded pixels are ${pixels.length} bytes, expected ${ref.width}×${ref.height} RGBA`,
      );
    }
    return { width: ref.width, height: ref.height, pixels };
  }
  if (!ref.name) return null;
  const bundled = bundledTexture(ref.name);
  if (!bundled) {
    throw new Error(`${ref.name}: not in the bundled texture library`);
  }
  const bytes = await fetchBundledTexture(bundled.file);
  const image = await (decoder ?? decodeTextureFile)(bytes, bundled.file);
  return { width: image.width, height: image.height, pixels: image.pixels };
}

/**
 * Save a slot's level 0 as an image (F11): PNG by default, or a 24-bit Targa.
 * The renderer's Shift+click on a texture field does the TGA
 * ("Save texture map", ); the picker maps that to Shift+click on
 * *Save image…*. Resolves to the saved name, or null when the user cancels.
 */
export async function saveTextureImage(
  slot: number,
  format: 'png' | 'tga' = 'png',
): Promise<string | null> {
  const image = await textureImageOf(slot);
  if (!image) throw new Error(`slot ${slot}: no texture map to save`);
  const ref = textureRefOf(useSceneStore.getState().document.textures, slot);
  const fileStem = ref?.name.split(/[\\/]/).pop() ?? '';
  const base = fileStem.replace(/\.[^.]+$/, '') || `texture-${slot}`;
  const extension = `.${format}`;
  const bytes =
    format === 'tga'
      ? encodeTga24({ width: image.width, height: image.height, rgba: image.pixels })
      : dataUrlBytes((pngEncoder ?? rgbaToPngDataUrl)(image.pixels, image.width, image.height));
  return saveFile(
    withExtension(base, extension),
    bytes,
    extension,
    format === 'tga' ? 'Targa image' : 'PNG image',
  );
}

/**
 * The bundled maps of one legacy `Texture/` subfolder, sorted by display name.
 */
export function bundledTextureFiles(folder: string): readonly BundledTexture[] {
  return bundledTexturesIn(folder);
}

/** Drop the listing cache (tests). */
export function clearTextureFileListings(): void {
  // The manifest is static; kept as a no-op seam for callers that used to
  // clear an external directory cache.
}

/** The legacy name the document stores for a bundled map. */
export function legacyTextureName(texture: BundledTexture): string {
  return texture.legacy;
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
    name: texture.legacy,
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
