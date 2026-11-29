/**
 * Fractal-generation benchmark (M2 step 10).
 *
 * Drives the Creation screen in headless Chromium and measures wall time from
 * the Generate click to the new grid hash, for every grid tier the UI offers.
 * It also counts animation frames while the worker is busy, which is the
 * "the UI does not freeze" check: a blocked main thread stops rAF.
 *
 * Usage (a dev server must already be running, so the kernel build under test
 * is the one being measured):
 *
 *   npm run build:kernel                      # release kernel
 *   npx vite --host 127.0.0.1 --port 5173 &
 *   node scripts/bench-generation.mjs         # or: npm run bench:generation
 *
 * VISTASCAPE_BENCH_URL overrides the server, VISTASCAPE_BENCH_SIZES the tiers.
 */

import { chromium } from '@playwright/test';

const URL = process.env.VISTASCAPE_BENCH_URL ?? 'http://127.0.0.1:5173/';
const SIZES = (
  process.env.VISTASCAPE_BENCH_SIZES ?? 'Small 258×258,Large 514×514,Huge 1026×1026,Mega 2050×2050'
)
  .split(',')
  .map((label) => label.trim())
  .filter(Boolean);

const SEED = 777;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });

async function hash() {
  return (await page.getByTestId('grid-hash').getAttribute('data-hash')) ?? '';
}

async function waitForNewHash(previous, timeout) {
  await page.waitForFunction(
    (old) => {
      const node = document.querySelector('[data-testid="grid-hash"]');
      const value = node?.getAttribute('data-hash') ?? '';
      return value.length === 64 && value !== old;
    },
    previous,
    { timeout },
  );
  return hash();
}

async function chooseSize(label) {
  await page.getByLabel('Landscape size').click();
  await page.getByRole('option', { name: label }).click();
}

await page.goto(URL);
await page.waitForTimeout(2000);
await page.getByRole('tab', { name: 'Edit' }).click();
await page.getByRole('tab', { name: 'Creation' }).click();
await page.getByTestId('generate').waitFor();

const seedField = page.getByLabel('Seed value', { exact: true });
await seedField.click();
await seedField.fill(String(SEED));
await seedField.press('Enter');

const rows = [];
for (const label of SIZES) {
  await chooseSize(label);
  const before = await hash();

  // Count animation frames from the click until the grid lands.
  await page.evaluate(() => {
    const state = { frames: 0 };
    window.__benchFrames = state;
    const tick = () => {
      state.frames += 1;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });

  const started = Date.now();
  await page.getByTestId('generate').click();
  const next = await waitForNewHash(before, 600_000);
  const elapsed = Date.now() - started;
  const frames = await page.evaluate(() => window.__benchFrames.frames);

  rows.push({ label, elapsed, frames, hash: next.slice(0, 12) });
  console.log(
    `${label.padEnd(16)} ${String(elapsed).padStart(7)} ms   ${String(frames).padStart(5)} frames   ${next.slice(0, 12)}`,
  );
}

console.log('\n| Tier | Generation (ms) | rAF frames during | grid sha256 |');
console.log('| --- | --- | --- | --- |');
for (const row of rows) {
  console.log(`| ${row.label} | ${row.elapsed} | ${row.frames} | \`${row.hash}…\` |`);
}

await browser.close();
