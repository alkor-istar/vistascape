import * as Comlink from 'comlink';

import {
  GRID_SIZES,
  type GeneratedSource,
  type LakeOptions,
  type RiverOptions,
  type SeaLevelResult,
  type WaterToolGrid,
  type TerrainEdit,
  type TerrainGrid,
} from '@/scene/terrain';

import init, {
  brush,
  cancel,
  carve,
  cloud_from_landscape,
  cloud_noise,
  cloud_pattern,
  cloud_table,
  color_map,
  decode_texture_blob,
  decode_texture_image,
  enlarge_all,
  enlarge_section,
  erode,
  expand_path,
  export_ascii_z,
  export_dxf,
  export_grd,
  fractalize,
  generate,
  height_grid_from_values,
  house_instances,
  house_templates,
  init_panic_hook,
  make_lake,
  make_river,
  parse_cld,
  parse_height_data,
  parse_texture_table,
  parse_v4s,
  ocean_tile,
  ping,
  refine_terrain,
  thermal_erode,
  hydraulic_erode,
  release_cancel_token,
  sea_level,
  shade_map,
  shrink,
  smooth,
  smudge,
  star_map,
  sky_luts,
  terrain_analysis,
  strata_pattern,
  stretch,
  tree_instances,
  tree_extra_instances,
  tree_placement,
  texture_mips,
  tree_templates,
  vertical_scale,
  offset_heights,
  version,
  wave_heights,
  write_cld,
  write_v4s,
  type TerrainGrid as WasmGrid,
} from './pkg/vistascape_kernel.js';

/**
 * The kernel worker: owns the WASM instance and exposes plain async functions
 * to the main thread through Comlink.
 *
 * Rules for later milestones (port-plan §2):
 *  - every call is a pure function over typed arrays: input buffers in,
 *    output buffers out, no hidden state;
 *  - results are returned with `Comlink.transfer` so large grids are moved,
 *    not copied; the wasm handles' `take_*()` accessors move the Rust `Vec`
 *    out instead of cloning it (api.rs), so the only copy left is the one the
 *    generated glue makes out of linear memory;
 *  - a grid-taking call may *take ownership* of the caller's input grid
 *    (`transferInput`): the reply then also carries the input buffer back, so
 *    the caller can reattach it. `KernelClient.privateGrid` is the only way to
 *    mark a grid as takeable, and only a private copy is ever taken — the live
 *    grid the renderer and the topo map read is never detached;
 *  - the worker never touches the DOM.
 */
const ready: Promise<unknown> = init().then(() => {
  if (import.meta.env.DEV) init_panic_hook();
});

/** Elevation export formats (docs/formats/dem.md). */
export type ElevationFormat = 'ascii-z' | 'grd' | 'dxf';

/** The terrain analysis inputs besides the grid (`terrain/analysis.rs`). */
export interface TerrainAnalysisParams {
  /** Effective cell spacing in metres, x (columns) and y (rows). */
  spacingX: number;
  spacingY: number;
  /** The render-time vertical scale (metres per stored unit). */
  verticalScale: number;
  /** Also bake the terrain AO and the eight horizon angles (two more layers). */
  horizon?: boolean;
}

/** Progress/cancellation options for the long kernel calls. */
export interface KernelRunOptions {
  /** Called with a 0..1 fraction while the kernel works. */
  onProgress?: (fraction: number) => void;
  /** Cancellation token; `cancelGeneration(token)` stops the call. */
  token?: number;
}

/** `applyEdit`'s options: a run's plus the edit's side outputs. */
export interface EditRunOptions extends KernelRunOptions {
  /**
   * Receives a `hydraulicErosion` edit's **deposition map** (one `u8` per
   * buffer sample, `(height+2)·(width+2)`, 1/32 m of net deposit per unit;
   * `kernel/src/terrain/erosion.rs`) once the edit has finished, before
   * `applyEdit` resolves. Never called for the other kinds.
   */
  onDeposition?: (deposition: Uint8Array) => void;
}

/** One mip-level record of a `.V4S` texture-table entry (docs/architecture.md rule 1). */
export interface TextureLevelRecord {
  width: number;
  height: number;
  /** Level 0 only: the allocation size in bytes (`w·h·6`); 0 elsewhere. */
  size: number;
  /** Level 0: the blob's file offset. Levels ≥ 1: the offset inside the blob. */
  offset: number;
}

