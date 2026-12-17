/**
 * Volumetric clouds (`VOLUMETRIC_CLOUDS`) on the real renderer.
 *
 * 1. Flags off is byte-identical: Classic and the flag-off Enhanced frame
 *    ignore `cloud_thickness` / `cloud_density` even with the clouds on.
 * 2. `cloud_thickness` 0 keeps the flat layer: the very frame the flag-off
 *    Enhanced renderer draws.
 * 3. The volumetric frame renders (no NaN, a lit picture), is deterministic,
 *    responds to the density, and a tiled final render matches the one-pass
 *    render as closely as the flat-layer frame does.
 */
import { writeFileSync } from 'node:fs';

import { expect, test, type Page } from '@playwright/test';

type Flags = Record<string, boolean>;

type TestBridge = {
  ready: Promise<void>;
  reset(): void;
  setEnhanced(enabled: boolean): void;
  setFeatureOverrides(overrides: Flags | null): void;
  setSetting(id: string, value: unknown): void;
  setFinalTileSize(limit: number | null): void;
  setCloudTier(tier: 'low' | 'mid' | 'high' | null): void;
  runScript(
    text: string,
    options?: { job?: string },
  ): Promise<{
    errors: number;
    frame: { width: number; height: number; dataUrl: string } | null;
  }>;
};

interface RenderOptions {
  enhanced: boolean;
  flags: Flags | null;
  settings?: Record<string, unknown>;
  tile?: number;
  /** March with a preview tier's plan (reduced buffer + upsample). */
  tier?: 'low' | 'mid' | 'high';
}

interface Rendered {
  key: string;
  mean: number;
  dataUrl: string;
}

/** A cloudy sky: the layer above the camera, which looks toward the horizon. */
const CLOUDY = { clouds: 1, cloud_coverage: 55, cloud_sharpness: 40, cloud_altitude: 2000 };

/** A fractal landscape seen from low over it, with sky above the horizon. */
const SCRIPT = [
  'Vista Script File',
  '',
  'GenerateFractal 123456',
  'CameraXYZ 3840 500 700',
  'TargetXYZ 3840 6000 650',
  'Render',
  'Exit',
].join('\n');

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

async function render(page: Page, options: RenderOptions): Promise<Rendered> {
  return page.evaluate(
    async ({ options, SCRIPT }) => {
      const bridge = (window as unknown as { __VISTASCAPE_TEST__: TestBridge }).__VISTASCAPE_TEST__;
      bridge.reset();
      bridge.setEnhanced(options.enhanced);
      bridge.setFeatureOverrides(options.flags);
      bridge.setFinalTileSize(options.tile ?? null);
      bridge.setCloudTier(options.tier ?? null);
      bridge.setSetting('image_size', [240, 180]);
      for (const [id, value] of Object.entries(options.settings ?? {}))
        bridge.setSetting(id, value);
      const result = await bridge.runScript(SCRIPT, { job: '/tmp/vistascape-e2e-clouds' });
      bridge.setFeatureOverrides(null);
      bridge.setFinalTileSize(null);
      bridge.setCloudTier(null);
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
      const store = window as unknown as { __CLOUD_PIXELS__?: Record<string, Uint8ClampedArray> };
      (store.__CLOUD_PIXELS__ ??= {})[hex] = pixels;
      return { key: hex, mean: sum / ((pixels.length / 4) * 3), dataUrl: result.frame.dataUrl };
    },
    { options, SCRIPT },
  );
}

