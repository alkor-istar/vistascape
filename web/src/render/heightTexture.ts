/**
 * The elevation grid as a `TEXTURE_2D_ARRAY` of `R16I` tiles.
 *
 * The grid is int16 and up to 4097² samples, which does not fit one texture on
 * a 8192-limit device (and is wasteful on any device). It is split into 1024²
 * tiles stacked in the array's layers; the vertex shader maps a global sample
 * index to `(tile, local)` and `texelFetch`es it (integer textures must use
 * NEAREST and cannot be filtered, so the shader does the bilinear itself where
 * it needs to).
 *
 * Layout: `data[row·(width+2) + col]` (`scene/terrain.ts`), working samples
 * `0..width` × `0..height` (terrain.md rule 1). Tile `(tx, ty)` owns columns
 * `[tx·1024, tx·1024 + 1024)` and rows likewise, so every sample has exactly
 * one home and no overlap is needed — the plan's "+1 sample overlap" is
 * unnecessary because the shader computes the neighbour's tile instead of
 * offsetting inside one tile.
 */
import type { TerrainGrid } from '@/scene/terrain';

/** Samples per tile side. */
export const HEIGHT_TILE_SIZE = 1024;

/** A rectangle of grid samples, inclusive of `col1`/`row1`. */
export interface GridRect {
  col0: number;
  row0: number;
  col1: number;
  row1: number;
}

/** The full working area of a grid. */
export function fullGridRect(grid: Pick<TerrainGrid, 'width' | 'height'>): GridRect {
  return { col0: 0, row0: 0, col1: grid.width, row1: grid.height };
}

/**
 * The bounding box of the samples that differ between two grids of the same
 * size, or null when they are identical. Used to turn an edit into a partial
 * re-upload (a brush stroke touches a handful of texels, not 16 MB).
 */
export function diffGridRect(a: TerrainGrid, b: TerrainGrid): GridRect | null {
  if (a.width !== b.width || a.height !== b.height || a.data.length !== b.data.length) return null;
  const stride = a.width + 2;
  let col0 = Number.POSITIVE_INFINITY;
  let col1 = Number.NEGATIVE_INFINITY;
  let row0 = Number.POSITIVE_INFINITY;
  let row1 = Number.NEGATIVE_INFINITY;
  for (let row = 0; row <= a.height; row += 1) {
    const base = row * stride;
    for (let col = 0; col <= a.width; col += 1) {
      if (a.data[base + col] !== b.data[base + col]) {
        if (col < col0) col0 = col;
        if (col > col1) col1 = col;
        if (row < row0) row0 = row;
        if (row > row1) row1 = row;
      }
    }
  }
  if (col0 > col1) return null;
  return { col0, row0, col1, row1 };
}

/**
 * The int16 grid in a `TEXTURE_2D_ARRAY`. `upload` is a full re-upload;
 * `uploadRegion` re-uploads only the tiles a rectangle touches.
 */
export class HeightTexture {
  readonly texture: WebGLTexture;
  /** Tiles across, and total layers (`tilesX · tilesY`). */
  tilesX = 0;
  tilesY = 0;
  layers = 0;
  /** Grid working dimensions the texture currently holds. */
  gridWidth = 0;
  gridHeight = 0;
  /** True when nothing has been uploaded yet. */
  empty = true;

  private readonly gl: WebGL2RenderingContext;
  private staging: Int16Array;

  constructor(gl: WebGL2RenderingContext) {
    this.gl = gl;
    const texture = gl.createTexture();
    if (!texture) throw new Error('cannot create the height texture');
    this.texture = texture;
    this.staging = new Int16Array(HEIGHT_TILE_SIZE * HEIGHT_TILE_SIZE);
  }

  /** How many tiles a grid needs. */
  static tilesFor(grid: Pick<TerrainGrid, 'width' | 'height'>): { x: number; y: number } {
    return {
      x: Math.max(1, Math.ceil((grid.width + 1) / HEIGHT_TILE_SIZE)),
      y: Math.max(1, Math.ceil((grid.height + 1) / HEIGHT_TILE_SIZE)),
    };
  }