/** One decoded entry of the 256-slot texture table. */
export interface TextureTableEntry {
  /** The enable flag; the renderer stores the slot index here, not 1. */
  flag: number;
  /** The Deformation value (default 100; road slots 0). */
  deform: number;
  /** The file name as typed; empty means the slot is unused. */
  name: string;
  levels: TextureLevelRecord[];
}

/** A decoded texture image: RGBA8, top-down. */
export interface DecodedTextureImage {
  width: number;
  height: number;
  pixels: Uint8Array;
}

/** A modern height-data import at the worker boundary (`formats/heightdata`). */
export interface ParsedHeightGrid {
  /** Working width; the imported source stores `width + 2` samples. */
  width: number;
  height: number;
  /** The `(height+2)×(width+2)` int16 buffer, row-major. */
  data: Int16Array;
  /** The kernel's JSON metadata (spacing, origin, range, warnings). */
  meta: string;
}

/** A nine-level mip chain: the level sizes plus the levels' pixels concatenated. */
export interface TextureMipChain {
  widths: Uint32Array;
  heights: Uint32Array;
  pixels: Uint8Array;
}

/** Geometry the GRD/DXF writers need (cell spacing and int32 origins). */
export interface ExportOptions {
  cellX: number;
  cellY: number;
  originX?: number;
  originY?: number;
  originZ?: number;
  overlap?: boolean;
  maxPolygons?: number;
}

/**
 * One camera-path control node (`0x28` bytes; docs/formats/v4s.md §Path).
 * Distances are metres, `speed` is cm per frame; every field but x/y/z may be
 * omitted and takes the kernel's default.
 */
export interface PathNode {
  x: number;
  y: number;
  z: number;
  /** Look-at x — meaningful only when `targetState` is 1. */
  targetX?: number;
  targetY?: number;
  targetZ?: number;
  /** Per-node speed in cm per frame (defaults to the global speed). */
  speed?: number;
  /** 0 none, 1 set, 2 = un-set (the Unset tool keeps the xyz). */
  targetState?: number;
  /** Signed frame count of a full 360° roll (+ = clockwise). */
  roll?: number;
  rollAux?: number;
}

/**
 * The path settings block (`0x50` bytes, docs/architecture.md rule 2). The
 * defaults are the renderer's startup Jet preset.
 */
export interface PathSettings {
  count?: number;
  /** "Avoid terrain" for air paths (no UI control). */
  avoid?: number;
  closedRuntime?: number;
  /** 0 = Bezier, 1 = B-spline (default), 2 = Catmull-Rom (port extension). */
  spline?: number;
  /** Closed loop. */
  closed?: number;
  /** 2 = air (default), 3 = ground vehicle. */
  type?: number;
  /** Pitch on. */
  pitchOn?: number;
  /** Global speed in cm per frame (the Bezier path reads only this). */
  speed?: number;
  /** Bank coefficient. */
  bank?: number;
  nodeHeight?: number;
  /** Smoothness. */
  smooth?: number;
  extraPitch?: number;
  /** Ground clearance in metres. */
  clearance?: number;
  zoom?: number;
}

/** A path-expansion request: the document's nodes plus the grid ground paths read. */
export interface ExpandPathRequest {
  nodes: PathNode[];
  settings?: PathSettings;
  /** Cell spacing in metres. */
  cellX: number;
  cellY: number;
  /** Elevation buffer; unused by air paths but always supplied by the app. */
  grid: TerrainGrid;
}

/**
 * Read the wasm grid handle into a plain object and free it. `take_data()`
 * *moves* the samples out of the handle (no Rust-side clone); the `Int16Array`
 * it returns is a fresh buffer the generated glue copied out of linear memory,
 * so it can be transferred.
 */
function toPlain(grid: WasmGrid): TerrainGrid {
  const width = grid.width;
  const height = grid.height;
  const plain: TerrainGrid = { width, height, data: grid.take_data() };
  grid.free();
  return plain;
}

function transferGrid(grid: TerrainGrid): TerrainGrid {
  return Comlink.transfer(grid, [grid.data.buffer as ArrayBuffer]);
}

/**
 * The reply of a grid-taking call: the result plus, when the call took
 * ownership of the caller's input grid (`transferInput`), that grid's buffer.
 *
 * Both are moved. The input buffer is the one the caller posted, so sending it
 * back costs no copy, and it is always a different buffer from the result's
 * (every result is built from a fresh Rust `Vec`); the `Set` guards the
 * transfer list against a duplicate anyway, which the structured clone would
 * reject.
 */
