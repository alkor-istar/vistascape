/**
 * M9 step 2: roads are document state (`document.roads`) that import from and
 * export to the colour map's low bytes (objects.md rules 1–2), reach the
 * colour-map precompute as a slot overlay on top of the sea-level water, and
 * count as placement state for the store's revision counters.
 */
import { afterEach, describe, expect, it } from 'vitest';

import { MemoryBlobStore } from '@/io/blobStore';
import {
  getColorMaps,
  resetColorMaps,
  setColorMapsKernel,
  whenColorMapsSettled,
  type ColorMapsKernel,
} from '@/scene/colorMaps';
import { DEFAULT_ROAD_SLOT, createDefaultDocument, migrateDocument } from '@/scene/document';
import { createSceneStore, useSceneStore } from '@/scene/store';
import type { TerrainGrid, TerrainKernel } from '@/scene/terrain';
import {
  generateTerrain,
  getTerrainRuntime,
  resetTerrainRuntime,
  setTerrainKernel,
  whenTerrainSettled,
} from '@/scene/terrainRuntime';
import {
  containerFromDocument,
  documentFromV4s,
  roadsFromColormap,
  type ParsedGrid,
  type ParsedV4s,
  type V4sMeta,
} from '@/scene/v4s';

afterEach(() => {
  setTerrainKernel(null);
  setColorMapsKernel(null);
  useSceneStore.getState().replaceDocument(createDefaultDocument());
  resetTerrainRuntime();
  resetColorMaps();
});

/** A scene container with one colormap grid and nothing else. */
function sceneWithColormap(width: number, height: number, words: Uint16Array): ParsedV4s {
  const data = new Uint8Array(words.buffer.slice(0));
  const meta = {
    format: 'vp4',
    header: { width, height },
    header_extra: {},
    file_size: 0,
  } as unknown as V4sMeta;
  return { meta, grids: [{ name: 'colormap', dtype: 'i16', width, height, data }] };
}

function colormapOf(parsed: ParsedV4s): Uint16Array {
  const grid = parsed.grids.find((entry) => entry.name === 'colormap');
  expect(grid).toBeDefined();
  const { width, height, data } = grid as ParsedGrid;
  return new Uint16Array(data.buffer, data.byteOffset, width * height);
}

describe('document roads', () => {
  it('defaults to an empty list and stores [column, row] cells', () => {
    expect(createDefaultDocument().roads).toEqual([]);
    const document = createDefaultDocument();
    document.roads.push({ cell: [3, 4], slot: DEFAULT_ROAD_SLOT });
    expect(document.roads[0]).toEqual({ cell: [3, 4], slot: 0x58 });
  });

  it('drops stored entries that are not a cell with a road slot', () => {
    const document = migrateDocument({
      ...createDefaultDocument(),
      roads: [
        { cell: [1, 2], slot: 0x59 },
        { cell: [3, 4], slot: 0x26 }, // a terrain slot, not a road
        { cell: [5], slot: 0x58 },
        { cell: ['a', 'b'], slot: 0x58 },
        { slot: 0x58 },
        null,
      ],
    });
    expect(document.roads).toEqual([{ cell: [1, 2], slot: 0x59 }]);
  });

  it('reads documents saved before roads existed as road-free', () => {
    const older = { ...createDefaultDocument() } as Record<string, unknown>;
    delete older.roads;
    expect(migrateDocument(older).roads).toEqual([]);
  });
});

