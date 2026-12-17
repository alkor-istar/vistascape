/**
 * The float final path (`HDR_PIPELINE`): a tiled final render's linear
 * radiance, reduced in floating point.
 *
 * ## Flow
 *
 * 1. Each tile renders into an `RGBA16F` target and is read back as halves
 *    (`RenderTarget.readHalfRows`), never through 8 bits.
 * 2. {@link FloatFrameReducer} copies the tile into a band (one row of tiles,
 *    full frame width) and, once the band is complete, reduces it with the
 *    scene's AA filter (box, or the 2× Gaussian) **in float**, so
 *    supersampling averages radiance rather than display values. The output
 *    is a frame-size half buffer, the {@link FloatFrame}.
 * 3. The same rows feed the bloom base (`BloomBaseBuilder`): a box average of
 *    the whole frame plus the emissive flare from the tile's slot attachment.
 * 4. After the last tile the renderer builds the bloom pyramid on the GPU from
 *    that base, then resolves the float frame one output tile at a time
 *    (exposure, bloom, tone curve, OETF, dither) into `RGBA8`.
 *
 * ## Seams
 *
 * Nothing in the float path looks across a tile border except the AA reduce
 * and the bloom. The reduce works on whole bands and keeps the few source rows
 * a pending output row still needs (the box's unaligned band edge, the
 * Gaussian's one-row halo), exactly as the 8-bit `FrameReducer` does. The
 * bloom is a **two-pass** design: the first pass (the tiles) only accumulates
 * the whole frame's base, and the pyramid runs once on that base after every
 * tile is in, so the halo of a light in one tile reaches its neighbours. The
 * resolve is per pixel and samples the one whole-frame bloom texture at the
 * pixel's frame position, so its output tiles need no overlap.
 *
 * ## Memory
 *
 * {@link floatFrameMemory} is the budget's arithmetic, measured against the
 * reducer's own allocations in `tests/unit/render-float-frame.test.ts`. At a
 * 4096² output with 2× antialiasing and 800-pixel tiles it is about 300 MB
 * (the float frame alone is 134 MB), under {@link FLOAT_FRAME_BUDGET_BYTES}.
 */
import type { BloomBaseBuilder, BloomImage } from './bloom';
import { floatToHalf, halfRadianceTable } from './half';
import { gaussianSourceRows, type AntialiasFilter, type RenderTile } from './tiles';

/**
 * A finished render's linear, scene-referred radiance: the frame as lit
 * (the Classic exposure gain applied by the lit passes), **before** the EV
 * exposure, the bloom and the tone curve. Top-down RGBA halves (IEEE 754
 * binary16 bits), alpha the scene-coverage mask (0 = background only).
 */
export interface FloatFrame {
  width: number;
  height: number;
  /** `width · height · 4` half bits, top-down rows. */
  rgba: Uint16Array;
  /** How the resolve displayed it: the exposure scale (2^EV) and tone curve id. */
  exposure: number;
  curve: number;
  /**
   * The bloom the resolve mixed in, for a CPU display of the frame (the 16-bit
   * PNG): the pyramid's top level (already exposed, GL orientation), the mix
   * fraction and the position scale (`bloomSampleScale`). Absent without bloom.
   */
  bloom?: { image: BloomImage; intensity: number; scale: readonly [number, number] };
}

/** The float path's CPU memory budget at a 4096² output (bytes). */
export const FLOAT_FRAME_BUDGET_BYTES = 384 * 1024 * 1024;

/** The parts of a float final render's peak memory, in bytes. */
export interface FloatFrameMemory {
  /** The output-size half frame (8 B per pixel). */
  frame: number;
  /** One band of source rows (halves) plus the rows kept across bands. */
  band: number;
  /** One tile's readback: the float32 read, its halves and its slot bytes. */
  tile: number;
  /** The bloom base: the accumulator (24 B per base pixel) and its prefiltered copy (16 B). */
  bloom: number;
  /** The resolved `RGBA8` output. */
  display: number;
  total: number;
}

