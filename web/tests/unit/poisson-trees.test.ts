/**
 * Enhanced Poisson-disk tree placement: the TypeScript side of the
 * `POISSON_TREES` wiring.
 *
 * The kernel replacement is only active when the flag reaches `TreeParams`.
 * The flag still defaults off (that flip belongs to the feature's landing
 * commit), so the tests force it with `resolveFeatures(true, { poissonTrees:
 * true })` exactly as the feature preview does.
 */
import { afterEach, describe, expect, it } from 'vitest';

import { DEFAULT_FEATURE_SETTINGS, setFeatureSettings } from '@/app/featureSettings';
import { derivedTreeParams } from '@/scene/colorMaps';
import { createDefaultDocument } from '@/scene/document';
import type { TerrainGrid } from '@/scene/terrain';
import { treeLayerKey, treeParams } from '@/scene/treeLayer';
import { DEFAULT_ENHANCED_FEATURES, resolveFeatures } from '@/render/features';

const GRID: TerrainGrid = { width: 8, height: 8, data: new Int16Array(10 * 10) };

afterEach(() => {
  setFeatureSettings(DEFAULT_FEATURE_SETTINGS);
});

describe('Poisson tree parameter wiring', () => {
  it('stays off while the feature flag is pending', () => {
    const document = createDefaultDocument();
    // Enhanced off (the default setting).
    expect(treeParams(document, GRID).poisson).toBe(false);
    // Enhanced on, but this feature's default is still false: the branch does
    // not flip the table.
    setFeatureSettings({ enhanced: true });
    expect(DEFAULT_ENHANCED_FEATURES.poissonTrees).toBe(false);
    expect(treeParams(document, GRID).poisson).toBe(false);
  });

  it('passes a forced flag through to the kernel params', () => {
    const document = createDefaultDocument();
    const features = resolveFeatures(true, { poissonTrees: true });
    expect(features.poissonTrees).toBe(true);
    const params = treeParams(document, GRID, undefined, features);
    expect(params.poisson).toBe(true);
    // The flag is part of the JSON the worker hands to the kernel.
    expect(JSON.parse(JSON.stringify(params)).poisson).toBe(true);
  });

  it('never enables the flag while Enhanced is off', () => {
    const document = createDefaultDocument();
    const features = resolveFeatures(false, { poissonTrees: true });
    expect(features.poissonTrees).toBe(false);
    expect(treeParams(document, GRID, undefined, features).poisson).toBe(false);
  });

  it('threads the override through derivedTreeParams as well', () => {
    const document = createDefaultDocument();
    const features = resolveFeatures(true, { poissonTrees: true });
    expect(derivedTreeParams(document, GRID).poisson).toBe(false);
    expect(derivedTreeParams(document, GRID, features).poisson).toBe(true);
  });

  it('invalidates the tree layer when the placement algorithm changes', () => {
    const document = createDefaultDocument();
    const classic = treeParams(document, GRID);
    const poisson = treeParams(
      document,
      GRID,
      undefined,
      resolveFeatures(true, { poissonTrees: true }),
    );
    expect(treeLayerKey(poisson, 0)).not.toBe(treeLayerKey(classic, 0));
    // The templates and stamp do not read the placement switch.
    expect(treeLayerKey(treeParams(document, GRID), 0)).toBe(
      treeLayerKey(treeParams(document, GRID, undefined, resolveFeatures(true)), 0),
    );
  });
});