describe('colour map ↔ roads', () => {
  it('reads a low byte in 0x58..0x5b as a road cell', () => {
    const words = new Uint16Array([0x0026, 0x4826, 0x0058, 0x005b, 0x4b28, 0x0027, 0x0158, 0x5848]);
    const roads = roadsFromColormap({
      name: 'colormap',
      dtype: 'i16',
      width: 4,
      height: 2,
      data: new Uint8Array(words.buffer),
    });
    // 0x0158 is a road whose high byte happens to be set (still a road); 0x5848
    // is a house code in the high byte over a land slot.
    expect(roads).toEqual([
      { cell: [2, 0], slot: 0x58 },
      { cell: [3, 0], slot: 0x5b },
      { cell: [2, 1], slot: 0x58 },
    ]);
  });

  it('round-trips a map of road low bytes and object high bytes byte for byte', async () => {
    const width = 6;
    const height = 5;
    const words = new Uint16Array(width * height).fill(0x0026);
    words[0] = 0x4826; // house1 on a land slot
    words[1] = 0x4b28; // house4
    words[width + 2] = 0x0058; // a road: low byte the slot, high byte clear
    words[2 * width + 3] = 0x005a;
    const blobs = new MemoryBlobStore();
    const document = await documentFromV4s(sceneWithColormap(width, height, words), blobs);
    expect(document.roads).toEqual([
      { cell: [2, 1], slot: 0x58 },
      { cell: [3, 2], slot: 0x5a },
    ]);
    expect(document.objects.map((object) => object.type)).toEqual(['house1', 'house4']);

    const out = await containerFromDocument(document, blobs);
    expect(colormapOf(out)).toEqual(words);
  });

  it('writes a house placed on a road cell as both bytes (house over road)', async () => {
    // The Road *tool* drops the object on its cell (M9 step 5, tested in
    // topo — `applyPlacement('road')` removes it), so a document that carries
    // both is a Road click followed by a House click: the colour map holds
    // `code << 8 | 0x58` and the export has to reproduce it.
    const document = createDefaultDocument();
    document.objects = [{ type: 'house1', cell: [1, 1], rotation: 0 }];
    document.roads = [{ cell: [1, 1], slot: 0x58 }];
    const blobs = new MemoryBlobStore();
    const colorMap = new Uint8Array(4 * 4).fill(0x26);
    const out = await containerFromDocument(document, blobs, {
      grid: { width: 2, height: 2, data: new Int16Array(16) } as TerrainGrid,
      colorMap,
      roads: document.roads,
    });
    expect(out.meta.header.width).toBe(4);
    const words = colormapOf(out);
    expect(words[1 * 4 + 1]).toBe(0x4858);
  });

  it('round-trips an imported house-on-road cell byte for byte', async () => {
    const width = 3;
    const height = 2;
    const words = new Uint16Array(width * height).fill(0x0026);
    words[width + 1] = 0x4b58; // house4 over a road slot
    const blobs = new MemoryBlobStore();
    const document = await documentFromV4s(sceneWithColormap(width, height, words), blobs);
    expect(document.objects).toEqual([{ type: 'house4', cell: [1, 1], rotation: 0 }]);
    expect(document.roads).toEqual([{ cell: [1, 1], slot: 0x58 }]);
    const out = await containerFromDocument(document, blobs);
    expect(colormapOf(out)).toEqual(words);
  });

  it('writes a water or beach paint as the whole colour-map word (O5)', async () => {
    const document = createDefaultDocument();
    document.paints = [
      { cell: [1, 1], slot: 0x33 },
      { cell: [2, 1], slot: 0x32 },
    ];
    const blobs = new MemoryBlobStore();
    const colorMap = new Uint8Array(4 * 4).fill(0x26);
    const out = await containerFromDocument(document, blobs, {
      grid: { width: 2, height: 2, data: new Int16Array(16) } as TerrainGrid,
      colorMap,
      paints: document.paints,
    });
    const words = colormapOf(out);
    // The high byte is cleared, so a paint over an object loses it.
    expect(words[1 * 4 + 1]).toBe(0x0033);
    expect(words[1 * 4 + 2]).toBe(0x0032);
  });

  it('keeps houses and the land slot they stand on, and forces the section', async () => {
    const document = createDefaultDocument();
    document.objects = [{ type: 'house4', cell: [2, 0], rotation: 0 }];
    const blobs = new MemoryBlobStore();
    // A house is colour-map data too: the section has to be there even on a
    // generated landscape with no water, no roads and no imported map.
    const out = await containerFromDocument(document, blobs, {
      grid: { width: 2, height: 2, data: new Int16Array(16) } as TerrainGrid,
      colorMap: new Uint8Array(16).fill(0x28),
    });
    expect(out.grids.map((grid) => grid.name)).toContain('colormap');
    expect(colormapOf(out)[2]).toBe(0x4b28);
  });

  it('writes a newly placed house over an imported colour map', async () => {
    const width = 4;
    const height = 4;
    const words = new Uint16Array(width * height).fill(0x0026);
    const blobs = new MemoryBlobStore();
    const document = await documentFromV4s(sceneWithColormap(width, height, words), blobs);
    // The imported blob is copied as is, so the placement has to be written
    // into its high byte explicitly (M9 step 2).
    document.objects = [{ type: 'house1', cell: [1, 2], rotation: 0 }];
    const out = await containerFromDocument(document, blobs);
    expect(colormapOf(out)[2 * width + 1]).toBe(0x4826);
    expect(colormapOf(out)[0]).toBe(0x0026);
  });

  it('keeps the open landscape’s roads when a colour scheme is applied', async () => {
    const blobs = new MemoryBlobStore();
    const base = createDefaultDocument();
    base.roads = [{ cell: [7, 8], slot: 0x59 }];
    const scheme = {
      meta: { format: 'vp4', header: {}, header_extra: {}, file_size: 0 },
      grids: [],
    };
    const document = await documentFromV4s(scheme as unknown as ParsedV4s, blobs, base);
    expect(document.roads).toEqual([{ cell: [7, 8], slot: 0x59 }]);
  });

  it('writes the colormap section when a scene has roads and no imported map', async () => {
    const document = createDefaultDocument();
    document.roads = [{ cell: [0, 0], slot: 0x58 }];
    const out = await containerFromDocument(document, new MemoryBlobStore(), {
      grid: { width: 2, height: 2, data: new Int16Array(16) } as TerrainGrid,
      colorMap: new Uint8Array(16).fill(0x26),
    });
    expect(out.grids.map((grid) => grid.name)).toContain('colormap');
    expect(colormapOf(out)[0]).toBe(0x0058);
  });
});

