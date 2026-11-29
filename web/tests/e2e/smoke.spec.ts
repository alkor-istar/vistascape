import { expect, test, type Page } from '@playwright/test';

type TestBridge = {
  ready: Promise<void>;
  reset(): void;
  runScript(
    text: string,
    options?: { job?: string },
  ): Promise<{
    errors: number;
    warnings: number;
    frame: { width: number; height: number; dataUrl: string } | null;
  }>;
  document(): {
    format: string;
    textures: unknown[];
    settings: { image_size: [number, number] };
  };
  textures(): Promise<{ status: string; count: number; error: string | null }>;
};

const SCRIPT_HEADER = 'Vista Script File';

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

test('shell mounts and the kernel answers', async ({ page }) => {
  await openApp(page);
  await expect(page).toHaveTitle(/VistaScape/);
  await expect(page.getByRole('main')).toBeVisible();
});

test('a new document has the bundled textures', async ({ page }) => {
  await openApp(page);
  const document = await page.evaluate(() =>
    (window as unknown as { __VISTASCAPE_TEST__: TestBridge }).__VISTASCAPE_TEST__.document(),
  );
  expect(document.format).toBe('vistascape/1');
  expect(document.textures.length).toBeGreaterThan(20);
  const textures = await page.evaluate(async () =>
    (window as unknown as { __VISTASCAPE_TEST__: TestBridge }).__VISTASCAPE_TEST__.textures(),
  );
  expect(textures.status).toBe('ready');
  expect(textures.count).toBeGreaterThan(20);
  expect(textures.error).toBeNull();
});

test('Render produces a non-empty frame', async ({ page }) => {
  await openApp(page);
  const result = await page.evaluate(async (header) => {
    const bridge = (window as unknown as { __VISTASCAPE_TEST__: TestBridge }).__VISTASCAPE_TEST__;
    bridge.reset();
    return bridge.runScript([header, '', 'Render', 'Exit'].join('\n'), {
      job: '/tmp/vistascape-e2e',
    });
  }, SCRIPT_HEADER);
  expect(result.errors).toBe(0);
  expect(result.frame).not.toBeNull();
  expect(result.frame!.width).toBeGreaterThan(0);
  expect(result.frame!.height).toBeGreaterThan(0);
  expect(result.frame!.dataUrl.length).toBeGreaterThan(10_000);
});
