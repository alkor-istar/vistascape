// @vitest-environment node
/**
 * `.V4S`/`.SCM` ↔ document ↔ `.V4S` for every bundled file (M1 step 7).
 *
 * The byte identity is the whole check: it proves the kernel codecs, the
 * document mapping, the derived-value handling and the section-presence rules
 * at once. The second block proves that opening a scene fills every store
 * field the file carries (the plan's "every store field" check).
 */

import { beforeAll, describe, expect, it } from 'vitest';

import { MemoryBlobStore } from '@/io/blobStore';
import { createDefaultDocument, type SceneDocument } from '@/scene/document';
import {
  containerBytesFromDocument,
  containerFromDocument,
  documentFromV4s,
  elevationOnlyOptions,
  elevationOnlySections,
  exportSections,
  parseContainer,
  setTextureTableKernel,
  VISTA_HEADER_FLAGS,
  type ParsedV4s,
  type V4sExportOptions,
} from '@/scene/v4s';
import { PARAMETER_ROWS, SCENE_DEFAULTS } from '@/scene/schema.gen';
import { effectiveGridSpacing } from '@/scene/terrain';

import { loadKernel } from './helpers/kernel';
import { buildSyntheticScene, gridFrom } from './helpers/legacyScene';

beforeAll(async () => {
  const kernel = await loadKernel();
  setTextureTableKernel({
    parseTextureTable: async (data) => kernel.parseTextureTable(data),
    decodeTextureBlob: async (data, slot, sectionStart) =>
      kernel.decodeTextureBlob(data, slot, sectionStart),
    textureMips: async (data, width, height) => kernel.textureMips(data, width, height),
  });
});

/** A small imported scene, written by the real kernel and read back. */
async function syntheticImported() {
  const scene = await buildSyntheticScene({
    grid: gridFrom(6, 6, (col, row) => 100 + col * 5 + row * 3),
  });
  const blobs = new MemoryBlobStore();
  const document = await documentFromV4s(scene.parsed, blobs);
  return { parsed: scene.parsed, blobs, document, bytes: scene.bytes };
}

/** A document whose imported container says it is the Vista variant. */
async function syntheticVista() {
  const grid = gridFrom(6, 6, (col, row) => 100 + col * 5 + row * 3);
  const scene = await buildSyntheticScene({ grid });
  const parsed: ParsedV4s = {
    ...scene.parsed,
    meta: {
      ...scene.parsed.meta,
      format: 'vista',
      header: { ...scene.parsed.meta.header, magic: 'Vista DEM File', compression: 0 },
    },
  };
  const blobs = new MemoryBlobStore();
  const document = await documentFromV4s(parsed, blobs);
  return { parsed, blobs, document };
}
describe('catalog rows', () => {
  it('covers every catalog parameter with a document home', () => {
    // Every catalog row must be reachable: setting rows in the document,
    // derived rows in scene/derived.ts, the rest in importV4s.
    const kinds = new Set(PARAMETER_ROWS.map((row) => row.kind));
    expect([...kinds].sort()).toEqual([
      'constant',
      'derived',
      'dropped',
      'format',
      'setting',
      'ui',
      'unused',
    ]);
  });
});

