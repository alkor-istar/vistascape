import { expect, test, type Page } from '@playwright/test';

type TestBridge = {
  ready: Promise<void>;
  reset(): void;
  runScript(
    text: string,
    options?: { job?: string },
  ): Promise<{ errors: number; warnings: number }>;
};

type RendererHandle = {
  available: boolean;
  generation: number;
};

type PreviewPerf = {
  invalidate(): void;
  stats(): { width: number; height: number; triangles: number };
};

/** The extension object stays callable while the context is lost. */
declare global {
  interface Window {
    __LOSE_CONTEXT__?: WEBGL_lose_context;
  }
}

const SCRIPT = ['Vista Script File', '', 'GenerateFractal 123456', ''].join('\n');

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

async function rendererState(
  page: Page,
): Promise<{ available: boolean; generation: number } | null> {
  return page.evaluate(() => {
    const renderer = (window as unknown as { __RENDERER__?: RendererHandle }).__RENDERER__;
    return renderer ? { available: renderer.available, generation: renderer.generation } : null;
  });
}

async function loseContext(page: Page): Promise<boolean> {
  return page.evaluate(async () => {
    const canvas = document.querySelector<HTMLCanvasElement>('canvas[aria-label="3D preview"]');
    const gl = canvas?.getContext('webgl2');
    const extension = gl?.getExtension('WEBGL_lose_context');
    if (!canvas || !gl || !extension) return false;
    // Keep the object: after the loss `getExtension` no longer hands it back,
    // but the original reference is still what restores the context.
    window.__LOSE_CONTEXT__ = extension;
    await new Promise<void>((resolve) => {
      canvas.addEventListener('webglcontextlost', () => resolve(), { once: true });
      extension.loseContext();
    });
    return gl.isContextLost();
  });
}

async function restoreContext(page: Page): Promise<boolean> {
  return page.evaluate(async () => {
    const canvas = document.querySelector<HTMLCanvasElement>('canvas[aria-label="3D preview"]');
    const gl = canvas?.getContext('webgl2');
    const extension = window.__LOSE_CONTEXT__;
    if (!canvas || !gl || !extension) return false;
    await new Promise<void>((resolve) => {
      canvas.addEventListener('webglcontextrestored', () => resolve(), { once: true });
      extension.restoreContext();
    });
    return !gl.isContextLost();
  });
}

/**
 * The preview's own recovery path: `GpuDevice` records the loss, the renderer
 * rebuilds every GL object on the restore, and the next frame re-pushes the
 * scene. The app must stay mounted, show no error and keep drawing.
 */
test('the preview recovers from a lost WebGL context', async ({ page }) => {
  test.slow();
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));

  await page.setViewportSize({ width: 1280, height: 900 });
  await openApp(page);

  const canvas = page.getByLabel('3D preview');
  await expect(canvas).toBeVisible();

  // Put a real landscape on screen and wait for the preview to draw it.
  const generated = await page.evaluate(
    async (text) =>
      (window as unknown as { __VISTASCAPE_TEST__: TestBridge }).__VISTASCAPE_TEST__.runScript(
        text,
        { job: '/tmp/vistascape-context' },
      ),
    SCRIPT,
  );
  expect(generated.errors).toBe(0);

  await page.waitForFunction(
    () => {
      const perf = (window as unknown as { __PREVIEW_PERF__?: PreviewPerf }).__PREVIEW_PERF__;
      return (
        Boolean((window as unknown as { __RENDERER__?: RendererHandle }).__RENDERER__) &&
        (perf?.stats().triangles ?? 0) > 0
      );
    },
    null,
    { timeout: 30_000 },
  );
  const before = await rendererState(page);
  expect(before).not.toBeNull();
  expect(before!.available).toBe(true);

  // Lose the context the way a driver reset does. The `preventDefault` in
  // GpuDevice keeps the context restorable, so the browser can bring it back.
  expect(await loseContext(page)).toBe(true);
  await page.waitForFunction(
    () => {
      const renderer = (window as unknown as { __RENDERER__?: RendererHandle }).__RENDERER__;
      return renderer ? !renderer.available : false;
    },
    null,
    { timeout: 15_000 },
  );

  // The shell and the canvas survive; the viewport shows no fatal error.
  await expect(page.getByRole('main')).toBeVisible();
  await expect(canvas).toBeVisible();
  await expect(page.getByText(/WebGL2 is not available|preview could not draw/)).toHaveCount(0);

  expect(await restoreContext(page)).toBe(true);
  await page.waitForFunction(
    () => {
      const renderer = (window as unknown as { __RENDERER__?: RendererHandle }).__RENDERER__;
      return Boolean(renderer?.available && renderer.generation > 0);
    },
    null,
    { timeout: 30_000 },
  );

  // Force a redraw and wait for a non-empty frame: the restored renderer has
  // rebuilt its buffers and re-uploaded the terrain.
  await page.evaluate(() =>
    (window as unknown as { __PREVIEW_PERF__: PreviewPerf }).__PREVIEW_PERF__.invalidate(),
  );
  await page.waitForFunction(
    () => {
      const perf = (window as unknown as { __PREVIEW_PERF__?: PreviewPerf }).__PREVIEW_PERF__;
      const stats = perf?.stats();
      return Boolean(stats && stats.width > 0 && stats.height > 0 && stats.triangles > 0);
    },
    null,
    { timeout: 30_000 },
  );

  const after = await rendererState(page);
  expect(after).not.toBeNull();
  expect(after!.available).toBe(true);
  expect(after!.generation).toBeGreaterThan(before!.generation);
  expect(pageErrors).toEqual([]);
});
