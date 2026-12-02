/**
 * The bundled texture and overlay image library.
 *
 * The artwork lives in `web/public/textures/` and is described by the generated
 * `textureManifest.json`. Legacy scene files name their maps as
 * `Texture\\Ground\\Grass2.tga`; the manifest maps that historical name to the
 * bundled file so imported scenes render without an external install directory.
 *
 * Opaque source images are shipped as JPEG; images with transparency are WebP.
 * See `scripts/optimize-textures.py`.
 */
import manifest from './textureManifest.json';

export type BundledGroup = 'BackGr' | 'ForeGr' | 'Ground' | 'House' | 'Sky' | 'Tree' | 'Water';

export interface BundledTexture {
  group: BundledGroup;
  name: string;
  /** Historical `Texture/<Group>/<Name>.tga` reference. */
  legacy: string;
  /** Path under `public/textures/`. */
  file: string;
  width: number;
  height: number;
  alpha: boolean;
}

export const BUNDLED_TEXTURES = manifest as readonly BundledTexture[];

/** Normalise a legacy path to the manifest's forward-slash form. */
export function normaliseLegacyTextureName(name: string): string {
  const slashed = name.replace(/\\/g, '/');
  const marker = slashed.toLowerCase().indexOf('texture/');
  const relative = marker >= 0 ? slashed.slice(marker + 'texture/'.length) : slashed;
  return `Texture/${relative.replace(/^\/+/, '')}`;
}

const byLegacy = new Map(
  BUNDLED_TEXTURES.map((texture) => [texture.legacy.toLowerCase(), texture]),
);

/** The bundled file a legacy reference points at, or undefined when absent. */
export function bundledTexture(name: string): BundledTexture | undefined {
  return byLegacy.get(normaliseLegacyTextureName(name).toLowerCase());
}

/** Every bundled texture in one legacy group, sorted by display name. */
export function bundledTexturesIn(group: string): readonly BundledTexture[] {
  return BUNDLED_TEXTURES.filter((texture) => texture.group === group).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
}

/**
 * The library's folders in the order the gallery lists them: the map folders
 * the slots use first, then the legacy background/foreground overlay art.
 */
const GROUP_ORDER: readonly { group: BundledGroup; label: string }[] = [
  { group: 'Ground', label: 'Ground' },
  { group: 'Water', label: 'Water' },
  { group: 'Tree', label: 'Tree' },
  { group: 'Sky', label: 'Sky' },
  { group: 'House', label: 'House' },
  { group: 'BackGr', label: 'Background' },
  { group: 'ForeGr', label: 'Foreground' },
];

export interface BundledGroupListing {
  group: BundledGroup;
  /** Display name of the folder (`Ground`, `Background`, …). */
  label: string;
  /** How many maps the build ships in it. */
  count: number;
}

/** The bundled folders that carry at least one map, in gallery order. */
export function bundledGroupListings(): readonly BundledGroupListing[] {
  return GROUP_ORDER.map((entry) => ({
    ...entry,
    count: BUNDLED_TEXTURES.filter((texture) => texture.group === entry.group).length,
  })).filter((entry) => entry.count > 0);
}

/** The URL of one bundled texture, respecting the configured Vite base path. */
export function bundledTextureUrl(file: string): string {
  const base = import.meta.env.BASE_URL ?? './';
  return `${base}textures/${file}`;
}

/** Fetch one bundled texture. */
export async function fetchBundledTexture(file: string): Promise<Uint8Array> {
  const response = await fetch(bundledTextureUrl(file));
  if (!response.ok) throw new Error(`cannot read bundled texture ${file} (${response.status})`);
  return new Uint8Array(await response.arrayBuffer());
}

/**
 * A suggested bundled map for each textured colour slot. New scenes are left
 * untextured (flat colour, like the reference port); this table is the set a
 * user can pick from, and slots follow `screens/texture/textureSlots.ts`.
 */
export const DEFAULT_TEXTURE_SLOTS: readonly { slot: number; name: string }[] = [
  // Ground: snow, bare, under-tree and cliff bands.
  { slot: 0x2d, name: 'Texture/Ground/Stonewht.tga' },
  { slot: 0x2c, name: 'Texture/Ground/Icyrock.tga' },
  { slot: 0x2b, name: 'Texture/Ground/Stone9.tga' },
  { slot: 0x2a, name: 'Texture/Ground/Stone8.tga' },
  { slot: 0x29, name: 'Texture/Ground/Rock.tga' },
  { slot: 0x28, name: 'Texture/Ground/Bluerock.tga' },
  { slot: 0x27, name: 'Texture/Ground/Sand.tga' },
  { slot: 0x26, name: 'Texture/Ground/Mud.tga' },
  { slot: 0x3b, name: 'Texture/Ground/Leaves.tga' },
  { slot: 0x3a, name: 'Texture/Ground/Grass.tga' },
  { slot: 0x39, name: 'Texture/Ground/Grass2.tga' },
  { slot: 0x38, name: 'Texture/Ground/Meadow.tga' },
  { slot: 0x31, name: 'Texture/Ground/Cliff1.tga' },
  { slot: 0x30, name: 'Texture/Ground/Cliffgrn.tga' },
  { slot: 0x2f, name: 'Texture/Ground/Cliffgry.tga' },
  { slot: 0x2e, name: 'Texture/Ground/Stone4.tga' },
  // Water and beach.
  { slot: 0x37, name: 'Texture/Water/Water.tga' },
  { slot: 0x36, name: 'Texture/Water/Water2.tga' },
  { slot: 0x35, name: 'Texture/Water/Water3.tga' },
  { slot: 0x34, name: 'Texture/Water/Waterblu.tga' },
  { slot: 0x33, name: 'Texture/Water/Watergrn.tga' },
  { slot: 0x32, name: 'Texture/Water/WetSand.tga' },
  // 2D tree species.
  { slot: 0x22, name: 'Texture/Tree/Palm.tga' },
  { slot: 0x23, name: 'Texture/Tree/Oak.tga' },
  { slot: 0x24, name: 'Texture/Tree/Cactus.tga' },
  { slot: 0x25, name: 'Texture/Tree/Pine.tga' },
  // Sun and moon discs.
  { slot: 0x4d, name: 'Texture/Sky/Sun.tga' },
  { slot: 0x4f, name: 'Texture/Sky/Moon.tga' },
  // Houses and road.
  { slot: 0x54, name: 'Texture/House/Shingles.tga' },
  { slot: 0x55, name: 'Texture/House/Shingles.tga' },
  { slot: 0x56, name: 'Texture/House/Shingles.tga' },
  { slot: 0x57, name: 'Texture/House/Shingles.tga' },
  { slot: 0x44, name: 'Texture/House/Brick.tga' },
  { slot: 0x45, name: 'Texture/House/H1front.tga' },
  { slot: 0x46, name: 'Texture/House/H1front2.tga' },
  { slot: 0x47, name: 'Texture/House/Brick.tga' },
  { slot: 0x50, name: 'Texture/House/H1side.tga' },
  { slot: 0x51, name: 'Texture/House/H1side2.tga' },
  { slot: 0x52, name: 'Texture/House/H1side.tga' },
  { slot: 0x53, name: 'Texture/House/H1side2.tga' },
  { slot: 0x58, name: 'Texture/House/Road2.tga' },
];
