/**
 * `renderFinal` waits for every derived input *and* every decoded asset before
 * it calls the renderer: a load-then-render (the Render button, a script's
 * `Render`) otherwise drew an untextured frame with no clouds or background.
 */
import { describe, expect, it, vi } from 'vitest';

const { order, gates, gate } = vi.hoisted(() => {
  const order: string[] = [];
  /** One pending promise per settle function, resolved by the test. */
  const gates = new Map<string, () => void>();
  const gate = (name: string) => () =>
    new Promise<void>((resolve) => {
      gates.set(name, () => {
        order.push(name);
        resolve();
      });
    });
  return { order, gates, gate };
});

vi.mock('@/scene/terrainRuntime', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  whenTerrainSettled: gate('terrain'),
}));
vi.mock('@/scene/colorMaps', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  whenColorMapsSettled: gate('maps'),
}));
vi.mock('@/scene/waterField', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  whenWaveFieldSettled: gate('wave'),
}));
vi.mock('@/scene/atmosphereAssets', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  whenAtmosphereAssetsSettled: gate('atmosphere'),
}));
vi.mock('@/scene/textureAssets', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  whenTextureAssetsSettled: gate('textures'),
}));
vi.mock('@/scene/imageAssets', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  whenImageAssetsSettled: gate('images'),
}));

import { renderFinal, setRenderHook } from '@/app/renderHook';

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('renderFinal', () => {
  it('waits for the atmosphere, texture and image assets before rendering', async () => {
    const hook = vi.fn(async () => null);
    setRenderHook(hook);
    const pending = renderFinal();
    for (const name of ['terrain', 'maps', 'wave', 'atmosphere', 'textures', 'images']) {
      await flush();
      expect(hook).not.toHaveBeenCalled();
      const release = gates.get(name);
      expect(release, `waits on ${name}`).toBeDefined();
      gates.delete(name);
      release!();
    }
    await pending;
    expect(order).toEqual(['terrain', 'maps', 'wave', 'atmosphere', 'textures', 'images']);
    expect(hook).toHaveBeenCalledTimes(1);
    setRenderHook(null);
  });
});
