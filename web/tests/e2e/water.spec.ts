/**
 * Enhanced water (`waterShading`, `fftWaves`) on a real WebGL2 device
 * (SwiftShader): the programs compile and link with the water surface
 * texture on the wave unit, each flag changes the water pixels, the frame is
 * deterministic (the FFT tile is seeded), the water settings reach the
 * pixels, and with both flags off the frame is the flag-off frame exactly.
 */
import { expect, test, type Page } from '@playwright/test';

type Flags = Record<string, boolean>;

type TestBridge = {
  ready: Promise<void>;
  reset(): void;
  setEnhanced(enabled: boolean): void;
  setFeatureOverrides(overrides: Flags | null): void;
  setSetting(id: string, value: unknown): void;
  runScript(
    text: string,
    options?: { job?: string },
  ): Promise<{ errors: number; frame: { width: number; height: number; dataUrl: string } | null }>;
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

/** A sea over the default landscape, rendered small; returns size:sha256. */
/** Islands in a sea, seen low over the water toward a shore. */
const SCRIPT = [
  'Vista Script File',
  '',
  'GenerateFractal 123456',
  'SeaLevel 100',
  'CameraXYZ 3840 2200 160',
  'TargetXYZ 3840 3840 0',
  'Render',
  'Exit',
].join('\n');

async function renderHash(
  page: Page,
  options: { enhanced: boolean; flags: Flags | null; settings?: Record<string, unknown> },
): Promise<string> {
  return page.evaluate(
    async ({ options, SCRIPT }) => {
      const bridge = (window as unknown as { __VISTASCAPE_TEST__: TestBridge }).__VISTASCAPE_TEST__;
      bridge.reset();
      bridge.setEnhanced(options.enhanced);
      bridge.setFeatureOverrides(options.flags);
      bridge.setSetting('image_size', [240, 180]);
      for (const [id, value] of Object.entries(options.settings ?? {})) {
        bridge.setSetting(id, value);
      }
      const result = await bridge.runScript(SCRIPT, { job: '/tmp/vistascape-e2e-water' });
      bridge.setFeatureOverrides(null);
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
      return `${image.width}x${image.height}:${hex}`;
    },
    { options, SCRIPT },
  );
}

test('water shading and FFT waves compile, change the water and stay deterministic', async ({
  page,
}) => {
  test.setTimeout(600_000);
  const errors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await openApp(page);
  const off = await renderHash(page, {
    enhanced: true,
    flags: { waterShading: false, fftWaves: false },
  });
  const shading = await renderHash(page, {
    enhanced: true,
    flags: { waterShading: true, fftWaves: false },
  });
  const fft = await renderHash(page, {
    enhanced: true,
    flags: { waterShading: false, fftWaves: true },
  });
  const both = await renderHash(page, { enhanced: true, flags: null });
  const again = await renderHash(page, { enhanced: true, flags: null });
  const settings = await renderHash(page, {
    enhanced: true,
    flags: null,
    settings: { water_clarity: 1, water_foam: 0, wave_spectrum: [3, 1.5, 15, 200] },
  });
  expect(again).toBe(both);
  expect(new Set([off, shading, fft, both, settings]).size).toBe(5);
  // The flags off draw exactly what the classic wave texture gives.
  const offAgain = await renderHash(page, {
    enhanced: true,
    flags: { waterShading: false, fftWaves: false },
    settings: { water_clarity: 1, water_foam: 1, wave_spectrum: [5, 2, 30, 500] },
  });
  expect(offAgain).toBe(off);
  // Classic ignores everything above.
  const classic = await renderHash(page, { enhanced: false, flags: null });
  const classicSettings = await renderHash(page, {
    enhanced: false,
    flags: null,
    settings: { water_clarity: 1, water_foam: 1, wave_spectrum: [5, 2, 30, 500] },
  });
  expect(classicSettings).toBe(classic);
  expect(errors.filter((text) => /shader|program|GL_|WebGL/i.test(text))).toEqual([]);
});
