/**
 * PWA offline start. The dev server registers no worker, so this builds the
 * app into a scratch directory and serves it with `vite preview` on its own
 * port (the e2e port + 100), then loads it, goes offline and reloads.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test } from '@playwright/test';

const PORT = Number(process.env.VISTASCAPE_TEST_PORT ?? 5173) + 100;
const ORIGIN = `http://127.0.0.1:${PORT}`;

let outDir = '';
let preview: ChildProcess | null = null;

test.beforeAll(async () => {
  test.setTimeout(300_000);
  outDir = mkdtempSync(join(tmpdir(), 'vistascape-offline-'));
  // The kernel was already built (release) by the suite's web server.
  execFileSync('npx', ['vite', 'build', '--outDir', outDir, '--emptyOutDir'], {
    stdio: 'inherit',
  });
  preview = spawn(
    'npx',
    [
      'vite',
      'preview',
      '--outDir',
      outDir,
      '--host',
      '127.0.0.1',
      '--port',
      String(PORT),
      '--strictPort',
    ],
    { stdio: 'ignore' },
  );
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      if ((await fetch(ORIGIN)).ok) return;
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error('vite preview did not start');
});

test.afterAll(() => {
  preview?.kill();
  if (outDir) rmSync(outDir, { recursive: true, force: true });
});

test('the installed shell and startup scene work offline', async ({ page, context }) => {
  test.setTimeout(180_000);
  await page.goto(ORIGIN);
  await expect(page.getByRole('main')).toBeVisible();
  // `ready` resolves once the worker is active, i.e. after the precache landed.
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  const precached = await page.evaluate(async () => {
    const keys = await caches.keys();
    const name = keys.find((key) => key.includes('precache'));
    if (!name) return [];
    return (await (await caches.open(name)).keys()).map((request) => request.url);
  });
  expect(precached.some((url) => url.includes('.wasm'))).toBe(true);
  expect(precached.some((url) => url.includes('scenes/startup.vscape'))).toBe(true);
  // Let the first-run startup scene finish loading before the cut.
  await page.waitForTimeout(3000);

  await context.setOffline(true);
  await page.reload();
  await expect(page.getByRole('main')).toBeVisible();
  expect(await page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);

  // The reload offers the autosaved session; discarding it loads the bundled
  // startup scene, which must come from the precache.
  await page.getByRole('button', { name: 'Discard', exact: true }).click();
  await expect(page.getByText('No landscape yet').first()).toBeHidden({ timeout: 60_000 });
  const canvas = page.locator('canvas').first();
  await expect(canvas).toBeVisible();
  await expect
    .poll(async () => (await canvas.screenshot()).length, { timeout: 60_000 })
    .toBeGreaterThan(8_000);
  await expect(page.getByTestId('toast').filter({ hasText: /failed|error/i })).toHaveCount(0);
  await context.setOffline(false);
});
