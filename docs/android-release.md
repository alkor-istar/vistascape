# Android release (Trusted Web Activity)

The Android app is the installable PWA (`docs/architecture.md`, "PWA
packaging") wrapped in a Trusted Web Activity (TWA) with
[Bubblewrap](https://github.com/GoogleChromeLabs/bubblewrap). The wrapper only
opens the site full screen in Chrome; web releases reach users without a Play
release. A new Play release is needed only when the wrapper changes (icon,
colours, package metadata, target SDK).

Nothing secret lives in the repository. The origin, package id and signing
keys are decided per release and passed to `npm run twa:config`; the committed
files are templates with placeholders.

## Files

| Path                                     | Purpose                                                                                                                                   |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `web/src/pwa/manifest.ts`                | Source of truth for names, colours, icons, `share_target`.                                                                                |
| `web/scripts/twa-config.mjs`             | CLI behind `npm run twa:config` (from `web/`).                                                                                            |
| `web/scripts/twa-config-lib.mjs`         | Pure builders (unit-tested in `tests/unit/twa-config.test.ts`).                                                                           |
| `android/twa-manifest.template.json`     | Template with placeholders (`org.example.vistascape`, `todo-origin.example.invalid`). A unit test keeps it equal to the generator output. |
| `android/assetlinks.template.json`       | Shape of the Digital Asset Links file (all-zero fingerprint).                                                                             |
| `android/twa-manifest.json`              | Generated for a real origin; commit it once the origin is final.                                                                          |
| `android/.gitignore`                     | Ignores Bubblewrap/Gradle output, APK/AAB, keystores.                                                                                     |
| `web/public/.well-known/assetlinks.json` | Generated per deployment, git-ignored, never committed.                                                                                   |

After changing colours or icons in `manifest.ts`, run
`npm run twa:config -- --template` and commit the updated templates.

## Prerequisites

- JDK 17 (Bubblewrap can download one on first run).
- Android SDK command-line tools (Bubblewrap can download these too; accept
  the licences).
- Node 20+ and the CLI: `npm i -g @bubblewrap/cli`.
- A Google Play developer account, for the store steps.
- A device or emulator with a current Chrome.

## 1. Choose the origin

TODO: the production origin is not chosen yet.

A TWA verifies ownership through Digital Asset Links, and Android fetches
`https://<host>/.well-known/assetlinks.json` from the **origin root**.
Therefore:

- Use a dedicated domain or subdomain (for example `app.example.org`) whose
  root serves the built `web/dist/`.
- Sub-path hosting (`example.org/vistascape/`) keeps working as a plain PWA
  but is **not supported for the TWA**.
- The file must be served over HTTPS, status 200, `application/json`, without
  redirects.
- The service worker never intercepts `/.well-known/`: it is not precached and
  navigations to it are excluded from the app-shell fallback (`src/sw.ts`).
  Vite copies everything in `web/public/`, dot-folders included.

## 2. Generate the configuration

From `web/`:

```bash
npm run twa:config -- \
  --host app.example.org \
  --package org.example.vistascape \
  --keystore ../../vistascape-keys/vistascape-upload.jks \
  --alias vistascape-upload
```

This validates the inputs and writes `android/twa-manifest.json` (theme,
background and navigation colours, icons, `display: standalone`,
`orientation: default`, `enableNotifications: false`, `fallbackType:
customtabs`, share target). The keystore path is relative to `android/` and
must point outside the repository.

The `assetlinks.json` needs the signing certificate fingerprint, so it comes
after step 4. Generate it with one or more `--sha256` values:

```bash
npm run twa:config -- --host app.example.org --package org.example.vistascape \
  --sha256 AA:BB:... --sha256 CC:DD:... \
  --assetlinks-out public/.well-known/assetlinks.json
```

Without `--assetlinks-out` the JSON goes to stdout. Rebuild and deploy the site
so the file is served from the origin root. Check:
`curl -i https://app.example.org/.well-known/assetlinks.json`.

## 3. Initialise and build with Bubblewrap

```bash
cd android
bubblewrap init --manifest=https://app.example.org/manifest.webmanifest
# or reuse the generated file:
bubblewrap build
```

`bubblewrap init` on a deployed manifest asks the same questions that
`twa-manifest.json` answers; answer from the generated file so both agree. The
site must be deployed (with its PWA manifest) before `init` can fetch it.
`bubblewrap build` writes `app-release-signed.apk` and `app-release-bundle.aab`
into `android/` (ignored by git). Upload the `.aab` to Play.

## 4. Signing keys

Create the **upload key** once, outside the repository:

```bash
mkdir -p ../vistascape-keys    # a sibling of the checkout, not inside it
keytool -genkeypair -v -keystore ../vistascape-keys/vistascape-upload.jks \
  -alias vistascape-upload -keyalg RSA -keysize 4096 -validity 10000
```

- Never commit keystores, passwords or `local.properties`. `android/.gitignore`
  blocks `*.jks`, `*.keystore`, `*.p12`, `*.pem`, `*.apk`, `*.aab`.
- Back up the keystore and its passwords in a password manager. Bubblewrap
  prompts for them at build time; do not store them in files.
- Use Play App Signing (the default for new apps). Google holds the app
  signing key; you keep only the upload key, which can be reset through
  Play support if lost.

### SHA-256 for assetlinks

With Play App Signing the installed app is signed by **Google's** key, not
yours. Include both fingerprints:

- App signing key: Play Console > the app > Test and release > App integrity >
  App signing > "App signing key certificate" > SHA-256.
- Upload key (needed for sideloaded builds you sign yourself):
  `keytool -list -v -keystore ../vistascape-keys/vistascape-upload.jks -alias vistascape-upload`
  or `bubblewrap fingerprint`.

Pass both with repeated `--sha256` flags. A wrong or missing fingerprint makes
Chrome show the address bar (custom-tab fallback) instead of full screen.

## 5. Test

1. Internal testing track: Play Console > Testing > Internal testing, create a
   release with the `.aab`, add tester emails, install via the opt-in link.
   Digital Asset Links verify for the Play-signed build only after the app
   signing fingerprint is in `assetlinks.json`.
2. On the device the app must open without a URL bar. If it shows one, check
   the fingerprints, the HTTPS file, and `chrome://inspect` > "Digital Asset
   Links" status.
3. For a locally signed APK: `adb install app-release-signed.apk` (upload-key
   fingerprint required in `assetlinks.json`).
4. Exercise: install, offline start, scene open/save, final render, share a
   scene file to the app (see the checks below).

## 6. Store listing

- App icon 512x512 and the adaptive icon: from `web/public/icons/` (generated
  from `web/assets/icon.svg` with `npm run gen:icons`).
- Phone and tablet screenshots: `web/public/screenshots/` (`npm run
gen:screenshots -- <url>`). Regenerate them after the phone and tablet
  layouts land, then update the listing.
- Feature graphic (1024x500), short and full description, privacy policy URL
  (the app runs entirely client-side and collects nothing; say so), content
  rating and data-safety forms.
- TODO: listing text, feature graphic, category and the privacy policy URL.

## Sharing and file handling (verify at first real build)

From Bubblewrap's documentation as known when this was written; none of it
has been tried on a device.

- **`share_target`:** the web manifest declares a POST/multipart target. The
  generated `twa-manifest.json` carries a matching `shareTarget` block.
  Bubblewrap's support is documented for text and link shares (it emits an
  intent filter and forwards the share to the target URL); file shares through
  a POST target may be unsupported or limited in the wrapper. When Chrome has
  installed the PWA itself (WebAPK) the web manifest is honoured directly.
  Verify whether sharing a `.vscape` file from a file manager lists the app.
  If not, the share target works only for the browser-installed PWA.
- **`file_handlers`:** Bubblewrap has no mapping from `file_handlers` to
  Android intent filters, so "Open with" for scene files is not expected in the
  TWA build. (Desktop Chrome installs use the launch queue.) Verify.
- If neither works well enough, see the Capacitor criteria below.

## When to switch to Capacitor

Move to a Capacitor shell (web code unchanged, a `platform/` adapter behind
`io/fileAccess.ts`) if any two hold after the TWA has shipped:

- Users need real "Open with VistaScape" or "Save to folder" flows that
  share_target, downloads and OPFS do not cover.
- Long renders or animation exports must survive the app going to the
  background (needs a foreground service; Chrome freezes hidden tabs).
- WebCodecs encoding fails on a significant share of target devices and a
  MediaCodec plugin is needed.
- Play policy or a target API change breaks the TWA shell.

Trade-off: Capacitor runs in Android System WebView (different GPU blocklists
and update cadence) and every web change becomes a store release.

## Release checklist

- [ ] `cd web && npm run verify` is green; `npm run build` passes `check-precache`.
- [ ] Origin chosen; production build deployed at its root over HTTPS.
- [ ] Package id final (it cannot change after the first Play upload).
- [ ] `npm run twa:config` run with the final host, package and keystore path;
      `android/twa-manifest.json` reviewed and committed.
- [ ] Version: bump `appVersionCode` (and `appVersionName`) in `twa-manifest.json`.
- [ ] Upload key exists outside the repository and is backed up.
- [ ] `assetlinks.json` lists the Play app-signing and upload fingerprints and
      is served at `/.well-known/assetlinks.json` (200, JSON, no redirect).
- [ ] Icons and screenshots regenerated from the current build.
- [ ] `bubblewrap build`; upload the `.aab` to the internal track.
- [ ] Installed from Play on a phone and a tablet: no URL bar, offline start,
      open/save/render, share a file in.
- [ ] `bash scripts/check-publish.sh --all` prints `OK` before committing.
- [ ] Promote to closed/open/production when the internal track is clean.