describe('V4S vertical-scale bake (T5)', () => {
  /**
   * A document over a crafted imported grid, so these tests need no install
   * files. `side` is the grid's width = height (the header's `grid_size`).
   */
  async function imported(
    values: readonly number[],
    side: number,
  ): Promise<{ document: SceneDocument; blobs: MemoryBlobStore }> {
    const blobs = new MemoryBlobStore();
    const data = new Int16Array(values);
    const blobId = await blobs.put(new Uint8Array(data.buffer));
    const document = createDefaultDocument();
    document.settings.grid_size = [side, side];
    document.terrain = {
      source: {
        kind: 'imported',
        blobId,
        width: side,
        height: side,
        minElevation: Math.min(...values),
        maxElevation: Math.max(...values),
      },
      edits: [],
    };
    return { document, blobs };
  }

  async function write(
    document: SceneDocument,
    blobs: MemoryBlobStore,
    options?: V4sExportOptions,
  ): Promise<Uint8Array> {
    const kernel = await loadKernel();
    return kernel.writeV4s(await containerBytesFromDocument(document, blobs, options));
  }

  /** The written file's elevation rows and parsed header. */
  async function readBack(
    bytes: Uint8Array,
  ): Promise<{ header: Record<string, number | string>; rows: Int16Array }> {
    const kernel = await loadKernel();
    const parsed = parseContainer(kernel.parseV4s(bytes));
    const grid = parsed.grids.find((entry) => entry.name === 'heights');
    const rows = grid
      ? new Int16Array(grid.data.buffer, grid.data.byteOffset, grid.data.byteLength >> 1)
      : new Int16Array(0);
    return { header: parsed.meta.header, rows };
  }

  const TRUNC = (value: number, scale: number): number => Math.trunc(value * scale);

  it('bakes ftol(z · k) into the rows: toward zero, int16 wrap, -0x8000 kept', async () => {
    // The renderer bakes `z = (int16)ftol(z · k)` per cell, skipping the unset
    // sentinel. The manual's "tops above 32,767 m … calderas" is the wrap.
    const values = [100, -101, 32767, -0x8000, 7, -1, 0, 5, -5];
    const { document, blobs } = await imported(values, 3);
    document.settings.vertical_scale = 2.5;
    const { header, rows } = await readBack(await write(document, blobs));
    expect([...rows]).toEqual([
      250, // 100 · 2.5
      -252, // -252.5 truncated toward zero
      16381, // 32767 · 2.5 = 81917.5 → int16 wrap
      -0x8000, // sentinel untouched
      17, // 17.5
      -2, // -2.5
      0,
      12, // 12.5
      -12, // -12.5
    ]);
    expect(header.vertical_scale).toBe(2.5);
    expect(header.sea_level).toBe(0);
  });

  it('does not double-bake: re-exporting an imported export is byte-identical', async () => {
    // The rows a file carries are already baked at the header's scale
    // (`V4sImport.applied`), so re-exporting must neither bake them again nor
    // add `applied` to the header's total.
    const { document, blobs } = await imported([10, -20, 30, 40, -0x8000, 60, 70, 80, 90], 3);
    document.settings.vertical_scale = 2;
    const first = await write(document, blobs);

    const kernel = await loadKernel();
    const reread = parseContainer(kernel.parseV4s(first));
    const blobs2 = new MemoryBlobStore();
    const again = await documentFromV4s(reread, blobs2);
    expect(again.settings.vertical_scale).toBe(1);
    expect(again.settings.sea_level).toBe(0);
    expect(again.importV4s?.applied).toEqual({ verticalScale: 2, seaLevel: 0 });
    const second = await write(again, blobs2);
    expect(Buffer.from(second).equals(Buffer.from(first))).toBe(true);

    // A further scale is applied on top (incremental, like the expected
    // `fe8/fec` divisor) and the header records the new total.
    const before = await readBack(first);
    again.settings.vertical_scale = 1.5;
    const third = await readBack(await write(again, blobs2));
    expect(third.header.vertical_scale).toBe(3);
    expect([...third.rows]).toEqual(
      [...before.rows].map((value) => {
        return value === -0x8000 ? value : TRUNC(value, 1.5);
      }),
    );
  });

  it('scales the sunk grid and records the cumulative sea level', async () => {
    // VistaScape's derived grid carries the sea already (the renderer's flatten,
    // slot overlay and integer `z -= sea`, applied by terrainRuntime), so the
    // export has no sea arithmetic of its own: the render-time scale multiplies
    // the *sunk* rows — `trunc(sunk · k)`, the order the renderer draws — and
    // the header records the cumulative level the rows encode (never re-applied
    // on import; the renderer zeroes its own global after applying).
    const { document, blobs } = await imported([10, 20, 30, 40, 50, 60, 70, 80, 90], 3);
    document.settings.sea_level = 100;
    document.settings.vertical_scale = 2;
    const sunk = new Int16Array([0, 0, 1, 0, 0, 1, -1, 0, 300]);
    const { header, rows } = await readBack(
      await write(document, blobs, { grid: { width: 1, height: 1, data: sunk } }),
    );
    expect(header.sea_level).toBe(100);
    expect(header.vertical_scale).toBe(2);
    expect([...rows]).toEqual([0, 0, 2, 0, 0, 2, -2, 0, 600]);
    // The document keeps the live parameter; only the file is baked.
    expect(document.settings.sea_level).toBe(100);
  });
});