export interface GridReply<T> {
  result: T;
  /** The caller's input grid buffer; `null` when the call did not take it. */
  input: ArrayBuffer | null;
}

function gridReply<T>(
  result: T,
  input: ArrayBuffer | null,
  buffers: readonly ArrayBuffer[],
): GridReply<T> {
  const reply: GridReply<T> = { result, input };
  const moved = new Set<ArrayBuffer>(buffers);
  if (input) moved.add(input);
  return Comlink.transfer(reply, [...moved]);
}

/** `applyEdit`'s reply: a grid reply plus the edit's deposition map, if any. */
export interface EditReply extends GridReply<TerrainGrid> {
  /** A `hydraulicErosion` edit's deposition map (`EditRunOptions.onDeposition`); null otherwise. */
  deposition: Uint8Array | null;
}

/**
 * A generation-lane job's progress callback and cancellation token
 * (`KernelRunOptions`, unpacked: Comlink proxies a function argument, not one
 * nested in an object).
 */
interface KernelJob {
  token: number;
  onProgress?: (fraction: number) => void;
}

/**
 * Run one edit in the kernel. The short kinds ignore `job`; a long-running
 * kind (listed in `editLanes.ts`) passes `job.token, job.onProgress` as the
 * export's last two arguments, e.g.
 * `return some_edit(data, width, height, …, seed, job.token, job.onProgress);`
 * (`refine` is the first such case).
 */
function applyEditToWasm(
  grid: TerrainGrid,
  seed: number,
  edit: TerrainEdit,
  job: KernelJob,
): WasmGrid {
  const { width, height, data } = grid;
  switch (edit.kind) {
    case 'fractalize':
      return fractalize(data, width, height, edit.roughness, edit.divisor, seed);
    case 'stretch':
      return stretch(
        data,
        width,
        height,
        edit.divisor,
        edit.valley.effect,
        edit.valley.width,
        edit.valley.strength,
        edit.valley.cellX,
        edit.valley.cellY,
      );
    case 'smooth':
      return smooth(data, width, height);
    case 'erode':
      return erode(data, width, height, edit.iterations, seed);
    case 'enlargeAll':
      return enlarge_all(data, width, height, edit.interpolate);
    case 'enlargeSection':
      return enlarge_section(data, width, height, edit.x, edit.y, edit.interpolate);
    case 'shrink':
      return shrink(data, width, height, edit.autoSize);
    case 'brush':
      return brush(data, width, height, edit.brush === 'raise' ? 0 : 1, edit.col, edit.row);
    case 'smudge':
      return smudge(data, width, height, toCellPairs(edit.cells));
    case 'verticalScale':
      return vertical_scale(data, width, height, edit.factor);
    case 'offset':
      return offset_heights(data, width, height, edit.metres);
    case 'refine':
      return refine_terrain(
        data,
        width,
        height,
        edit.factor,
        edit.smoothness,
        edit.peakSharpness,
        edit.detail,
        edit.decay,
        edit.steep,
        edit.ridged,
        edit.spacing,
        seed,
        job.token,
        job.onProgress,
      );
    case 'thermalErosion':
      return thermal_erode(
        data,
        width,
        height,
        edit.iterations,
        edit.talusDeg,
        edit.rate,
        edit.spacing,
        job.token,
        job.onProgress,
      );
    case 'hydraulicErosion':
      return hydraulic_erode(
        data,
        width,
        height,
        edit.droplets,
        edit.inertia,
        edit.capacity,
        edit.strength,
        edit.deposition,
        edit.evaporation,
        edit.radius,
        edit.spacing,
        seed,
        job.token,
        job.onProgress,
      );
    case 'carve':
      return carve(data, width, height, Int32Array.from(edit.cells));
    case 'water':
      // The water marks live in the colour-map overlay, not in the heights.
      return carve(data, width, height, new Int32Array(0));
  }
}

/** Take a wasm `WaterToolGrid` out (no copies) and free the handle. */
function takeWaterTool(result: {
  take_heights(): Int16Array;
  take_slots(): Uint8Array;
  steps: number;
  free(): void;
}): WaterToolGrid {
  const steps = result.steps;
  const heights = result.take_heights();
  const slots = result.take_slots();
  result.free();
  return { heights, slots, steps };
}

