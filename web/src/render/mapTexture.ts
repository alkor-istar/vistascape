/**
 * The colour-map and shade-map textures.
 *
 * Same tiling as `HeightTexture` (a `TEXTURE_2D_ARRAY` of 1024² tiles) but the
 * samples are the kernel's colour slots (`R8UI`) and shade-map words
 * (`R16UI`). The maps cover the whole `(h+2) x (w+2)` grid buffer; the shader
 * only fetches the working area `0..=w x 0..=h`, so that is what is uploaded.
 */

/** Samples per tile side (matches `HEIGHT_TILE_SIZE`). */
const TILE_SIZE = 1024;

export type MapFormat = 'r8' | 'r16';

/** A small 1-D lookup texture (the colour table, attributes, strata pattern). */
export class DataTexture {
  readonly texture: WebGLTexture;
  private readonly gl: WebGL2RenderingContext;
  private readonly internalFormat: number;
  private readonly format: number;
  private readonly type: number;

  constructor(gl: WebGL2RenderingContext, kind: 'rgba8' | 'r8ui') {
    this.gl = gl;
    this.internalFormat = kind === 'rgba8' ? gl.RGBA8 : gl.R8UI;
    this.format = kind === 'rgba8' ? gl.RGBA : gl.RED_INTEGER;
    this.type = kind === 'rgba8' ? gl.UNSIGNED_BYTE : gl.UNSIGNED_BYTE;
    const texture = gl.createTexture();
    if (!texture) throw new Error('cannot create a data texture');
    this.texture = texture;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  /** Upload a `width x 1` row of texels. */
  upload(width: number, data: Uint8Array): void {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, this.internalFormat, width, 1, 0, this.format, this.type, data);
  }

  bind(unit: number): void {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
  }

  dispose(): void {
    this.gl.deleteTexture(this.texture);
  }
}

/**
 * A single `R32F` texture with one float per grid sample (the wave height
 * field). Unlike the colour/shade maps it is not tiled — a landscape's buffer
 * is at most 4098², well inside `MAX_TEXTURE_SIZE`.
 */
export class FloatTexture {
  readonly texture: WebGLTexture;
  width = 0;
  height = 0;
  empty = true;

  private readonly gl: WebGL2RenderingContext;

  constructor(gl: WebGL2RenderingContext) {
    this.gl = gl;
    const texture = gl.createTexture();
    if (!texture) throw new Error('cannot create a float texture');
    this.texture = texture;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  /** Upload a `(height+2) x (width+2)` buffer of samples. */
  upload(width: number, height: number, data: Float32Array): void {
    const gl = this.gl;
    this.width = width + 2;
    this.height = height + 2;
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, this.width, this.height, 0, gl.RED, gl.FLOAT, data);
    this.empty = false;
  }

  bind(unit: number): void {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
  }

  dispose(): void {
    this.gl.deleteTexture(this.texture);
  }
}

/** A tiled integer array texture for one of the per-sample maps. */
export class MapTexture {
  readonly texture: WebGLTexture;
  readonly format: MapFormat;
  tilesX = 0;
  tilesY = 0;
  layers = 0;
  gridWidth = 0;
  gridHeight = 0;
  empty = true;

  private readonly gl: WebGL2RenderingContext;
  private staging: Uint8Array | Uint16Array;

  constructor(gl: WebGL2RenderingContext, format: MapFormat) {
    this.gl = gl;
    this.format = format;
    const texture = gl.createTexture();
    if (!texture) throw new Error('cannot create a map texture');
    this.texture = texture;
    this.staging =
      format === 'r8'
        ? new Uint8Array(TILE_SIZE * TILE_SIZE)
        : new Uint16Array(TILE_SIZE * TILE_SIZE);
  }

  static tilesFor(width: number, height: number): { x: number; y: number } {
    return {
      x: Math.max(1, Math.ceil((width + 1) / TILE_SIZE)),
      y: Math.max(1, Math.ceil((height + 1) / TILE_SIZE)),
    };
  }

  /**
   * Upload the working area of a map. `data` is the kernel's full
   * `(height+2) x (width+2)` buffer, so `stride` is `width + 2`.
   */
  upload(
    width: number,
    height: number,
    data: Uint8Array | Uint16Array,
    stride: number,
    maxLayers: number,
  ): boolean {
    const tiles = MapTexture.tilesFor(width, height);
    const layers = tiles.x * tiles.y;
    if (layers > maxLayers) return false;
    if (tiles.x !== this.tilesX || tiles.y !== this.tilesY || this.empty) {
      this.allocate(tiles.x, tiles.y, layers);
    }
    this.gridWidth = width;
    this.gridHeight = height;
    const gl = this.gl;
    const bytes = this.format === 'r8' ? 1 : 2;
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.texture);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, bytes);
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, TILE_SIZE);
    for (let ty = 0; ty < tiles.y; ty += 1) {
      for (let tx = 0; tx < tiles.x; tx += 1) {
        const baseCol = tx * TILE_SIZE;
        const baseRow = ty * TILE_SIZE;
        const copyWidth = Math.min(width + 1, baseCol + TILE_SIZE) - baseCol;
        const copyHeight = Math.min(height + 1, baseRow + TILE_SIZE) - baseRow;
        if (copyWidth <= 0 || copyHeight <= 0) continue;
        const staging = this.staging;
        for (let row = 0; row < copyHeight; row += 1) {
          const source = (baseRow + row) * stride + baseCol;
          const target = row * TILE_SIZE;
          for (let col = 0; col < copyWidth; col += 1) {
            staging[target + col] = data[source + col] ?? 0;
          }
        }
        const layer = ty * this.tilesX + tx;
        gl.texSubImage3D(
          gl.TEXTURE_2D_ARRAY,
          0,
          0,
          0,
          layer,
          copyWidth,
          copyHeight,
          1,
          gl.RED_INTEGER,
          this.format === 'r8' ? gl.UNSIGNED_BYTE : gl.UNSIGNED_SHORT,
          staging,
        );
      }
    }
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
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

  private allocate(tilesX: number, tilesY: number, layers: number): void {
    const gl = this.gl;
    this.tilesX = tilesX;
    this.tilesY = tilesY;
    this.layers = layers;
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.texture);
    gl.texImage3D(
      gl.TEXTURE_2D_ARRAY,
      0,
      this.format === 'r8' ? gl.R8UI : gl.R16UI,
      TILE_SIZE,
      TILE_SIZE,
      layers,
      0,
      gl.RED_INTEGER,
      this.format === 'r8' ? gl.UNSIGNED_BYTE : gl.UNSIGNED_SHORT,
      null,
    );
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }
}
