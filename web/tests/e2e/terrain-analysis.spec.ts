/**
 * The terrain analysis (Enhanced `terrainAux`) in the real app: the kernel
 * job runs on the generation lane of the worker, the layers reach the
 * renderer, and the preview's Analysis view drapes a channel over the
 * terrain (the milestone's "maps visible in a debug view"). Turning the view
 * off restores the normal preview.
 */
import { expect, test, type Page } from '@playwright/test';

type TestBridge = {
  ready: Promise<void>;
  reset(): void;
  setEnhanced(enabled: boolean): void;
  setFeatureOverrides(overrides: Record<string, boolean> | null): void;
  setAnalysisView(view: string): void;
  terrainAnalysis(): Promise<{
    status: string;
    error: string | null;
    maps: { key: string; layers: number; bytes: number; deposition: string } | null;
  }>;
  runScript(text: string, options?: { job?: string }): Promise<{ errors: number }>;
};

type PreviewPerf = { stats(): { triangles: number } };

const SCRIPT = ['Vista Script File', '', 'GenerateFractal 123456', ''].join('\n');

/** Call one bridge method in the page. */
function call<K extends keyof TestBridge>(
  page: Page,
  method: K,
  ...args: unknown[]
): Promise<unknown> {
  return page.evaluate(
    async ({ method, args }) => {
      const bridge = (window as unknown as { __VISTASCAPE_TEST__: TestBridge })
        .__VISTASCAPE_TEST__ as unknown as Record<string, unknown>;
      const value = bridge[method];
      return typeof value === 'function'
        ? await (value as (...a: unknown[]) => unknown).apply(bridge, args)
        : await value;
    },
    { method: method as string, args },
  );
}

type AnalysisSummary = Awaited<ReturnType<TestBridge['terrainAnalysis']>>;

/** Screenshot the preview until two consecutive captures agree. */
async function settledPreview(page: Page): Promise<Buffer> {
  const canvas = page.getByLabel('3D preview');
  let previous = await canvas.screenshot();
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await page.waitForTimeout(400);
    const next = await canvas.screenshot();
    if (next.equals(previous)) return next;
    previous = next;
  }
  return previous;
}

test('the Analysis view shows the terrain analysis on the preview', async ({ page }) => {
  test.slow();
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await page.goto('/?test=1');
  await page.waitForFunction(
    () => Boolean((window as unknown as { __VISTASCAPE_TEST__?: TestBridge }).__VISTASCAPE_TEST__),
    null,
    { timeout: 30_000 },
  );
  await call(page, 'ready');
  // Terrain AO, material splatting and the cascaded shadows consume the
  // analysis by themselves (terrain-ao.spec.ts, material-splat.spec.ts,
  // cascaded-shadows.spec.ts); here only the Analysis view asks for it.
  await call(page, 'setFeatureOverrides', {
    terrainAo: false,
    materialSplat: false,
    cascadedShadows: false,
  });
  await call(page, 'setEnhanced', true);
  await expect(page.getByLabel('3D preview')).toBeVisible();

  const generated = await page.evaluate(
    (text) =>
      (window as unknown as { __VISTASCAPE_TEST__: TestBridge }).__VISTASCAPE_TEST__.runScript(
        text,
        { job: '/tmp/vistascape-analysis' },
      ),
    SCRIPT,
  );
  expect(generated.errors).toBe(0);
  await page.waitForFunction(
    () =>
      ((window as unknown as { __PREVIEW_PERF__?: PreviewPerf }).__PREVIEW_PERF__?.stats()
        .triangles ?? 0) > 0,
    null,
    { timeout: 30_000 },
  );

  // Nothing is computed while nothing reads it.
  expect(((await call(page, 'terrainAnalysis')) as AnalysisSummary).maps).toBeNull();
  const normal = await settledPreview(page);

  await call(page, 'setAnalysisView', 'flow');
  const analysis = (await call(page, 'terrainAnalysis')) as AnalysisSummary;
  expect(analysis.error).toBeNull();
  expect(analysis.maps).not.toBeNull();
  expect(analysis.maps!.layers).toBe(2);
  expect(analysis.maps!.deposition).toBe('proxy');
  const flow = await settledPreview(page);
  expect(flow.equals(normal)).toBe(false);

  await call(page, 'setAnalysisView', 'curvature');
  const curvature = await settledPreview(page);
  expect(curvature.equals(flow)).toBe(false);

  await call(page, 'setAnalysisView', 'off');
  const restored = await settledPreview(page);
  expect(restored.equals(normal)).toBe(true);
  await expect(page.getByText(/preview could not draw/)).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});