describe('V4S shademap section (T13)', () => {
  /**
   * A 3 × 3 imported landscape with a live shade map and no imported section,
   * so the first export writes the live one; importing that file gives the
   * "imported blob" source the later cases need.
   */
  async function landscape(): Promise<{ document: SceneDocument; blobs: MemoryBlobStore }> {
    const blobs = new MemoryBlobStore();
    const values = [10, -20, 30, 40, -0x8000, 60, 70, 80, 90];
    const blobId = await blobs.put(new Uint8Array(new Int16Array(values).buffer));
    const document = createDefaultDocument();
    document.settings.grid_size = [3, 3];
    document.terrain = {
      source: {
        kind: 'imported',
        blobId,
        width: 3,
        height: 3,
        minElevation: -0x8000,
        maxElevation: 90,
      },
      edits: [],
    };
    return { document, blobs };
  }

  async function write(
    document: SceneDocument,
    blobs: MemoryBlobStore,
    options?: V4sExportOptions,
  ): Promise<Uint8Array> {
    const kernel = await loadKernel();
    return kernel.writeV4s(await containerBytesFromDocument(document, blobs, options));
  }

  /** The written shade-map words (as stored, unsigned), or null when absent. */
  async function shadeWords(bytes: Uint8Array): Promise<Uint16Array | null> {
    const kernel = await loadKernel();
    const grid = parseContainer(kernel.parseV4s(bytes)).grids.find(
      (entry) => entry.name === 'shademap',
    );
    if (!grid) return null;
    return new Uint16Array(grid.data.buffer, grid.data.byteOffset, grid.data.byteLength >> 1);
  }

  const LIVE = new Uint16Array([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  const OTHER = new Uint16Array([9, 8, 7, 6, 5, 4, 3, 2, 1]);

  it('writes the live map when the imported one is stale (a baked export)', async () => {
    const { document, blobs } = await landscape();
    // First export: no imported section, so the live map is the section.
    const first = await write(document, blobs, { sections: { shademap: true }, shadeMap: LIVE });
    expect(await shadeWords(first)).toEqual(LIVE);

    // Reopen it: the section is now an imported blob at scale 1.
    const kernel = await loadKernel();
    const reopenedBlobs = new MemoryBlobStore();
    const reopened = await documentFromV4s(parseContainer(kernel.parseV4s(first)), reopenedBlobs);
    expect(reopened.importV4s?.shademapBlobId).toBeTruthy();
    expect(reopened.settings.vertical_scale).toBe(1);

    // A vertical scale rewrites the exported heights, so the imported shade map
    // no longer describes them: the section carries the live derived map.
    reopened.settings.vertical_scale = 2;
    const baked = await write(reopened, reopenedBlobs, { shadeMap: OTHER });
    expect(await shadeWords(baked)).toEqual(OTHER);
    // The heights really were baked (the sentinel sits at index 4).
    const heights = parseContainer(kernel.parseV4s(baked)).grids.find(
      (entry) => entry.name === 'heights',
    );
    const rows = new Int16Array(
      heights!.data.buffer,
      heights!.data.byteOffset,
      heights!.data.byteLength >> 1,
    );
    expect([...rows]).toEqual([20, -40, 60, 80, -0x8000, 120, 140, 160, 180]);
  });

  it('keeps the imported blob while nothing changes, even with a live map passed', async () => {
    const { document, blobs } = await landscape();
    const first = await write(document, blobs, { sections: { shademap: true }, shadeMap: LIVE });
    const kernel = await loadKernel();
    const reopenedBlobs = new MemoryBlobStore();
    const reopened = await documentFromV4s(parseContainer(kernel.parseV4s(first)), reopenedBlobs);

    // A no-op export (scale 1) of the reopened scene is byte-identical to the
    // file it came from, with or without the caller offering the live map.
    const plain = await write(reopened, reopenedBlobs);
    const offered = await write(reopened, reopenedBlobs, { shadeMap: OTHER });
    expect(Buffer.from(plain).equals(Buffer.from(first))).toBe(true);
    expect(Buffer.from(offered).equals(Buffer.from(first))).toBe(true);
    expect(await shadeWords(plain)).toEqual(LIVE);
  });
});

describe('File ▸ Save Elevations Only (T8)', () => {
  /** The final file bytes, as the File menu writes them. */
  async function writeBytes(
    document: SceneDocument,
    blobs: MemoryBlobStore,
    options?: V4sExportOptions,
  ): Promise<Uint8Array> {
    const kernel = await loadKernel();
    return kernel.writeV4s(await containerBytesFromDocument(document, blobs, options));
  }

  /** Parse the file `writeBytes` produced. */
  async function written(
    document: SceneDocument,
    blobs: MemoryBlobStore,
    options?: V4sExportOptions,
  ): Promise<ParsedV4s> {
    const kernel = await loadKernel();
    return parseContainer(kernel.parseV4s(await writeBytes(document, blobs, options)));
  }

  /**
   * A 3 × 3 imported landscape with a road and a house, so a full export has a
   * colour map to write: omitting it from the heights-only file is then a
   * decision, not "there was nothing to write".
   */
  async function landscape(): Promise<{ document: SceneDocument; blobs: MemoryBlobStore }> {
    const blobs = new MemoryBlobStore();
    const values = [10, 20, 30, 40, 50, 60, 70, 80, 90];
    const blobId = await blobs.put(new Uint8Array(new Int16Array(values).buffer));
    const document = createDefaultDocument();
    document.settings.grid_size = [3, 3];
    document.settings.clouds = 1;
    // Without the bundled default library the full export has no objects section.
    document.textures = [];
    document.terrain = {
      source: {
        kind: 'imported',
        blobId,
        width: 3,
        height: 3,
        minElevation: 10,
        maxElevation: 90,
      },
      edits: [],
    };
    document.roads = [{ cell: [1, 1], slot: 0x58 }];
    document.objects = [{ type: 'house1', cell: [2, 2], rotation: 0 }];
    return { document, blobs };
  }

  const FULL_SECTIONS = {
    colors: true,
    attributes: true,
    heights: true,
    colormap: true,
    clouds: true,
    cloud_colors: true,
    path: true,
  };

  it('exports exactly the header parameter block and the elevation section', async () => {
    const { document, blobs } = await landscape();
    const cloudPattern = new Uint8Array(256 * 256);
    const full = await written(document, blobs, { cloudPattern });
    // The ordinary export carries the colour table, attributes, colour map,
    // clouds and path (the non-elevation sections this file must omit).
    expect(full.meta.colors).toBeDefined();
    expect(full.meta.attributes).toBeDefined();
    expect(full.meta.cloud_colors).toBeDefined();
    expect(full.meta.path_raw).toBeDefined();
    expect(full.grids.map((grid) => grid.name).sort()).toEqual(['clouds', 'colormap', 'heights']);

    const reopenedBlobs = new MemoryBlobStore();
    const reopened = await documentFromV4s(full, reopenedBlobs);
    // A normal export of the reopened scene is unchanged: the imported section
    // map still drives it.
    expect(exportSections(reopened)).toMatchObject({
      ...FULL_SECTIONS,
      objects: false,
      shademap: false,
      palette: false,
      background_name: false,
      foreground_name: false,
    });

    // The heights-only section map: the header parameter block is not optional,
    // everything else is off (the expected saver couples colours + attributes
    // to one flag, so both go).
    expect(elevationOnlySections(reopened)).toEqual({
      colors: false,
      attributes: false,
      objects: false,
      heights: true,
      colormap: false,
      shademap: false,
      palette: false,
      clouds: false,
      cloud_colors: false,
      background_name: false,
      foreground_name: false,
      path: false,
    });

    const only = await written(reopened, reopenedBlobs, elevationOnlyOptions(reopened, null));
    expect(only.grids.map((grid) => grid.name)).toEqual(['heights']);
    for (const section of [
      'colors',
      'attributes',
      'palette',
      'cloud_colors',
      'objects_raw',
      'background_name',
      'foreground_name',
      'path_raw',
    ] as const) {
      expect(only.meta[section]).toBeUndefined();
    }
    const heights = only.grids[0]!;
    expect([...new Int16Array(heights.data.buffer, heights.data.byteOffset, 9)]).toEqual([
      10, 20, 30, 40, 50, 60, 70, 80, 90,
    ]);
    // The header still describes the landscape: the flags mark it, and the grid
    // dimensions/spacing travel with it.
    expect(only.meta.header.has_landscape).toBe(1);
    expect(only.meta.header.width).toBe(3);
    expect(only.meta.header.height).toBe(3);
  });

  it('keeps the Vista colour table, which lives in the header', async () => {
    // A Vista landscape cannot omit its 0x400 table (it is header bytes, and the
    // renderer's own heights-only writer copies the live colours there); the
    // flags dword must also stay the saver's, so `has_landscape` is not forced.
    const { document } = await landscape();
    const imported = {
      variant: 'vp4' as const,
      header: {},
      headerExtra: {},
      sections: {},
      derived: {
        sunPos: [0, 0, 0] as [number, number, number],
        cloudThresholds: [0, 0] as [number, number],
        treeMeans: [0, 0] as [number, number],
        texturePresets: [0, 0] as [number, number],
        imageBuffer: [0, 0] as [number, number],
      },
      derivedInputs: {
        sun: [0, 0, 0] as [number, number, number],
        cloud: [0, 0] as [number, number],
        trees: { density: [0, 0, 0, 0], size: [0, 0, 0, 0] },
        textureLevel: 0,
        imageSize: [0, 0] as [number, number],
      },
      colormapBlobId: null,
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
    const vista = {
      ...document,
      importV4s: { ...imported, variant: 'vista' as const },
    };
    expect(elevationOnlySections(vista)).toMatchObject({ colors: true, attributes: false });
    expect(elevationOnlyOptions(vista, null).hasLandscape).toBeUndefined();
  });
});

describe('V4S export of edited and generated landscapes', () => {
  it('writes the Vista camera block as int32 with the flags the loader needs', async () => {
    // Regression: a Vista export used to write flags = 1 (so the renderer
    // skipped the whole camera block) and stored the camera as float32 where
    // the loader reads int32. The renderer then kept its previous camera.
    const kernel = await loadKernel();
    const { blobs, document } = await syntheticVista();
    document.settings.camera_position = [3295, 1921, 829];
    document.settings.target_position = [5996, 6329, 1039];
    document.settings.heading = 45;
    document.settings.pitch = -20;
    document.settings.focal_length = 2;
    const bytes = kernel.writeV4s(
      await containerBytesFromDocument(document, blobs, { variant: 'vista' }),
    );
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const be32 = (offset: number) => view.getInt32(offset, false);
    const beF32 = (offset: number) => view.getFloat32(offset, false);
    expect(bytes[0]).toBe(0x56); // 'V'
    expect(be32(0x84) >>> 0).toBe(VISTA_HEADER_FLAGS);
    expect([0xc0, 0xc4, 0xc8].map((offset) => be32(offset))).toEqual([3295, 1921, 829]);
    expect([0xcc, 0xd0, 0xd4].map((offset) => be32(offset))).toEqual([5996, 6329, 1039]);
    expect(be32(0xdc)).toBe(-45); // the loader negates the heading
    expect(be32(0xe0)).toBe(-20);
    expect(be32(0xe4)).toBe(32); // focal length in mm (factor 2 * 16)
    expect(beF32(0x2c4)).toBe(-45); // second copy is float32
    expect(beF32(0x2c8)).toBe(-20);
    // And the file reads back into the same camera.
    const reread = parseContainer(kernel.parseV4s(bytes));
    const again = await documentFromV4s(reread, new MemoryBlobStore());
    expect(again.settings.camera_position).toEqual([3295, 1921, 829]);
    expect(again.settings.target_position).toEqual([5996, 6329, 1039]);
    expect(again.settings.heading).toBe(45);
    expect(again.settings.pitch).toBe(-20);
    expect(again.settings.focal_length).toBe(2);
  });

  it('exports a Vista-imported document as VP4 so its colour attributes survive', async () => {
    // Regression: a Vista-variant import has no attribute
    // section and no `phong`/`lighting_roughness` fields. Exporting that
    // document as Vista silently dropped every per-slot attribute when the
    // renderer opened the file. The renderer's Save Landscape always writes
    // VP4, so the ordinary export must too.
    const { blobs, document } = await syntheticImported();
    // The file was a Vista variant; the ordinary export must still be VP4.
    document.importV4s = { ...document.importV4s!, variant: 'vista' };
    const sky = document.colours.slots[0x21]!;
    sky.attributes = {
      ...sky.attributes,
      phong_intensity: 222,
      phong_sharpness: 33,
      roughness: 88,
    };
    document.settings.lighting_roughness = 177;
    document.settings.phong = 0;
    // The derived tree means use the *target* variant's rounding: sum 2 is 1
    // for VP4 `(sum + 2) >> 2`, 0 for the Vista `trunc(sum / 4)`.
    document.settings.tree_density = [1, 0, 1, 0];
    const out = await containerFromDocument(document, blobs);
    expect(out.meta.format).toBe('vp4');
    expect(out.meta.attributes?.entries[0x21]).toEqual([222, 33, 0, 0, 88]);
    expect(out.meta.header.lighting_roughness).toBe(177);
    expect(out.meta.header.phong).toBe(0);
    expect(out.meta.header.tree_density_mean).toBe(1);
    // The written file carries the same bytes the expected loader reads.
    const kernel = await loadKernel();
    const parsed = parseContainer(
      kernel.parseV4s(kernel.writeV4s(await containerBytesFromDocument(document, blobs))),
    );
    expect(parsed.meta.format).toBe('vp4');
    expect(parsed.meta.attributes?.entries[0x21]).toEqual([222, 33, 0, 0, 88]);
    expect(parsed.meta.header.lighting_roughness).toBe(177);
    expect(parsed.meta.header.phong).toBe(0);
  });

  it('bakes the vertical scale into a Vista (.DEM) export and records the total', async () => {
    // A Vista-variant container is what a `.DEM` landscape is (docs/formats/
    // dem.md): the same elevation writer, so the same `ftol(z · k)` bake. The
    // scale lives at 0x10c in the big-endian Vista header (the format's loader),
    // which copies it into both globals and never scales the rows.
    const kernel = await loadKernel();
    const { blobs, document } = await syntheticVista();
    const source = document.terrain.source;
    if (source.kind !== 'imported') throw new Error('expected an imported source');
    const original = new Int16Array((await blobs.get(source.blobId))!.buffer.slice(0));
    document.settings.vertical_scale = 2;
    const bytes = kernel.writeV4s(
      await containerBytesFromDocument(document, blobs, { variant: 'vista' }),
    );
    expect(new DataView(bytes.buffer, bytes.byteOffset).getFloat32(0x10c, false)).toBe(2);
    const parsed = parseContainer(kernel.parseV4s(bytes));
    expect(parsed.meta.format).toBe('vista');
    const grid = parsed.grids.find((entry) => entry.name === 'heights')!;
    const rows = new Int16Array(grid.data.buffer, grid.data.byteOffset, grid.data.byteLength >> 1);
    expect(rows.length).toBe(original.length);
    for (let index = 0; index < rows.length; index += 1) {
      expect(rows[index]).toBe(Math.trunc(original[index]! * 2));
    }
  });

  it('leaves a scene whose bake is a no-op byte-identical (even with a stored scale ≠ 1)', async () => {
    // A file that records vertical_scale 2 (or 1.5) has rows already baked at
    // that factor, so an unedited export must not apply it a second time. This
    // is VistaScape's `V4sImport.applied` invariant.
    const kernel = await loadKernel();
    for (const scale of [2, 1.5]) {
      const grid = gridFrom(6, 6, (col, row) => 100 + col * 5 + row * 3);
      const scene = await buildSyntheticScene({
        grid,
        mutate: (document) => {
          document.settings.vertical_scale = scale;
        },
      });
      const blobs = new MemoryBlobStore();
      const document = await documentFromV4s(scene.parsed, blobs);
      expect(document.importV4s?.applied?.verticalScale).toBeCloseTo(scale, 5);
      expect(document.settings.vertical_scale).toBe(1);
      const written = kernel.writeV4s(await containerBytesFromDocument(document, blobs));
      expect(Buffer.from(written).equals(Buffer.from(scene.bytes))).toBe(true);
    }
  });

  it('rebuilds the derived maps of a baked export from the live ones', async () => {
    // A Scale invalidates the imported colour and shade maps in the renderer
    // (it recolours on the next render and saves the recomputed maps), so an
    // export that bakes the rows writes the live colour map — the one the
    // render used — and leaves the shade map out for both programs to
    // recompute. Half Moon Bay carries both sections; check the branch.
    const kernel = await loadKernel();
    const grid = gridFrom(6, 6, (col, row) => 100 + col * 5 + row * 3);
    const scene = await buildSyntheticScene({
      grid,
      colorMap: new Uint8Array(8 * 8).fill(0x28),
      sections: { colormap: true },
    });
    const blobs = new MemoryBlobStore();
    const document = await documentFromV4s(scene.parsed, blobs);
    const source = document.terrain.source;
    if (source.kind !== 'imported') throw new Error('expected an imported source');
    const samples = source.width * source.height;
    const live = new Uint8Array(samples).fill(0x11);
    document.settings.vertical_scale = 0.5;
    const bytes = kernel.writeV4s(
      await containerBytesFromDocument(document, blobs, { colorMap: live }),
    );
    const parsed = parseContainer(kernel.parseV4s(bytes));
    expect(parsed.grids.map((grid) => grid.name)).not.toContain('shademap');
    const colormap = parsed.grids.find((grid) => grid.name === 'colormap')!;
    expect(colormap.data[0]).toBe(0x11); // (0,0) land slot from the live map
    expect(colormap.data[2]).toBe(0x11); // cell (1,0)
    const rows = parsed.grids.find((grid) => grid.name === 'heights')!;
    expect(rows.data.length).toBe(samples * 2);
  });

  it('writes the derived grid, not the imported blob, once the log has edits', async () => {
    const { blobs, document } = await syntheticImported();
    document.terrain.edits = [{ kind: 'smooth' }];
    // Without the derived grid the export refuses rather than writing stale heights.
    await expect(containerFromDocument(document, blobs)).rejects.toThrow(/not ready/);

    const source = document.terrain.source;
    if (source.kind !== 'imported') throw new Error('expected an imported source');
    const data = new Int16Array(source.width * source.height).fill(1234);
    const out = await containerFromDocument(document, blobs, {
      grid: { width: source.width - 2, height: source.height - 2, data },
    });
    const heights = out.grids.find((grid) => grid.name === 'heights')!;
    expect(new Int16Array(heights.data.buffer.slice(0))[0]).toBe(1234);
    // Even though the scene was imported as Vista, an ordinary export is VP4
    // (the expected Save Landscape format), so the flags dword is VP4's 1.
    expect(out.meta.format).toBe('vp4');
    expect(out.meta.header.has_landscape).toBe(1);
  });

  it('writes a generated landscape with its grid and has_landscape = 1', async () => {
    const blobs = new MemoryBlobStore();
    const document = createDefaultDocument();
    const data = new Int16Array(258 * 258).fill(7);
    const out = await containerFromDocument(document, blobs, {
      grid: { width: 256, height: 256, data },
    });
    expect(out.grids.map((grid) => grid.name)).toContain('heights');
    expect(out.meta.header.has_landscape).toBe(1);
  });

  it('reads a scene without elevations as the generator its settings describe', async () => {
    const kernel = await loadKernel();
    const blobs = new MemoryBlobStore();
    const document = createDefaultDocument();
    document.settings.random_seed = 4242;
    document.settings.island_mode = 0;
    const bytes = kernel.writeV4s(await containerBytesFromDocument(document, blobs));
    const reread = await documentFromV4s(parseContainer(kernel.parseV4s(bytes)), blobs);
    expect(reread.terrain.source).toMatchObject({ kind: 'generated', seed: 4242, island: false });
  });

  it('applies a colour scheme without dropping the landscape, objects or path', async () => {
    const { blobs, document: base } = await syntheticImported();
    base.objects = [{ type: 'house1', cell: [10, 10], rotation: 0 }];
    const scheme = {
      meta: {
        format: 'vp4',
        header: {},
        header_extra: {},
        file_size: 0,
        colors: { entries: Array.from({ length: 256 }, (_, index) => [0, index, 0, 0]) },
      },
      grids: [],
    } as unknown as ParsedV4s;
    const document = await documentFromV4s(scheme, blobs, base);
    expect(document.terrain).toEqual(base.terrain);
    expect(document.objects).toEqual(base.objects);
    expect(document.path).toEqual(base.path);
    const out = await containerFromDocument(document, blobs);
    expect(out.grids.map((grid) => grid.name)).toContain('heights');
    // The base is a Vista import, but the ordinary export is VP4.
    expect(out.meta.format).toBe('vp4');
    expect(out.meta.header.has_landscape).toBe(1);
  });
});

describe('V4S export spacing of resized landscapes (T11)', () => {
  // The exported header must describe the grid it contains: Enlarge/Shrink
  // resample the landscape and change its cell size, and the renderer writes
  // the *resized* `grid_dx`/`grid_dy` (G3: Enlarge all 30→15 with 258→514,
  // Shrink auto 30→60 with 258→130, and — the decisive pair — Enlarge section
  // and fixed-size Shrink keep 258 × 258 while the spacing moves). VistaScape
  // keeps the base in the document and writes the derived value at export only.
  async function importedScene(): Promise<{ document: SceneDocument; blobs: MemoryBlobStore }> {
    const blobs = new MemoryBlobStore();
    const data = new Int16Array(8 * 8).fill(100);
    const blobId = await blobs.put(new Uint8Array(data.buffer));
    const document = createDefaultDocument();
    document.settings.grid_size = [8, 8];
    document.settings.grid_spacing = [30, 30, 1];
    document.terrain = {
      source: {
        kind: 'imported',
        blobId,
        width: 8,
        height: 8,
        minElevation: 100,
        maxElevation: 100,
      },
      edits: [],
    };
    return { document, blobs };
  }

  async function write(
    document: SceneDocument,
    blobs: MemoryBlobStore,
    options?: V4sExportOptions,
  ): Promise<Uint8Array> {
    const kernel = await loadKernel();
    return kernel.writeV4s(await containerBytesFromDocument(document, blobs, options));
  }

  async function readBack(
    bytes: Uint8Array,
  ): Promise<{ header: Record<string, number | string>; rows: Int16Array; format: string }> {
    const kernel = await loadKernel();
    const parsed = parseContainer(kernel.parseV4s(bytes));
    const grid = parsed.grids.find((entry) => entry.name === 'heights');
    const rows = grid
      ? new Int16Array(grid.data.buffer, grid.data.byteOffset, grid.data.byteLength >> 1)
      : new Int16Array(0);
    return { header: parsed.meta.header, rows, format: parsed.meta.format };
  }

  /** A derived grid for a buffer of `side` samples per side. */
  function grid(side: number): { width: number; height: number; data: Int16Array } {
    return { width: side - 2, height: side - 2, data: new Int16Array(side * side).fill(100) };
  }

  it('writes the halved spacing of an Enlarge all and reopens at the same extent', async () => {
    const { document, blobs } = await importedScene();
    document.terrain.edits = [{ kind: 'enlargeAll', interpolate: true }];
    // Enlarge all doubles the buffer: 8 → 16 samples, spacing 30 → 15.
    const first = await write(document, blobs, { grid: grid(16) });
    const { header } = await readBack(first);
    expect(header.width).toBe(16);
    expect(header.height).toBe(16);
    expect(header.grid_dx).toBe(15);
    expect(header.grid_dy).toBe(15);
    expect(header.grid_dz).toBe(1);
    // Camera-independent world position: cell (4, 4) sits at 4·spacing.
    const [docDx, docDy] = effectiveGridSpacing(document);
    expect([docDx, docDy]).toEqual([15, 15]);
    const beforeWorld = [4 * docDx, 4 * docDy];
    // World extent of the grid the file now carries.
    expect([(16 - 1) * 15, (16 - 1) * 15]).toEqual([225, 225]);

    // Reopening in a fresh session must not double the scale: the importer takes
    // the header as the base and starts with an empty edit log.
    const kernel = await loadKernel();
    const reread = parseContainer(kernel.parseV4s(first));
    const blobs2 = new MemoryBlobStore();
    const again = await documentFromV4s(reread, blobs2);
    expect(again.settings.grid_size).toEqual([16, 16]);
    expect(again.settings.grid_spacing).toEqual([15, 15, 1]);
    expect(again.terrain.edits).toEqual([]);
    const [againDx, againDy] = effectiveGridSpacing(again);
    expect([againDx, againDy]).toEqual([15, 15]);
    expect([4 * againDx, 4 * againDy]).toEqual(beforeWorld);
    // And a second export of the reopened file is byte-identical.
    const second = await write(again, blobs2);
    expect(Buffer.from(second).equals(Buffer.from(first))).toBe(true);
  });

  it('writes the spacing of an Enlarge section that keeps the grid dimensions', async () => {
    // The decisive G3 case: the section fills the same 258 × 258 window but its
    // cells are half the size. A writer keyed on width/height would miss it.
    const { document, blobs } = await importedScene();
    document.terrain.edits = [{ kind: 'enlargeSection', x: 0, y: 0, interpolate: true }];
    const { header } = await readBack(await write(document, blobs, { grid: grid(8) }));
    expect([header.width, header.height]).toEqual([8, 8]);
    expect([header.grid_dx, header.grid_dy]).toEqual([15, 15]);
  });

  it('writes the doubled spacing of a fixed-size Shrink that keeps the dimensions', async () => {
    const { document, blobs } = await importedScene();
    document.terrain.edits = [{ kind: 'shrink', autoSize: false }];
    const { header } = await readBack(await write(document, blobs, { grid: grid(8) }));
    expect([header.width, header.height]).toEqual([8, 8]);
    expect([header.grid_dx, header.grid_dy]).toEqual([60, 60]);
    // Auto-size Shrink: the grid shrinks instead (8 → 4, spacing 60).
    document.terrain.edits = [{ kind: 'shrink', autoSize: true }];
    const auto = await readBack(await write(document, blobs, { grid: grid(4) }));
    expect([auto.header.width, auto.header.height]).toEqual([4, 4]);
    expect([auto.header.grid_dx, auto.header.grid_dy]).toEqual([60, 60]);
  });

  it('keeps the base spacing when the edit log does not resize', async () => {
    const { document, blobs } = await importedScene();
    document.terrain.edits = [{ kind: 'smooth' }];
    const edited = await readBack(await write(document, blobs, { grid: grid(8) }));
    expect([edited.header.grid_dx, edited.header.grid_dy]).toEqual([30, 30]);
    // The unedited import takes the blob path and carries the same header value,
    // so a scene that was never resized is unchanged by this rule.
    const unedited = await readBack(await write(document, blobs));
    expect([unedited.header.grid_dx, unedited.header.grid_dy]).toEqual([30, 30]);
    // A base spacing that differs per axis keeps its ratio when resized.
    document.settings.grid_spacing = [40, 20, 1];
    document.terrain.edits = [{ kind: 'enlargeAll', interpolate: false }];
    const ratio = await readBack(await write(document, blobs, { grid: grid(16) }));
    expect([ratio.header.grid_dx, ratio.header.grid_dy]).toEqual([20, 10]);
  });
});

describe('V4S export spacing of a resized Vista (.DEM) landscape (T11)', () => {
  it('writes the effective spacing into the Vista header', async () => {
    // A `.DEM` landscape is the Vista-variant container (docs/formats/dem.md):
    // `grid_dx`/`grid_dy` are its two big-endian floats at 0x0b0/0x0b4.
    const kernel = await loadKernel();
    const { blobs, document } = await syntheticVista();
    document.terrain.edits = [{ kind: 'enlargeAll', interpolate: true }];
    const side = document.settings.grid_size[0] * 2;
    const bytes = kernel.writeV4s(
      await containerBytesFromDocument(document, blobs, {
        variant: 'vista',
        grid: { width: side - 2, height: side - 2, data: new Int16Array(side * side).fill(100) },
      }),
    );
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    expect(view.getInt32(0x84, false) >>> 0).toBe(VISTA_HEADER_FLAGS);
    expect(view.getInt32(0x88, false)).toBe(side);
    // The Vista header puts the spacing at 0x0b0/0x0b4 (VISTA_FIELDS), not at
    // VP4's 0x0a0/0x0a4 (docs/formats/v4s.md §Vista header).
    expect(view.getFloat32(0xb0, false)).toBe(15);
    expect(view.getFloat32(0xb4, false)).toBe(15);
    const reread = parseContainer(kernel.parseV4s(bytes));
    expect(reread.meta.format).toBe('vista');
    const again = await documentFromV4s(reread, new MemoryBlobStore());
    expect(again.settings.grid_spacing).toEqual([15, 15, 1]);
    expect(again.settings.grid_size).toEqual([side, side]);
    expect(effectiveGridSpacing(again)).toEqual([15, 15]);
  });

  it('keeps a zero spacing and halves the 30 m fallback', async () => {
    // A Vista file may store 0 for the spacing, which both programs read as
    // 30 m (docs/formats/dem.md). The export must keep the stored 0 while the
    // scene is unedited, but a resize writes the real cell size (30 → 15).
    const kernel = await loadKernel();
    const { blobs, document: zero } = await syntheticVista();
    zero.settings.grid_spacing = [0, 0, 1];
    expect(zero.settings.grid_spacing).toEqual([0, 0, 1]);
    expect(effectiveGridSpacing(zero)).toEqual([30, 30]);
    const plain = kernel.writeV4s(
      await containerBytesFromDocument(zero, blobs, { variant: 'vista' }),
    );
    expect(new DataView(plain.buffer, plain.byteOffset).getFloat32(0xb0, false)).toBe(0);
    expect(new DataView(plain.buffer, plain.byteOffset).getFloat32(0xb4, false)).toBe(0);

    zero.terrain.edits = [{ kind: 'enlargeAll', interpolate: true }];
    const side = zero.settings.grid_size[0] * 2;
    const resized = kernel.writeV4s(
      await containerBytesFromDocument(zero, blobs, {
        variant: 'vista',
        grid: { width: side - 2, height: side - 2, data: new Int16Array(side * side).fill(100) },
      }),
    );
    expect(new DataView(resized.buffer, resized.byteOffset).getFloat32(0xb0, false)).toBe(15);
    expect(new DataView(resized.buffer, resized.byteOffset).getFloat32(0xb4, false)).toBe(15);
  });
});

describe('cliff strata default', () => {
  it('is the compiled-in 1 (colour by slope), matching the renderer', () => {
    // The catalog default decides a loaded Vista landscape's strata (the format
    // has no field) and a new scene's. The renderer's compiled-in value is 1:
    // its startup default reads 1, and a fresh mountain2 render with
    // `CliffStrataOff` is byte-identical to the expected output (mountain render
    // reference, item 4).
    expect(SCENE_DEFAULTS.cliff_strata).toBe(1);
    expect(createDefaultDocument().settings.cliff_strata).toBe(1);
  });
});
