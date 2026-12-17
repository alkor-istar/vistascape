/**
 * HDR pipeline (`HDR_PIPELINE`) guard rails on the real renderer.
 *
 * 1. Flags off is byte-identical: the Classic frame, and the Enhanced frame
 *    with every feature newer than the pre-HDR set forced off, hash to the
 *    pixels the renderer produced before the HDR pipeline existed. The hashes
 *    are SHA-256 of the decoded top-down RGBA of a small default-scene render
 *    (SwiftShader, the suite's only GPU). A change to a *flag-off* frame is a
 *    regression; a deliberate change to one of the pre-HDR Enhanced features
 *    must update `ENHANCED_BASE_HASH` with a reason. The volumetric-cloud
 *    settings are inert there too (`clouds.spec.ts` checks them with the
 *    clouds on).
 * 2. The HDR frame renders, differs from the flag-off frame, and EV and the
 *    tone curve reach the pixels.
 * 3. Bloom (`BLOOM`, the float final path): intensity 0 is exactly the
 *    bloom-off frame, the bloom reaches the pixels, and a tiled float render
 *    matches the one-pass render as closely with bloom as without (the halo
 *    is built from the whole frame, so it adds no tile seam).
 */
import { expect, test, type Page } from '@playwright/test';

type Flags = Record<string, boolean>;

type TestBridge = {
  ready: Promise<void>;
  reset(): void;
  setEnhanced(enabled: boolean): void;
  // Optional: the bridge before the HDR pipeline had neither (the hashes
  // below were captured there).
  setFeatureOverrides?(overrides: Flags | null): void;
  featureFlags?(): Flags;
  setSetting(id: string, value: unknown): void;
  setFinalTileSize?(limit: number | null): void;
  runScript(
    text: string,
    options?: { job?: string },
  ): Promise<{
    errors: number;
    frame: { width: number; height: number; dataUrl: string } | null;
  }>;
};

/** The Enhanced features that existed before `hdrPipeline` (all on by default then). */
const PRE_HDR_FEATURES = [
  'shadowMaps',
  'toneMapping',
  'blinnPhong',
  'triplanar',
  'aerialPerspective',
  'waterReflection',
  'cloudDetail',
  'continuousLod',
  'smoothShading',
  'nonDestructiveStretch',
  'poissonTrees',
  'starCatalogue',
];

/** Captured on the commit before the HDR pipeline (240×180, default scene). */
const CLASSIC_HASH = '240x180:a2906b3a1fc86180d0f12fc1a0d994fa61b39837f24abd4be8ab777a03217cb7';
const ENHANCED_BASE_HASH =
  '240x180:3c871e0c3186dd6936ec9c21341fd2f9f1327a4449ea236fe9b1b29b5e401a1c';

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
  /** Flags to force: `'pre-hdr'` keeps only the pre-HDR set on. */
  flags: Flags | 'pre-hdr' | null;
  settings?: Record<string, unknown>;
  /** Cap the final render's tile edge (frame pixels). */
  tile?: number;
}

/** Render the default scene small and return the SHA-256 of its RGBA pixels. */
async function renderHash(page: Page, options: RenderOptions): Promise<string> {
  return page.evaluate(
    async ({ options, preHdr }) => {
      const bridge = (window as unknown as { __VISTASCAPE_TEST__: TestBridge }).__VISTASCAPE_TEST__;
      const holder = window as unknown as { __HDR_MEANS__?: Record<string, number> };
      const meanOut = (holder.__HDR_MEANS__ ??= {});
      bridge.reset();
      bridge.setEnhanced(options.enhanced);
      let overrides: Flags | null;
      if (options.flags === 'pre-hdr') {
        bridge.setFeatureOverrides?.(null);
        overrides = {};
        for (const id of Object.keys(bridge.featureFlags?.() ?? {})) {
          overrides[id] = preHdr.includes(id);
        }
      } else {
        overrides = options.flags;
      }
      bridge.setFeatureOverrides?.(overrides);
      bridge.setFinalTileSize?.(options.tile ?? null);
      bridge.setSetting('image_size', [240, 180]);
      for (const [id, value] of Object.entries(options.settings ?? {})) {
        bridge.setSetting(id, value);
      }
      const result = await bridge.runScript(
        ['Vista Script File', '', 'Render', 'Exit'].join('\n'),
        {
          job: '/tmp/vistascape-e2e-hdr',
        },
      );
      bridge.setFeatureOverrides?.(null);
      bridge.setFinalTileSize?.(null);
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
      let sum = 0;
      for (let i = 0; i < pixels.length; i += 4)
        sum += pixels[i]! + pixels[i + 1]! + pixels[i + 2]!;
      meanOut[`${image.width}x${image.height}:${hex}`] = sum / ((pixels.length / 4) * 3);
      const pixelStore = window as unknown as {
        __HDR_PIXELS__?: Record<string, Uint8ClampedArray>;
      };
      (pixelStore.__HDR_PIXELS__ ??= {})[`${image.width}x${image.height}:${hex}`] = pixels;
      return `${image.width}x${image.height}:${hex}`;
    },
    { options, preHdr: PRE_HDR_FEATURES },
  );
}