/** Take a wasm `TextureMips` handle out (no copies) and free it. */
function takeMipChain(mips: {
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

function toCellPairs(cells: readonly { col: number; row: number }[]): Uint32Array {
  const pairs = new Uint32Array(cells.length * 2);
  cells.forEach((cell, index) => {
    pairs[index * 2] = cell.col;
    pairs[index * 2 + 1] = cell.row;
  });
  return pairs;
}

const api = {
  /** Kernel version string (from `Cargo.toml`). */
  async version(): Promise<string> {
    await ready;
    return version();
  },

  /** Echo a buffer back. Proves the transfer path end to end. */
  async ping(buffer: Uint8Array): Promise<Uint8Array> {
    await ready;
    const echoed = ping(buffer);
    return Comlink.transfer(echoed, [echoed.buffer as ArrayBuffer]);
  },

  /**
   * Generate a fractal grid (driver ).
   *
   * `onProgress` is a separate argument on purpose: Comlink can proxy a
   * function argument, but not a function nested inside an object.
   */
  async generate(
    source: GeneratedSource,
    onProgress?: (fraction: number) => void,
    token = 0,
  ): Promise<TerrainGrid> {
    await ready;
    try {
      const grid = generate(
        source.seed,
        GRID_SIZES[source.size],
        source.roughness,
        source.featureSize,
        source.island,
        token,
        onProgress,
      );
      return transferGrid(toPlain(grid));
    } finally {
      if (token !== 0) release_cancel_token(token);
    }
  },

  /**
   * Apply one edit-log entry to a grid (`seed` reseeds Roughen/Erode).
   *
   * `onProgress` and `token` are used by the long-running kinds only
   * (`editLanes.ts`), which the client sends to the generation lane; like
   * `generate`, the token is released when the call ends.
   */
  async applyEdit(
    grid: TerrainGrid,
    seed: number,
    edit: TerrainEdit,
    transferInput = false,
    onProgress?: (fraction: number) => void,
    token = 0,
  ): Promise<EditReply> {
    await ready;
    try {
      const input = transferInput ? (grid.data.buffer as ArrayBuffer) : null;
      const wasm = applyEditToWasm(grid, seed, edit, { token, onProgress });
      // The deposition map is moved out before `toPlain` frees the handle.
      const deposition = edit.kind === 'hydraulicErosion' ? wasm.take_deposition() : null;
      const result = toPlain(wasm);
      const buffers = [result.data.buffer as ArrayBuffer];
      if (deposition) buffers.push(deposition.buffer as ArrayBuffer);
      if (input) buffers.push(input);
      const reply: EditReply = { result, input, deposition };
      return Comlink.transfer(reply, [...new Set(buffers)]);
    } finally {
      if (token !== 0) release_cancel_token(token);
    }
  },

  /**
   * Expand the camera path into one point per animation frame
   * (docs/architecture.md rules 3–10).
   *
   * The returned array is **12 float32 per point**, interleaved:
   * `x, y, z, bank, heading, pitch, targetX, targetY, targetZ, hasTarget,
   * segment, 0` (the last slot is reserved). Fewer than 4 nodes expand to
   * nothing, and the point count is capped at 9999 like the renderer.
   *
   * `token` is accepted for symmetry with `generate` but ignored: the
   * expansion is a sub-millisecond pure function, so there is nothing to
   * cancel and no progress to report.
   */
  async expandPath(request: ExpandPathRequest, _token = 0): Promise<Float32Array> {
    await ready;
    const { width, height, data } = request.grid;
    const floats = expand_path(
      JSON.stringify({
        nodes: request.nodes,
        settings: request.settings ?? {},
        cellX: request.cellX,
        cellY: request.cellY,
      }),
      data,
      width,
      height,
    );
    return Comlink.transfer(floats, [floats.buffer as ArrayBuffer]);
  },

  /** Export the grid as ASCII Z, GRD or DXF text (docs/formats/dem.md). */
  async exportElevations(
    grid: TerrainGrid,
    format: ElevationFormat,
    options: ExportOptions,
    transferInput = false,
  ): Promise<GridReply<string>> {
    await ready;
    const input = transferInput ? (grid.data.buffer as ArrayBuffer) : null;
    const { width, height, data } = grid;
    let text: string;
    switch (format) {
      case 'ascii-z':
        text = export_ascii_z(data, width, height);
        break;
      case 'grd':
        text = export_grd(
          data,
          width,
          height,
          options.cellX,
          options.cellY,
          options.originX ?? 0,
          options.originY ?? 0,
        );
        break;
      case 'dxf':
        text = export_dxf(
          data,
          width,
          height,
          options.cellX,
          options.cellY,
          options.originX ?? 0,
          options.originY ?? 0,
          options.originZ ?? 0,
          options.overlap ?? true,
          options.maxPolygons ?? 65_536,
        );
        break;
    }
    return gridReply(text, input, []);
  },

  /**
   * The surface colour map (slots, one byte per buffer sample). `overlay` is
   * the sea-level edit's water/beach slots, empty for none.
   */
  async colorMap(
    grid: TerrainGrid,
    params: string,
    overlay: Uint8Array = new Uint8Array(0),
    transferInput = false,
  ): Promise<GridReply<Uint8Array>> {
    await ready;
    const input = transferInput ? (grid.data.buffer as ArrayBuffer) : null;
    const map = color_map(grid.data, grid.width, grid.height, params, overlay);
    return gridReply(map, input, [map.buffer as ArrayBuffer]);
  },

  /**
   * The sea-level edit (docs/architecture.md rule 6): the shifted heights plus
   * the water/beach slots. `seed` seeds the shore jitter's RNG.
   */
  async seaLevel(
    grid: TerrainGrid,
    sea: number,
    seed: number,
    transferInput = false,
  ): Promise<GridReply<SeaLevelResult>> {
    await ready;
    const input = transferInput ? (grid.data.buffer as ArrayBuffer) : null;
    const result = sea_level(grid.data, grid.width, grid.height, sea, seed);
    const heights = result.take_heights();
    const slots = result.take_slots();
    result.free();
    return gridReply({ heights, slots }, input, [
      heights.buffer as ArrayBuffer,
      slots.buffer as ArrayBuffer,
    ]);
  },

  /** Create lake (D7 §6.1/6.3): the edited heights and the lake's water slots. */
  async makeLake(
    grid: TerrainGrid,
    options: LakeOptions,
    transferInput = false,
  ): Promise<GridReply<WaterToolGrid>> {
    await ready;
    const input = transferInput ? (grid.data.buffer as ArrayBuffer) : null;
    const result = make_lake(
      grid.data,
      grid.width,
      grid.height,
      options.col,
      options.row,
      options.level,
      options.cellX,
      options.cellY,
      options.seed >>> 0,
    );
    const plain = takeWaterTool(result);
    return gridReply(plain, input, [
      plain.heights.buffer as ArrayBuffer,
      plain.slots.buffer as ArrayBuffer,
    ]);
  },

  /** Create river (D7 §6.2/6.3): the walker's heights and the river's water slots. */
  async makeRiver(
    grid: TerrainGrid,
    options: RiverOptions,
    transferInput = false,
  ): Promise<GridReply<WaterToolGrid>> {
    await ready;
    const input = transferInput ? (grid.data.buffer as ArrayBuffer) : null;
    const result = make_river(
      grid.data,
      grid.width,
      grid.height,
      options.water,
      options.col,
      options.row,
      options.cellX,
      options.cellY,
      options.seed >>> 0,
    );
    const plain = takeWaterTool(result);
    return gridReply(plain, input, [
      plain.heights.buffer as ArrayBuffer,
      plain.slots.buffer as ArrayBuffer,
    ]);
  },

  /** The wave height at every buffer sample, float32 row-major. */
  async waveHeights(
    grid: TerrainGrid,
    params: string,
    transferInput = false,
  ): Promise<GridReply<Float32Array>> {
    await ready;
    const input = transferInput ? (grid.data.buffer as ArrayBuffer) : null;
    const heights = wave_heights(grid.data, grid.width, grid.height, params);
    return gridReply(heights, input, [heights.buffer as ArrayBuffer]);
  },

  /**
   * The shade map (`shade | shadowed << 8`, one word per buffer sample).
   * `treeCodes`/`treeParams` add the tree shade stamp (docs/architecture.md rule 10);
   * `objects` (the document's `[col, row, code]` placements) adds the house
   * stamp (objects.md rule 9). Empty inputs leave the shade map untouched.
   */
  async shadeMap(
    grid: TerrainGrid,
    params: string,
    treeCodes?: Uint8Array,
    treeParams?: string,
    objects?: Int32Array,
    transferInput = false,
  ): Promise<GridReply<Uint16Array>> {
    await ready;
    const input = transferInput ? (grid.data.buffer as ArrayBuffer) : null;
    const map = shade_map(
      grid.data,
      grid.width,
      grid.height,
      params,
      treeCodes ?? new Uint8Array(0),
      treeParams ?? '',
      objects ?? new Int32Array(0),
    );
    return gridReply(map, input, [map.buffer as ArrayBuffer]);
  },

  /**
   * The tree placement map (one object code per cell). With `colorParams`
   * the kernel places from the pre-cliff colour map it builds from the grid
   * and `overlay`; without, it reads `colorMap` as is. `storedCodes` is a
   * loaded scene's stored auto-tree map, drawn verbatim (TR12).
   */
  async treePlacement(
    grid: TerrainGrid,
    colorMap: Uint8Array,
    params: string,
    colorParams = '',
    overlay: Uint8Array = new Uint8Array(0),
    storedCodes: Uint8Array = new Uint8Array(0),
    transferInput = false,
    wetness: Uint8Array = new Uint8Array(0),
  ): Promise<GridReply<Uint8Array>> {
    await ready;
    const input = transferInput ? (grid.data.buffer as ArrayBuffer) : null;
    const codes = tree_placement(
      grid.data,
      grid.width,
      grid.height,
      colorMap,
      params,
      colorParams,
      overlay,
      storedCodes,
      wetness,
    );
    return gridReply(codes, input, [codes.buffer as ArrayBuffer]);
  },

  /** The per-tree instance records. */
  async treeInstances(
    grid: TerrainGrid,
    codes: Uint8Array,
    params: string,
    transferInput = false,
  ): Promise<GridReply<Float32Array>> {
    await ready;
    const input = transferInput ? (grid.data.buffer as ArrayBuffer) : null;
    const instances = tree_instances(grid.data, grid.width, grid.height, codes, params);
    return gridReply(instances, input, [instances.buffer as ArrayBuffer]);
  },

  /** The extra instance records of multi-tree cells (zone density above 256). */
  async treeExtraInstances(
    grid: TerrainGrid,
    colorMap: Uint8Array,
    codes: Uint8Array,
    params: string,
    colorParams = '',
    overlay: Uint8Array = new Uint8Array(0),
    transferInput = false,
  ): Promise<GridReply<Float32Array>> {
    await ready;
    const input = transferInput ? (grid.data.buffer as ArrayBuffer) : null;
    const instances = tree_extra_instances(
      grid.data,
      grid.width,
      grid.height,
      colorMap,
      codes,
      params,
      colorParams,
      overlay,
    );
    return gridReply(instances, input, [instances.buffer as ArrayBuffer]);
  },

  /** The packed mesh templates. */
  async treeTemplates(params: string): Promise<Float32Array> {
    await ready;
    const packed = tree_templates(params);
    return Comlink.transfer(packed, [packed.buffer as ArrayBuffer]);
  },

  /** The per-house instance records: `[col, row, code]` triples in. */
  async houseInstances(
    grid: TerrainGrid,
    objects: Int32Array,
    params: string,
    transferInput = false,
  ): Promise<GridReply<Float32Array>> {
    await ready;
    const input = transferInput ? (grid.data.buffer as ArrayBuffer) : null;
    const instances = house_instances(grid.data, grid.width, grid.height, objects, params);
    return gridReply(instances, input, [instances.buffer as ArrayBuffer]);
  },

  /** The packed house templates. */
  async houseTemplates(): Promise<Float32Array> {
    await ready;
    const packed = house_templates();
    return Comlink.transfer(packed, [packed.buffer as ArrayBuffer]);
  },

  /** The 256-entry strata pattern table (constant for the session). */
  async strataPattern(): Promise<Uint8Array> {
    await ready;
    const table = strata_pattern();
    return Comlink.transfer(table, [table.buffer as ArrayBuffer]);
  },

  /** The 10 000-entry star table (`x,y,z` i16, pad, `r,g,b`). */
  async starMap(seed: number): Promise<Uint8Array> {
    await ready;
    const map = star_map(seed);
    return Comlink.transfer(map, [map.buffer as ArrayBuffer]);
  },

  /**
   * The physical sky's transmittance and multi-scattering tables, RGBA
   * binary16 texels (`kernel/src/sky.rs`).
   */
  async skyLuts(
    atmosphere: number[],
    transmittanceWidth: number,
    transmittanceHeight: number,
    multiScatterSize: number,
  ): Promise<Uint16Array> {
    await ready;
    const halves = sky_luts(
      new Float32Array(atmosphere),
      transmittanceWidth,
      transmittanceHeight,
      multiScatterSize,
    );
    return Comlink.transfer(halves, [halves.buffer as ArrayBuffer]);
  },

  /**
   * One FFT ocean tile (`kernel/src/ocean.rs`): three interleaved RG planes
   * of `size²` texels — slopes, (height, Jacobian), horizontal displacement.
   */
  async oceanTile(params: number[], seed: number): Promise<Float32Array> {
    await ready;
    const tile = ocean_tile(new Float64Array(params), seed >>> 0);
    return Comlink.transfer(tile, [tile.buffer as ArrayBuffer]);
  },

  /**
   * The terrain analysis layers (`kernel/src/terrain/analysis.rs`):
   * `AUX_LAYERS` RGBA8 layers of `(height+2)·(width+2)` texels. A
   * generation-lane job like `generate`: `token` cancels it, and the token is
   * released when the call ends. The grid is cloned, never moved.
   */
  async terrainAnalysis(
    grid: TerrainGrid,
    params: TerrainAnalysisParams,
    water: Uint8Array | null,
    deposition: Uint8Array | null,
    onProgress?: (fraction: number) => void,
    token = 0,
  ): Promise<Uint8Array> {
    await ready;
    try {
      const layers = terrain_analysis(
        grid.data,
        grid.width,
        grid.height,
        params.spacingX,
        params.spacingY,
        params.verticalScale,
        water ?? new Uint8Array(0),
        deposition ?? new Uint8Array(0),
        params.horizon ?? false,
        token,
        onProgress,
      );
      return Comlink.transfer(layers, [layers.buffer as ArrayBuffer]);
    } finally {
      if (token !== 0) release_cancel_token(token);
    }
  },

  /** The 256-entry cloud density → colour table, as `R,G,B,A`. */
  async cloudTable(
    coverage: number,
    sharpness: number,
    edgeBrightness: number,
    rgb: [number, number, number],
  ): Promise<Uint8Array> {
    await ready;
    const table = cloud_table(coverage, sharpness, edgeBrightness, rgb[0], rgb[1], rgb[2]);
    return Comlink.transfer(table, [table.buffer as ArrayBuffer]);
  },

  /** A generated cloud density bitmap, 256 × 256 bytes row-major. */
  async cloudPattern(size: number, seed: number): Promise<Uint8Array> {
    await ready;
    const pattern = cloud_pattern(size, seed);
    return Comlink.transfer(pattern, [pattern.buffer as ArrayBuffer]);
  },

  /** The volumetric clouds' tileable 3D noise: `size³` RGBA8 voxels, x fastest. */
  async cloudNoise(size: number, seed: number): Promise<Uint8Array> {
    await ready;
    const noise = cloud_noise(size, seed);
    return Comlink.transfer(noise, [noise.buffer as ArrayBuffer]);
  },

  /** The dialog's *Landscape -> Cloud* conversion, rule 7.5. */
  async cloudFromLandscape(
    grid: TerrainGrid,
    minElevation: number,
    maxElevation: number,
    transferInput = false,
  ): Promise<GridReply<Uint8Array>> {
    await ready;
    const input = transferInput ? (grid.data.buffer as ArrayBuffer) : null;
    const pattern = cloud_from_landscape(
      grid.data,
      grid.width,
      grid.height,
      minElevation,
      maxElevation,
    );
    return gridReply(pattern, input, [pattern.buffer as ArrayBuffer]);
  },

  /** Decode the PCX image the bundled `Cloud/*.cld` samples are (not the
   * expected 64 KiB raw `.CLD` load path). */
  async parseCld(data: Uint8Array): Promise<Uint8Array> {
    await ready;
    const pixels = parse_cld(data);
    return Comlink.transfer(pixels, [pixels.buffer as ArrayBuffer]);
  },

  /** Encode a 256 × 256 density bitmap as that PCX image. */
  async writeCld(pixels: Uint8Array): Promise<Uint8Array> {
    await ready;
    const bytes = write_cld(pixels);
    return Comlink.transfer(bytes, [bytes.buffer as ArrayBuffer]);
  },

  /**
   * The 256-entry texture table that starts a `.V4S` "objects" section
   * (docs/formats/v4s.md §Textures section). The input is copied, not
   * transferred: the caller keeps the section to decode its blobs.
   */
  async parseTextureTable(data: Uint8Array): Promise<TextureTableEntry[]> {
    await ready;
    return JSON.parse(parse_texture_table(data)) as TextureTableEntry[];
  },

  /** Decode a BMP/TGA/PCX texture image (PNG/JPEG/WebP are the browser's). */
  async decodeTextureImage(data: Uint8Array, ext: string): Promise<DecodedTextureImage> {
    await ready;
    const image = decode_texture_image(data, ext);
    const out = { width: image.width, height: image.height, pixels: image.take_pixels() };
    image.free();
    return Comlink.transfer(out, [out.pixels.buffer as ArrayBuffer]);
  },

  /** The nine-level mip chain of an RGBA8 image. */
  async textureMips(data: Uint8Array, width: number, height: number): Promise<TextureMipChain> {
    await ready;
    const mips = texture_mips(data, width, height);
    const out = takeMipChain(mips);
    return Comlink.transfer(out, [
      out.widths.buffer as ArrayBuffer,
      out.heights.buffer as ArrayBuffer,
      out.pixels.buffer as ArrayBuffer,
    ]);
  },

  /**
   * One slot's embedded pixels from a `.V4S` "objects" section: the table at
   * the start, then the blobs in slot order. `sectionStart` is the file offset
   * the section was read from (level 0's record holds a file offset).
   */
  async decodeTextureBlob(
    data: Uint8Array,
    slot: number,
    sectionStart: number,
  ): Promise<TextureMipChain> {
    await ready;
    const mips = decode_texture_blob(data, slot, sectionStart);
    const out = takeMipChain(mips);
    return Comlink.transfer(out, [
      out.widths.buffer as ArrayBuffer,
      out.heights.buffer as ArrayBuffer,
      out.pixels.buffer as ArrayBuffer,
    ]);
  },

  /** Ask the running generation-lane job (a generation or a long edit) with this token to stop. */
  async cancelGeneration(token: number): Promise<void> {
    await ready;
    cancel(token);
  },

  /**
   * Parse a `.V4S`/`.SCM`/Vista `.DEM` file into the scene container
   * (4-byte JSON length + JSON meta + grid payloads; see `scene/v4s.ts`).
   */
  async parseV4s(data: Uint8Array): Promise<Uint8Array> {
    await ready;
    const container = parse_v4s(data);
    return Comlink.transfer(container, [container.buffer as ArrayBuffer]);
  },

  /** Serialise a scene container back to `.V4S`/`.SCM`/Vista `.DEM` bytes. */
  async writeV4s(container: Uint8Array): Promise<Uint8Array> {
    await ready;
    const bytes = write_v4s(container);
    return Comlink.transfer(bytes, [bytes.buffer as ArrayBuffer]);
  },

  /** Parse an ESRI ASCII grid or USGS ASCII DEM into the imported grid. */
  async parseHeightData(
    data: Uint8Array,
    format: 'esri-ascii' | 'usgs-ascii',
  ): Promise<ParsedHeightGrid> {
    await ready;
    const parsed = parse_height_data(data, format);
    const samples = parsed.take_data();
    const result: ParsedHeightGrid = {
      width: parsed.width,
      height: parsed.height,
      data: samples,
      meta: parsed.meta,
    };
    parsed.free();
    return Comlink.transfer(result, [samples.buffer as ArrayBuffer]);
  },

  /** Convert float metres (row 0 = south) into the imported grid. */
  async heightGridFromValues(
    values: Float32Array,
    width: number,
    height: number,
    cellX: number,
    cellY: number,
    originX: number,
    originY: number,
  ): Promise<ParsedHeightGrid> {
    await ready;
    const parsed = height_grid_from_values(values, width, height, cellX, cellY, originX, originY);
    const samples = parsed.take_data();
    const result: ParsedHeightGrid = {
      width: parsed.width,
      height: parsed.height,
      data: samples,
      meta: parsed.meta,
    };
    parsed.free();
    return Comlink.transfer(result, [samples.buffer as ArrayBuffer]);
  },
};

/** Shape of the worker API as seen by `Comlink.wrap` on the main thread. */
export type KernelWorkerApi = typeof api;

Comlink.expose(api);
