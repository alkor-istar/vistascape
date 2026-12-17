/**
 * `uTerrainAux`: the per-grid derived data the terrain fragment reads, as one
 * RGBA8 `TEXTURE_2D_ARRAY` (Enhanced `terrainAux`, define `TERRAIN_AUX`).
 *
 * It is the terrain fragment's **16th and last texture unit**
 * ({@link TERRAIN_AUX_UNIT}); later Enhanced features add *layers* or use
 * spare *channels* here instead of new samplers (the sampler budget,
 * `tests/unit/render-sampler-budget.test.ts`).
 *
 * ## Tiling
 *
 * Tiled exactly like the height texture (`heightTexture.ts`): 1024² tiles,
 * tile `(tx, ty)` owns samples `[tx·1024, tx·1024 + 1024)` × likewise, and the
 * tile index is `ty·tilesX + tx`. An analysis layer `l` stacks after the
 * previous ones, so the array layer is `l·tilesX·tilesY + ty·tilesX + tx`
 * ({@link auxArrayLayer}); the shader's `auxAt(cell, l)` mirrors it. Integer
 * lookups only (`texelFetch`, NEAREST): a filtered fetch would bleed across
 * tile seams, so a consumer interpolates itself where it needs to.
 *
 * ## Channels (`kernel/src/terrain/analysis.rs`)
 *
 * | layer.channel | content | decode (byte `b`) |
 * | --- | --- | --- |
 * | 0.R | flow: specific catchment area (m) | `2^(b/8)` |
 * | 0.G | topographic wetness index `ln(a/tan β)` | `b/8 − 2` |
 * | 0.B | mean curvature (1/m, + convex) | {@link decodeCurvature} |
 * | 0.A | terrain AO (cosine-weighted sky visibility; horizon bake) | `b/255`; 255 without the bake |
 * | 1.R | deposition (m): the hydraulic erosion's map, else a curvature × flow proxy | `b/32` |
 * | 1.G | water depth (reserved: the water milestone) | 0 until then |
 * | 1.B | slope `tan β` | `b/(255 − b)` |
 * | 1.A | profile curvature (1/m, + convex) | {@link decodeCurvature} |
 *
 * | 2.RGBA | horizon sine towards E, NE, N, NW (horizon bake) | `sin h = b/255`, `h ≥ 0` |
 * | 3.RGBA | horizon sine towards W, SW, S, SE (horizon bake) | likewise |
 *
 * Layers 2–3 exist only with the horizon bake (Enhanced `terrainAo`, and
 * later the cascaded shadows' far field; `HORIZON_CONSUMERS` in
 * `scene/terrainAnalysis.ts`). Direction `k` is the lattice step
 * {@link HORIZON_DIRECTIONS}`[k]`; the horizon is measured from the
 * horizontal, so a sun at elevation `e` towards direction `k` is behind
 * terrain when `sin e < b/255`. Layers 4 and up are free; a producer that
 * appends layers raises {@link TerrainAuxMaps.layers} and the upload follows.
 */
import { HEIGHT_TILE_SIZE } from './heightTexture';

/** The fixed texture unit of `uTerrainAux` (units 0–14 are taken). */
export const TERRAIN_AUX_UNIT = 15;

/** Layers the terrain analysis fills (the kernel's `AUX_LAYERS`). */
export const ANALYSIS_LAYERS = 2;

/** Layers the horizon bake appends (the kernel's `horizon::HORIZON_LAYERS`). */
export const HORIZON_LAYERS = 2;

/**
 * The horizon directions as lattice steps `(dc, dr)` (+row is north): E, NE,
 * N, NW, W, SW, S, SE (the kernel's `horizon::DIRECTIONS`). Direction `k`
 * is in layer `ANALYSIS_LAYERS + (k >> 2)`, channel `k & 3`.
 */
export const HORIZON_DIRECTIONS: readonly (readonly [number, number])[] = Object.freeze([
  [1, 0],
  [1, 1],
  [0, 1],
  [-1, 1],
  [-1, 0],
  [-1, -1],
  [0, -1],
  [1, -1],
] as const);