test('flags-off renders are byte-identical to the pre-HDR renderer', async ({ page }) => {
  test.setTimeout(180_000);
  await openApp(page);
  const classic = await renderHash(page, { enhanced: false, flags: null });
  const enhanced = await renderHash(page, { enhanced: true, flags: 'pre-hdr' });
  expect(classic).toBe(CLASSIC_HASH);
  expect(enhanced).toBe(ENHANCED_BASE_HASH);
  // The same flag-off frame with the HDR settings changed: they are inert.
  const settingsOnly = await renderHash(page, {
    enhanced: true,
    flags: 'pre-hdr',
    settings: {
      exposure_ev: 3,
      tone_curve: 2,
      bloom: [1, 0.5, 8],
      cloud_thickness: 4000,
      cloud_density: 5,
    },
  });
  expect(settingsOnly).toBe(ENHANCED_BASE_HASH);
  const classicSettings = await renderHash(page, {
    enhanced: false,
    flags: null,
    settings: { bloom: [1, 0.5, 8], cloud_thickness: 4000, cloud_density: 5 },
  });
  expect(classicSettings).toBe(CLASSIC_HASH);
});

test('the HDR frame renders, and EV and the tone curve reach the pixels', async ({ page }) => {
  test.setTimeout(180_000);
  await openApp(page);
  const flagOff = await renderHash(page, { enhanced: true, flags: { hdrPipeline: false } });
  const hdr = await renderHash(page, { enhanced: true, flags: { hdrPipeline: true } });
  const brighter = await renderHash(page, {
    enhanced: true,
    flags: { hdrPipeline: true },
    settings: { exposure_ev: 1 },
  });
  const aces = await renderHash(page, {
    enhanced: true,
    flags: { hdrPipeline: true },
    settings: { tone_curve: 2 },
  });
  // Deterministic: the same HDR frame twice is the same pixels (the dither
  // is a hash of the pixel position, not a random stream).
  const again = await renderHash(page, { enhanced: true, flags: { hdrPipeline: true } });
  expect(again).toBe(hdr);
  expect(new Set([flagOff, hdr, brighter, aces]).size).toBe(4);
  // A lit picture, not a black or a blown-out frame, and +1 EV is brighter.
  const means = await page.evaluate(
    () => (window as unknown as { __HDR_MEANS__: Record<string, number> }).__HDR_MEANS__,
  );
  expect(means[hdr]).toBeGreaterThan(20);
  expect(means[hdr]).toBeLessThan(235);
  expect(means[brighter]).toBeGreaterThan(means[hdr]!);
});

/** Mean absolute channel difference (RGB) of two rendered frames. */
async function meanDifference(page: Page, a: string, b: string): Promise<number> {
  return page.evaluate(
    ({ a, b }) => {
      const store = (window as unknown as { __HDR_PIXELS__: Record<string, Uint8ClampedArray> })
        .__HDR_PIXELS__;
      const x = store[a]!;
      const y = store[b]!;
      let sum = 0;
      for (let i = 0; i < x.length; i += 4) {
        sum +=
          Math.abs(x[i]! - y[i]!) +
          Math.abs(x[i + 1]! - y[i + 1]!) +
          Math.abs(x[i + 2]! - y[i + 2]!);
      }
      return sum / ((x.length / 4) * 3);
    },
    { a, b },
  );
}

test('bloom reaches the pixels, and tiles add no seam', async ({ page }) => {
  test.setTimeout(240_000);
  await openApp(page);
  const off = { hdrPipeline: true, bloom: false };
  const on = { hdrPipeline: true, bloom: true };
  const bloomOff = await renderHash(page, { enhanced: true, flags: off });
  const zero = await renderHash(page, {
    enhanced: true,
    flags: on,
    settings: { bloom: [0, 0, 1] },
  });
  // Intensity 0 compiles the resolve without BLOOM: the very same pixels.
  expect(zero).toBe(bloomOff);
  const strong = await renderHash(page, {
    enhanced: true,
    flags: on,
    settings: { bloom: [0.5, 0, 4] },
  });
  const again = await renderHash(page, {
    enhanced: true,
    flags: on,
    settings: { bloom: [0.5, 0, 4] },
  });
  expect(again).toBe(strong);
  expect(strong).not.toBe(bloomOff);
  const means = await page.evaluate(
    () => (window as unknown as { __HDR_MEANS__: Record<string, number> }).__HDR_MEANS__,
  );
  // Energy-preserving at threshold 0: the picture's brightness barely moves.
  expect(Math.abs(means[strong]! - means[bloomOff]!)).toBeLessThan(12);
  expect(await meanDifference(page, strong, bloomOff)).toBeGreaterThan(0.5);

  // Tiled vs one pass. Per-tile geometry (the detail mesh's tile frustum)
  // already differs a little; the bloom must not add to that difference.
  const strongTiled = await renderHash(page, {
    enhanced: true,
    flags: on,
    settings: { bloom: [0.5, 0, 4] },
    tile: 96,
  });
  const offTiled = await renderHash(page, { enhanced: true, flags: off, tile: 96 });
  const geometry = await meanDifference(page, offTiled, bloomOff);
  const withBloom = await meanDifference(page, strongTiled, strong);
  expect(withBloom).toBeLessThan(geometry + 0.5);
  expect(withBloom).toBeLessThan(2);
});
