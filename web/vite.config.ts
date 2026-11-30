import { fileURLToPath, URL } from 'node:url';

import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vitest/config';

import { renderGuideFile } from './scripts/guide-html.mjs';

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
  plugins: [react(), userGuide()],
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
