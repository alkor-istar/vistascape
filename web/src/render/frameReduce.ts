/**
 * Banded finishing of a tiled final render: the pixel dither and the AA
 * reduce, applied one band of supersampled rows at a time.
 *
 * The straightforward pipeline held the whole supersampled frame, then a
 * dithered copy of it, then the reduced output — at 4096 px and a 4× factor
 * that is two 1 GB buffers before the output. Here a band (one row of tiles,
 * full frame width) is dithered in place as it arrives and every output row
 * whose source rows are all present is reduced straight into the output-size
 * buffer. The few source rows a pending output row still needs (the box's
 * unaligned band edge, the Gaussian's one-row halo either side) are kept;
 * everything else is dropped. Peak memory is the output plus one band.
 *
 * The result is byte-identical to `applyDither` + `downsampleFrame` on the
 * whole frame (`tests/unit/render-frame-reduce.test.ts`): the dither of a row
 * depends only on its absolute row index (`ditherRowStates`), the reduce rows
 * are the same functions (`reduceBoxRow` / `reduceGaussianRow`), and bands may
 * arrive in any order. With the flare pass on (`flare`), rows additionally go
 * through `FlareStream` between the dither and the reduce, which is sequential:
 * bands must then arrive top-down in increasing row order.
 */
import { ditherRow, ditherRowStates, ditherTables, type DitherOptions } from './dither';
import { FlareStream, type FlareTable } from './flare';
import {
  gaussianSourceRows,
  reduceBoxRow,
  reduceGaussianRow,
  type AntialiasFilter,
  type RenderTile,
  type SourceRow,
} from './tiles';

export interface FrameReduceOptions {
  /** Output size (after the reduce). */
  width: number;
  height: number;
  /** Supersampling factor; the source frame is `width·factor × height·factor`. */
  factor: number;
  filter: AntialiasFilter;
  /** The pixel dither for the source frame, or null when it is off. */
  dither: DitherOptions | null;
  /**
   * The per-slot flare pass, applied to every dithered source row
   * before the reduce. When set, tiles must arrive top-down (the renderer
   * iterates the tile grid in reverse) and `addTile` must carry the slot rows.
   */
  flare?: FlareTable | null;
}

/** Streams supersampled source rows into a dithered, reduced output frame. */
export class FrameReducer {
  readonly width: number;
  readonly height: number;
  readonly sourceWidth: number;
  readonly sourceHeight: number;
  /** The finished output rows (top-down RGBA). */
  readonly output: Uint8Array;

  private readonly factor: number;
  private readonly gaussian: boolean;
  private readonly ditherMode: number;
  private readonly ditherTables: { ordered: Int32Array; random: Int32Array } | null;
  private readonly ditherStates: Int32Array | null;
  /** Source rows (already dithered) that a pending output row still needs. */
  private readonly rows = new Map<number, Uint8Array>();
  private readonly emitted: Uint8Array;
  private remaining: number;

  /** The band being assembled from tiles (`addTile`). */
  private band: Uint8Array | null = null;
  /** The slot bytes for the same band, when the flare pass is on. */
  private slotBand: Uint8Array | null = null;
  private readonly flare: FlareStream | null;

  constructor(options: FrameReduceOptions) {
    this.width = options.width;
    this.height = options.height;
    this.factor = Math.max(1, Math.round(options.factor));
    this.sourceWidth = this.width * this.factor;
    this.sourceHeight = this.height * this.factor;
    this.gaussian = options.filter === 'gaussian' && this.factor === 2;
    this.output = new Uint8Array(this.width * this.height * 4);
    this.emitted = new Uint8Array(this.height);
    this.remaining = this.height;
    this.flare = options.flare
      ? new FlareStream(options.flare, this.sourceWidth, this.sourceHeight, (top, rows, count) =>
          this.ingestRows(top, rows, count),
        )
      : null;
    const amount = options.dither ? Math.trunc(options.dither.amount) : 0;
    if (options.dither && Number.isFinite(amount) && amount !== 0) {
      this.ditherMode = options.dither.mode;
      this.ditherTables = ditherTables(amount);
      this.ditherStates = ditherRowStates(this.sourceHeight, options.dither.seed ?? 0);
    } else {
      this.ditherMode = 0;
      this.ditherTables = null;
      this.ditherStates = null;
    }
  }

  /** True once every output row has been written. */
  get complete(): boolean {
    return this.remaining === 0;
  }

  /** The source rows output row `row` reads: `[first, last]`. */
  private sourceRange(row: number): [number, number] {
    if (this.gaussian) return gaussianSourceRows(row, this.height);
    return [row * this.factor, row * this.factor + this.factor - 1];
  }

  /** The output rows that read source row `y`: `[first, last]`. */
  private outputRange(y: number): [number, number] {
    if (this.gaussian) {
      return [
        Math.max(0, Math.ceil((y - 2) / 2)),
        Math.min(this.height - 1, Math.floor((y + 1) / 2)),
      ];
    }
    const row = Math.floor(y / this.factor);
    return [row, row];
  }

