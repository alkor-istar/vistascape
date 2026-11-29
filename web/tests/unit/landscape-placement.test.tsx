/**
 * T2 — manual placement of a smaller landscape
 * (docs/user-guide.md/topo-map.md).
 *
 * Covers the decoded tile picker: the click snaps to a tile
 * origin (the landscape's south-west corner), Auto's origin-delta offset and
 * its bounds check, the bake into the bigger grid (heights, colour map,
 * objects, roads, camera) and the picker's map interaction (click / Escape /
 * Cancel). The `.V4S`/`.vscape` side is byte-baked — the placement is written
 * *into the grid*, so no `.V4S` field is involved.
 */
import { fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { placeSmallerLandscape } from '@/app/useSceneFile';
import { MemoryBlobStore, setSceneBlobStore } from '@/io/blobStore';
import { TopoMapView } from '@/screens/topo/TopoMapView';
import {
  autoPlacementOrigin,
  cancelLandscapePlacement,
  compositeTerrainGrid,
  getLandscapePlacementRequest,
  placeImportedLandscape,
  placementCellRect,
  placementFits,
  requestLandscapePlacement,
  resolveLandscapePlacement,
  snapPlacementOrigin,
} from '@/screens/topo/manualPlacement';
import type { SceneDocument, V4sImport } from '@/scene/document';
import { createDefaultDocument, migrateDocument, terrainOrigin } from '@/scene/document';
import { documentFromNative, documentToNative } from '@/scene/native';
import { useSceneStore } from '@/scene/store';
import type { TerrainGrid, TerrainKernel } from '@/scene/terrain';
import { importedGrid } from '@/scene/terrain';
import {
  getTerrainRuntime,
  refreshTerrain,
  resetTerrainRuntime,
  setTerrainKernel,
} from '@/scene/terrainRuntime';
import { useUiStore } from '@/scene/uiState';

import { renderWithTheme } from './helpers';

// --- fixtures ----------------------------------------------------------------

/** A `width × height` working grid whose every sample is `height`. */
function filledGrid(width: number, height: number, value: number): TerrainGrid {
  const data = new Int16Array((width + 2) * (height + 2));
  data.fill(value);
  return { width, height, data };
}

function importedDocument(
  blobId: string,
  width: number,
  height: number,
  extras: Partial<SceneDocument> = {},
): SceneDocument {
  const document = createDefaultDocument();
  document.settings.grid_size = [width, height];
  document.terrain = {
    source: {
      kind: 'imported',
      blobId,
      width,
      height,
      minElevation: 0,
      maxElevation: 500,
    },
    edits: [],
    origin: [0, 0],
  };
  return { ...document, ...extras };
}

function importState(colormapBlobId: string | null): V4sImport {
  return {
    variant: 'vp4',
    header: {},
    headerExtra: {},
    sections: { colormap: colormapBlobId !== null },
    derived: {
      sunPos: [0, 0, 0],
      cloudThresholds: [0, 0],
      treeMeans: [0, 0],
      texturePresets: [0, 0],
      imageBuffer: [800, 600],
    },
    derivedInputs: {
      sun: [0, 0, 0],
      cloud: [0, 0],
      trees: { density: [1, 1, 1, 1], size: [1, 1, 1, 1] },
      textureLevel: 1,
      imageSize: [800, 600],
    },
    colormapBlobId,
    shademapBlobId: null,
    cloudBlobId: null,
    palette: null,
    cloudColours: null,
    objectsRaw: null,
    backgroundName: null,
    foregroundName: null,
    backgroundNameRaw: null,
    foregroundNameRaw: null,
  };
}

function int16Bytes(values: Int16Array): Uint8Array {
  return new Uint8Array(values.slice().buffer);
}

// --- the picker's geometry --------------------------------------------------

describe('the tile picker', () => {
  it('snaps a click to the containing tile origin, not the exact cell', () => {
    // A 256-cell tile in a 1024-cell grid: the origin is 0, 256, 512 or 768.
    expect(snapPlacementOrigin([300, 700], [256, 256], [1024, 1024])).toEqual([256, 512]);
    expect(snapPlacementOrigin([0, 0], [256, 256], [1024, 1024])).toEqual([0, 0]);
    expect(snapPlacementOrigin([1023, 1023], [256, 256], [1024, 1024])).toEqual([768, 768]);
  });

  it('clamps to the last tile origin the expected `((grid-1)/tile)*tile` allows', () => {
    // A 300-cell grid with a 256-cell tile: tiles start at 0 and 256 (the
    // second overhangs and the copy is clipped; the renderer does the same).
    expect(snapPlacementOrigin([290, 10], [256, 256], [300, 300])).toEqual([256, 0]);
  });

  it('clips the placed region to the grid', () => {
    expect(placementCellRect([0, 0], [256, 256], [1024, 1024])).toEqual({
      col: 0,
      row: 0,
      width: 256,
      height: 256,
    });
    expect(placementCellRect([256, 0], [256, 256], [300, 300])).toEqual({
      col: 256,
      row: 0,
      width: 44,
      height: 256,
    });
  });

  it("derives Auto's offset from the two map origins, truncated per axis", () => {
    // (960 − 900)/30 = 2, (300 − 210)/30 = 3.
    expect(autoPlacementOrigin([960, 300, 0], [900, 210, 0], [30, 30])).toEqual([2, 3]);
    // Truncation toward zero on a negative delta (ftol).
    expect(autoPlacementOrigin([900, 210, 0], [960, 300, 0], [30, 30])).toEqual([-2, -3]);
  });

  it('checks both axes (the renderer compares x twice and never tests y)', () => {
    expect(placementFits([0, 0], [4, 4], [8, 8])).toBe(true);
    expect(placementFits([4, 4], [4, 4], [8, 8])).toBe(true);
    expect(placementFits([5, 0], [4, 4], [8, 8])).toBe(false);
    expect(placementFits([0, 5], [4, 4], [8, 8])).toBe(false);
    expect(placementFits([-1, 0], [4, 4], [8, 8])).toBe(false);
  });
});

// --- baking the placement ----------------------------------------------------

describe('the bake (compositeTerrainGrid)', () => {
  it('copies the file region at the origin and leaves the rest alone', () => {
    const base = filledGrid(8, 8, 100);
    const incoming = filledGrid(4, 4, 500);
    const out = compositeTerrainGrid(base, incoming, [2, 3]);
    const stride = 10;
    expect(out.width).toBe(8);
    expect(out.data[3 * stride + 2]).toBe(500);
    expect(out.data[6 * stride + 5]).toBe(500);
    expect(out.data[2 * stride + 2]).toBe(100);
    expect(out.data[3 * stride + 1]).toBe(100);
    // The base array is not mutated (the caller keeps it for the runtime).
    expect(base.data[3 * stride + 2]).toBe(100);
  });

  it('clips a tile that runs past the grid edge', () => {
    const base = filledGrid(8, 8, 100);
    const incoming = filledGrid(4, 4, 500);
    const out = compositeTerrainGrid(base, incoming, [7, 7]);
    const stride = 10;
    expect(out.data[7 * stride + 7]).toBe(500);
    expect(out.data[7 * stride + 6]).toBe(100);
    expect(out.data[6 * stride + 7]).toBe(100);
  });
});

describe('placeImportedLandscape', () => {
  it('keeps the grid size and records the origin', async () => {
    const blobs = new MemoryBlobStore();
    const base = createDefaultDocument();
    base.settings.grid_size = [10, 10];
    base.objects = [
      { type: 'house2', cell: [0, 0], rotation: 0 },
      { type: 'house1', cell: [4, 4], rotation: 0 },
    ];
    base.roads = [{ cell: [0, 1], slot: 0x58 }];
    const baseGrid = filledGrid(8, 8, 100);

    const elevation = await blobs.put(int16Bytes(filledGrid(4, 4, 500).data));
    const colormap = await blobs.put(int16Bytes(new Int16Array(6 * 6).fill(0x10)));
    const incoming = importedDocument(elevation, 6, 6, {
      objects: [
        { type: 'pine', cell: [1, 1], rotation: 0 },
        // In the file's dropped overlap columns: must not land in the grid.
        { type: 'oak', cell: [5, 1], rotation: 0 },
      ],
      roads: [{ cell: [2, 2], slot: 0x59 }],
    });
    incoming.settings.camera_position = [10, 20, 50];
    incoming.settings.target_position = [0, 0, 0];
    incoming.settings.bbox = [1, 0, 0, 4, 4];
    incoming.importV4s = importState(colormap);

    const document = await placeImportedLandscape({
      incoming,
      base,
      baseGrid,
      baseColor: new Uint8Array(100).fill(0x20),
      origin: [2, 3],
      spacing: [30, 30],
      blobs,
    });

    // Grid: the current 10 × 10 buffer, the placed region at [2, 3].
    expect(document.settings.grid_size).toEqual([10, 10]);
    expect(document.terrain.origin).toEqual([2, 3]);
    expect(document.terrain.source.kind).toBe('imported');
    const source = document.terrain.source;
    if (source.kind !== 'imported') throw new Error('unreachable');
    expect([source.width, source.height]).toEqual([10, 10]);
    const bytes = await blobs.get(source.blobId);
    expect(bytes).not.toBeNull();
    const grid = importedGrid(source, bytes!);
    expect([grid.width, grid.height]).toEqual([8, 8]);
    const stride = 10;
    expect(grid.data[3 * stride + 2]).toBe(500);
    expect(grid.data[6 * stride + 5]).toBe(500);
    expect(grid.data[0]).toBe(100);
    expect(grid.data[2 * stride + 2]).toBe(100);
    expect(source.minElevation).toBe(100);
    expect(source.maxElevation).toBe(500);

    // Colour map: the file's slots inside the region, the base's outside.
    const colormapBlobId = document.importV4s?.colormapBlobId ?? null;
    expect(colormapBlobId).not.toBeNull();
    const words = new Uint16Array((await blobs.get(colormapBlobId!))!.slice().buffer);
    expect(words[3 * stride + 2]).toBe(0x10);
    expect(words[0]).toBe(0x20);
    expect(document.importV4s?.sections.colormap).toBe(true);

    // Objects: the base's outside the region stay, the file's shift with it,
    // and the file's overlap-column object is dropped.
    expect(document.objects).toEqual([
      { type: 'house2', cell: [0, 0], rotation: 0 },
      { type: 'pine', cell: [3, 4], rotation: 0 },
    ]);
    expect(document.roads).toEqual([
      { cell: [0, 1], slot: 0x58 },
      { cell: [4, 5], slot: 0x59 },
    ]);

    // Camera and target move with the landscape (the file's frame is shifted).
    expect(document.settings.camera_position).toEqual([70, 110, 50]);
    expect(document.settings.target_position).toEqual([60, 90, 0]);
    // An armed render box moves too, clipped to the grid.
    expect(document.settings.bbox).toEqual([1, 2, 3, 6, 7]);
  });

  it('does not move the camera when the origin is (0, 0)', async () => {
    const blobs = new MemoryBlobStore();
    const base = createDefaultDocument();
    base.settings.grid_size = [10, 10];
    const baseGrid = filledGrid(8, 8, 100);
    const elevation = await blobs.put(int16Bytes(filledGrid(4, 4, 500).data));
    const incoming = importedDocument(elevation, 6, 6);
    incoming.settings.camera_position = [11, 22, 33];

    const document = await placeImportedLandscape({
      incoming,
      base,
      baseGrid,
      baseColor: null,
      origin: [0, 0],
      spacing: [30, 30],
      blobs,
    });
    expect(document.settings.camera_position).toEqual([11, 22, 33]);
    expect(document.terrain.origin).toEqual([0, 0]);
    // No colour map on either side: none is invented.
    expect(document.importV4s?.colormapBlobId ?? null).toBeNull();
  });
});

// --- the document keeps the origin through a .vscape save -------------------
describe('the origin round-trips', () => {
  it('survives documentToNative → documentFromNative', async () => {
    const blobs = new MemoryBlobStore();
    const document = createDefaultDocument();
    document.terrain.origin = [3, 7];
    const bytes = await documentToNative(document, blobs);
    const read = await documentFromNative(bytes, blobs);
    expect(read.terrain.origin).toEqual([3, 7]);
  });

  it('reads a document that predates the field as an origin placement', () => {
    const document = createDefaultDocument();
    delete document.terrain.origin;
    const migrated = migrateDocument(structuredClone(document));
    expect(migrated.terrain.origin).toBeUndefined();
    expect(terrainOrigin(migrated.terrain)).toEqual([0, 0]);
  });
});

// --- the File menu's load flow reaches the picker ---------------------------

describe('placeSmallerLandscape (the load flow branch)', () => {
  let blobs: MemoryBlobStore;

  beforeEach(async () => {
    blobs = new MemoryBlobStore();
    setSceneBlobStore(blobs);
    const base = createDefaultDocument();
    base.settings.grid_size = [10, 10];
    useSceneStore.getState().replaceDocument(base);
    setTerrainKernel(flatKernel());
    await refreshTerrain();
    expect(getTerrainRuntime().grid).not.toBeNull();
  });

  afterEach(() => {
    setSceneBlobStore(null);
  });

  /** The picker is armed after the asker resolves and the grid settles. */
  async function waitForPicker(): Promise<void> {
    for (let attempt = 0; attempt < 40 && !getLandscapePlacementRequest(); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(getLandscapePlacementRequest()).not.toBeNull();
  }

  async function smaller(): Promise<SceneDocument> {
    const elevation = await blobs.put(int16Bytes(filledGrid(4, 4, 500).data));
    return importedDocument(elevation, 6, 6);
  }

  it('Auto resolves the offset from the map origins and bakes it', async () => {
    const base = useSceneStore.getState().document;
    const incoming = await smaller();
    // +30 m east, +60 m north of the base origin: one and two cells.
    incoming.settings.origin = [base.settings.origin[0] + 30, base.settings.origin[1] + 60, 0];
    const placed = await placeSmallerLandscape('tile.v4s', incoming, base, async () => 'auto');
    expect(placed).not.toBeNull();
    expect(placed!.document.settings.grid_size).toEqual([10, 10]);
    expect(placed!.document.terrain.origin).toEqual([1, 2]);
    expect(placed!.note).toContain('Auto: 4 × 4 at 1, 2');
  });

  it('aborts Auto with the expected message when the landscape is outside', async () => {
    const base = useSceneStore.getState().document;
    const incoming = await smaller();
    incoming.settings.origin = [base.settings.origin[0] - 3000, base.settings.origin[1], 0];
    await expect(
      placeSmallerLandscape('tile.v4s', incoming, base, async () => 'auto'),
    ).rejects.toThrow('Landscape outside of current region!');
  });

  it('Manual waits for the map click and places there', async () => {
    const base = useSceneStore.getState().document;
    const incoming = await smaller();
    const pending = placeSmallerLandscape('tile.v4s', incoming, base, async () => 'manual');
    await waitForPicker();
    expect(getLandscapePlacementRequest()).toMatchObject({ fileName: 'tile.v4s', tile: [4, 4] });
    resolveLandscapePlacement([4, 4]);
    const placed = await pending;
    expect(placed!.document.terrain.origin).toEqual([4, 4]);
    expect(placed!.note).toContain('Manual: 4 × 4 at 4, 4');
  });

  it('Manual cancelled aborts the load (no document)', async () => {
    const base = useSceneStore.getState().document;
    const incoming = await smaller();
    const pending = placeSmallerLandscape('tile.v4s', incoming, base, async () => 'manual');
    await waitForPicker();
    cancelLandscapePlacement();
    await expect(pending).resolves.toBeNull();
  });

  it('a dismissed mode prompt (null) cancels the load before any placement', async () => {
    const incoming = await smaller();
    const placed = await placeSmallerLandscape(
      'tile.v4s',
      incoming,
      () => useSceneStore.getState().document,
      async () => null,
    );
    expect(placed).toBeNull();
    expect(getLandscapePlacementRequest()).toBeNull();
  });

  it('places into the document as it is after the pick, keeping edits made meanwhile', async () => {
    const incoming = await smaller();
    const pending = placeSmallerLandscape(
      'tile.v4s',
      incoming,
      () => useSceneStore.getState().document,
      async () => 'manual',
    );
    await waitForPicker();
    // The picker is non-modal: the user places a house outside the tile.
    useSceneStore.getState().update((draft) => {
      draft.objects.push({ type: 'house2', cell: [1, 1], rotation: 0 });
    });
    resolveLandscapePlacement([4, 4]);
    const placed = await pending;
    expect(placed!.document.objects).toContainEqual({
      type: 'house2',
      cell: [1, 1],
      rotation: 0,
    });
  });

  it('falls back to the file alone when there is no current grid', async () => {
    resetTerrainRuntime();
    const incoming = await smaller();
    const placed = await placeSmallerLandscape(
      'tile.v4s',
      incoming,
      createDefaultDocument(),
      async () => 'auto',
    );
    expect(placed!.document).toBe(incoming);
    expect(placed!.document.settings.grid_size).toEqual([6, 6]);
  });
});

// --- the map interaction -----------------------------------------------------

function flatKernel(): TerrainKernel {
  return {
    async generate(): Promise<TerrainGrid> {
      return { width: 8, height: 8, data: new Int16Array(10 * 10) };
    },
    async applyEdit(grid: TerrainGrid): Promise<TerrainGrid> {
      return grid;
    },
  };
}

let restoreCanvasSize: (() => void) | null = null;

function stubCanvasSize(width: number, height: number): void {
  const proto = HTMLCanvasElement.prototype;
  const original = proto.getBoundingClientRect;
  proto.getBoundingClientRect = () =>
    ({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: width,
      bottom: height,
      width,
      height,
      toJSON: () => ({}),
    }) as DOMRect;
  restoreCanvasSize = () => {
    proto.getBoundingClientRect = original;
  };
}

beforeEach(() => {
  setTerrainKernel(null);
  useSceneStore.getState().replaceDocument(createDefaultDocument());
  resetTerrainRuntime();
  useUiStore.setState({ placement: 'none', selection: null, topoCursor: null });
});

afterEach(() => {
  cancelLandscapePlacement();
  restoreCanvasSize?.();
  restoreCanvasSize = null;
});

async function ready(): Promise<void> {
  setTerrainKernel(flatKernel());
  await refreshTerrain();
  expect(getTerrainRuntime().grid).not.toBeNull();
}

describe('the picker on the topo map', () => {
  // 300 × 200 px for a 240 × 240 m grid (8 cells × 30 m): the map centre
  // (150, 100) is cell [4, 4], and a tile origin is a multiple of 4 cells.
  beforeEach(() => stubCanvasSize(300, 200));

  it('resolves the tile origin the click is in', async () => {
    await ready();
    const pending = requestLandscapePlacement({
      fileName: 'tile.v4s',
      tile: [4, 4],
      grid: [8, 8],
    });
    expect(getLandscapePlacementRequest()?.fileName).toBe('tile.v4s');
    renderWithTheme(<TopoMapView />);
    expect(screen.getByTestId('topo-placement-note')).toBeTruthy();

    fireEvent.pointerDown(screen.getByTestId('topo-map'), {
      pointerId: 1,
      clientX: 150,
      clientY: 100,
    });
    await expect(pending).resolves.toEqual([4, 4]);
    expect(getLandscapePlacementRequest()).toBeNull();
  });

  it('shows the snapped tile under the pointer, before the click', async () => {
    await ready();
    requestLandscapePlacement({ fileName: 'tile.v4s', tile: [4, 4], grid: [8, 8] });
    renderWithTheme(<TopoMapView />);
    const canvas = screen.getByTestId('topo-map');
    // One cell (30 m = 12.5 px) left of the centre is still tile origin [4, 4].
    fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 145, clientY: 100 });
    expect(screen.getByTestId('topo-placement-note').textContent).toContain('4 × 4');
    cancelLandscapePlacement();
  });

  it('cancels with Escape, leaving the request resolved as null', async () => {
    await ready();
    const pending = requestLandscapePlacement({
      fileName: 'tile.v4s',
      tile: [4, 4],
      grid: [8, 8],
    });
    renderWithTheme(<TopoMapView />);
    fireEvent.keyDown(window, { key: 'Escape' });
    await expect(pending).resolves.toBeNull();
  });

  it('cancels with the map’s Cancel button', async () => {
    await ready();
    const pending = requestLandscapePlacement({
      fileName: 'tile.v4s',
      tile: [4, 4],
      grid: [8, 8],
    });
    renderWithTheme(<TopoMapView />);
    fireEvent.click(screen.getByTestId('topo-placement-cancel'));
    await expect(pending).resolves.toBeNull();
  });
});
