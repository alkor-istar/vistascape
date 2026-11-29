/**
 * Tiled final renders.
 *
 * The renderer draws into a square `M×M` frame (`M = max(W, H)`) and keeps the
 * top-left `W×H` crop (docs/architecture.md rule 11). A render larger than the device's
 * `min(MAX_RENDERBUFFER_SIZE, MAX_TEXTURE_SIZE)` cannot fit in one target, so
 * it is drawn tile by tile: each tile is a window into the same `M×M` frame,
 * and the view-projection matrix is pre-scaled and shifted so the tile's
 * `tw×th` viewport shows exactly that part of the picture.
 *
 * `ty` is the tile's **bottom-up** (GL) row origin: `readPixels` hands back
 * bottom-up rows, and `copyTileIntoTopDown` flips them into the top-down
 * buffer the PNG encoder wants.
 */
import { frustumPlanes, type Mat4 } from './camera';

/** One tile of a full-frame render. */
export interface RenderTile {
  /** Full frame size in pixels, after supersampling. */
  frameWidth: number;
  frameHeight: number;
  /** Tile origin: `x` from the left edge, `y` in GL bottom-up rows. */
  x: number;
  y: number;
  /** Tile size in pixels (the last column/row may overhang the frame). */
  width: number;
  height: number;
}

/**
 * Split a `fullWidth × fullHeight` frame into tiles no larger than `limit`
 * pixels a side. Tiles are uniform, so one render target serves the whole
 * render; the last column and row overhang the frame edge and are clipped by
 * `copyTileIntoTopDown`.
 */
export function tileGrid(fullWidth: number, fullHeight: number, limit: number): RenderTile[] {
  const width = Math.max(1, Math.round(fullWidth));
  const height = Math.max(1, Math.round(fullHeight));
  const max = Math.max(1, Math.floor(limit));
  const columns = Math.max(1, Math.ceil(width / Math.min(max, width)));
  const rows = Math.max(1, Math.ceil(height / Math.min(max, height)));
  const tileWidth = Math.ceil(width / columns);
  const tileHeight = Math.ceil(height / rows);
  const tiles: RenderTile[] = [];
  for (let row = 0; row < rows; row += 1) {
    for (let column = 0; column < columns; column += 1) {
      tiles.push({
        frameWidth: width,
        frameHeight: height,
        x: column * tileWidth,
        y: row * tileHeight,
        width: tileWidth,
        height: tileHeight,
      });
    }
  }
  return tiles;
}

/**
 * The view-projection matrix for one tile: the full frame's NDC scaled by
 * `M/tile` and shifted so the tile's viewport `(0, 0, tw, th)` shows the tile's
 * part of the `M×M` frame. Applied to the clip-space x/y rows only (z and w are
 * untouched, so the divide and the depth range are unchanged); `w` is the
 * column's fourth row, which is what makes the shift exact under the divide.
 *
 * `viewProj` is the full frame's matrix with its integer-frame correction
 * already folded in (`withIntegerFrame`), and the square is drawn at the
 * integer viewport origin `−⌊(M−H)/2⌋` (R17), so the y shift uses
 * `2·⌊(M−H)/2⌋` rather than `M−H` (they are equal for even sizes, where this
 * is bit-identical to the old formula).
 *
 * With `M = max(fullW, fullH)`, `s = ⌊(M − fullH)/2⌋` and a tile at `(tx, ty)`
 * (bottom-up):
 *
 * ```
 * sx = M/tw   txNdc = (M - 2tx)/tw - 1
 * sy = M/th   tyNdc = (M - 2ty)/th - 1 - 2s/th
 * ```
 */
export function tileViewProjection(viewProj: Mat4, tile: RenderTile): Mat4 {
  const m = Math.max(tile.frameWidth, tile.frameHeight);
  const sx = m / tile.width;
  const sy = m / tile.height;
  const txNdc = (m - 2 * tile.x) / tile.width - 1;
  const shift = Math.floor((m - tile.frameHeight) / 2);
  const tyNdc = (m - 2 * tile.y) / tile.height - 1 - (2 * shift) / tile.height;
  const out = new Float32Array(viewProj);
  for (let column = 0; column < 4; column += 1) {
    out[column * 4 + 0] = sx * viewProj[column * 4 + 0]! + txNdc * viewProj[column * 4 + 3]!;
    out[column * 4 + 1] = sy * viewProj[column * 4 + 1]! + tyNdc * viewProj[column * 4 + 3]!;
  }
  return out;
}

/**
 * The six world-space planes of one tile's sub-frustum: the full frame's
 * frustum narrowed to the tile's part of the picture. This is the culling
 * frustum the adaptive detail quadtree uses for that tile, so a tile only
 * builds the terrain that can land in its viewport (the budget is per build).
 *
 * `tileViewProjection` only rewrites the clip-space x/y rows, so the near and
 * far planes are the full frame's and the side planes cut the frame's NDC
 * rectangle down to the tile's.
 */
