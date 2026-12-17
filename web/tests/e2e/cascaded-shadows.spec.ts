/**
 * Cascaded PCSS shadows (Enhanced `cascadedShadows`) in the real app: the
 * cascade array compiles and renders on SwiftShader, the frame is stable,
 * the flag and `shadow_softness` reach the pixels, and the horizon bake the
 * far-field shadow reads is requested. Classic and flag-off byte identity is
 * guarded by `hdr.spec.ts`.
 */
import { expect, test, type Page } from '@playwright/test';

type Flags = Record<string, boolean>;

type TestBridge = {
  ready: Promise<void>;
  reset(): void;
  setEnhanced(enabled: boolean): void;
  setFeatureOverrides(overrides: Flags | null): void;
  setSetting(id: string, value: unknown): void;
  terrainAnalysis(): Promise<{ maps: { layers: number } | null }>;
  runScript(
    text: string,
    options?: { job?: string },
  ): Promise<{ errors: number; frame: { dataUrl: string } | null }>;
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

/** Render a generated landscape small under `flags` and `settings`. */
async function render(
  page: Page,
  flags: Flags,
  settings: Record<string, unknown> = {},
): Promise<{ frame: string; layers: number | null }> {
  return page.evaluate(
    async ({ flags, settings }) => {
      const bridge = (window as unknown as { __VISTASCAPE_TEST__: TestBridge }).__VISTASCAPE_TEST__;
      bridge.reset();
      bridge.setEnhanced(true);
      bridge.setFeatureOverrides(flags);
      bridge.setSetting('image_size', [200, 150]);
      for (const [id, value] of Object.entries(settings)) bridge.setSetting(id, value);
      const script = ['Vista Script File', '', 'GenerateFractal 4242', 'Render', 'Exit'];
      const result = await bridge.runScript(script.join('\n'), {
        job: '/tmp/vistascape-e2e-cascades',
      });
      const analysis = await bridge.terrainAnalysis();
      bridge.setFeatureOverrides(null);
      bridge.setEnhanced(false);
      if (result.errors !== 0 || !result.frame) throw new Error('render failed');
      return { frame: result.frame.dataUrl, layers: analysis.maps?.layers ?? null };
    },
    { flags, settings },
  );
}

test('cascaded shadows render, are stable and follow the flag and softness', async ({ page }) => {
  test.setTimeout(240_000);
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  await openApp(page);
  const cascaded = await render(page, { terrainAo: false });
  // The far-field shadow requested the horizon bake on its own.
  expect(cascaded.layers).toBe(4);
  const again = await render(page, { terrainAo: false });
  expect(again.frame).toBe(cascaded.frame);
  const single = await render(page, { terrainAo: false, cascadedShadows: false });
  const hard = await render(page, { terrainAo: false }, { shadow_softness: 0 });
  const soft = await render(page, { terrainAo: false }, { shadow_softness: 6 });
  expect(new Set([cascaded.frame, single.frame, hard.frame, soft.frame]).size).toBe(4);
  expect(pageErrors).toEqual([]);
  expect(consoleErrors.filter((text) => /shader|program|GL_/i.test(text))).toEqual([]);
});
