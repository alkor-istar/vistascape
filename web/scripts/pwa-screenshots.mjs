#!/usr/bin/env node
/**
 * Capture the manifest `screenshots` from the running app (Playwright Chromium
 * with SwiftShader, so no GPU is needed).
 *
 *   npm run dev                                   # or: vite preview
 *   node scripts/pwa-screenshots.mjs [url] [phone|tablet ...]
 *
 * Writes `public/screenshots/{phone,tablet}.png`. Only the startup scene is
 * shown: a fresh browser profile, no overlays and no dialogs. Review the
 * images before committing them.
 */
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { chromium } from '@playwright/test';

const args = process.argv.slice(2);
const url = args.find((arg) => arg.startsWith('http')) ?? 'http://127.0.0.1:5173/';
const requested = args.filter((arg) => !arg.startsWith('http'));
const out = fileURLToPath(new URL('../public/screenshots/', import.meta.url));

const shots = {
  phone: {
    file: 'phone.png',
    viewport: { width: 540, height: 1170 },
    options: { deviceScaleFactor: 1, hasTouch: true, isMobile: true },
  },
  tablet: {
    file: 'tablet.png',
    viewport: { width: 1280, height: 800 },
    options: { deviceScaleFactor: 1, hasTouch: true, isMobile: true },
  },
};

mkdirSync(out, { recursive: true });
const browser = await chromium.launch({
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
try {
  for (const [name, shot] of Object.entries(shots)) {
    if (requested.length > 0 && !requested.includes(name)) continue;
    const context = await browser.newContext({ viewport: shot.viewport, ...shot.options });
    const page = await context.newPage();
    await page.goto(url);
    await page.getByRole('main').waitFor();
    // The startup scene loads on first run; wait for its terrain, then let a frame settle.
    await page
      .getByText('No landscape yet')
      .first()
      .waitFor({ state: 'hidden', timeout: 120_000 })
      .catch(() => undefined);
    await page.waitForTimeout(4000);
    // Hide the preview's stats overlay and navigation hint: store shots show the app, not diagnostics.
    await page.evaluate(() => {
      document
        .querySelector('[data-testid="quality-tier"]')
        ?.parentElement?.style.setProperty('display', 'none');
      for (const node of document.querySelectorAll('span, div')) {
        if (node.children.length === 0 && /^drag orbit/.test(node.textContent ?? '')) {
          node.style.setProperty('display', 'none');
        }
      }
    });
    await page.screenshot({ path: `${out}${shot.file}` });
    console.log(`wrote public/screenshots/${shot.file}`);
    await context.close();
  }
} finally {
  await browser.close();
}
