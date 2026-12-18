import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import {
  buildAssetLinks,
  buildTemplateManifest,
  buildTwaManifest,
  normalizeSha256,
  validateHost,
  validatePackageId,
} from '../../scripts/twa-config-lib.mjs';
import { THEME_COLOR_DARK, THEME_COLOR_LIGHT, pwaManifest } from '@/pwa/manifest';

const FP = Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(2, '0').toUpperCase());
const SHA = FP.join(':');

const readText = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8');
const readJson = (path: string): unknown => JSON.parse(readText(path));

describe('twa config', () => {
  it('validates package ids and hosts', () => {
    expect(validatePackageId('org.example.vista_scape')).toBe('org.example.vista_scape');
    expect(() => validatePackageId('nodots')).toThrow();
    expect(() => validatePackageId('org.1bad.app')).toThrow();
    expect(validateHost('App.Example.org')).toBe('app.example.org');
    for (const bad of [
      'https://a.example.org',
      'a.example.org/app',
      'a.example.org:8080',
      'localhost',
      '',
    ]) {
      expect(() => validateHost(bad)).toThrow();
    }
  });

  it('normalises fingerprints', () => {
    expect(normalizeSha256(SHA.toLowerCase())).toBe(SHA);
    expect(normalizeSha256(FP.join(''))).toBe(SHA);
    expect(() => normalizeSha256('AA:BB')).toThrow();
    expect(() => normalizeSha256(`${SHA}:00`)).toThrow();
    expect(() => normalizeSha256('zz'.repeat(32))).toThrow();
  });

  it('builds a manifest consistent with the web manifest', () => {
    const twa = buildTwaManifest({ host: 'app.example.org', packageId: 'org.example.app' });
    expect(twa).toMatchObject({
      packageId: 'org.example.app',
      host: 'app.example.org',
      display: 'standalone',
      orientation: 'default',
      enableNotifications: false,
      fallbackType: 'customtabs',
      startUrl: '/',
      themeColor: THEME_COLOR_LIGHT,
      themeColorDark: THEME_COLOR_DARK,
      navigationColor: THEME_COLOR_LIGHT,
      backgroundColor: pwaManifest.background_color,
      iconUrl: 'https://app.example.org/icons/icon-512.png',
      maskableIconUrl: 'https://app.example.org/icons/icon-maskable-512.png',
    });
    expect(twa.shareTarget.action).toBe('/share-target');
    expect(JSON.stringify(twa)).not.toMatch(/password|secret/i);
    // The keystore default lives outside the repository.
    expect((twa.signingKey as { path: string }).path.startsWith('../')).toBe(true);
  });

  it('builds assetlinks and dedupes fingerprints', () => {
    const links = buildAssetLinks({
      packageId: 'org.example.app',
      sha256: [SHA, SHA.toLowerCase()],
    });
    expect(links).toEqual([
      {
        relation: ['delegate_permission/common.handle_all_urls'],
        target: {
          namespace: 'android_app',
          package_name: 'org.example.app',
          sha256_cert_fingerprints: [SHA],
        },
      },
    ]);
    expect(() => buildAssetLinks({ packageId: 'org.example.app', sha256: [] })).toThrow();
  });

  it('keeps the committed templates in step with the generator', () => {
    expect(readJson('../../../android/twa-manifest.template.json')).toEqual(
      buildTemplateManifest(),
    );
    const links = readJson('../../../android/assetlinks.template.json');
    expect(JSON.stringify(links)).toContain('org.example.vistascape');
  });

  it('keeps /.well-known/ out of the service worker shell route', () => {
    const sw = readText('../../src/sw.ts');
    expect(sw).toMatch(/denylist:\s*\[\/\\\/\\\.well-known\\\/\//);
  });
});