async function meanDifference(page: Page, a: string, b: string): Promise<number> {
  return page.evaluate(
    ({ a, b }) => {
      const store = (window as unknown as { __CLOUD_PIXELS__: Record<string, Uint8ClampedArray> })
        .__CLOUD_PIXELS__;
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

/** Keep a frame for a human look (only when asked: `VISTASCAPE_CLOUD_DUMP=dir`). */
function dump(name: string, frame: Rendered): void {
  const dir = process.env.VISTASCAPE_CLOUD_DUMP;
  if (!dir) return;
  writeFileSync(`${dir}/${name}.png`, Buffer.from(frame.dataUrl.split(',')[1]!, 'base64'));
}

test('cloud settings are inert with the flag off, and thickness 0 is the flat layer', async ({
  page,
}) => {
  test.setTimeout(180_000);
  await openApp(page);
  const classic = await render(page, { enhanced: false, flags: null, settings: CLOUDY });
  const classicThick = await render(page, {
    enhanced: false,
    flags: null,
    settings: { ...CLOUDY, cloud_thickness: 4000, cloud_density: 5 },
  });
  expect(classicThick.key).toBe(classic.key);
  const flat = await render(page, {
    enhanced: true,
    flags: { volumetricClouds: false },
    settings: CLOUDY,
  });
  const flatThick = await render(page, {
    enhanced: true,
    flags: { volumetricClouds: false },
    settings: { ...CLOUDY, cloud_thickness: 4000, cloud_density: 5 },
  });
  expect(flatThick.key).toBe(flat.key);
  const zero = await render(page, {
    enhanced: true,
    flags: { volumetricClouds: true },
    settings: { ...CLOUDY, cloud_thickness: 0 },
  });
  expect(zero.key).toBe(flat.key);
});

test('volumetric clouds render, are deterministic and tile without seams', async ({ page }) => {
  test.setTimeout(240_000);
  await openApp(page);
  const flat = await render(page, {
    enhanced: true,
    flags: { volumetricClouds: false },
    settings: CLOUDY,
  });
  const volume = await render(page, {
    enhanced: true,
    flags: { volumetricClouds: true },
    settings: CLOUDY,
  });
  const again = await render(page, {
    enhanced: true,
    flags: { volumetricClouds: true },
    settings: CLOUDY,
  });
  const dense = await render(page, {
    enhanced: true,
    flags: { volumetricClouds: true },
    settings: { ...CLOUDY, cloud_density: 4 },
  });
  const smooth = await render(page, {
    enhanced: true,
    flags: { volumetricClouds: true },
    settings: { ...CLOUDY, cloud_detail: [0, 11] },
  });
  expect(smooth.key).not.toBe(volume.key);
  dump('flat', flat);
  dump('volume', volume);
  dump('dense', dense);
  expect(again.key).toBe(volume.key);
  expect(volume.key).not.toBe(flat.key);
  expect(dense.key).not.toBe(volume.key);
  // A lit picture: no NaN black-out, no blow-out.
  expect(volume.mean).toBeGreaterThan(20);
  expect(volume.mean).toBeLessThan(235);

  const volumeTiled = await render(page, {
    enhanced: true,
    flags: { volumetricClouds: true },
    settings: CLOUDY,
    tile: 96,
  });
  const flatTiled = await render(page, {
    enhanced: true,
    flags: { volumetricClouds: false },
    settings: CLOUDY,
    tile: 96,
  });
  const geometry = await meanDifference(page, flatTiled.key, flat.key);
  const clouds = await meanDifference(page, volumeTiled.key, volume.key);
  expect(clouds).toBeLessThan(geometry + 1);
  expect(clouds).toBeLessThan(3);
});

test('the low tier reduced buffer and depth-aware upsample match the full march', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await openApp(page);
  const full = await render(page, {
    enhanced: true,
    flags: { volumetricClouds: true },
    settings: CLOUDY,
  });
  const flat = await render(page, {
    enhanced: true,
    flags: { volumetricClouds: false },
    settings: CLOUDY,
  });
  const low = await render(page, {
    enhanced: true,
    flags: { volumetricClouds: true },
    settings: CLOUDY,
    tier: 'low',
  });
  const mid = await render(page, {
    enhanced: true,
    flags: { volumetricClouds: true },
    settings: CLOUDY,
    tier: 'mid',
  });
  dump('low', low);
  expect(errors.filter((text) => /cloud/i.test(text))).toEqual([]);
  expect(low.key).not.toBe(full.key);
  // The cheap plans draw the same clouds: far closer to the full march than
  // the full march is to the flat layer.
  const reference = await meanDifference(page, full.key, flat.key);
  expect(await meanDifference(page, low.key, full.key)).toBeLessThan(reference * 0.5);
  expect(await meanDifference(page, mid.key, full.key)).toBeLessThan(reference * 0.5);
});
