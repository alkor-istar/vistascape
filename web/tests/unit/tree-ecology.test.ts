// @vitest-environment node
/**
 * Enhanced ecological tree placement (`ecologicalTrees`, plan section 6): the
 * parameter plumbing, the wetness cut from the analysis layers, and the
 * kernel's pass through the real wasm build.
 */
import { describe, expect, it } from 'vitest';

import { resolveFeatures } from '@/render/features';
import type { TerrainAuxMaps } from '@/render/terrainAux';
import { createDefaultDocument } from '@/scene/document';
import type { TerrainGrid } from '@/scene/terrain';
import { ecologyDemandsAnalysis } from '@/scene/terrainAnalysis';
import { ecologyWetness } from '@/scene/treeEcology';
import { treeLayerKey, treeParams, treeTemplateKey } from '@/scene/treeLayer';

import { loadKernel } from './helpers/kernel';

function grid(width: number, height: number, height0 = 0): TerrainGrid {
  const data = new Int16Array((width + 2) * (height + 2));
  // A ridge along the middle column.
  for (let row = 0; row < height + 2; row += 1) {
    for (let col = 0; col < width + 2; col += 1) {
      data[row * (width + 2) + col] = height0 + 200 - 6 * Math.abs(col - (width >> 1));
    }
  }
  return { width, height, data } as TerrainGrid;
}

function document() {
  const doc = createDefaultDocument();
  doc.settings.trees = 1;
  doc.settings.tree_density = [100, 100, 100, 100];
  return doc;
}

describe('ecological placement parameters', () => {
  it('folds the flag into the Poisson pass and keeps flag-off keys unchanged', () => {
    const doc = document();
    const g = grid(8, 8);
    const on = treeParams(doc, g, undefined, resolveFeatures(true));
    expect(on.poisson).toBe(true);
    expect(on.ecology).toBe(true);
    expect(on.tree_ecology).toEqual([0.6, 40, 0.2]);
    // Without the Poisson pass the ecological flag is inert.
    const noPoisson = treeParams(doc, g, undefined, resolveFeatures(true, { poissonTrees: false }));
    expect(noPoisson.ecology).toBe(false);
    const classic = treeParams(doc, g, undefined, resolveFeatures(false));
    expect(classic.poisson).toBe(false);
    expect(classic.ecology).toBe(false);
    // The setting is only part of the layer key while the pass runs.
    const off = treeParams(doc, g, undefined, resolveFeatures(true, { ecologicalTrees: false }));
    const changed = { ...off, tree_ecology: [1, 10, -1] as [number, number, number] };
    expect(treeLayerKey(changed, 0)).toBe(treeLayerKey(off, 0));
    const changedOn = { ...on, tree_ecology: [1, 10, -1] as [number, number, number] };
    expect(treeLayerKey(changedOn, 0)).not.toBe(treeLayerKey(on, 0));
  });

  it('passes the Enhanced bending flag and keys the templates on it', () => {
    const doc = document();
    const g = grid(4, 4);
    const on = treeParams(doc, g, undefined, resolveFeatures(true));
    const off = treeParams(doc, g, undefined, resolveFeatures(true, { treeBending: false }));
    expect(on.enhanced_bend).toBe(true);
    expect(off.enhanced_bend).toBe(false);
    expect(treeParams(doc, g, undefined, resolveFeatures(false)).enhanced_bend).toBe(false);
    expect(treeTemplateKey(on)).not.toBe(treeTemplateKey(off));
    expect(treeLayerKey(on, 0)).toBe(treeLayerKey(off, 0));
  });

  it('sanitises a non-finite setting', () => {
    const doc = document();
    doc.settings.tree_ecology = [Number.NaN, 30, Number.POSITIVE_INFINITY];
    const params = treeParams(doc, grid(4, 4), undefined, resolveFeatures(true));
    expect(params.tree_ecology).toEqual([0.6, 30, 0.2]);
  });

  it('demands the terrain analysis only while its pass runs', () => {
    expect(ecologyDemandsAnalysis(resolveFeatures(true), { trees: 1 })).toBe(true);
    expect(ecologyDemandsAnalysis(resolveFeatures(true), { trees: 0 })).toBe(false);
    expect(ecologyDemandsAnalysis(resolveFeatures(false), { trees: 1 })).toBe(false);
  });
});

describe('ecologyWetness', () => {
  it('cuts channel 0.G for its own grid only, and caches it', () => {
    const g = grid(3, 2);
    const samples = 5 * 4;
    const data = new Uint8Array(samples * 4 * 2);
    for (let i = 0; i < samples; i += 1) data[i * 4 + 1] = i + 10;
    const maps: TerrainAuxMaps = {
      key: 'k',
      grid: g,
      width: 3,
      height: 2,
      layers: 2,
      data,
      deposition: 'proxy',
    };
    const wet = ecologyWetness(maps, g)!;
    expect(wet.key).toBe('k');
    expect(Array.from(wet.data)).toEqual(Array.from({ length: samples }, (_, i) => i + 10));
    expect(ecologyWetness(maps, g)).toBe(wet);
    expect(ecologyWetness(maps, grid(3, 2))).toBeNull();
    expect(ecologyWetness(null, g)).toBeNull();
  });
});

describe('ecological placement (wasm kernel)', () => {
  it('thins a dry ridge, is deterministic, and leaves flag-off placement unchanged', async () => {
    const kernel = await loadKernel();
    const width = 48;
    const height = 40;
    const g = grid(width, height);
    const samples = (width + 2) * (height + 2);
    const slots = new Uint8Array(samples).fill(0x38);
    const doc = document();
    const json = (features: ReturnType<typeof resolveFeatures>) =>
      JSON.stringify({ ...treeParams(doc, g, undefined, features), tree_ecology: [0.8, 90, 0] });
    const count = (codes: Uint8Array) => codes.filter((c) => c >= 0x22 && c <= 0x25).length;
    const place = (params: string, wetness?: Uint8Array) =>
      kernel.treePlacement(g.data, width, height, slots, params, '', undefined, undefined, wetness);

    const ecological = json(resolveFeatures(true));
    const wet = place(ecological, new Uint8Array(samples).fill(140));
    const dry = place(ecological, new Uint8Array(samples).fill(0));
    expect(count(wet)).toBeGreaterThan(0);
    expect(count(dry)).toBeLessThan(count(wet) * 0.5);
    expect(place(ecological, new Uint8Array(samples).fill(0))).toEqual(dry);

    // Flag off: the wetness is ignored and the Poisson pass is unchanged.
    const poisson = json(resolveFeatures(true, { ecologicalTrees: false }));
    expect(place(poisson, new Uint8Array(samples).fill(0))).toEqual(place(poisson));
    // Classic: unchanged too.
    const classic = json(resolveFeatures(false));
    expect(place(classic, new Uint8Array(samples).fill(0))).toEqual(place(classic));
    // A stale-length layer is refused, not silently misread.
    expect(() => place(ecological, new Uint8Array(3))).toThrow();
  });
});