export function tileFrustumPlanes(viewProj: Mat4, tile: RenderTile): Float32Array {
  return frustumPlanes(tileViewProjection(viewProj, tile));
}

/**
 * Copy one tile's pixels — bottom-up, as `readPixels` returns them — into the
 * full frame's top-down RGBA buffer, flipping the rows. Columns past the frame
 * edge (the overhanging last tile) are dropped.
 */
export function copyTileIntoTopDown(
  destination: Uint8Array,
  tile: RenderTile,
  pixels: Uint8Array,
): void {
  const stride = tile.frameWidth * 4;
  const columns = Math.max(0, Math.min(tile.width, tile.frameWidth - tile.x));
  for (let row = 0; row < tile.height; row += 1) {
    const bottomUpRow = tile.y + row;
    if (bottomUpRow >= tile.frameHeight) continue;
    const topDownRow = tile.frameHeight - 1 - bottomUpRow;
    const source = row * tile.width * 4;
    destination.set(
      pixels.subarray(source, source + columns * 4),
      topDownRow * stride + tile.x * 4,
    );
  }
}

/**
 * Which reduce the renderer's hidden *Antialias type* picks.
 *
 * - `box` — the normal Antialiasing toggle: a plain 2×2 average.
 * - `gaussian` — the hidden Shift+click choice: a 4×4 integer
 *   kernel over the supersampled frame.
 */
export type AntialiasFilter = 'box' | 'gaussian';

/**
 * The reduce filter for an `antialiasing` setting and an effective
 * supersampling factor.
 *
 * `antialiasing` is the `.V4S` field / global : 1 is Linear (the
 * visible toggle) and 2 is the hidden Gaussian. Any other non-zero value (a
 * loaded 3, say) and every factor other than 2 fall back to the box: the
 * Gaussian entry point is only defined for the renderer's 2× reduce — its
 * kernel spans exactly the `(2x−1 .. 2x+2)` window around a 2×2 cell — so the
 * port's higher supersampling (`image_supersample`, a port addition) keeps the
 * box rather than stretching the kernel.
 */
export function antialiasFilterFor(antialiasing: number, supersample: number): AntialiasFilter {
  return antialiasing === 2 && supersample === 2 ? 'gaussian' : 'box';
}

/** One top-down source row of a supersampled frame, by its row index. */
export type SourceRow = (sourceY: number) => Uint8Array;

/**
 * Box-reduce one output row: output row `row` averages source rows
 * `row·factor .. row·factor + factor − 1` (`rowAt` returns each as a
 * `width·factor`-pixel RGBA row). Writes `width` pixels at `out[target..]`.
 */
export function reduceBoxRow(
  rowAt: SourceRow,
  out: Uint8Array,
  target: number,
  width: number,
  row: number,
  factor: number,
): void {
  const samples = factor * factor;
  const rows: Uint8Array[] = [];
  for (let dy = 0; dy < factor; dy += 1) rows.push(rowAt(row * factor + dy));
  for (let column = 0; column < width; column += 1) {
    let r = 0;
    let g = 0;
    let b = 0;
    let a = 0;
    for (let dy = 0; dy < factor; dy += 1) {
      const source = rows[dy]!;
      let index = column * factor * 4;
      for (let dx = 0; dx < factor; dx += 1) {
        r += source[index]!;
        g += source[index + 1]!;
        b += source[index + 2]!;
        a += source[index + 3]!;
        index += 4;
      }
    }
    const o = target + column * 4;
    out[o] = Math.round(r / samples);
    out[o + 1] = Math.round(g / samples);
    out[o + 2] = Math.round(b / samples);
    out[o + 3] = Math.round(a / samples);
  }
}

/**
 * Box-downsample top-down RGBA rows by an integer factor (supersampling).
 * `sourceWidth = width·factor` and `sourceHeight = height·factor` are exact.
 */
export function downsampleBox(
  rgba: Uint8Array,
  width: number,
  height: number,
  factor: number,
): Uint8Array {
  if (factor <= 1) return rgba;
  const sourceStride = width * factor * 4;
  const out = new Uint8Array(width * height * 4);
  const rowAt: SourceRow = (y) => rgba.subarray(y * sourceStride, (y + 1) * sourceStride);
  for (let row = 0; row < height; row += 1) {
    reduceBoxRow(rowAt, out, row * width * 4, width, row, factor);
  }
  return out;
}

/** Row-major, sum 600: the renderer's 4×4 Gaussian at . */
const GAUSSIAN_KERNEL = [10, 20, 20, 10, 20, 100, 100, 20, 20, 100, 100, 20, 10, 20, 20, 10];

