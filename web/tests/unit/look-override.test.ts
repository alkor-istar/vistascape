/**
 * The transient look override (usability plan U7): owners, listeners, the
 * merged colour-map override, and the kernel maps following a previewed look
 * without the document, history or revisions moving.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  getLookOverride,
  getLookOverrideOwner,
  setLookOverride,
  subscribeLookOverride,
  withLookInstalled,
  withLookOverride,
} from '@/render/lookOverride';
import {
  getColorMapsOverride,
  resetColorMaps,
  setColorMapsKernel,
  setColorMapsOverride,
  whenColorMapsSettled,
  type ColorMapsKernel,
} from '@/scene/colorMaps';
import { createDefaultDocument } from '@/scene/document';
import { BUILTIN_LOOKS, type LookPreset } from '@/scene/lookPresets';
import { useSceneStore } from '@/scene/store';
import type { TerrainGrid, TerrainKernel } from '@/scene/terrain';
import {
  generateTerrain,
  resetTerrainRuntime,
  setTerrainKernel,
  whenTerrainSettled,
} from '@/scene/terrainRuntime';

const winter = BUILTIN_LOOKS.find((look) => look.id === 'winter')!;
const night = BUILTIN_LOOKS.find((look) => look.id === 'night')!;

afterEach(() => {
  setColorMapsKernel(null);
  setTerrainKernel(null);
  useSceneStore.getState().replaceDocument(createDefaultDocument());
  resetTerrainRuntime();
  resetColorMaps();
});

describe('look override store', () => {
  it('installs, notifies and clears for its owner only', () => {
    const owner = {};
    const other = {};
    const listener = vi.fn();
    const unsubscribe = subscribeLookOverride(listener);
    setLookOverride(winter, owner);
    expect(getLookOverride()).toBe(winter);
    expect(getLookOverrideOwner()).toBe(owner);
    expect(listener).toHaveBeenCalledTimes(1);

    // A stranger cannot lift it.
    setLookOverride(null, other);
    expect(getLookOverride()).toBe(winter);

    setLookOverride(null, owner);
    expect(getLookOverride()).toBeNull();
    expect(getColorMapsOverride()).toBeNull();
    unsubscribe();
  });

  it('a newer owner replaces the look and the older owner map override goes with it', () => {
    const first = {};
    const second = {};
    setLookOverride(winter, first);
    expect(getColorMapsOverride()?.settings?.tree_line).toBe(450);
    setLookOverride(night, second);
    expect(getLookOverride()).toBe(night);
    expect(getColorMapsOverride()?.settings?.tree_line).toBeUndefined();
    // The first owner's late clear is ignored.
    setLookOverride(null, first);
    expect(getLookOverride()).toBe(night);
    setLookOverride(null, second);
    expect(getColorMapsOverride()).toBeNull();
  });

  it('withLookInstalled clears the look when the task throws', async () => {
    const owner = {};
    await expect(
      withLookInstalled(winter, owner, async () => {
        expect(getLookOverride()).toBe(winter);
        throw new Error('render failed');
      }),
    ).rejects.toThrow('render failed');
    expect(getLookOverride()).toBeNull();
    expect(getColorMapsOverride()).toBeNull();
  });

  it('withLookOverride leaves the source document alone', () => {
    const document = createDefaultDocument();
    const shown = withLookOverride(document, winter);
    expect(shown.settings.snow_line).toBe(500);
    expect(document.settings.snow_line).toBe(createDefaultDocument().settings.snow_line);
    expect(shown.terrain).toBe(document.terrain);
  });
});

describe('colour-map override merging', () => {
  it('merges settings across owners and keeps polygonSize from the latest', () => {
    const a = {};
    const b = {};
    setColorMapsOverride({ polygonSize: 1 }, a);
    setColorMapsOverride({ settings: { snow_line: 5 } }, b);
    expect(getColorMapsOverride()).toEqual({ polygonSize: 1, settings: { snow_line: 5 } });
    setColorMapsOverride(null, a);
    expect(getColorMapsOverride()).toEqual({ settings: { snow_line: 5 } });
    setColorMapsOverride(null, b);
    expect(getColorMapsOverride()).toBeNull();
  });
});

describe('kernel maps follow a previewed look', () => {
  it('derives the colour map from the override and restores it, leaving the store untouched', async () => {
    setTerrainKernel({
      async generate(): Promise<TerrainGrid> {
        return { width: 8, height: 8, data: new Int16Array(100) };
      },
      async applyEdit(current: TerrainGrid): Promise<TerrainGrid> {
        return current;
      },
    } satisfies TerrainKernel);
    const snowLines: number[] = [];
    const kernel: ColorMapsKernel = {
      async colorMap(grid, params) {
        snowLines.push((JSON.parse(params) as { snow_line: number }).snow_line);
        return new Uint8Array((grid.width + 2) * (grid.height + 2));
      },
      async shadeMap(grid) {
        return new Uint16Array((grid.width + 2) * (grid.height + 2));
      },
      async strataPattern() {
        return new Uint8Array(256);
      },
      async treePlacement(grid) {
        return new Uint8Array((grid.width + 1) * (grid.height + 1));
      },
      async treeInstances() {
        return new Float32Array(0);
      },
      async treeTemplates() {
        return new Float32Array([1, 0]);
      },
      async houseInstances() {
        return new Float32Array(0);
      },
      async houseTemplates() {
        return new Float32Array([1, 0]);
      },
    };
    setColorMapsKernel(kernel);
    generateTerrain();
    await whenTerrainSettled();
    await whenColorMapsSettled();
    const original = useSceneStore.getState().document.settings.snow_line;
    expect(snowLines.at(-1)).toBe(original);
    const state = useSceneStore.getState();
    const revisions = { ...state.revisions };

    const owner = {};
    setLookOverride(winter, owner);
    await whenColorMapsSettled();
    expect(snowLines.at(-1)).toBe(500);

    setLookOverride(null, owner);
    await whenColorMapsSettled();
    expect(snowLines.at(-1)).toBe(original);
    const after = useSceneStore.getState();
    expect(after.document.settings.snow_line).toBe(original);
    expect(after.revisions).toEqual(revisions);
    expect(after.past).toHaveLength(state.past.length);
  });

  it('exposes synthetic looks for other features (keyframes, render queue)', () => {
    const synthetic: LookPreset = { id: 'frame', label: 'frame', settings: { haze: 999 } };
    const owner = {};
    setLookOverride(synthetic, owner);
    expect(withLookOverride(createDefaultDocument(), getLookOverride()!).settings.haze).toBe(999);
    setLookOverride(null, owner);
  });
});
