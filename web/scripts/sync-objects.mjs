/**
 * Copy the bundled glTF models from `../Objects/*.glb` to `public/objects/` and
 * write `src/scene/modelManifest.json` (id, label, file, bytes). Models are
 * fetched lazily at runtime, only when a scene places one.
 *
 *   node scripts/sync-objects.mjs
 */
import { copyFileSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = join(root, '..', 'Objects');
const target = join(root, 'public', 'objects');
mkdirSync(target, { recursive: true });

const label = (id) =>
  id
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .replace(/\bTrex\b/, 'T-Rex');

const entries = readdirSync(source)
  .filter((name) => name.toLowerCase().endsWith('.glb'))
  .sort()
  .map((name) => {
    const id = basename(name, name.slice(name.lastIndexOf('.')))
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-');
    const file = `${id}.glb`;
    copyFileSync(join(source, name), join(target, file));
    return { id, label: label(id), file, bytes: statSync(join(source, name)).size };
  });

writeFileSync(
  join(root, 'src', 'scene', 'modelManifest.json'),
  `${JSON.stringify(entries, null, 2)}\n`,
);
console.log(`sync-objects: ${entries.length} model(s)`);
