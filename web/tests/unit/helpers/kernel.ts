/**
 * Test harness for the Rust/WASM kernel.
 *
 * The kernel is loaded straight from `src/kernel/pkg` (no worker) with a
 * compiled `WebAssembly.Module`, so the format tests run in Node. Build it
 * first (`npm run build:kernel:dev`; `npm test` does it for you).
 */
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import type { TextureMipChain, TextureTableEntry } from '@/kernel/client';
import type { TerrainEdit, TerrainGrid, TerrainKernel, WaterToolGrid } from '@/scene/terrain';

export interface TestKernel {
  parseV4s(data: Uint8Array): Uint8Array;
  writeV4s(container: Uint8Array): Uint8Array;
  /** The 256-entry texture table at the start of a `.V4S` "objects" section. */
  parseTextureTable(data: Uint8Array): TextureTableEntry[];
  /** One slot's embedded pixels from that section, read at file offset `sectionStart`. */
  decodeTextureBlob(data: Uint8Array, slot: number, sectionStart: number): TextureMipChain;
  /** The nine-level mip chain of RGBA8 pixels. */
  textureMips(data: Uint8Array, width: number, height: number): TextureMipChain;
  /**
   * Expand a camera path (M10): 12 float32 per point, see `kernel/api.rs`.
   * `paramsJson` is `{nodes, settings, cellX, cellY}`; an air path ignores the
   * grid, for which an empty 2×2 buffer (`new Int16Array(4), 0, 0`) is enough.
   */
  expandPath(paramsJson: string, data: Int16Array, width: number, height: number): Float32Array;
  /** ASCII Z elevation export; rows `0..=height`, cols `0..=width`. */
  exportAsciiZ(data: Int16Array, width: number, height: number): string;
  /** The tree placement map; `storedCodes` draws a loaded map verbatim. */
  treePlacement(
    data: Int16Array,
    width: number,
    height: number,
    colorMap: Uint8Array,
    params: string,
    colorParams?: string,
    overlay?: Uint8Array,
    storedCodes?: Uint8Array,
    wetness?: Uint8Array,
  ): Uint8Array;
  /** The per-tree instance records. */
  treeInstances(
    data: Int16Array,
    width: number,
    height: number,
    codes: Uint8Array,
    params: string,
  ): Float32Array;
  /**
   * The Cloud Texture dialog's *Landscape -> Cloud* conversion: a 256 × 256
   * density bitmap from the working grid and the stored range.
   */
  cloudFromLandscape(
    data: Int16Array,
    width: number,
    height: number,
    minElevation: number,
    maxElevation: number,
  ): Uint8Array;
  version(): string;
}

/** Take a wasm `TextureMips` handle out into plain arrays and free it. */
function takeMips(mips: {
  take_widths(): Uint32Array;
  take_heights(): Uint32Array;
  take_pixels(): Uint8Array;
  free(): void;
}): TextureMipChain {
  const out = {
    widths: mips.take_widths(),
    heights: mips.take_heights(),
    pixels: mips.take_pixels(),
  };
  mips.free();
  return out;
}

const WASM_PATH = fileURLToPath(
  new URL('../../../src/kernel/pkg/vistascape_kernel_bg.wasm', import.meta.url),
);

let ready: Promise<TestKernel> | null = null;

/** Load (once) and return the kernel's format functions. */
export async function loadKernel(): Promise<TestKernel> {
  if (!existsSync(WASM_PATH)) {
    throw new Error(`kernel is not built (${WASM_PATH}) — run npm run build:kernel:dev`);
  }
  ready ??= (async () => {
    const glue = await import('@/kernel/pkg/vistascape_kernel.js');
    const module = new WebAssembly.Module(readFileSync(WASM_PATH));
    await glue.default({ module_or_path: module });
    return {
      parseV4s: glue.parse_v4s,
      writeV4s: glue.write_v4s,
      parseTextureTable: (data) =>
        JSON.parse(glue.parse_texture_table(data)) as TextureTableEntry[],
      decodeTextureBlob: (data, slot, sectionStart) =>
        takeMips(glue.decode_texture_blob(data, slot, sectionStart)),
      textureMips: (data, width, height) => takeMips(glue.texture_mips(data, width, height)),
      expandPath: (paramsJson, data, width, height) =>
        glue.expand_path(paramsJson, data, width, height),
      exportAsciiZ: (data, width, height) => glue.export_ascii_z(data, width, height),
      treePlacement: (
        data,
        width,
        height,
        colorMap,
        params,
        colorParams = '',
        overlay = new Uint8Array(0),
        storedCodes = new Uint8Array(0),
        wetness = new Uint8Array(0),
      ) =>
        glue.tree_placement(
          data,
          width,
          height,
          colorMap,
          params,
          colorParams,
          overlay,
          storedCodes,
          wetness,
        ),
      treeInstances: (data, width, height, codes, params) =>
        glue.tree_instances(data, width, height, codes, params),
      cloudFromLandscape: (data, width, height, minElevation, maxElevation) =>
        glue.cloud_from_landscape(data, width, height, minElevation, maxElevation),
      version: glue.version,
    };
  })();
  return ready;
}

/**
 * The terrain calls of the real kernel, as the `TerrainKernel` the terrain
 * runtime takes (no worker): the sea level, the water tools and the edits the
 * water tests replay (`carve`, `water`, `smooth`). Anything else throws.
 */
export async function loadTerrainKernel(): Promise<TerrainKernel> {
  await loadKernel();
  const glue = await import('@/kernel/pkg/vistascape_kernel.js');
  const plain = (grid: {
    width: number;
    height: number;
    take_data(): Int16Array;
    free(): void;
  }): TerrainGrid => {
    const out = { width: grid.width, height: grid.height, data: grid.take_data() };
    grid.free();
    return out;
  };
  const tool = (result: {
    take_heights(): Int16Array;
    take_slots(): Uint8Array;
    steps: number;
    free(): void;
  }): WaterToolGrid => {
    const out = { heights: result.take_heights(), slots: result.take_slots(), steps: result.steps };
    result.free();
    return out;
  };
  return {
    async generate(): Promise<TerrainGrid> {
      throw new Error('the test terrain kernel does not generate');
    },
    async applyEdit(grid, _seed, edit: TerrainEdit): Promise<TerrainGrid> {
      const { width, height, data } = grid;
      switch (edit.kind) {
        case 'carve':
          return plain(glue.carve(data, width, height, Int32Array.from(edit.cells)));
        case 'water':
          return plain(glue.carve(data, width, height, new Int32Array(0)));
        case 'smooth':
          return plain(glue.smooth(data, width, height));
        default:
          throw new Error(`the test terrain kernel does not apply ${edit.kind}`);
      }
    },
    async seaLevel(grid, sea, seed) {
      const result = glue.sea_level(grid.data, grid.width, grid.height, sea, seed);
      const out = { heights: result.take_heights(), slots: result.take_slots() };
      result.free();
      return out;
    },
    async makeLake(grid, options) {
      return tool(
        glue.make_lake(
          grid.data,
          grid.width,
          grid.height,
          options.col,
          options.row,
          options.level,
          options.cellX,
          options.cellY,
          options.seed >>> 0,
        ),
      );
    },
    async makeRiver(grid, options) {
      return tool(
        glue.make_river(
          grid.data,
          grid.width,
          grid.height,
          options.water,
          options.col,
          options.row,
          options.cellX,
          options.cellY,
          options.seed >>> 0,
        ),
      );
    },
  };
}