  /**
   * Add `count` consecutive top-down source rows starting at row `top`
   * (`data` holds them back to back, `sourceWidth` pixels each). The rows are
   * dithered in place — `data` is the caller's scratch band and may be
   * reused once this returns. With the flare pass on, the dithered rows go
   * through `FlareStream` first (which copies them) and are ingested by its
   * callback; `slots` is then required and holds one slot byte per pixel.
   */
  addRows(top: number, data: Uint8Array, count: number, slots?: Uint8Array | null): void {
    const stride = this.sourceWidth * 4;
    const end = Math.min(this.sourceHeight, top + count);
    const start = Math.max(0, top);
    if (start >= end) return;
    for (let y = start; y < end; y += 1) {
      const offset = (y - top) * stride;
      const row = data.subarray(offset, offset + stride);
      if (this.ditherTables) {
        ditherRow(
          row,
          row,
          y,
          this.sourceWidth,
          this.ditherMode,
          this.ditherTables,
          this.ditherStates![y]!,
        );
      }
    }
    if (this.flare) {
      // The stream keeps its own copy of the rows, so the caller's band is free
      // as soon as this returns. `ingestRows` runs when the flare's window
      // releases each row.
      this.flare.addRows(
        start,
        data.subarray((start - top) * stride, (end - top) * stride),
        slots
          ? slots.subarray((start - top) * this.sourceWidth, (end - top) * this.sourceWidth)
          : new Uint8Array((end - start) * this.sourceWidth),
        end - start,
      );
      return;
    }
    this.ingestRows(top, data, count);
  }

  /** The reduce half of `addRows`: rows that are final, dithered and flared. */
  private ingestRows(top: number, data: Uint8Array, count: number): void {
    const stride = this.sourceWidth * 4;
    const end = Math.min(this.sourceHeight, top + count);
    const start = Math.max(0, top);
    const band = new Map<number, Uint8Array>();
    for (let y = start; y < end; y += 1) {
      const offset = (y - top) * stride;
      band.set(y, data.subarray(offset, offset + stride));
    }
    if (band.size === 0) return;
    const rowAt: SourceRow = (y) => band.get(y) ?? this.rows.get(y)!;
    const has = (y: number) => band.has(y) || this.rows.has(y);
    const first = this.outputRange(start)[0];
    const last = this.outputRange(end - 1)[1];
    for (let row = first; row <= last; row += 1) {
      if (this.emitted[row]) continue;
      const [low, high] = this.sourceRange(row);
      let ready = true;
      for (let y = low; y <= high && ready; y += 1) ready = has(y);
      if (!ready) continue;
      const target = row * this.width * 4;
      if (this.factor === 1) {
        this.output.set(rowAt(row), target);
      } else if (this.gaussian) {
        reduceGaussianRow(rowAt, this.output, target, this.width, this.height, row);
      } else {
        reduceBoxRow(rowAt, this.output, target, this.width, row, this.factor);
      }
      this.emitted[row] = 1;
      this.remaining -= 1;
    }
    // Keep (copy) only the band rows an unfinished output row still reads,
    // and drop retained rows whose readers are all done.
    const needed = (y: number) => {
      const [low, high] = this.outputRange(y);
      for (let row = low; row <= high; row += 1) if (!this.emitted[row]) return true;
      return false;
    };
    for (const [y, row] of band) if (needed(y)) this.rows.set(y, row.slice());
    for (const y of [...this.rows.keys()]) if (!needed(y)) this.rows.delete(y);
  }

  /**
   * Finish a tiled render: release the flare stream's tail rows (the last
   * `maxRadius` rows have no later source) into the reducer. A no-op without
   * flare; must be called exactly once after the last tile.
   */
  finish(): void {
    this.flare?.finish();
  }

  /**
   * Add one tile's pixels (bottom-up rows, as `readPixels` returns them). Tiles
   * must come from `tileGrid`, row of tiles by row of tiles: a band is flushed
   * to `addRows` when its last column arrives. `sources` is the tile's
   * material-slot attachment (one byte per pixel, bottom-up), required when the
   * flare pass is on; the renderer iterates the tile grid **in reverse** then,
   * so bands arrive top-down as the flare stream requires.
   */
  addTile(tile: RenderTile, pixels: Uint8Array, sources?: Uint8Array | null): void {
    const stride = this.sourceWidth * 4;
    const bandRows = Math.max(0, Math.min(tile.height, this.sourceHeight - tile.y));
    if (!this.band || this.band.length < bandRows * stride) {
      this.band = new Uint8Array(Math.max(1, tile.height) * stride);
    }
    // Bottom-up rows tile.y .. tile.y + bandRows − 1 are top-down rows
    // top .. top + bandRows − 1, flipped.
    const top = this.sourceHeight - tile.y - bandRows;
    const columns = Math.max(0, Math.min(tile.width, this.sourceWidth - tile.x));
    for (let row = 0; row < bandRows; row += 1) {
      const source = row * tile.width * 4;
      const bandRow = bandRows - 1 - row;
      this.band.set(pixels.subarray(source, source + columns * 4), bandRow * stride + tile.x * 4);
    }
    if (this.flare && bandRows > 0) {
      if (!this.slotBand || this.slotBand.length < bandRows * this.sourceWidth) {
        this.slotBand = new Uint8Array(Math.max(1, tile.height) * this.sourceWidth);
      }
      for (let row = 0; row < bandRows; row += 1) {
        const source = row * tile.width;
        const bandRow = bandRows - 1 - row;
        if (sources) {
          this.slotBand.set(
            sources.subarray(source, source + columns),
            bandRow * this.sourceWidth + tile.x,
          );
        } else {
          this.slotBand.fill(
            0,
            bandRow * this.sourceWidth + tile.x,
            bandRow * this.sourceWidth + tile.x + columns,
          );
        }
      }
    }
    if (tile.x + tile.width >= this.sourceWidth && bandRows > 0) {
      const slotRows = this.flare ? this.slotBand : null;
      this.addRows(top, this.band, bandRows, slotRows);
    }
  }
}
