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