/**
 * The peak CPU memory of a float final render, for an output of
 * `width × height`, supersampling `factor`, tiles of at most `tileLimit` and a
 * bloom base of `baseWidth × baseHeight` (0 without bloom). Assumes the worst
 * readback (`FLOAT`, converted to halves) and the emissive flare on.
 */
export function floatFrameMemory(options: {
  width: number;
  height: number;
  factor: number;
  tileLimit: number;
  baseWidth?: number;
  baseHeight?: number;
}): FloatFrameMemory {
  const { width, height } = options;
  const factor = Math.max(1, Math.round(options.factor));
  const sourceWidth = width * factor;
  const sourceHeight = height * factor;
  const tileEdge = Math.min(options.tileLimit, Math.max(sourceWidth, sourceHeight));
  const bandRows = Math.min(tileEdge, sourceHeight);
  const frame = width * height * 8;
  // The band, plus the rows a pending output row still reads (at most
  // `factor + 2`, twice while one band's kept rows replace the last's), plus
  // the band's slot bytes (the emissive flare).
  const band = (bandRows + 2 * (factor + 2)) * sourceWidth * 8 + bandRows * sourceWidth;
  const tilePixels = tileEdge * tileEdge;
  const tile = tilePixels * (16 + 8 + 4 + 1);
  const basePixels = (options.baseWidth ?? 0) * (options.baseHeight ?? 0);
  const bloom = basePixels * (6 + 4) * 4;
  const display = width * height * 4;
  return { frame, band, tile, bloom, display, total: frame + band + tile + bloom + display };
}

/** Row-major, sum 600: the 2× Gaussian (`tiles.ts`), in float. */
const GAUSSIAN_KERNEL = [10, 20, 20, 10, 20, 100, 100, 20, 20, 100, 100, 20, 10, 20, 20, 10];

export interface FloatFrameReduceOptions {
  /** Output size (after the reduce). */
  width: number;
  height: number;
  /** Supersampling factor; the source frame is `width·factor × height·factor`. */
  factor: number;
  filter: AntialiasFilter;
  /** The bloom base to accumulate, or null without bloom. */
  bloom?: BloomBaseBuilder | null;
}

/** Streams supersampled half tiles into a float-reduced half frame. */
export class FloatFrameReducer {
  readonly width: number;
  readonly height: number;
  readonly sourceWidth: number;
  readonly sourceHeight: number;
  /** The finished output rows (top-down RGBA halves). */
  readonly output: Uint16Array;
  readonly bloom: BloomBaseBuilder | null;

  private readonly factor: number;
  private readonly gaussian: boolean;
  private readonly table = halfRadianceTable();
  private readonly rows = new Map<number, Uint16Array>();
  private readonly emitted: Uint8Array;
  private remaining: number;
  private band: Uint16Array | null = null;
  private slotBand: Uint8Array | null = null;
  /** The largest number of bytes the reducer held at once (tests). */
  peakBytes = 0;

  constructor(options: FloatFrameReduceOptions) {
    this.width = options.width;
    this.height = options.height;
    this.factor = Math.max(1, Math.round(options.factor));
    this.sourceWidth = this.width * this.factor;
    this.sourceHeight = this.height * this.factor;
    this.gaussian = options.filter === 'gaussian' && this.factor === 2;
    this.output = new Uint16Array(this.width * this.height * 4);
    this.emitted = new Uint8Array(this.height);
    this.remaining = this.height;
    this.bloom = options.bloom ?? null;
    this.notePeak();
  }

  /** True once every output row has been written. */
  get complete(): boolean {
    return this.remaining === 0;
  }

  /** The bytes held right now: output, band, kept rows and the bloom base. */
  get heldBytes(): number {
    let bytes = this.output.byteLength + (this.band?.byteLength ?? 0);
    bytes += this.slotBand?.byteLength ?? 0;
    for (const row of this.rows.values()) bytes += row.byteLength;
    return bytes + (this.bloom?.byteLength ?? 0);
  }

