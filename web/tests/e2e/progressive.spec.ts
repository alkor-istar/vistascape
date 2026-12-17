/**
 * Progressive final render (`PROGRESSIVE_RENDER`) on the real renderer.
 *
 * 1. Off-safe: one pass (the default) is byte-identical to the frame with the
 *    flag off, and Classic ignores the settings entirely.
 * 2. Several passes render a lit frame close to the one-pass frame (the
 *    jitter only anti-aliases edges), deterministically.
 * 3. A lens aperture of 0 is exactly the frame without depth of field, a large
 *    one blurs, and a tiled progressive render matches the one-pass render
 *    about as closely as the plain tiled render does.
 */
import { expect, test, type Page } from '@playwright/test';

type Flags = Record<string, boolean>;

type TestBridge = {
  ready: Promise<void>;
  reset(): void;
  setEnhanced(enabled: boolean): void;
  setFeatureOverrides(overrides: Flags | null): void;
  setSetting(id: string, value: unknown): void;
  setFinalTileSize(limit: number | null): void;
  runScript(
    text: string,
    options?: { job?: string },
  ): Promise<{
    errors: number;
    frame: { width: number; height: number; dataUrl: string } | null;
  }>;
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

interface RenderOptions {
  enhanced: boolean;
  flags?: Flags | null;
  settings?: Record<string, unknown>;
  tile?: number;
}

/** Render the default scene small; returns the SHA-256 of its RGBA pixels. */
async function renderHash(page: Page, options: RenderOptions): Promise<string> {
  return page.evaluate(async (options) => {
    const bridge = (window as unknown as { __VISTASCAPE_TEST__: TestBridge }).__VISTASCAPE_TEST__;
    bridge.reset();
    bridge.setEnhanced(options.enhanced);
    bridge.setFeatureOverrides(options.flags ?? null);
    bridge.setFinalTileSize(options.tile ?? null);
    bridge.setSetting('image_size', [160, 120]);
    for (const [id, value] of Object.entries(options.settings ?? {})) bridge.setSetting(id, value);
    const result = await bridge.runScript(['Vista Script File', '', 'Render', 'Exit'].join('\n'), {
      job: '/tmp/vistascape-e2e-progressive',
    });
    bridge.setFeatureOverrides(null);
    bridge.setFinalTileSize(null);
    bridge.setEnhanced(false);
    if (result.errors !== 0 || !result.frame) throw new Error('render failed');
    const image = new Image();
    image.src = result.frame.dataUrl;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext('2d')!;
    context.drawImage(image, 0, 0);
    const pixels = context.getImageData(0, 0, image.width, image.height).data;
    const digest = await crypto.subtle.digest('SHA-256', pixels);
    const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
    const key = `${image.width}x${image.height}:${hex}`;
    const store = window as unknown as { __PROGRESSIVE__?: Record<string, Uint8ClampedArray> };
    (store.__PROGRESSIVE__ ??= {})[key] = pixels;
    return key;
  }, options);
}

/** Mean absolute RGB difference and mean brightness of two stored frames. */
async function compare(
  page: Page,
  a: string,
  b: string,
): Promise<{ difference: number; meanA: number; meanB: number }> {
  return page.evaluate(
    ({ a, b }) => {
      const store = (window as unknown as { __PROGRESSIVE__: Record<string, Uint8ClampedArray> })
        .__PROGRESSIVE__;
      const x = store[a]!;
      const y = store[b]!;
      let difference = 0;
      let meanA = 0;
      let meanB = 0;
      for (let i = 0; i < x.length; i += 4) {
        for (let c = 0; c < 3; c += 1) {
          difference += Math.abs(x[i + c]! - y[i + c]!);
          meanA += x[i + c]!;
          meanB += y[i + c]!;
        }
      }
      const n = (x.length / 4) * 3;
      return { difference: difference / n, meanA: meanA / n, meanB: meanB / n };
    },
    { a, b },
  );
}

test('one pass is the ordinary render, and Classic ignores the settings', async ({ page }) => {
  test.setTimeout(180_000);
  await openApp(page);
  const flagOff = await renderHash(page, { enhanced: true, flags: { progressiveRender: false } });
  const onePass = await renderHash(page, { enhanced: true, settings: { progressive_samples: 1 } });
  expect(onePass).toBe(flagOff);
  // The flag off ignores the settings, too.
  const flagOffSettings = await renderHash(page, {
    enhanced: true,
    flags: { progressiveRender: false },
    settings: { progressive_samples: 8, dof: [20, 300] },
  });
  expect(flagOffSettings).toBe(flagOff);
  const classic = await renderHash(page, { enhanced: false });
  const classicSettings = await renderHash(page, {
    enhanced: false,
    settings: { progressive_samples: 8, dof: [20, 300] },
  });
  expect(classicSettings).toBe(classic);
});

test('several passes anti-alias the frame deterministically', async ({ page }) => {
  test.setTimeout(240_000);
  await openApp(page);
  const one = await renderHash(page, { enhanced: true });
  const four = await renderHash(page, { enhanced: true, settings: { progressive_samples: 4 } });
  const again = await renderHash(page, { enhanced: true, settings: { progressive_samples: 4 } });
  expect(again).toBe(four);
  expect(four).not.toBe(one);
  const { difference, meanA, meanB } = await compare(page, four, one);
  // The same picture, only its edges change.
  expect(difference).toBeGreaterThan(0);
  expect(difference).toBeLessThan(4);
  expect(Math.abs(meanA - meanB)).toBeLessThan(2);
  expect(meanA).toBeGreaterThan(20);
  expect(meanA).toBeLessThan(235);
});

test('depth of field: aperture 0 is no blur, a wide lens blurs, tiles add no seam', async ({
  page,
}) => {
  test.setTimeout(300_000);
  await openApp(page);
  const passes = 4;
  const pinhole = await renderHash(page, {
    enhanced: true,
    settings: { progressive_samples: passes, dof: [0, 1000] },
  });
  const pinholeOtherFocus = await renderHash(page, {
    enhanced: true,
    settings: { progressive_samples: passes, dof: [0, 25] },
  });
  expect(pinholeOtherFocus).toBe(pinhole);
  const blurred = await renderHash(page, {
    enhanced: true,
    settings: { progressive_samples: passes, dof: [200, 50] },
  });
  expect(blurred).not.toBe(pinhole);
  const blur = await compare(page, blurred, pinhole);
  expect(blur.difference).toBeGreaterThan(0.5);

  // Tiled vs one pass: per-tile geometry differs a little already; the
  // progressive passes must not add a seam on top of that.
  const plainTiled = await renderHash(page, { enhanced: true, tile: 64 });
  const plain = await renderHash(page, { enhanced: true });
  const tiled = await renderHash(page, {
    enhanced: true,
    settings: { progressive_samples: passes },
    tile: 64,
  });
  const geometry = await compare(page, plainTiled, plain);
  const progressive = await compare(page, tiled, pinhole);
  expect(progressive.difference).toBeLessThan(geometry.difference + 1);
  expect(progressive.difference).toBeLessThan(3);
});
