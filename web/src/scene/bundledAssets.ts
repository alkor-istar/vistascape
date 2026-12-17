/**
 * The bundled texture and overlay image library.
 *
 * The artwork lives in `web/public/textures/` and is described by the generated
 * `textureManifest.json`. Scenes reference a bundled map by its manifest `file`
 * path (`Ground/Grass2.webp`), so the manifest is the single spelling of a
 * bundled image and no external install directory is needed.
 *
 * Opaque source images are shipped as JPEG; images with transparency are WebP.
 * See `scripts/optimize-textures.py`.
 */
import manifest from './textureManifest.json';

export type BundledGroup = 'BackGr' | 'ForeGr' | 'Ground' | 'House' | 'Sky' | 'Tree' | 'Water';

export interface BundledTexture {
  group: BundledGroup;
  name: string;
  /** Path under `public/textures/`; also the name scenes store for the map. */
  file: string;
  width: number;
  height: number;
  alpha: boolean;
  /**
   * The derived relief (height) map of a ground map, at half its resolution
   * (`optimize-textures.py --normals`); the Enhanced material splatting's
   * height and normal source (`render/textureRelief.ts`).
   */
  relief?: { file: string; width: number; height: number };
}

export const BUNDLED_TEXTURES = manifest as readonly BundledTexture[];

/** Normalise a reference to the manifest's `file` spelling (`Group/Name.webp`). */
export function normaliseBundledFileName(name: string): string {
  const slashed = name.replace(/\\/g, '/').toLowerCase();
  const marker = slashed.lastIndexOf('textures/');
  return marker >= 0 ? slashed.slice(marker + 'textures/'.length) : slashed;
}

const byFile = new Map(BUNDLED_TEXTURES.map((texture) => [texture.file.toLowerCase(), texture]));

/** The bundled entry a `file` reference points at, or undefined when absent. */
export function bundledTexture(name: string): BundledTexture | undefined {
  return byFile.get(normaliseBundledFileName(name));
}

/** Every bundled texture in one group, sorted by display name. */
export function bundledTexturesIn(group: string): readonly BundledTexture[] {
  return BUNDLED_TEXTURES.filter((texture) => texture.group === group).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
}

/**
 * The library's folders in the order the gallery lists them: the map folders
 * the slots use first, then the background/foreground overlay art.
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
  { slot: 0x2d, name: 'Ground/Stonewht.webp' },
  { slot: 0x2c, name: 'Ground/Icyrock.webp' },
  { slot: 0x2b, name: 'Ground/Stone9.webp' },
  { slot: 0x2a, name: 'Ground/Stone8.webp' },
  { slot: 0x29, name: 'Ground/Rock.webp' },
  { slot: 0x28, name: 'Ground/Bluerock.webp' },
  { slot: 0x27, name: 'Ground/Sand.webp' },
  { slot: 0x26, name: 'Ground/Mud.webp' },
  { slot: 0x3b, name: 'Ground/Leaves.webp' },
  { slot: 0x3a, name: 'Ground/Grass.webp' },
  { slot: 0x39, name: 'Ground/Grass2.webp' },
  { slot: 0x38, name: 'Ground/Meadow.webp' },
  { slot: 0x31, name: 'Ground/Cliff1.webp' },
  { slot: 0x30, name: 'Ground/Cliffgrn.webp' },
  { slot: 0x2f, name: 'Ground/Cliffgry.webp' },
  { slot: 0x2e, name: 'Ground/Stone4.webp' },
  // Water and beach.
  { slot: 0x37, name: 'Water/Water.webp' },
  { slot: 0x36, name: 'Water/Water2.webp' },
  { slot: 0x35, name: 'Water/Water3.webp' },
  { slot: 0x34, name: 'Water/Waterblu.webp' },
  { slot: 0x33, name: 'Water/Watergrn.webp' },
  { slot: 0x32, name: 'Water/WetSand.webp' },
  // 2D tree species.
  { slot: 0x22, name: 'Tree/palm1.webp' },
  { slot: 0x23, name: 'Tree/oak1.webp' },
  { slot: 0x24, name: 'Tree/cactus1.webp' },
  { slot: 0x25, name: 'Tree/pine1.webp' },
  // Sun and moon discs.
  { slot: 0x4d, name: 'Sky/Sun.webp' },
  { slot: 0x4f, name: 'Sky/Moon.webp' },
  // Houses and road.
  { slot: 0x54, name: 'House/Shingles.webp' },
  { slot: 0x55, name: 'House/Shingles.webp' },
  { slot: 0x56, name: 'House/Shingles.webp' },
  { slot: 0x57, name: 'House/Shingles.webp' },
  { slot: 0x44, name: 'House/Brick.webp' },
  { slot: 0x45, name: 'House/H1front.jpg' },
  { slot: 0x46, name: 'House/H1front2.webp' },
  { slot: 0x47, name: 'House/Brick.webp' },
  { slot: 0x50, name: 'House/H1side.webp' },
  { slot: 0x51, name: 'House/H1side2.webp' },
  { slot: 0x52, name: 'House/H1side.webp' },
  { slot: 0x53, name: 'House/H1side2.webp' },
  { slot: 0x58, name: 'House/Road2.webp' },
];
