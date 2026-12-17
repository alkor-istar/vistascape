import { expect, test, type Page } from '@playwright/test';

import manifest from '../../src/scene/textureManifest.json' with { type: 'json' };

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
  setTextures(textures: unknown[]): void;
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

test('a new document is untextured and bundled textures resolve on demand', async ({ page }) => {
  await openApp(page);
  // A new scene starts untextured by design (flat colour slots); bundled maps are opt-in.
  const fresh = await page.evaluate(() => {
    const bridge = (window as unknown as { __VISTASCAPE_TEST__: TestBridge }).__VISTASCAPE_TEST__;
    return bridge.document();
  });
  expect(fresh.format).toBe('vistascape/2');
  expect(fresh.textures).toHaveLength(0);
  const empty = await page.evaluate(async () =>
    (window as unknown as { __VISTASCAPE_TEST__: TestBridge }).__VISTASCAPE_TEST__.textures(),
  );
  expect(empty.status).not.toBe('error');
  expect(empty.count).toBe(0);

  // Opting in: assign every bundled Ground/Water map to a slot and check they all resolve.
  const files = (manifest as { group: string; file: string }[])
    .filter((entry) => entry.group === 'Ground' || entry.group === 'Water')
    .slice(0, 24);
  expect(files.length).toBeGreaterThan(20);
  const refs = files.map((entry, index) => ({
    slot: 0x26 + index,
    name: entry.file,
    blobId: null,
    width: 0,
    height: 0,
    deformation: 100,
  }));
  const loaded = await page.evaluate(async (textures) => {
    const bridge = (window as unknown as { __VISTASCAPE_TEST__: TestBridge }).__VISTASCAPE_TEST__;
    bridge.setTextures(textures);
    return bridge.textures();
  }, refs);
  expect(loaded.error).toBeNull();
  expect(loaded.status).toBe('ready');
  expect(loaded.count).toBe(refs.length);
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
