import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { darkTheme, lightTheme } from '@/app/theme';
import { TEXTURE_CACHE_NAME, fnv1a, textureCacheNameFor } from '@/pwa/cacheNames';
import { THEME_COLOR_DARK, THEME_COLOR_LIGHT, OPEN_EXTENSIONS, pwaManifest } from '@/pwa/manifest';
import { missingPrecacheEntries, precacheUrlsOfWorker } from '@/pwa/precacheCheck';

const indexHtml = readFileSync(resolve(process.cwd(), 'index.html'), 'utf8');

describe('web app manifest', () => {
  it('uses relative URLs so a sub-path deployment works', () => {
    expect(pwaManifest.start_url).toBe('./');
    expect(pwaManifest.scope).toBe('./');
    expect(pwaManifest.id).toBe('./');
    const urls = [
      pwaManifest.share_target.action,
      ...pwaManifest.icons.map((icon) => icon.src),
      ...pwaManifest.screenshots.map((shot) => shot.src),
    ];
    for (const url of urls) expect(url.startsWith('/')).toBe(false);
    expect('orientation' in pwaManifest).toBe(false);
  });

  it('takes its colours from the app themes and index.html', () => {
    expect(THEME_COLOR_LIGHT).toBe(lightTheme.material);
    expect(THEME_COLOR_DARK).toBe(darkTheme.material);
    expect(indexHtml).toContain(
      `<meta name="theme-color" content="${THEME_COLOR_LIGHT}" media="(prefers-color-scheme: light)"`,
    );
    expect(indexHtml).toContain(
      `<meta name="theme-color" content="${THEME_COLOR_DARK}" media="(prefers-color-scheme: dark)"`,
    );
  });

  it('accepts the scene formats and images as a share target and file handler', () => {
    const accept = pwaManifest.share_target.params.files[0]!.accept;
    for (const extension of OPEN_EXTENSIONS) expect(accept).toContain(extension);
    expect(accept).toContain('image/*');
    expect(pwaManifest.file_handlers[0]!.accept['application/octet-stream']).toEqual([
      ...OPEN_EXTENSIONS,
    ]);
  });
});

describe('texture cache name', () => {
  it('is versioned by the manifest content', () => {
    expect(TEXTURE_CACHE_NAME).toMatch(/^vistascape-textures-[0-9a-f]{8}$/);
    expect(textureCacheNameFor([{ file: 'a' }])).not.toBe(textureCacheNameFor([{ file: 'b' }]));
    expect(fnv1a('')).toBe('811c9dc5');
  });
});

describe('precache assertion', () => {
  const good = [
    'index.html',
    'assets/index-1.js',
    'assets/vistascape_kernel_bg-2.wasm',
    'scenes/startup.vscape',
  ];

  it('passes when the shell, WASM and startup scene are present', () => {
    expect(missingPrecacheEntries(good)).toEqual([]);
  });

  it('names what is missing, notably a WASM skipped for size', () => {
    expect(missingPrecacheEntries(good.filter((url) => !url.endsWith('.wasm')))).toEqual([
      'the WASM kernel',
    ]);
  });

  it('reads the urls out of a minified worker manifest', () => {
    const source = 'x([{"revision":null,"url":"assets/a.wasm"},{revision:"1",url:`b.js`}])';
    expect(precacheUrlsOfWorker(source)).toEqual(['assets/a.wasm', 'b.js']);
  });
});