  /**
   * Allocate (when the shape changed) and upload the whole grid. Returns false
   * when the grid does not fit the device's layer limit.
   */
  upload(grid: TerrainGrid, maxLayers: number): boolean {
    const tiles = HeightTexture.tilesFor(grid);
    const layers = tiles.x * tiles.y;
    if (layers > maxLayers) return false;
    // The layer index is `ty·tilesX + tx`, so a 2×1 → 1×2 change (same layer
    // count) must reallocate too, or `tilesX` stays stale.
    if (tiles.x !== this.tilesX || tiles.y !== this.tilesY || this.empty) {
      this.allocate(tiles.x, tiles.y, layers);
    }
    this.gridWidth = grid.width;
    this.gridHeight = grid.height;
    this.uploadRegion(grid, fullGridRect(grid));
    this.empty = false;
    return true;
  }

  /** Re-upload the tiles a rectangle touches. */
  uploadRegion(grid: TerrainGrid, rect: GridRect): void {
    const gl = this.gl;
    const stride = grid.width + 2;
    const col0 = Math.max(0, Math.min(rect.col0, grid.width));
    const col1 = Math.max(0, Math.min(rect.col1, grid.width));
    const row0 = Math.max(0, Math.min(rect.row0, grid.height));
    const row1 = Math.max(0, Math.min(rect.row1, grid.height));
    if (col1 < col0 || row1 < row0) return;

    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.texture);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 2);
    // The staging buffer keeps a full tile-wide row stride, so the upload must
    // be told about it: without UNPACK_ROW_LENGTH WebGL assumes the rows are
    // tightly packed (`copyWidth` shorts each) and reads the wrong samples.
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, HEIGHT_TILE_SIZE);
    const tx0 = Math.floor(col0 / HEIGHT_TILE_SIZE);
    const tx1 = Math.floor(col1 / HEIGHT_TILE_SIZE);
    const ty0 = Math.floor(row0 / HEIGHT_TILE_SIZE);
    const ty1 = Math.floor(row1 / HEIGHT_TILE_SIZE);
    for (let ty = ty0; ty <= ty1; ty += 1) {
      for (let tx = tx0; tx <= tx1; tx += 1) {
        const baseCol = tx * HEIGHT_TILE_SIZE;
        const baseRow = ty * HEIGHT_TILE_SIZE;
        // The rectangle ∩ this tile's sample range.
        const sourceCol = Math.max(col0, baseCol);
        const sourceRow = Math.max(row0, baseRow);
        const copyWidth = Math.min(col1, baseCol + HEIGHT_TILE_SIZE - 1) - sourceCol + 1;
        const copyHeight = Math.min(row1, baseRow + HEIGHT_TILE_SIZE - 1) - sourceRow + 1;
        if (copyWidth <= 0 || copyHeight <= 0) continue;
        const staging = this.staging;
        for (let row = 0; row < copyHeight; row += 1) {
          const source = (sourceRow + row) * stride + sourceCol;
          const target = row * HEIGHT_TILE_SIZE;
          for (let col = 0; col < copyWidth; col += 1) {
            staging[target + col] = grid.data[source + col] ?? 0;
          }
        }
        const layer = ty * this.tilesX + tx;
        gl.texSubImage3D(
          gl.TEXTURE_2D_ARRAY,
          0,
          sourceCol - baseCol,
          sourceRow - baseRow,
          layer,
          copyWidth,
          copyHeight,
          1,
          gl.RED_INTEGER,
          gl.SHORT,
          staging,
        );
      }
    }
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
  }

  /** Bind to a texture unit and point the sampler at it. */
  bind(unit: number): void {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.texture);
  }

  dispose(): void {
    this.gl.deleteTexture(this.texture);
  }

  private allocate(tilesX: number, tilesY: number, layers: number): void {
    const gl = this.gl;
    this.tilesX = tilesX;
    this.tilesY = tilesY;
    this.layers = layers;
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.texture);
    gl.texImage3D(
      gl.TEXTURE_2D_ARRAY,
      0,
      gl.R16I,
      HEIGHT_TILE_SIZE,
      HEIGHT_TILE_SIZE,
      layers,
      0,
      gl.RED_INTEGER,
      gl.SHORT,
      null,
    );
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }
}