/**
 * The renderer's hidden Gaussian reduce (, kernel at ),
 * row-major, sum 600:
 *
 * ```
 * 10  20  20  10
 * 20 100 100  20
 * 20 100 100  20
 * 10  20  20  10
 * ```
 *
 * For output pixel `(x, y)` it samples the 4×4 window
 * `(2x−1 .. 2x+2) × (2y−1 .. 2y+2)` of the 2× frame. Out-of-range taps are
 * skipped and the accumulated weight divides the sum, so edge pixels
 * renormalise instead of darkening (the format function's per-tap bounds
 * check, and its `/ the local` normalisation).
 *
 * Channel arithmetic matches the format code exactly:
 * `floor((sum + weight/2) / weight)` per channel (the renderer computes
 * `(sum + weight/2) / weight` on positive ints, i.e. truncation = round-half-up;
 * every kernel weight is even so `weight/2` is exact).
 *
 * Alpha is **not** averaged: the renderer returns
 * `source(2x, 2y) & 0xff000000`, the same top-left-of-the-cell rule as the box
 * (`downsampleBox` averages because VistaScape's alpha is coverage; here the
 * decoded rule is kept for parity).
 *
 * The kernel is the renderer's 2× reduce, so `sourceWidth = 2·width` and
 * `sourceHeight = 2·height` are required.
 */
export function downsampleGaussian(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const sourceStride = width * 2 * 4;
  const out = new Uint8Array(width * height * 4);
  const rowAt: SourceRow = (y) => rgba.subarray(y * sourceStride, (y + 1) * sourceStride);
  for (let row = 0; row < height; row += 1) {
    reduceGaussianRow(rowAt, out, row * width * 4, width, height, row);
  }
  return out;
}

/** The source rows the Gaussian reads for output row `row`: `[first, last]`. */
export function gaussianSourceRows(row: number, height: number): [number, number] {
  return [Math.max(0, row * 2 - 1), Math.min(height * 2 - 1, row * 2 + 2)];
}

/**
 * One output row of `downsampleGaussian` (`width × height` output, 2× source):
 * reads source rows `gaussianSourceRows(row)` through `rowAt` and writes
 * `width` pixels at `out[target..]`.
 */
export function reduceGaussianRow(
  rowAt: SourceRow,
  out: Uint8Array,
  target: number,
  width: number,
  height: number,
  row: number,
): void {
  const factor = 2;
  const sourceWidth = width * factor;
  const sourceHeight = height * factor;
  const centreY = row * factor;
  const rows: (Uint8Array | null)[] = [];
  for (let ky = 0; ky < 4; ky += 1) {
    const sourceY = centreY - 1 + ky;
    rows.push(sourceY < 0 || sourceY >= sourceHeight ? null : rowAt(sourceY));
  }
  const centreRow = rows[1]!;
  for (let column = 0; column < width; column += 1) {
    let r = 0;
    let g = 0;
    let b = 0;
    let weight = 0;
    const centreX = column * factor;
    for (let ky = 0; ky < 4; ky += 1) {
      const source = rows[ky];
      if (!source) continue;
      for (let kx = 0; kx < 4; kx += 1) {
        const sourceX = centreX - 1 + kx;
        if (sourceX < 0 || sourceX >= sourceWidth) continue;
        const w = GAUSSIAN_KERNEL[ky * 4 + kx]!;
        const index = sourceX * 4;
        r += source[index]! * w;
        g += source[index + 1]! * w;
        b += source[index + 2]! * w;
        weight += w;
      }
    }
    const o = target + column * 4;
    if (weight > 0) {
      // `+ weight / 2` then integer division (the format rounding).
      const half = weight >> 1;
      out[o] = Math.floor((r + half) / weight);
      out[o + 1] = Math.floor((g + half) / weight);
      out[o + 2] = Math.floor((b + half) / weight);
    }
    // top-left sample of the 2×2 cell, exactly as  packs alpha.
    out[o + 3] = centreRow[centreX * 4 + 3]!;
  }
}

/**
 * Reduce a supersampled top-down RGBA frame back to `width × height` with the
 * filter the scene asked for. Factor 1 is the identity (nothing was
 * supersampled); the Gaussian only exists for the renderer's 2× reduce, so
 * every other factor uses the box (see `antialiasFilterFor`).
 */
export function downsampleFrame(
  rgba: Uint8Array,
  width: number,
  height: number,
  factor: number,
  filter: AntialiasFilter,
): Uint8Array {
  if (factor <= 1) return rgba;
  if (filter === 'gaussian' && factor === 2) return downsampleGaussian(rgba, width, height);
  return downsampleBox(rgba, width, height, factor);
}