  private notePeak(): void {
    this.peakBytes = Math.max(this.peakBytes, this.heldBytes);
  }

  private sourceRange(row: number): [number, number] {
    if (this.gaussian) return gaussianSourceRows(row, this.height);
    return [row * this.factor, row * this.factor + this.factor - 1];
  }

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
   * Add one tile's halves (bottom-up rows, as `readPixels` returns them) and,
   * when the bloom has an emissive table, its slot bytes (bottom-up). Tiles
   * must come from `tileGrid`, a row of tiles at a time; bands in any order.
   */
  addTile(tile: RenderTile, halves: Uint16Array, slots?: Uint8Array | null): void {
    const stride = this.sourceWidth * 4;
    const bandRows = Math.max(0, Math.min(tile.height, this.sourceHeight - tile.y));
    if (!this.band || this.band.length < bandRows * stride) {
      this.band = new Uint16Array(Math.max(1, tile.height) * stride);
    }
    const top = this.sourceHeight - tile.y - bandRows;
    const columns = Math.max(0, Math.min(tile.width, this.sourceWidth - tile.x));
    for (let row = 0; row < bandRows; row += 1) {
      const source = row * tile.width * 4;
      this.band.set(
        halves.subarray(source, source + columns * 4),
        (bandRows - 1 - row) * stride + tile.x * 4,
      );
    }
    if (slots) {
      if (!this.slotBand || this.slotBand.length < bandRows * this.sourceWidth) {
        this.slotBand = new Uint8Array(Math.max(1, tile.height) * this.sourceWidth);
      }
      for (let row = 0; row < bandRows; row += 1) {
        const source = row * tile.width;
        this.slotBand.set(
          slots.subarray(source, source + columns),
          (bandRows - 1 - row) * this.sourceWidth + tile.x,
        );
      }
    }
    this.notePeak();
    if (tile.x + tile.width >= this.sourceWidth && bandRows > 0) {
      this.addRows(top, this.band, bandRows, slots ? this.slotBand : null);
    }
  }

