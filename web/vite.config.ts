import { readFileSync } from 'node:fs';
import { fileURLToPath, URL } from 'node:url';

import react from '@vitejs/plugin-react';
import { VitePWA, type ManifestOptions } from 'vite-plugin-pwa';
import { defineConfig, type Plugin } from 'vitest/config';

import { renderGuideFile } from './scripts/guide-html.mjs';
import { startupTextureFiles } from './src/pwa/startupTextures.ts';
import { pwaManifest } from './src/pwa/manifest.ts';

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

/** Bundled textures the startup scene uses: precached with the shell (docs/architecture.md). */
function startupTextures(): string[] {
  const manifest = JSON.parse(readFileSync(here('./src/scene/textureManifest.json'), 'utf8'));
  return startupTextureFiles(
    new Uint8Array(readFileSync(here('./public/scenes/startup.vscape'))),
    manifest,
  );
}

/**
 * The per-screen help links point at `guide.html#section`: the user guide
 * (docs/user-guide.md) rendered to HTML at request time in dev and emitted as a
 * static file in the build, so it works on any static host.
 */
function userGuide(): Plugin {
  return {
    name: 'vistascape-user-guide',
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (request.url?.split(/[?#]/)[0] !== '/guide.html') return next();
        response.setHeader('Content-Type', 'text/html; charset=utf-8');
        response.end(renderGuideFile());
      });
    },
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'guide.html', source: renderGuideFile() });
    },
  };
}

// Static hosting: relative base so the build can live under any sub-path.
export default defineConfig({
  base: './',
  plugins: [
    react(),
    userGuide(),
    VitePWA({
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.ts',
      registerType: 'prompt',
      injectRegister: false,
      // share_target / file_handlers are not in the plugin's manifest typings.
      manifest: pwaManifest as unknown as Partial<ManifestOptions>,
      injectManifest: {
        // The WASM kernel is about 2.4 MB: above Workbox's 2 MiB default it
        // would be skipped silently. scripts/check-precache.ts asserts it.
        maximumFileSizeToCacheInBytes: 4 * 1024 * 1024,
        globPatterns: [
          '**/*.{js,css,html,wasm,woff,svg,png,webmanifest}',
          'scenes/startup.vscape',
          ...startupTextures().map((file) => `textures/${file}`),
        ],
      },
      devOptions: { enabled: false },
    }),
  ],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  server: {
    port: 5173,
  },
  preview: {
    port: 4173,
  },
  worker: {
    format: 'es',
  },
  build: {
    target: 'es2022',
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./vitest.setup.ts'],
    include: ['tests/unit/**/*.test.{ts,tsx}'],
    css: false,
  },
});
