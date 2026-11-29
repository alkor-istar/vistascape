/**
 * The per-slot **flare** post-pass.
 *
 * The renderer's only glow/bloom term. It is not part of any emitter: after the
 * sweep and **before** the antialias reduce, when the
 * *Flare effects* setting (`flare`, V4S `0x2dc`, global ) is on, it
 * walks the 24-bit framebuffer whose top byte is the span's material index.
 * For every pixel whose slot has a non-zero flare intensity it scatters a
 * distance-weighted brightening into the surrounding disc, **into the live
 * framebuffer**, so overlapping sources accumulate:
 *
 * ```
 * I  = clamp(flare_intensity[slot], 1, 100)        ; 0 = skip
 * D  = max(1, (100 − I) · 512 / 100)
 * r  = clamp(flare_radius[slot], 1, 100)           ; pixels of the drawn frame
 * R' = R + (G + B) / 16                            ; the boosted source colour
 * G' = G + (R' + B) / 16
 * B' = B + (R' + G') / 16
 * if max(R', G', B') <= 0x40: skip
 * for dy, dx in [−r..r]² \ {(0, 0)}:
 *     i = trunc(256 · sqrt((dy² + dx²) / r²) + 1)
 *     if i >= 256: continue                        ; outside the disc
 *     dst.c += (S.c · (256 − dst.c) / D) / i         ; per channel, live dst
 * ```
 *
 * All arithmetic is the renderer's integer arithmetic: `/` truncates, the
 * argument is clamped to 0..255, and the destination's index byte is kept. The
 * source colour is the **boosted** one (`S = R',G',B'`), taken from a copy of
 * the frame so a source's own pixel is never brightened by itself; only `dst`
 * is live. `D` and the boosted colour are computed from the *copy*, never the
 * live destination.
 *
 * `sources` is one byte per drawn pixel, the dominant material slot of that
 * pixel (VistaScape's equivalent of the framebuffer's index byte). `radius` is in
 * **drawn-frame pixels**: the renderer runs the pass on the AA-doubled buffer,
 * so a scene rendered with `antialiasing` keeps the same radius in output
 * pixels as the renderer does.
 *
 * The runtime attribute table is BSS filled from the start-up attributes and a
 * Vista-format file never overwrites it (`waterfall-mechanism.md` §5):
 * water4/5 carry flare 80/5 and 80/10, the sun 80/10, everything else 0.
 */

/** Per-slot flare attributes, as the pass reads them. */
export interface FlareTable {
  /** `flare_intensity` per slot (0 skips the slot). */
  intensity: Uint8Array;
  /** `flare_radius` per slot, in drawn-frame pixels. */
  radius: Uint8Array;
  /** The largest clamped radius among the slots that glow (0 = nothing to do). */
  maxRadius: number;
}

/** The slots that can glow in a default scene, for a bounds check in tests. */
export const FLARE_WATER4 = 0x36;
export const FLARE_WATER5 = 0x37;
export const FLARE_SUN = 0x4d;

/**
 * Build the pass's table from a 256-entry colour-slot list (the document's
 * `colours.slots`; `flare_intensity`/`flare_radius` are the raw attribute
 * bytes). Returns null when no slot has an intensity, so the caller can skip
 * the whole stage and its readback.
 */
export function flareTableFromSlots(
  slots: readonly { attributes: { flare_intensity: number; flare_radius: number } }[],
): FlareTable | null {
  const intensity = new Uint8Array(256);
  const radius = new Uint8Array(256);
  let maxRadius = 0;
  for (let slot = 0; slot < 256; slot += 1) {
    const attributes = slots[slot]?.attributes;
    const i = Math.max(0, Math.min(255, Math.round(attributes?.flare_intensity ?? 0)));
    const r = Math.max(0, Math.min(255, Math.round(attributes?.flare_radius ?? 0)));
    intensity[slot] = i;
    radius[slot] = r;
    if (i !== 0) maxRadius = Math.max(maxRadius, clampRadius(r));
  }
  return maxRadius > 0 ? { intensity, radius, maxRadius } : null;
}

/** : a radius byte is clamped to 1..100, and 0 becomes 1. */
export function clampRadius(radius: number): number {
  return Math.max(1, Math.min(100, radius));
}

/** : a non-zero intensity is clamped to 1..100. */
export function clampIntensity(intensity: number): number {
  return Math.max(1, Math.min(100, intensity));
}

/** `D = max(1, (100 − I)·512/100)` (integer division). */
export function flareDivisor(intensity: number): number {
  return Math.max(1, Math.trunc(((100 - clampIntensity(intensity)) * 512) / 100));
}

/** The falloff table cache, keyed by radius. */
const falloffCache = new Map<number, Int32Array>();

/**
 * `i = trunc(256·sqrt((dy²+dx²)/r²) + 1)` for the `(2r+1)²` window (row-major,
 * `0` at the centre); `>= 256` means the target is outside the disc. Cached per
 * radius because a whole-frame pass evaluates it once per source and offset.
 */