describe('roads in the store', () => {
  it('bumps the objects revision and undoes like any other edit', () => {
    const store = createSceneStore();
    const before = store.getState().revisions.objects;
    store.getState().update((draft) => {
      draft.roads.push({ cell: [2, 3], slot: 0x58 });
    });
    expect(store.getState().revisions.objects).toBe(before + 1);
    expect(store.getState().revisions.terrain).toBe(0);
    expect(store.getState().document.roads).toHaveLength(1);
    store.getState().undo();
    expect(store.getState().document.roads).toEqual([]);
    store.getState().redo();
    expect(store.getState().document.roads).toEqual([{ cell: [2, 3], slot: 0x58 }]);
  });
});

/** A 8x8 terrain so the colour map has a grid to work on. */
function fakeTerrainKernel(): TerrainKernel {
  return {
    async generate(): Promise<TerrainGrid> {
      const data = new Int16Array(10 * 10);
      for (let i = 0; i < data.length; i += 1) data[i] = i * 10;
      return { width: 8, height: 8, data };
    },
    async applyEdit(current: TerrainGrid): Promise<TerrainGrid> {
      return current;
    },
  };
}

/** A colour-map kernel that records the overlay it was handed. */
function overlayKernel() {
  const overlays: (Uint8Array | undefined)[] = [];
  const kernel: ColorMapsKernel = {
    async colorMap(grid, _params, overlay): Promise<Uint8Array> {
      overlays.push(overlay);
      const map = new Uint8Array((grid.width + 2) * (grid.height + 2));
      map.fill(0x26);
      if (overlay) {
        for (let i = 0; i < map.length; i += 1) {
          const slot = overlay[i] ?? 0;
          if (slot !== 0) map[i] = slot;
        }
      }
      return map;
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
  return { kernel, overlays };
}

describe('the colour-map overlay', () => {
  async function ready() {
    setTerrainKernel(fakeTerrainKernel());
    const fake = overlayKernel();
    setColorMapsKernel(fake.kernel);
    generateTerrain();
    await whenTerrainSettled();
    await whenColorMapsSettled();
    return fake;
  }

  it('paints roads over the runtime’s water slots without touching them', async () => {
    const fake = await ready();
    const grid = getTerrainRuntime().grid!;
    const stride = grid.width + 2;
    expect(fake.overlays.at(-1)).toBeUndefined(); // no water, no roads
    useSceneStore.getState().update((draft) => {
      draft.roads.push({ cell: [2, 3], slot: 0x58 }, { cell: [4, 0], slot: 0x5b });
    });
    await whenColorMapsSettled();
    const overlay = fake.overlays.at(-1)!;
    expect(overlay).toHaveLength(stride * (grid.height + 2));
    expect(overlay[3 * stride + 2]).toBe(0x58);
    expect(overlay[0 * stride + 4]).toBe(0x5b);
    // The renderer's water pass keeps reading the runtime's own array.
    expect(getTerrainRuntime().waterSlots).toBeNull();
    // And the road reaches the committed colour map.
    expect(getColorMaps().maps?.color[3 * stride + 2]).toBe(0x58);
  });

  it('keeps the composed overlay’s identity while the roads do not change', async () => {
    const fake = await ready();
    useSceneStore.getState().update((draft) => {
      draft.roads.push({ cell: [1, 1], slot: 0x58 });
    });
    await whenColorMapsSettled();
    const first = fake.overlays.at(-1);
    // A camera edit re-syncs but must not recompute the colour map.
    useSceneStore.getState().update((draft) => {
      draft.settings.camera_position = [10, 20, 30];
    });
    await whenColorMapsSettled();
    expect(fake.overlays.at(-1)).toBe(first);
  });

  it('recomposes when a road moves', async () => {
    const fake = await ready();
    useSceneStore.getState().update((draft) => {
      draft.roads.push({ cell: [1, 1], slot: 0x58 });
    });
    await whenColorMapsSettled();
    const first = fake.overlays.at(-1)!;
    useSceneStore.getState().update((draft) => {
      draft.roads = [];
    });
    await whenColorMapsSettled();
    expect(fake.overlays.at(-1)).toBeUndefined();
    expect(first[1 * 10 + 1]).toBe(0x58);
  });
});
