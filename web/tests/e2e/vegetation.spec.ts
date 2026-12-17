/**
 * Enhanced vegetation (plan section 6) on the real renderer:
 *
 * 1. The preview draws far 3D trees as octahedral impostors (`treeImpostors`)
 *    without a GL error, and the flag off falls back to the blade fans.
 * 2. Tree wind (`treeWind`) reaches a final render's pixels, a still at
 *    speed 0 equals the wind-off frame, and a still is reproducible.
 */
import { expect, test, type Page } from '@playwright/test';

type Flags = Record<string, boolean>;

type TestBridge = {
  ready: Promise<void>;
  reset(): void;
  setEnhanced(enabled: boolean): void;
  setFeatureOverrides(overrides: Flags | null): void;
  setSetting(id: string, value: unknown): void;
  settled(): Promise<void>;
  terrain(): { grid: { width: number; height: number; data: Int16Array } | null };
  runScript(
    text: string,
    options?: { job?: string },
  ): Promise<{
    errors: number;
    frame: { width: number; height: number; dataUrl: string } | null;
  }>;
};

/** A forest on the default landscape, seen from high up so most trees are far. */
const FOREST: Record<string, unknown> = {
  trees: 1,
  tree_3d: 1,
  tree_detail: 0,
  tree_density: [256, 256, 256, 256],
  tree_line: 4000,
  camera_position: [3840, -2000, 3000],
  target_position: [3840, 3840, 600],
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

/**
 * Reset, generate the seeded landscape and apply the forest. `close` puts the
 * camera 120 m above the ground looking at trees a few hundred metres away
 * (meshes, big enough for the wind to move pixels); otherwise the camera is
 * high above the island and nearly every tree is far.
 */
async function setUp(
  page: Page,
  flags: Flags | null,
  settings: Record<string, unknown> = {},
  close = false,
) {
  await page.evaluate(
    async ({ flags, settings, close }) => {
      const bridge = (window as unknown as { __VISTASCAPE_TEST__: TestBridge }).__VISTASCAPE_TEST__;
      bridge.reset();
      bridge.setEnhanced(true);
      bridge.setFeatureOverrides(flags);
      const generated = await bridge.runScript(
        ['Vista Script File', '', 'GenerateFractal 123456', ''].join('\n'),
      );
      if (generated.errors !== 0) throw new Error('generate failed');
      bridge.setSetting('image_size', [240, 180]);
      for (const [id, value] of Object.entries(settings)) bridge.setSetting(id, value);
      if (close) {
        const grid = bridge.terrain().grid!;
        const height = (col: number, row: number) =>
          Math.max(grid.data[row * (grid.width + 2) + col]!, 0);
        bridge.setSetting('camera_position', [128 * 30, 150 * 30, height(128, 150) + 120]);
        bridge.setSetting('target_position', [128 * 30, 162 * 30, height(128, 162)]);
      }
      await bridge.settled();
    },
    { flags, settings: { ...FOREST, ...settings }, close },
  );
}

/** Wait for the preview to have drawn the tree layer, and return its tree record. */
async function previewTrees(page: Page): Promise<{ instances: number; impostors: number }> {
  const handle = await page.waitForFunction(
    () => {
      const debug = (
        window as unknown as {
          __TREE_DEBUG__?: {
            layer: number;
            instances: number;
            impostors?: number;
            preview: boolean;
          };
        }
      ).__TREE_DEBUG__;
      return debug && debug.layer > 0 && debug.instances > 0 && debug.preview
        ? { instances: debug.instances, impostors: debug.impostors ?? 0 }
        : null;
    },
    null,
    { timeout: 60_000 },
  );
  return (await handle.jsonValue())!;
}

async function renderHash(page: Page): Promise<string> {
  return page.evaluate(async () => {
    const bridge = (window as unknown as { __VISTASCAPE_TEST__: TestBridge }).__VISTASCAPE_TEST__;
    const result = await bridge.runScript(['Vista Script File', '', 'Render', 'Exit'].join('\n'), {
      job: '/tmp/vistascape-e2e-vegetation',
    });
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
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  });
}

test.describe('Enhanced vegetation', () => {
  test('the preview draws far trees as impostors without GL errors', async ({ page }) => {
    const errors: string[] = [];
    page.on('console', (message) => {
      const text = message.text();
      if (/GL_INVALID|WebGL: |drawing a frame failed|shader/i.test(text)) errors.push(text);
    });
    await openApp(page);
    await setUp(page, null);
    const on = await previewTrees(page);
    expect(on.impostors).toBeGreaterThan(0);
    await setUp(page, { treeImpostors: false });
    await page.evaluate(() => {
      delete (window as unknown as { __TREE_DEBUG__?: unknown }).__TREE_DEBUG__;
    });
    const off = await previewTrees(page);
    expect(off.impostors).toBe(0);
    expect(errors).toEqual([]);
  });

  test('wind reaches the still, speed 0 matches wind off, stills repeat', async ({ page }) => {
    test.setTimeout(240_000);
    await openApp(page);
    await setUp(page, { treeWind: false }, {}, true);
    const still = await renderHash(page);
    await setUp(page, null, { wind: [0, 45, 0.3] }, true);
    expect(await renderHash(page)).toBe(still);
    await setUp(page, null, { wind: [20, 45, 0.3] }, true);
    const windy = await renderHash(page);
    expect(windy).not.toBe(still);
    await setUp(page, null, { wind: [20, 45, 0.3] }, true);
    expect(await renderHash(page)).toBe(windy);
  });
});