  /**
   * Add `count` top-down source rows from row `top` (`data` holds them back to
   * back). `data` may be reused once this returns.
   */
  addRows(top: number, data: Uint16Array, count: number, slots?: Uint8Array | null): void {
    const stride = this.sourceWidth * 4;
    const end = Math.min(this.sourceHeight, top + count);
    const start = Math.max(0, top);
    if (start >= end) return;
    const band = new Map<number, Uint16Array>();
    for (let y = start; y < end; y += 1) {
      const offset = (y - top) * stride;
      const row = data.subarray(offset, offset + stride);
      band.set(y, row);
      if (this.bloom) {
        const slotRow = slots
          ? slots.subarray((y - top) * this.sourceWidth, (y - top + 1) * this.sourceWidth)
          : null;
        this.bloom.addRow(y, row, slotRow);
      }
    }
    const rowAt = (y: number) => band.get(y) ?? this.rows.get(y)!;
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
      if (this.gaussian) this.reduceGaussianRow(rowAt, target, row);
      else this.reduceBoxRow(rowAt, target, row);
      this.emitted[row] = 1;
      this.remaining -= 1;
    }
    const needed = (y: number) => {
      const [low, high] = this.outputRange(y);
      for (let row = low; row <= high; row += 1) if (!this.emitted[row]) return true;
      return false;
    };
    for (const [y, row] of band) if (needed(y)) this.rows.set(y, row.slice());
    this.notePeak();
    for (const y of [...this.rows.keys()]) if (!needed(y)) this.rows.delete(y);
  }

  /** Box reduce of one output row, averaging decoded radiance. */
  private reduceBoxRow(rowAt: (y: number) => Uint16Array, target: number, row: number): void {
    const factor = this.factor;
    const table = this.table;
    const out = this.output;
    const rows: Uint16Array[] = [];
    for (let dy = 0; dy < factor; dy += 1) rows.push(rowAt(row * factor + dy));
    const inverse = 1 / (factor * factor);
    for (let column = 0; column < this.width; column += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let dy = 0; dy < factor; dy += 1) {
        const source = rows[dy]!;
        let index = column * factor * 4;
        for (let dx = 0; dx < factor; dx += 1) {
          r += table[source[index]!]!;
          g += table[source[index + 1]!]!;
          b += table[source[index + 2]!]!;
          a += table[source[index + 3]!]!;
          index += 4;
        }
      }
      const o = target + column * 4;
      out[o] = floatToHalf(r * inverse);
      out[o + 1] = floatToHalf(g * inverse);
      out[o + 2] = floatToHalf(b * inverse);
      out[o + 3] = floatToHalf(a * inverse);
    }
  }

  /** The 2× Gaussian of one output row, in float; alpha is the cell's top-left sample. */
  private reduceGaussianRow(rowAt: (y: number) => Uint16Array, target: number, row: number): void {
    const table = this.table;
    const out = this.output;
    const sourceWidth = this.sourceWidth;
    const centreY = row * 2;
    const rows: (Uint16Array | null)[] = [];
    for (let ky = 0; ky < 4; ky += 1) {
      const sourceY = centreY - 1 + ky;
      rows.push(sourceY < 0 || sourceY >= this.sourceHeight ? null : rowAt(sourceY));
    }
    const centreRow = rows[1]!;
    for (let column = 0; column < this.width; column += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      let weight = 0;
      const centreX = column * 2;
      for (let ky = 0; ky < 4; ky += 1) {
        const source = rows[ky];
        if (!source) continue;
        for (let kx = 0; kx < 4; kx += 1) {
          const sourceX = centreX - 1 + kx;
          if (sourceX < 0 || sourceX >= sourceWidth) continue;
          const w = GAUSSIAN_KERNEL[ky * 4 + kx]!;
          const index = sourceX * 4;
          r += table[source[index]!]! * w;
          g += table[source[index + 1]!]! * w;
          b += table[source[index + 2]!]! * w;
          weight += w;
        }
      }
      const o = target + column * 4;
      out[o] = floatToHalf(r / weight);
      out[o + 1] = floatToHalf(g / weight);
      out[o + 2] = floatToHalf(b / weight);
      out[o + 3] = floatToHalf(table[centreRow[centreX * 4 + 3]!]!);
    }
  }

  /** Release the band buffers once the last tile is in (the frame stays). */
  releaseBands(): void {
    this.band = null;
    this.slotBand = null;
    this.rows.clear();
  }
}

/**
 * Copy one output tile out of a top-down half frame into GL orientation
 * (bottom-up rows) for the resolve upload. `tile` is in GL coordinates
 * (`tileGrid` over the output size).
 */
export function frameTileHalves(
  frame: Uint16Array,
  width: number,
  height: number,
  tile: RenderTile,
  out?: Uint16Array,
): Uint16Array {
  const rows = Math.min(tile.height, height - tile.y);
  const columns = Math.min(tile.width, width - tile.x);
  const result =
    out && out.length >= tile.width * tile.height * 4
      ? out
      : new Uint16Array(tile.width * tile.height * 4);
  for (let row = 0; row < rows; row += 1) {
    const topDown = height - 1 - (tile.y + row);
    const source = (topDown * width + tile.x) * 4;
    result.set(frame.subarray(source, source + columns * 4), row * tile.width * 4);
  }
  return result;
}

/**
 * Place a resolved `RGBA8` output tile (bottom-up, `tile.width` wide) into the
 * top-down output.
 */
export function placeDisplayTile(
  output: Uint8Array,
  width: number,
  height: number,
  tile: RenderTile,
  pixels: Uint8Array,
): void {
  const rows = Math.min(tile.height, height - tile.y);
  const columns = Math.min(tile.width, width - tile.x);
  for (let row = 0; row < rows; row += 1) {
    const topDown = height - 1 - (tile.y + row);
    const source = row * tile.width * 4;
    output.set(pixels.subarray(source, source + columns * 4), (topDown * width + tile.x) * 4);
  }
}
