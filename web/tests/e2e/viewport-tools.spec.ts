/**
 * Direct manipulation in the 3D view (usability plan U4): a drag on the canvas
 * moves the camera (the Camera screen's fields read the same settings) and a
 * double-click on terrain moves the target.
 */
import { expect, test, type Page } from '@playwright/test';

type Settings = {
  camera_position: number[];
  target_position: number[];
  sun_azimuth: number;
};
type TestBridge = {
  ready: Promise<void>;
  reset(): void;
  document(): { settings: Settings; views?: unknown[] };
  runScript(text: string, options?: { job?: string }): Promise<{ errors: number }>;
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

const settings = (page: Page) =>
  page.evaluate(
    () =>
      (window as unknown as { __VISTASCAPE_TEST__: TestBridge }).__VISTASCAPE_TEST__.document()
        .settings,
  );

test('dragging the preview orbits, double-click focuses, Save view stores a camera', async ({
  page,
}) => {
  await openApp(page);
  await page.evaluate(async () => {
    const bridge = (window as unknown as { __VISTASCAPE_TEST__: TestBridge }).__VISTASCAPE_TEST__;
    bridge.reset();
    const script = ['Vista Script File', '', 'GenerateFractal 4242', 'Exit'].join('\n');
    const result = await bridge.runScript(script);
    if (result.errors !== 0) throw new Error('generate failed');
  });
  const canvas = page.getByRole('img', { name: '3D preview' });
  await expect(canvas).toBeVisible();
  const box = (await canvas.boundingBox())!;
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;

  const before = await settings(page);
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.mouse.move(cx + 60, cy + 20, { steps: 6 });
  await page.mouse.up();
  const orbited = await settings(page);
  expect(orbited.camera_position).not.toEqual(before.camera_position);
  expect(orbited.target_position).toEqual(before.target_position);

  await canvas.dblclick({ position: { x: box.width / 2, y: box.height * 0.75 } });
  await expect
    .poll(async () => (await settings(page)).target_position)
    .not.toEqual(orbited.target_position);

  await page.getByRole('button', { name: 'Save view' }).click();
  const views = await page.evaluate(
    () =>
      (window as unknown as { __VISTASCAPE_TEST__: TestBridge }).__VISTASCAPE_TEST__.document()
        .views,
  );
  expect(views).toHaveLength(1);
});