export function flareFalloff(radius: number): Int32Array {
  const r = clampRadius(radius);
  const cache = falloffCache.get(r);
  if (cache) return cache;
  const size = 2 * r + 1;
  const table = new Int32Array(size * size);
  for (let dy = -r; dy <= r; dy += 1) {
    for (let dx = -r; dx <= r; dx += 1) {
      if (dy === 0 && dx === 0) {
        table[(dy + r) * size + dx + r] = 0;
        continue;
      }
      const value = Math.trunc(256 * Math.sqrt((dy * dy + dx * dx) / (r * r)) + 1);
      table[(dy + r) * size + dx + r] = value;
    }
  }
  falloffCache.set(r, table);
  return table;
}

/** The renderer's boosted source colour `R + (G+B)>>4`, `G + (R'+B)>>4`, … */
export function flareBoost(red: number, green: number, blue: number): [number, number, number] {
  const r = red + ((green + blue) >> 4);
  const g = green + ((r + blue) >> 4);
  const b = blue + ((r + g) >> 4);
  return [r, g, b];
}

/** One source pixel's precomputed scatter terms. */
interface Scatter {
  radius: number;
  divisor: number;
  red: number;
  green: number;
  blue: number;
}

/** The pass's source test: null when the pixel does not glow. */
function scatterAt(
  table: FlareTable,
  slot: number,
  red: number,
  green: number,
  blue: number,
): Scatter | null {
  const intensity = table.intensity[slot]!;
  if (intensity === 0) return null;
  const [r0, g0, b0] = flareBoost(red, green, blue);
  if (Math.max(r0, g0, b0) <= 0x40) return null;
  return {
    radius: clampRadius(table.radius[slot]!),
    divisor: flareDivisor(intensity),
    red: r0,
    green: g0,
    blue: b0,
  };
}

/** Add one source's contribution to one live pixel at `row[o..o+2]`. */
function accumulate(row: Uint8Array, o: number, source: Scatter, i: number): void {
  const divisor = source.divisor;
  // `dst.c += (S.c·(256 − dst.c)/D)/i`, each `/` a C integer division.
  let value = row[o]!;
  value += Math.trunc(Math.trunc((source.red * (256 - value)) / divisor) / i);
  row[o] = value > 255 ? 255 : value < 0 ? 0 : value;
  value = row[o + 1]!;
  value += Math.trunc(Math.trunc((source.green * (256 - value)) / divisor) / i);
  row[o + 1] = value > 255 ? 255 : value < 0 ? 0 : value;
  value = row[o + 2]!;
  value += Math.trunc(Math.trunc((source.blue * (256 - value)) / divisor) / i);
  row[o + 2] = value > 255 ? 255 : value < 0 ? 0 : value;
}

/**
 * Apply the pass to a whole top-down frame in place. `sources` is one slot byte
 * per pixel (`width·height`). The frame must be the **dithered** one: the
 * expected sweep dithers each span before this pass runs, and the AA reduce
 * comes after it.
 */
export function applyFlare(
  frame: Uint8Array,
  sources: Uint8Array,
  width: number,
  height: number,
  table: FlareTable,
): void {
  // The source is a copy: the pass reads `copy` and writes the live frame, so a
  // pixel's own boost never feeds back into its own scatter.
  const copy = frame.slice();
  const stride = width * 4;
  for (let y = 0; y < height; y += 1) {
    const row = y * stride;
    const sourceRow = y * width;
    for (let x = 0; x < width; x += 1) {
      const o = row + x * 4;
      const source = scatterAt(
        table,
        sources[sourceRow + x]!,
        copy[o]!,
        copy[o + 1]!,
        copy[o + 2]!,
      );
      if (!source) continue;
      const r = source.radius;
      const size = 2 * r + 1;
      const falloff = flareFalloff(r);
      const y0 = Math.max(-r, -y);
      const y1 = Math.min(r, height - 1 - y);
      const x0 = Math.max(-r, -x);
      const x1 = Math.min(r, width - 1 - x);
      for (let dy = y0; dy <= y1; dy += 1) {
        const targetRow = (y + dy) * stride;
        const falloffRow = (dy + r) * size + r;
        for (let dx = x0; dx <= x1; dx += 1) {
          const i = falloff[falloffRow + dx]!;
          if (i >= 256 || (dy === 0 && dx === 0)) continue;
          accumulate(frame, targetRow + (x + dx) * 4, source, i);
        }
      }
    }
  }
}

/**
 * A banded variant of `applyFlare` for the tiled render, which never holds the
 * whole drawn frame.
 *
 * The renderer's scatter is sequential: row-major sources, each writing into
 * the live frame, so a target's value depends on the *order* of the sources
 * that reach it. Rows must therefore arrive **top-down and in order**. The
 * stream keeps a window of `2·maxRadius + 1` source rows (the untouched copy)
 * and the same target rows (the live values), scatters a source row once the
 * last row it can reach has arrived (`s + maxRadius`), and emits target row
 * `s − maxRadius` once its last source (`s`) is done. Memory is two windows,
 * independent of the frame height.
 */
