/**
 * @touch smoke: runs in the `mobile-phone` and `mobile-tablet` projects. The
 * UI is not touch-sized yet, so this checks only the page frame and that a CDP
 * pinch reaches the viewport and moves the camera.
 */
import { expect, test, type Page } from '@playwright/test';

import { centerOf, expectMinTargetSize, pinch } from './touch';

type TestBridge = {
  ready: Promise<void>;
  reset(): void;
  document(): { settings: { camera_position: number[] } };
  runScript(text: string): Promise<{ errors: number }>;
};

async function openApp(page: Page): Promise<void> {
  await page.goto('/?test=1');
  await page.waitForFunction(
    () => Boolean((window as unknown as { __VISTASCAPE_TEST__?: TestBridge }).__VISTASCAPE_TEST__),
    null,
    { timeout: 30_000 },
  );
  await page.evaluate(
    () => (window as unknown as { __VISTASCAPE_TEST__: TestBridge }).__VISTASCAPE_TEST__.ready,
  );
}

const cameraPosition = (page: Page) =>
  page.evaluate(
    () =>
      (window as unknown as { __VISTASCAPE_TEST__: TestBridge }).__VISTASCAPE_TEST__.document()
        .settings.camera_position,
  );

test('@touch page has no horizontal scroll and a pinch moves the camera', async ({ page }) => {
  await openApp(page);
  await page.evaluate(async () => {
    const bridge = (window as unknown as { __VISTASCAPE_TEST__: TestBridge }).__VISTASCAPE_TEST__;
    bridge.reset();
    const script = ['Vista Script File', '', 'GenerateFractal 4242', 'Exit'].join('\n');
    if ((await bridge.runScript(script)).errors !== 0) throw new Error('generate failed');
  });

  const overflow = await page.evaluate(() => ({
    scroll: document.documentElement.scrollWidth,
    client: document.documentElement.clientWidth,
    bodyScroll: document.body.scrollWidth,
  }));
  expect(overflow.scroll).toBeLessThanOrEqual(overflow.client);
  expect(overflow.bodyScroll).toBeLessThanOrEqual(overflow.client);

  const canvas = page.getByRole('img', { name: '3D preview' });
  await expect(canvas).toBeVisible();
  const center = await centerOf(canvas);
  const box = (await canvas.boundingBox())!;

  const before = await cameraPosition(page);
  await pinch(page, center, Math.min(60, box.width / 4), Math.min(220, box.width / 2));
  await expect.poll(() => cameraPosition(page)).not.toEqual(before);
});

test('@touch target-size helper measures a known element', async ({ page }) => {
  await page.setContent('<button style="width:60px;height:50px">x</button>');
  await expectMinTargetSize(page.locator('button'), 48);
});
