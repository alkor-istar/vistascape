/**
 * The Enhanced physical sky on a real WebGL2 device (SwiftShader here): the
 * GPU sky-view/aerial tables and the low-tier per-fragment fallback both
 * compile, render a blue daylight sky that differs from the slot sky, and
 * agree with each other; the slot-sky frame is unchanged by the feature's
 * presence.
 */
import { expect, test, type Page } from '@playwright/test';

type Frame = { width: number; height: number; dataUrl: string };
type TestBridge = {
  ready: Promise<void>;
  reset(): void;
  setEnhanced(enabled: boolean): void;
  setSkyTier(tier: 'low' | 'mid' | 'high' | null): void;
  setSetting(id: string, value: unknown): void;
  runScript(
    text: string,
    options?: { job?: string },
  ): Promise<{ errors: number; warnings: number; frame: Frame | null }>;
};

const SCRIPT = ['Vista Script File', '', 'Render', 'Exit'].join('\n');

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

/** Render with the given settings and return the frame's RGBA pixels. */
async function render(
  page: Page,
  setup: { skyModel: number; tier: 'low' | 'high' | null },
): Promise<{ width: number; height: number; pixels: number[]; dataUrl: string }> {
  return page.evaluate(
    async ({ script, setup }) => {
      const bridge = (window as unknown as { __VISTASCAPE_TEST__: TestBridge }).__VISTASCAPE_TEST__;
      bridge.setSkyTier(setup.tier);
      bridge.setSetting('sky_model', setup.skyModel);
      bridge.setSetting('sun_declination', 35);
      // Look slightly up: the top of the frame is sky, the bottom terrain.
      bridge.setSetting('target_position', [3840, 13840, 4400]);
      const result = await bridge.runScript(script, { job: '/tmp/vistascape-e2e' });
      if (result.errors !== 0 || !result.frame) throw new Error('render failed');
      const image = new Image();
      image.src = result.frame.dataUrl;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext('2d')!;
      context.drawImage(image, 0, 0);
      const data = context.getImageData(0, 0, image.width, image.height).data;
      return {
        width: image.width,
        height: image.height,
        pixels: Array.from(data),
        dataUrl: result.frame.dataUrl,
      };
    },
    { script: SCRIPT, setup },
  );
}

/** Mean RGB of the top `fraction` of the frame (the sky in the default view). */
function topMean(frame: { width: number; height: number; pixels: number[] }, fraction = 0.15) {
  const rows = Math.max(1, Math.floor(frame.height * fraction));
  const sum = [0, 0, 0];
  for (let y = 0; y < rows; y += 1) {
    for (let x = 0; x < frame.width; x += 1) {
      const i = (y * frame.width + x) * 4;
      for (let c = 0; c < 3; c += 1) sum[c]! += frame.pixels[i + c]!;
    }
  }
  return sum.map((value) => value / (rows * frame.width));
}

function meanAbsoluteDifference(a: number[], b: number[]): number {
  let sum = 0;
  let count = 0;
  for (let i = 0; i < a.length; i += 4) {
    for (let c = 0; c < 3; c += 1) {
      sum += Math.abs(a[i + c]! - b[i + c]!);
      count += 1;
    }
  }
  return sum / count;
}

test('the physical sky renders on the GPU tables and on the low-tier fallback', async ({
  page,
}) => {
  test.setTimeout(180_000);
  await openApp(page);
  await page.evaluate(() => {
    const bridge = (window as unknown as { __VISTASCAPE_TEST__: TestBridge }).__VISTASCAPE_TEST__;
    bridge.reset();
    bridge.setEnhanced(true);
  });

  const slot = await render(page, { skyModel: 0, tier: null });
  const physical = await render(page, { skyModel: 1, tier: 'high' });
  const fallback = await render(page, { skyModel: 1, tier: 'low' });
  const slotAgain = await render(page, { skyModel: 0, tier: null });

  // sky_model 0 is exactly the slot-sky frame, before and after.
  expect(slotAgain.pixels).toEqual(slot.pixels);

  // A daylight physical sky is blue and differs from the slot sky.
  const sky = topMean(physical);
  expect(sky[2]).toBeGreaterThan(sky[0]! + 10);
  expect(sky[2]).toBeGreaterThan(40);
  expect(meanAbsoluteDifference(physical.pixels, slot.pixels)).toBeGreaterThan(1);

  // The low-tier fallback marches the same model: close, not identical.
  const low = topMean(fallback);
  expect(low[2]).toBeGreaterThan(low[0]! + 10);
  expect(meanAbsoluteDifference(fallback.pixels, physical.pixels)).toBeLessThan(12);

  await page.evaluate(() => {
    const bridge = (window as unknown as { __VISTASCAPE_TEST__: TestBridge }).__VISTASCAPE_TEST__;
    bridge.setSkyTier(null);
  });
});
