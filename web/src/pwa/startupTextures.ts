/**
 * Which bundled textures the startup scene references, so the service worker
 * can precache them. Computed at build time from `public/scenes/startup.vscape`
 * and `textureManifest.json`; never maintained by hand.
 */
import { unzipSync } from 'fflate';

interface ManifestEntry {
  file: string;
  relief?: { file: string };
}

function normalise(name: string): string {
  const slashed = name.replace(/\\/g, '/').toLowerCase();
  const marker = slashed.lastIndexOf('textures/');
  return marker >= 0 ? slashed.slice(marker + 'textures/'.length) : slashed;
}

function collectStrings(value: unknown, out: Set<string>): void {
  if (typeof value === 'string') out.add(value);
  else if (Array.isArray(value)) for (const item of value) collectStrings(item, out);
  else if (value && typeof value === 'object')
    for (const item of Object.values(value)) collectStrings(item, out);
}

/**
 * The manifest `file` paths (and their relief maps) that the `.vscape` archive's
 * scene document names. An unreadable archive yields an empty list: precaching
 * extra files is an optimisation, never a reason to fail a build.
 */
export function startupTextureFiles(
  sceneArchive: Uint8Array,
  manifest: readonly ManifestEntry[],
): string[] {
  let document: unknown;
  try {
    const entry = unzipSync(sceneArchive)['scene.json'];
    if (!entry) return [];
    document = JSON.parse(new TextDecoder().decode(entry));
  } catch {
    return [];
  }
  const strings = new Set<string>();
  collectStrings(document, strings);
  const byFile = new Map(manifest.map((entry) => [entry.file.toLowerCase(), entry]));
  const files = new Set<string>();
  for (const text of strings) {
    const entry = byFile.get(normalise(text));
    if (!entry) continue;
    files.add(entry.file);
    if (entry.relief) files.add(entry.relief.file);
  }
  return [...files].sort();
}
