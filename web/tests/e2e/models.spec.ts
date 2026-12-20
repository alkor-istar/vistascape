/**
 * Bundled glTF models: a placed `model:<id>` object is fetched lazily and
 * drawn textured and lit in the final render.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- page code drives dev-server modules untyped */
import { expect, test } from '@playwright/test';

type Bridge = {
  ready: Promise<void>;
  reset(): void;
  settled(): Promise<void>;
  setSetting(id: string, value: unknown): void;
  runScript(
    text: string,
    options?: { job?: string },
  ): Promise<{ errors: number; frame: { width: number; height: number; dataUrl: string } | null }>;
};

test('a placed model renders textured and lazy-loads', async ({ page }) => {
  const requests: string[] = [];
  page.on('request', (request) => {
    if (request.url().includes('/objects/')) requests.push(request.url());
  });
  await page.goto('/?test=1');
  await page.waitForFunction(
    () => Boolean((window as unknown as { __VISTASCAPE_TEST__?: Bridge }).__VISTASCAPE_TEST__),
    null,
    { timeout: 30_000 },
  );
  await page.evaluate(
    () => (window as unknown as { __VISTASCAPE_TEST__: Bridge }).__VISTASCAPE_TEST__.ready,
  );
  // Nothing placed yet: no model has been requested.
  expect(requests).toEqual([]);

  const result = await page.evaluate(async () => {
    const bridge = (window as unknown as { __VISTASCAPE_TEST__: Bridge }).__VISTASCAPE_TEST__;
    // The dev server's own module instances (the app and the page share state).
    const load = (path: string): Promise<any> => import(/* @vite-ignore */ path);
    const { useSceneStore } = await load('/src/scene/store.ts');
    const { effectiveGridSpacing } = await load('/src/scene/terrain.ts');
    const { applyCameraPosition } = await load('/src/scene/derived.ts');
    const { cellMaxAt } = await load('/src/scene/terrainSampling.ts');
    const { getTerrainRuntime, generateTerrain } = await load('/src/scene/terrainRuntime.ts');
    bridge.reset();
    bridge.setSetting('image_size', [320, 240]);
    await bridge.settled();
    const document = useSceneStore.getState().document;
    const [dx, dy] = effectiveGridSpacing(document);
    const cell: [number, number] = [
      Math.floor(document.settings.target_position[0] / dx),
      Math.floor(document.settings.target_position[1] / dy),
    ];
    const render = async () => {
      const run = await bridge.runScript(['Vista Script File', '', 'Render', 'Exit'].join('\n'), {
        job: '/tmp/vistascape-e2e-models',
      });
      if (run.errors !== 0 || !run.frame) throw new Error('render failed');
      const image = new Image();
      image.src = run.frame.dataUrl;
      await image.decode();
      const canvas = document_.createElement('canvas');
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext('2d')!;
      context.drawImage(image, 0, 0);
      return context.getImageData(0, 0, image.width, image.height).data;
    };
    const document_ = globalThis.document;
    generateTerrain();
    await render();
    for (let i = 0; i < 200 && !getTerrainRuntime().grid; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const grid = (
      bridge as unknown as { terrain(): { grid: Parameters<typeof cellMaxAt>[0] } }
    ).terrain().grid;
    const gx = (cell[0] + 0.5) * dx;
    const gy = (cell[1] + 0.5) * dy;
    const ground = [gx, gy, cellMaxAt(grid, gx, gy, dx, dy, 1)];
    const camera = [ground[0]!, ground[1]! - 60, 0];
    useSceneStore.getState().update((draft: Record<string, any>) => {
      draft.settings.target_position = [ground[0]!, ground[1]!, ground[2]! + 5];
      Object.assign(
        draft.settings,
        applyCameraPosition(draft.settings, [camera[0], camera[1], ground[2]! + 25]),
      );
    });
    const before = await render();
    useSceneStore.getState().update((draft: Record<string, any>) => {
      draft.objects.push({ type: 'model:trex', cell, rotation: 0 });
    });
    const after = await render();
    let changed = 0;
    for (let i = 0; i < before.length; i += 4) {
      const d =
        Math.abs(before[i]! - after[i]!) +
        Math.abs(before[i + 1]! - after[i + 1]!) +
        Math.abs(before[i + 2]! - after[i + 2]!);
      if (d > 24) changed += 1;
    }
    return { changed };
  });
  expect(result.changed).toBeGreaterThan(50);
  expect(requests.some((url) => url.endsWith('/objects/trex.glb'))).toBe(true);
});
