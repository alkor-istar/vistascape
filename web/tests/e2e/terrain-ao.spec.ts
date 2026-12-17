/**
 * Terrain AO and SH sky ambient (Enhanced `terrainAo`, `shAmbient`) in the
 * real app: with Enhanced on the horizon bake runs by itself (no Analysis
 * view), a final render waits for it, and each flag reaches the pixels.
 * Classic and flag-off byte identity is guarded by `hdr.spec.ts`.
 */
import { expect, test, type Page } from '@playwright/test';

type Flags = Record<string, boolean>;

type TestBridge = {
  ready: Promise<void>;
  reset(): void;
  setEnhanced(enabled: boolean): void;
  setFeatureOverrides(overrides: Flags | null): void;
  setSetting(id: string, value: unknown): void;
  terrainAnalysis(): Promise<{
    status: string;
    error: string | null;
    maps: { key: string; layers: number; bytes: number } | null;
  }>;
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

/** Render the default scene small under `flags`; the frame and the analysis. */
async function render(
  page: Page,
  flags: Flags,
): Promise<{ frame: string; layers: number | null; error: string | null }> {
  return page.evaluate(async (flags) => {
    const bridge = (window as unknown as { __VISTASCAPE_TEST__: TestBridge }).__VISTASCAPE_TEST__;
    bridge.reset();
    bridge.setEnhanced(true);
    // Material splatting is another analysis consumer; off, so the AO
    // flag alone decides whether the analysis runs.
    bridge.setFeatureOverrides({ materialSplat: false, ...flags });
    // A store change: the analysis runtime re-reads the (overridden) flags.
    bridge.setSetting('image_size', [200, 150]);
    const script = ['Vista Script File', '', 'GenerateFractal 123456', 'Render', 'Exit'];
    const result = await bridge.runScript(script.join('\n'), {
      job: '/tmp/vistascape-e2e-ao',
    });
    const analysis = await bridge.terrainAnalysis();
    bridge.setFeatureOverrides(null);
    bridge.setEnhanced(false);
    if (result.errors !== 0 || !result.frame) throw new Error('render failed');
    return {
      frame: result.frame.dataUrl,
      layers: analysis.maps?.layers ?? null,
      error: analysis.error,
    };
  }, flags);
}

test('terrain AO and SH ambient run by default and reach the final render', async ({ page }) => {
  test.setTimeout(240_000);
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await openApp(page);
  const both = await render(page, {});
  // The horizon bake ran without any Analysis view: four layers.
  expect(both.error).toBeNull();
  expect(both.layers).toBe(4);
  const again = await render(page, {});
  expect(again.frame).toBe(both.frame);
  const noAo = await render(page, { terrainAo: false });
  // The cascaded shadows' far field still asks for the horizon bake.
  expect(noAo.layers).toBe(4);
  // Without a consumer nothing is analysed.
  const noConsumer = await render(page, { terrainAo: false, cascadedShadows: false });
  expect(noConsumer.layers).toBeNull();
  const noSh = await render(page, { shAmbient: false });
  const neither = await render(page, { terrainAo: false, shAmbient: false });
  expect(new Set([both.frame, noAo.frame, noSh.frame, neither.frame]).size).toBe(4);
  expect(pageErrors).toEqual([]);
});