export class FlareStream {
  private readonly table: FlareTable;
  private readonly width: number;
  private readonly height: number;
  private readonly emitRows: (top: number, rows: Uint8Array, count: number) => void;
  /** Untouched source rows and live target rows, by absolute top-down row. */
  private readonly rows = new Map<
    number,
    { source: Uint8Array; target: Uint8Array; slots: Uint8Array }
  >();
  /** The next source row to scatter (−1 before the first row arrives). */
  private next = -1;
  /** The next row to emit (top-down). */
  private emit = 0;
  /** One past the highest row received. */
  private received = 0;
  private finished = false;

  constructor(
    table: FlareTable,
    width: number,
    height: number,
    emitRows: (top: number, rows: Uint8Array, count: number) => void,
  ) {
    this.table = table;
    this.width = width;
    this.height = height;
    this.emitRows = emitRows;
  }

  /**
   * Add `count` consecutive top-down rows starting at `top` (dithered RGBA
   * rows, `width·4` bytes each, plus one slot byte per pixel in `sources`).
   * Rows must be added in increasing order. Flushed rows are handed to the
   * callback as contiguous runs.
   */
  addRows(top: number, rows: Uint8Array, sources: Uint8Array, count: number): void {
    if (count <= 0) return;
    if (this.received === 0) {
      this.next = top;
      this.emit = top;
    }
    if (top !== this.received) {
      throw new Error(`flare: row ${top} arrived after ${this.received}`);
    }
    const stride = this.width * 4;
    for (let index = 0; index < count; index += 1) {
      const offset = index * stride;
      this.rows.set(top + index, {
        source: rows.slice(offset, offset + stride),
        target: rows.slice(offset, offset + stride),
        slots: sources.slice(index * this.width, (index + 1) * this.width),
      });
      this.received = top + index + 1;
    }
    this.pump();
  }

  /** Process every source row whose target window is complete. */
  private pump(): void {
    const radius = this.table.maxRadius;
    while (this.next >= 0 && this.next + radius < this.received) {
      this.scatterRow(this.next);
      this.next += 1;
      const ready = this.next - 1 - radius;
      if (ready >= this.emit) this.flushThrough(ready);
    }
  }

  /** Scatter one source row into the live target rows it can reach. */
  private scatterRow(y: number): void {
    const entry = this.rows.get(y);
    if (!entry) return;
    const slots = entry.slots;
    for (let x = 0; x < this.width; x += 1) {
      const o = x * 4;
      const source = scatterAt(
        this.table,
        slots[x]!,
        entry.source[o]!,
        entry.source[o + 1]!,
        entry.source[o + 2]!,
      );
      if (!source) continue;
      const r = source.radius;
      const size = 2 * r + 1;
      const falloff = flareFalloff(r);
      const y0 = Math.max(-r, -y);
      const y1 = Math.min(r, this.height - 1 - y);
      const x0 = Math.max(-r, -x);
      const x1 = Math.min(r, this.width - 1 - x);
      for (let dy = y0; dy <= y1; dy += 1) {
        const target = this.rows.get(y + dy);
        if (!target) continue;
        const falloffRow = (dy + r) * size + r;
        for (let dx = x0; dx <= x1; dx += 1) {
          const i = falloff[falloffRow + dx]!;
          if (i >= 256 || (dy === 0 && dx === 0)) continue;
          accumulate(target.target, (x + dx) * 4, source, i);
        }
      }
    }
  }

  /** Emit rows `emit..through` as one run and drop rows no longer needed. */
  private flushThrough(through: number): void {
    const count = through - this.emit + 1;
    if (count <= 0) return;
    const stride = this.width * 4;
    const output = new Uint8Array(count * stride);
    for (let index = 0; index < count; index += 1) {
      const row = this.rows.get(this.emit + index);
      if (row) output.set(row.target, index * stride);
    }
    this.emitRows(this.emit, output, count);
    this.emit = through + 1;
    // A row can only be a target for sources up to row + maxRadius; once the
    // next source is past that, its live values can go.
    for (const key of this.rows.keys()) {
      if (key < this.emit) this.rows.delete(key);
    }
  }

  /**
   * Flush the tail once every row has arrived: the last `maxRadius` rows have
   * no later source, so emit them as they are. Must be called exactly once
   * after the last `addRows`.
   */
  finish(): void {
    if (this.finished) return;
    this.finished = true;
    // Sources whose window reaches past the frame bottom: their targets are
    // already there, so they must still run (the renderer clamps at the edge).
    const radius = this.table.maxRadius;
    while (this.next >= 0 && this.next < this.height) {
      this.scatterRow(this.next);
      this.next += 1;
      const ready = Math.min(this.height - 1, this.next - 1 - radius);
      if (ready >= this.emit) this.flushThrough(ready);
    }
    if (this.emit < this.height) this.flushThrough(this.height - 1);
    this.rows.clear();
  }
}
