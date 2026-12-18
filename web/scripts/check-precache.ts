/**
 * Post-build gate: the built service worker's precache must hold the shell and
 * the WASM kernel. Workbox skips oversized files without failing the build.
 *
 *   node scripts/check-precache.ts [dist-dir]
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { missingPrecacheEntries, precacheUrlsOfWorker } from '../src/pwa/precacheCheck.ts';

const dist = process.argv[2] ?? fileURLToPath(new URL('../dist', import.meta.url));
const urls = precacheUrlsOfWorker(readFileSync(`${dist}/sw.js`, 'utf8'));
const missing = missingPrecacheEntries(urls);
if (missing.length > 0) {
  console.error(`check-precache: sw.js precache is missing ${missing.join(', ')}`);
  process.exit(1);
}
console.log(`check-precache: OK (${urls.length} precache entries)`);
