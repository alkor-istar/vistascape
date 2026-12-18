/**
 * @touch gestures (Android plan §4.6): a two-finger pinch zooms the topo map
 * about the midpoint, and a double-tap zooms in. The viewport pinch is covered
 * by touch-smoke.spec.ts.
 */
import { expect, test, type Page } from '@playwright/test';

import { centerOf, pinch, tap } from './touch';

type TestBridge = {
  ready: Promise<void>;
  reset(): void;
  runScript(text: string): Promise<{ errors: number }>;
};

async function openWithLandscape(page: Page): Promise<void> {
  await page.goto('/?test=1');
  await page.waitForFunction(
    () => Boolean((window as unknown as { __VISTASCAPE_TEST__?: TestBridge }).__VISTASCAPE_TEST__),
    null,
    { timeout: 30_000 },
  );
  await page.evaluate(async () => {
    const bridge = (window as unknown as { __VISTASCAPE_TEST__: TestBridge }).__VISTASCAPE_TEST__;
    await bridge.ready;
    bridge.reset();
    const script = ['Vista Script File', '', 'GenerateFractal 4242', 'Exit'].join('\n');
    if ((await bridge.runScript(script)).errors !== 0) throw new Error('generate failed');
  });
}

const zoomOf = async (page: Page) =>
  Number(await page.getByTestId('topo-map').getAttribute('data-zoom'));

test('@touch topo map: two fingers pinch-zoom and a double-tap zooms in', async ({ page }) => {
  await openWithLandscape(page);
  // The touch layouts have no PiP; Swap views brings the map to the centre.
  const swap = page.getByRole('button', { name: 'Swap 3D view and map' });
  if (await swap.count()) await swap.tap();
  else {
    await page.getByRole('button', { name: 'More' }).tap();
    await page.getByText('Swap 3D view and map').tap();
  }
  const map = page.getByTestId('topo-map');
  await expect(map).toBeVisible();
  const center = await centerOf(map);
  const box = (await map.boundingBox())!;

  const start = await zoomOf(page);
  await pinch(page, center, 40, Math.min(200, box.width / 2));
  await expect.poll(() => zoomOf(page)).toBeGreaterThan(start * 1.5);

  const afterPinch = await zoomOf(page);
  await tap(page, center);
  await page.waitForTimeout(80);
  await tap(page, center);
  await expect.poll(() => zoomOf(page)).toBeGreaterThan(afterPinch * 1.5);
});