/** The curvature that encodes as `128 ± 63.5`, 1/m (the kernel's `CURVATURE_SCALE`). */
export const CURVATURE_SCALE = 0.01;

/** The analysis layers of one derived grid (`scene/terrainAnalysis.ts`). */
export interface TerrainAuxMaps {
  /** Cache key: grid state key + vertical scale + sea level + spacing. */
  key: string;
  /** The derived grid the layers describe (identity: stale when it changes). */
  grid: { width: number; height: number };
  width: number;
  height: number;
  /** RGBA8 layers in `data`, each `(height+2)·(width+2)·4` bytes, layer-major. */
  layers: number;
  data: Uint8Array;
  /** Where the deposition channel came from. */
  deposition: 'erosion' | 'proxy';
}

/** Decode a signed curvature byte (1/m). */
export function decodeCurvature(byte: number): number {
  const y = (byte - 128) / 127;
  return (CURVATURE_SCALE * y) / (1 - Math.abs(y));
}

/** One inspectable channel. */
export interface AuxChannel {
  id: AnalysisChannel;
  label: string;
  layer: number;
  /** 0..3 = R, G, B, A. */
  channel: number;
  /** Signed around 128 (shown with a diverging ramp). */
  signed: boolean;
  /** The physical value of a byte. */
  decode: (byte: number) => number;
}

export type AnalysisChannel =
  'flow' | 'wetness' | 'curvature' | 'ao' | 'deposition' | 'slope' | 'profileCurvature';

/** The Analysis view's choice: a channel or nothing. */
export type AnalysisView = 'off' | AnalysisChannel;

/** The channel table (the module comment's layout), in menu order. */
export const AUX_CHANNELS: readonly AuxChannel[] = Object.freeze([
  { id: 'flow', label: 'Flow', layer: 0, channel: 0, signed: false, decode: (b) => 2 ** (b / 8) },
  {
    id: 'wetness',
    label: 'Wetness',
    layer: 0,
    channel: 1,
    signed: false,
    decode: (b) => b / 8 - 2,
  },
  {
    id: 'curvature',
    label: 'Curvature (mean)',
    layer: 0,
    channel: 2,
    signed: true,
    decode: decodeCurvature,
  },
  {
    // Only with the horizon bake (Enhanced `terrainAo`); 255 (white) without it.
    id: 'ao',
    label: 'Ambient occlusion',
    layer: 0,
    channel: 3,
    signed: false,
    decode: (b) => b / 255,
  },
  {
    id: 'deposition',
    label: 'Deposition',
    layer: 1,
    channel: 0,
    signed: false,
    decode: (b) => b / 32,
  },
  {
    id: 'slope',
    label: 'Slope',
    layer: 1,
    channel: 2,
    signed: false,
    decode: (b) => (b >= 255 ? Number.POSITIVE_INFINITY : b / (255 - b)),
  },
  {
    id: 'profileCurvature',
    label: 'Curvature (profile)',
    layer: 1,
    channel: 3,
    signed: true,
    decode: decodeCurvature,
  },
] satisfies AuxChannel[]);

/**
 * The `uAuxView` uniform for a view: `(mode, layer, channel)` with mode 0
 * off, 1 a sequential ramp, 2 a diverging ramp around 128.
 */
export function analysisViewUniform(view: AnalysisView): [number, number, number] {
  const entry = AUX_CHANNELS.find((channel) => channel.id === view);
  if (!entry) return [0, 0, 0];
  return [entry.signed ? 2 : 1, entry.layer, entry.channel];
}

/** Tiles across and down for a grid (the height texture's). */
export function auxTiles(width: number, height: number): { x: number; y: number } {
  return {
    x: Math.max(1, Math.ceil((width + 1) / HEIGHT_TILE_SIZE)),
    y: Math.max(1, Math.ceil((height + 1) / HEIGHT_TILE_SIZE)),
  };
}

