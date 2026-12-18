/**
 * Generate the Trusted Web Activity configuration (docs/android-release.md).
 *
 *   node scripts/twa-config.mjs --host app.example.org --package org.example.app \
 *        --sha256 AA:BB:... [--sha256 ...] [--keystore PATH] [--alias NAME] \
 *        [--assetlinks-out PATH|-] [--manifest-out PATH]
 *   node scripts/twa-config.mjs --template      # rewrite android/*.template.json
 *
 * Writes `android/twa-manifest.json`; prints (or writes) assetlinks.json when
 * `--sha256` is given. Never commit a real assetlinks.json: deploy it with the
 * website at `/.well-known/assetlinks.json`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import {
  TEMPLATE_PACKAGE,
  buildAssetLinks,
  buildTemplateManifest,
  buildTwaManifest,
  normalizeSha256,
  toJson,
  validateHost,
  validatePackageId,
} from './twa-config-lib.mjs';

const androidDir = fileURLToPath(new URL('../../android/', import.meta.url));

function write(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function main(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      host: { type: 'string' },
      package: { type: 'string' },
      sha256: { type: 'string', multiple: true },
      keystore: { type: 'string' },
      alias: { type: 'string' },
      'manifest-out': { type: 'string' },
      'assetlinks-out': { type: 'string' },
      template: { type: 'boolean', default: false },
    },
    strict: true,
  });

  if (values.template) {
    write(`${androidDir}twa-manifest.template.json`, toJson(buildTemplateManifest()));
    write(
      `${androidDir}assetlinks.template.json`,
      toJson(
        buildAssetLinks({
          packageId: TEMPLATE_PACKAGE,
          sha256: [Array.from({ length: 32 }, () => '00').join(':')],
        }),
      ),
    );
    console.log(
      'twa-config: wrote android/twa-manifest.template.json and assetlinks.template.json',
    );
    return;
  }

  if (!values.host || !values.package) {
    throw new Error('--host and --package are required (see the header of scripts/twa-config.mjs)');
  }
  const host = validateHost(values.host);
  const packageId = validatePackageId(values.package);
  const sha256 = (values.sha256 ?? []).map(normalizeSha256);

  const manifestPath = resolve(values['manifest-out'] ?? `${androidDir}twa-manifest.json`);
  write(
    manifestPath,
    toJson(buildTwaManifest({ host, packageId, keystore: values.keystore, alias: values.alias })),
  );
  console.error(`twa-config: wrote ${manifestPath}`);

  if (sha256.length > 0) {
    const text = toJson(buildAssetLinks({ packageId, sha256 }));
    const out = values['assetlinks-out'];
    if (!out || out === '-') process.stdout.write(text);
    else {
      write(resolve(out), text);
      console.error(`twa-config: wrote ${resolve(out)}`);
    }
  } else {
    console.error('twa-config: no --sha256 given, assetlinks.json not generated');
  }
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(`twa-config: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
