#!/usr/bin/env node
/**
 * Render the PWA icons from `assets/icon.svg` (the app's own artwork).
 *
 *   node scripts/pwa-icons.mjs
 *
 * Writes `public/icons/icon-{192,512}.png` and `icon-maskable-{192,512}.png`.
 */
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import sharp from 'sharp';

const root = fileURLToPath(new URL('..', import.meta.url));
const source = `${root}assets/icon.svg`;
const out = `${root}public/icons`;

mkdirSync(out, { recursive: true });

for (const size of [192, 512]) {
  await sharp(source, { density: 300 }).resize(size, size).png().toFile(`${out}/icon-${size}.png`);

  // The artwork already fills the square, so the maskable variant is the same
  // picture: a launcher mask only trims the margin, and the subject is central.
  await sharp(source, { density: 300 })
    .resize(size, size)
    .png()
    .toFile(`${out}/icon-maskable-${size}.png`);
}
console.log('icons written to public/icons');