/** The array layer of analysis layer `layer`, tile `(tx, ty)`. */
export function auxArrayLayer(
  layer: number,
  tx: number,
  ty: number,
  tiles: { x: number; y: number },
): number {
  return layer * tiles.x * tiles.y + ty * tiles.x + tx;
}

/**
 * Copy one tile of one analysis layer into `staging` (`1024²·4` bytes, a
 * full tile-wide row stride). Returns the copied extent; 0×0 for a tile
 * outside the working area.
 */
export function packAuxTile(
  maps: Pick<TerrainAuxMaps, 'width' | 'height' | 'data'>,
  layer: number,
  tx: number,
  ty: number,
  staging: Uint8Array,
): { width: number; height: number } {
  const size = HEIGHT_TILE_SIZE;
  const stride = maps.width + 2;
  const layerBytes = stride * (maps.height + 2) * 4;
  const baseCol = tx * size;
  const baseRow = ty * size;
  const width = Math.max(0, Math.min(maps.width + 1, baseCol + size) - baseCol);
  const height = Math.max(0, Math.min(maps.height + 1, baseRow + size) - baseRow);
  for (let row = 0; row < height; row += 1) {
    const source = layer * layerBytes + ((baseRow + row) * stride + baseCol) * 4;
    staging.set(maps.data.subarray(source, source + width * 4), row * size * 4);
  }
  return { width, height };
}

/** The RGBA8 tile array behind `uTerrainAux`. */
export class TerrainAuxTexture {
  readonly texture: WebGLTexture;
  tilesX = 0;
  tilesY = 0;
  /** Analysis layers held (array layers = `layers · tilesX · tilesY`). */
  layers = 0;
  gridWidth = 0;
  gridHeight = 0;
  empty = true;

  private readonly gl: WebGL2RenderingContext;
  private staging: Uint8Array | null = null;

  constructor(gl: WebGL2RenderingContext) {
    this.gl = gl;
    const texture = gl.createTexture();
    if (!texture) throw new Error('cannot create the terrain aux texture');
    this.texture = texture;
  }

  /** Upload every layer; false when the array would exceed `maxLayers`. */
  upload(maps: TerrainAuxMaps, maxLayers: number): boolean {
    const gl = this.gl;
    const tiles = auxTiles(maps.width, maps.height);
    const arrayLayers = tiles.x * tiles.y * maps.layers;
    if (arrayLayers > maxLayers) return false;
    if (
      this.empty ||
      tiles.x !== this.tilesX ||
      tiles.y !== this.tilesY ||
      maps.layers !== this.layers
    ) {
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.texture);
      gl.texImage3D(
        gl.TEXTURE_2D_ARRAY,
        0,
        gl.RGBA8,
        HEIGHT_TILE_SIZE,
        HEIGHT_TILE_SIZE,
        arrayLayers,
        0,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        null,
      );
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      this.tilesX = tiles.x;
      this.tilesY = tiles.y;
      this.layers = maps.layers;
    }
    this.staging ??= new Uint8Array(HEIGHT_TILE_SIZE * HEIGHT_TILE_SIZE * 4);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.texture);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, HEIGHT_TILE_SIZE);
    for (let layer = 0; layer < maps.layers; layer += 1) {
      for (let ty = 0; ty < tiles.y; ty += 1) {
        for (let tx = 0; tx < tiles.x; tx += 1) {
          const extent = packAuxTile(maps, layer, tx, ty, this.staging);
          if (extent.width === 0 || extent.height === 0) continue;
          gl.texSubImage3D(
            gl.TEXTURE_2D_ARRAY,
            0,
            0,
            0,
            auxArrayLayer(layer, tx, ty, tiles),
            extent.width,
            extent.height,
            1,
            gl.RGBA,
            gl.UNSIGNED_BYTE,
            this.staging,
          );
        }
      }
    }
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
    this.gridWidth = maps.width;
    this.gridHeight = maps.height;
    this.empty = false;
    return true;
  }

  bind(unit: number): void {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.texture);
  }

  dispose(): void {
    this.gl.deleteTexture(this.texture);
  }
}
