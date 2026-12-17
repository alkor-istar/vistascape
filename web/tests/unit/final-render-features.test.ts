/**
 * The still/final render path resolves File ▸ Settings ▸ Enhanced.
 *
 * `renderFinal` is the single entry point the Render button, File ▸ Run Script
 * and the bridge use; it must hand the registered renderer the mode and the
 * feature flags the switch selects, so Enhanced reaches the renderer without
 * the renderer reading the store. The derived-input waits are stubbed out:
 * this test is about the request, not the scene.
 */
import { allEnhancedToggles } from '@/render/features';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/scene/terrainRuntime', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  whenTerrainSettled: async () => {},
}));
vi.mock('@/scene/colorMaps', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  whenColorMapsSettled: async () => {},
}));
vi.mock('@/scene/waterField', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  whenWaveFieldSettled: async () => {},
}));
vi.mock('@/scene/atmosphereAssets', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  whenAtmosphereAssetsSettled: async () => {},
}));
vi.mock('@/scene/textureAssets', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  whenTextureAssetsSettled: async () => {},
}));
vi.mock('@/scene/imageAssets', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  whenImageAssetsSettled: async () => {},
}));

import { DEFAULT_FEATURE_SETTINGS, setFeatureSettings } from '@/app/featureSettings';
import { renderFinal, setRenderHook, type RenderHookOptions } from '@/app/renderHook';
import { resolveFeatures } from '@/render/features';

afterEach(() => {
  setRenderHook(null);
  setFeatureSettings(DEFAULT_FEATURE_SETTINGS);
});

describe('renderFinal feature mode', () => {
  it('keeps Classic when the switch is off', async () => {
    const hook = vi.fn(async (_options: RenderHookOptions) => null);
    setRenderHook(hook);

    await renderFinal();

    expect(hook).toHaveBeenCalledTimes(1);
    const options = hook.mock.calls[0]![0];
    expect(options.mode).toBe('classic');
    expect(options.features).toEqual(resolveFeatures(false));
  });

  it('passes enhanced and its resolved flags when the switch is on', async () => {
    setFeatureSettings({ enhanced: true, toggles: allEnhancedToggles() });
    const hook = vi.fn(async (_options: RenderHookOptions) => null);
    setRenderHook(hook);

    await renderFinal();

    expect(hook).toHaveBeenCalledTimes(1);
    const options = hook.mock.calls[0]![0];
    expect(options.mode).toBe('enhanced');
    expect(options.features).toEqual(resolveFeatures(true));
  });
});
