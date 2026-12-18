/**
 * Pure helpers behind `scripts/twa-config.mjs`: build the Bubblewrap
 * `twa-manifest.json` and the Digital Asset Links statement. Everything is
 * derived from the web manifest in `src/pwa/manifest.ts`, so the Play build
 * cannot drift from the PWA. No file or network access here (docs/android-release.md).
 */
import { THEME_COLOR_DARK, THEME_COLOR_LIGHT, pwaManifest } from '../src/pwa/manifest.ts';

/** Placeholder values of the committed template. Never valid for a real build. */
export const TEMPLATE_HOST = 'todo-origin.example.invalid';
export const TEMPLATE_PACKAGE = 'org.example.vistascape';
export const DEFAULT_KEYSTORE = '../../vistascape-keys/vistascape-upload.jks';
export const DEFAULT_ALIAS = 'vistascape-upload';

const PACKAGE_RE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/i;
const HOST_LABEL_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const SHA256_RE = /^[0-9A-F]{2}(:[0-9A-F]{2}){31}$/;

/** @param {string} value */
export function validatePackageId(value) {
  if (typeof value !== 'string' || !PACKAGE_RE.test(value)) {
    throw new Error(
      `Invalid package id "${value}": use reverse-DNS segments, e.g. org.example.app`,
    );
  }
  return value;
}

/**
 * A bare hostname: no scheme, port or path. The TWA origin must serve
 * `/.well-known/assetlinks.json` at its root, so sub-paths are rejected.
 * @param {string} value
 */
export function validateHost(value) {
  const host = typeof value === 'string' ? value.trim().toLowerCase() : '';
  const labels = host.split('.');
  if (labels.length < 2 || !labels.every((label) => HOST_LABEL_RE.test(label))) {
    throw new Error(
      `Invalid host "${value}": give a bare hostname such as app.example.org (no scheme, port or path)`,
    );
  }
  return host;
}

/**
 * Normalise a signing-certificate SHA-256 fingerprint to upper-case,
 * colon-separated bytes. Accepts the keytool form or plain hex.
 * @param {string} value
 */
export function normalizeSha256(value) {
  const hex = String(value).trim().replace(/:/g, '').toUpperCase();
  const colon = hex.match(/.{2}/g)?.join(':') ?? '';
  if (!/^[0-9A-F]{64}$/.test(hex) || !SHA256_RE.test(colon)) {
    throw new Error(`Invalid SHA-256 fingerprint "${value}": expected 32 hex bytes (AA:BB:...)`);
  }
  return colon;
}

/**
 * The Bubblewrap project description.
 * @param {{host: string, packageId: string, keystore?: string, alias?: string,
 *   appVersionCode?: number, appVersionName?: string}} options
 */
export function buildTwaManifest(options) {
  const { host, packageId } = options;
  const origin = `https://${host}`;
  const maskable = pwaManifest.icons.find(
    (icon) => icon.purpose === 'maskable' && icon.sizes === '512x512',
  );
  const any = pwaManifest.icons.find((icon) => icon.purpose === 'any' && icon.sizes === '512x512');
  if (!maskable || !any) throw new Error('src/pwa/manifest.ts has no 512 px icons');

  const target = pwaManifest.share_target;
  const shareTarget = {
    action: new URL(target.action, `${origin}/`).pathname,
    method: target.method,
    enctype: target.enctype,
    params: {
      files: target.params.files.map((file) => ({ name: file.name, accept: [...file.accept] })),
    },
  };

  return {
    packageId,
    host,
    name: pwaManifest.name,
    launcherName: pwaManifest.short_name,
    display: 'standalone',
    orientation: 'default',
    themeColor: THEME_COLOR_LIGHT,
    themeColorDark: THEME_COLOR_DARK,
    navigationColor: THEME_COLOR_LIGHT,
    navigationColorDark: THEME_COLOR_DARK,
    navigationDividerColor: THEME_COLOR_LIGHT,
    navigationDividerColorDark: THEME_COLOR_DARK,
    backgroundColor: pwaManifest.background_color,
    enableNotifications: false,
    startUrl: '/',
    iconUrl: `${origin}/${any.src}`,
    maskableIconUrl: `${origin}/${maskable.src}`,
    webManifestUrl: `${origin}/manifest.webmanifest`,
    fullScopeUrl: `${origin}/`,
    splashScreenFadeOutDuration: 300,
    fallbackType: 'customtabs',
    enableSiteSettingsShortcut: false,
    isChromeOSOnly: false,
    isMetaQuest: false,
    minSdkVersion: 21,
    appVersionName: options.appVersionName ?? '1.0.0',
    appVersionCode: options.appVersionCode ?? 1,
    shareTarget,
    signingKey: {
      path: options.keystore ?? DEFAULT_KEYSTORE,
      alias: options.alias ?? DEFAULT_ALIAS,
    },
    features: {},
  };
}

/** The committed template: the same builder with placeholder host and package. */
export function buildTemplateManifest() {
  return buildTwaManifest({ host: TEMPLATE_HOST, packageId: TEMPLATE_PACKAGE });
}

/**
 * Digital Asset Links statement for `/.well-known/assetlinks.json`.
 * Pass every certificate that signs the app (the upload key and, with Play App
 * Signing, the app-signing key).
 * @param {{packageId: string, sha256: string[]}} options
 */
export function buildAssetLinks({ packageId, sha256 }) {
  validatePackageId(packageId);
  if (!Array.isArray(sha256) || sha256.length === 0) {
    throw new Error('At least one --sha256 certificate fingerprint is required');
  }
  const fingerprints = [...new Set(sha256.map(normalizeSha256))];
  return [
    {
      relation: ['delegate_permission/common.handle_all_urls'],
      target: {
        namespace: 'android_app',
        package_name: packageId,
        sha256_cert_fingerprints: fingerprints,
      },
    },
  ];
}

/** @param {unknown} value */
export const toJson = (value) => `${JSON.stringify(value, null, 2)}\n`;
