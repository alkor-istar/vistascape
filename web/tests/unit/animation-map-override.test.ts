/**
 * AN2: the animation frame line forces `polygon_size = 1` for every frame
 * (docs/architecture.md rule 11), so the derived colour/shade maps and the
 * tree layer must be built from the same effective settings — the tree shade
 * stamp is gated on `polygon_size`, and a map built for the document's 2 would
 * be the wrong stamp for a frame drawn at 1.
 *
 * The seam is the transient derivation override in `scene/colorMaps.ts`
 * (`setColorMapsOverride`): it is not a store edit, it participates in the
 * keys, and clearing it re-derives the document's own maps.
 *
 * - The first test drives the params/key functions directly, with the override
 *   set and cleared, and checks the document is never touched.
 * - The second test runs the real frame loop against a fake kernel and a fake
 *   render hook, and checks the shade map's kernel params during the run
 *   (`polygon_size = 1`) and after it (`polygon_size = 2`, the document's).
 */
import { afterEach, describe, expect, it } from 'vitest';

import { setRenderHook } from '@/app/renderHook';
import { createAnimationRun } from '@/render/animationLoop';
import type { RenderedFrame } from '@/render/final';
import { setPreviewCameraOverride } from '@/render/previewCamera';
import {
  colorParams,
  derivedTreeParams,
  getColorMaps,
  getColorMapsOverride,
  resetColorMaps,
  setColorMapsKernel,
  setColorMapsOverride,
  whenColorMapsSettled,
  type ColorMapsKernel,
} from '@/scene/colorMaps';
import { createDefaultDocument } from '@/scene/document';
import type { PathPoint } from '@/scene/pathGeometry';
import { useSceneStore } from '@/scene/store';
import type { TerrainGrid, TerrainKernel } from '@/scene/terrain';
import {
  generateTerrain,
  resetTerrainRuntime,
  setTerrainKernel,
  whenTerrainSettled,
} from '@/scene/terrainRuntime';
import { treeStampKey } from '@/scene/treeLayer';

afterEach(() => {
  setRenderHook(null);
  setPreviewCameraOverride(null);
  setColorMapsKernel(null);
  setTerrainKernel(null);
  useSceneStore.getState().replaceDocument(createDefaultDocument());
  resetTerrainRuntime();
  // A hard reset drops any override a failed assertion left installed.
  resetColorMaps();
});

/** A grid object the params functions accept (nothing samples it here). */
const GRID: TerrainGrid = { width: 8, height: 8, data: new Int16Array(10 * 10) };

/** The default document with trees on and the document's polygon size 2. */
function treesOnDocument() {
  const document = createDefaultDocument();
  document.settings.trees = 1;
  document.settings.polygon_size = 2;
  return document;
}

describe('animation derivation override (AN2)', () => {
  it('builds the tree params and stamp key for polygon_size 1, then restores the document value', () => {
    const document = treesOnDocument();
    const colourBefore = JSON.stringify(colorParams(document));
    const owner = {};

    // No override: the document's own value, which gates the stamp.
    expect(derivedTreeParams(document, GRID).polygon_size).toBe(2);
    const stampAtTwo = treeStampKey(derivedTreeParams(document, GRID));

    setColorMapsOverride({ polygonSize: 1 }, owner);

    // The effective parameters are the frame line's, and the stamp key follows
    // them — that key is what the shade map is keyed on.
    expect(getColorMapsOverride()).toEqual({ polygonSize: 1 });
    expect(derivedTreeParams(document, GRID).polygon_size).toBe(1);
    const stampAtOne = treeStampKey(derivedTreeParams(document, GRID));
    expect(stampAtOne).not.toBe(stampAtTwo);
    expect(JSON.parse(stampAtOne) as unknown[]).toEqual([1, 1]);
    // The colour pass does not read polygon_size, so its inputs are unchanged.
    expect(JSON.stringify(colorParams(document))).toBe(colourBefore);
    // The document itself never moved.
    expect(document.settings.polygon_size).toBe(2);

    setColorMapsOverride(null, owner);

    expect(getColorMapsOverride()).toBeNull();
    expect(derivedTreeParams(document, GRID).polygon_size).toBe(2);
    expect(treeStampKey(derivedTreeParams(document, GRID))).toBe(stampAtTwo);
  });

  it('lets only the owner that installed the override clear it', () => {
    const olderRun = {};
    const newerRun = {};
    setColorMapsOverride({ polygonSize: 1 }, olderRun);
    setColorMapsOverride({ polygonSize: 1 }, newerRun);
    // The older run's teardown arrives after the newer run has taken over.
    setColorMapsOverride(null, olderRun);
    expect(getColorMapsOverride()).toEqual({ polygonSize: 1 });
    setColorMapsOverride(null, newerRun);
    expect(getColorMapsOverride()).toBeNull();
  });

  it('derives the shade map at 1 during a run and at the document value after it', async () => {
    const terrain: TerrainKernel = {
      async generate(): Promise<TerrainGrid> {
        const data = new Int16Array(10 * 10);
        for (let index = 0; index < data.length; index += 1) data[index] = index * 10;
        return { width: 8, height: 8, data };
      },
      async applyEdit(current: TerrainGrid): Promise<TerrainGrid> {
        return current;
      },
    };
    setTerrainKernel(terrain);

    // The kernel records the tree params each shade map was built from.
    const shadeTreeParams: string[] = [];
    const kernel: ColorMapsKernel = {
      async colorMap(grid) {
        return new Uint8Array((grid.width + 2) * (grid.height + 2));
      },
      async shadeMap(grid, _params, _codes, treeParams) {
        shadeTreeParams.push(treeParams ?? '');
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
    const stampedPolygonSize = (): number | undefined => {
      const json = shadeTreeParams.at(-1);
      return json ? (JSON.parse(json) as { polygon_size: number }).polygon_size : undefined;
    };

    useSceneStore.getState().replaceDocument(treesOnDocument());
    setColorMapsKernel(kernel);
    generateTerrain();
    await whenTerrainSettled();
    await whenColorMapsSettled();
    // The still preview's maps are the document's.
    expect(stampedPolygonSize()).toBe(2);
    expect(getColorMaps().maps?.shade).not.toBeUndefined();
    const revisionBefore = useSceneStore.getState().revision;
    const pastBefore = useSceneStore.getState().past.length;

    // What the frame saw: the forced override, the map's stamp and the
    // document's untouched value.
    const frames: {
      override: number | undefined;
      documentPolygonSize: number;
      stamp: number | undefined;
    }[] = [];
    setRenderHook(async (): Promise<RenderedFrame> => {
      frames.push({
        override: getColorMapsOverride()?.polygonSize,
        documentPolygonSize: useSceneStore.getState().document.settings.polygon_size,
        stamp: stampedPolygonSize(),
      });
      return { width: 2, height: 2, dataUrl: 'data:image/png;base64,frame' };
    });

    const point: PathPoint = {
      x: 0,
      y: 5,
      z: 100,
      bank: 0,
      heading: 90,
      pitch: 0,
      targetX: 0,
      targetY: 0,
      targetZ: 0,
      hasTarget: false,
      segment: 0,
    };
    const result = await createAnimationRun({
      points: [point],
      width: 64,
      height: 48,
      onFrame: () => {},
    }).promise;

    expect(result).toMatchObject({ frames: 1, total: 1, cancelled: false, error: null });
    expect(frames).toEqual([{ override: 1, documentPolygonSize: 2, stamp: 1 }]);

    // Clearing the override re-derives the document's own maps.
    await whenColorMapsSettled();
    expect(getColorMapsOverride()).toBeNull();
    expect(stampedPolygonSize()).toBe(2);
    expect(useSceneStore.getState().document.settings.polygon_size).toBe(2);
    // Nothing the run did reached the history or the document.
    expect(useSceneStore.getState().revision).toBe(revisionBefore);
    expect(useSceneStore.getState().past).toHaveLength(pastBefore);
  });
});
