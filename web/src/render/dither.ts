/**
 * The renderer's pixel dither (`pixel_dither`, `pixel_dither_mode`).
 *
 * The span writer  adds a signed offset to each 16-bit span colour
 * and the store then does `>> 8` — in `vidmem24` as well as `vidmem8`
 * ([docs/architecture.md](../../../docs/architecture.md) rule 6b). It runs **before**
 * the antialiasing reduce, i.e. at the 2× supersampled resolution, and the
 * 4:1 box average turns the raw offsets into the ~½-level noise an original
 * frame carries.
 *
 * **Units.** The ordered/random tables hold the offset in *8-bit output
 * levels*:  scales each entry by `0x100` to reach the 16-bit span
 * (`table[k] * 0x100`), and the later `>> 8` cancels that scale exactly. So a
 * table entry is the number of levels added, and applying it to VistaScape's
 * 8-bit readback is bit-equivalent to the renderer's 16-bit add-then-shift:
 * an integer offset commutes with the RGBA16F → 8-bit rounding, and
 * `clamp(c8 + off, 0, 255)` is the same as clamping the 16-bit value and then
 * shifting. At amount 100 the ordered table is therefore ±5 per supersample
 * (the `±6` in the notes is 15·100/256 ≈ 5.86 rounded up, and the quoted
 * "up to 6 levels" diffs are summed over R+G+B), and the random table is
 * −2…+1. Measured against the render fixtures, the 4:1 reduce
 * of this exact matrix reproduces the reference's ±1 checkerboard pattern.
 *
 * **Randomness.** Both tables are regenerated whenever the amount changes
 * (, tracked in ) from the MSVC LCG
 * `state*the implementation6d + 0x3039`, taking `(state >> 16 & 0xff) - 0x80` as the
 * signed byte. The renderer's RNG state at the start of a frame is unknowable
 * (it carries across renders and every span re-seeds its table cursor), so the
 * port restarts from a fixed seed for reproducibility: the same scene, frame
 * and amount always produce the same pixels. Animations pass the frame index
 * as `seed`, which re-seeds the per-row cursor per frame — the
 * reseed-on-change rule's observable effect without hidden state.
 *
 * **Coverage.** The dither is a *span* writer's rounding, so it only ever sees
 * pixels a scene span wrote. The background overlay is composited into the
 * frame *before* the sweep ( → the 2× replication ), so in
 * the renderer it is copied verbatim and never dithered. VistaScape marks those
 * pixels by writing alpha 0 in the background shader; every scene pass writes
 * (or raises) alpha 1, and `ditherRow` leaves an alpha-0 pixel alone. The
 * random cursor still advances over it, so every scene pixel keeps the same
 * offset it had before the mask existed (R13: the leftover ±1 level of noise
 * on background-only pixels).
 */

/** The ordered 4×4 matrix in memory order (..). */
export const ORDERED_COEFFICIENTS: readonly number[] = [
  -15, 1, -11, 5, 9, -7, 13, -3, -9, 7, -13, 3, 15, -1, 11, -5,
];

/** The MSVC `rand`/LCG multiplier and increment. */
export const LCG_MULTIPLIER = 0x41c64e6d;
export const LCG_INCREMENT = 0x3039;

/**
 * The fixed seed the tables start from. The renderer never seeds
 *  at startup either — it uses whatever the process left there — so
 * any constant is as faithful as another; ours buys determinism.
 */
export const DITHER_SEED = 0x12345678;

/** One LCG step, wrapping to 32 bits like the renderer's `int` multiply. */
export function lcgNext(state: number): number {
  return (Math.imul(state, LCG_MULTIPLIER) + LCG_INCREMENT) | 0;
}

/** The signed byte the table generator takes from one LCG state. */
export function lcgByte(state: number): number {
  return ((state >>> 16) & 0xff) - 0x80;
}

/**
 * The ordered offsets, one per matrix cell, in 8-bit levels. The reference
 * `+ (x >> 31 & 0xff)` before the `>> 8` is C division's truncation toward
 * zero (not a floor): `amount·coef / 256`, truncated.
 */
export function createOrderedTable(amount: number): Int32Array {
  const table = new Int32Array(ORDERED_COEFFICIENTS.length);
  for (let index = 0; index < ORDERED_COEFFICIENTS.length; index += 1) {
    table[index] = Math.trunc((amount * ORDERED_COEFFICIENTS[index]!) / 256);
  }
  return table;
}

/**
 * The random table: 256 entries `floor(amount · r / 8192)` with
 * `r = (state >> 16 & 0xff) - 0x80`, i.e. the plain arithmetic `>> 13` of
 * .
 */
export function createRandomTable(amount: number, seed = DITHER_SEED): Int32Array {
  const table = new Int32Array(256);
  let state = seed | 0;
  for (let index = 0; index < table.length; index += 1) {
    state = lcgNext(state);
    table[index] = Math.floor((amount * lcgByte(state)) / 8192);
  }
  return table;
}

interface DitherTables {
  amount: number;
  ordered: Int32Array;
  random: Int32Array;
}

/**
 * The table pair for an amount. Both are regenerated together when the amount
 * changes, like  does, and reused otherwise (so mode switches at the
 * same amount keep the tables, as in the renderer).
 */
let cachedTables: DitherTables | null = null;

export function ditherTables(amount: number): DitherTables {
  if (cachedTables !== null && cachedTables.amount === amount) return cachedTables;
  cachedTables = {
    amount,
    ordered: createOrderedTable(amount),
    random: createRandomTable(amount),
  };
  return cachedTables;
}

/** Reset the table cache (tests). */
export function resetDitherTables(): void {
  cachedTables = null;
}

/** What one frame's dither needs. */
export interface DitherOptions {
  /** Dither amount 0–255; 0 is off (the caller skips the pass). */
  amount: number;
  /** 1 = ordered 4×4, anything else = random (the UI writes 2). */
  mode: number;
  /** Per-frame cursor seed (the animation frame index); 0 for a still. */
  seed?: number;
}

/** The matrix index for supersample `(x, y)`: the column phase flips every 4 rows. */
export function orderedIndex(x: number, y: number): number {
  return ((x + ((y & 4) >> 1)) & 3) + (y & 3) * 4;
}

function clamp8(value: number): number {
  return value < 0 ? 0 : value > 255 ? 255 : value;
}

/**
 * The random mode's per-row LCG states: row `y` re-seeds its table cursor from
 * the state after `y + 1` steps of `seed`. A banded caller (`frameReduce.ts`)
 * dithers any row on its own with these; `applyDither` walks them in order.
 */
export function ditherRowStates(height: number, seed = 0): Int32Array {
  const states = new Int32Array(Math.max(0, height));
  let state = seed | 0;
  for (let y = 0; y < states.length; y += 1) {
    state = lcgNext(state);
    states[y] = state;
  }
  return states;
}

/**
 * Dither one top-down row `y` of `width` RGBA pixels from `source` into
 * `target` (which may be the same array: each pixel reads only itself).
 * `state` is the row's random-mode LCG state (`ditherRowStates`); the ordered
 * mode ignores it. Alpha is not touched — it is the scene-coverage mask
 * (alpha 0 = only the background wrote this pixel, which the renderer never
 * dithers; see the module comment). The random cursor advances over a skipped
 * pixel so the scene pixels' offsets do not move.
 */
export function ditherRow(
  source: Uint8Array,
  target: Uint8Array,
  y: number,
  width: number,
  mode: number,
  tables: { ordered: Int32Array; random: Int32Array },
  state: number,
): void {
  if (mode === 1) {
    const row = (y & 3) * 4;
    const phase = (y & 4) >> 1;
    const { ordered } = tables;
    for (let x = 0; x < width; x += 1) {
      const index = x * 4;
      if (source[index + 3] === 0) continue;
      const offset = ordered[((x + phase) & 3) + row]!;
      target[index] = clamp8(source[index]! + offset);
      target[index + 1] = clamp8(source[index + 1]! + offset);
      target[index + 2] = clamp8(source[index + 2]! + offset);
    }
    return;
  }
  // Random: the renderer re-seeds its table cursor once per span; VistaScape
  // uses one cursor per row (a span is usually a row segment) and advances
  // it by three entries per pixel, one per channel — R from +1, G +2, B +3.
  const { random } = tables;
  let cursor = lcgByte(state) & 0xff;
  for (let x = 0; x < width; x += 1) {
    const index = x * 4;
    // Advance even for a background-only pixel: the cursor is per row, not per
    // run of dithered pixels, so masking a pixel must not shift its neighbours.
    const base = cursor;
    cursor = (cursor + 3) & 0xff;
    if (source[index + 3] === 0) continue;
    target[index] = clamp8(source[index]! + random[(base + 1) & 0xff]!);
    target[index + 1] = clamp8(source[index + 1]! + random[(base + 2) & 0xff]!);
    target[index + 2] = clamp8(source[index + 2]! + random[(base + 3) & 0xff]!);
  }
}

/**
 * Dither top-down RGBA rows at the resolution they were drawn at (the
 * supersampled frame, before the AA reduce). Returns a new buffer; the alpha
 * channel is untouched (the renderer dithers R/G/B only).
 */
export function applyDither(
  rgba: Uint8Array,
  width: number,
  height: number,
  options: DitherOptions,
): Uint8Array {
  const amount = Math.trunc(options.amount);
  if (!Number.isFinite(amount) || amount === 0) return rgba;
  const tables = ditherTables(amount);
  const output = new Uint8Array(rgba.length);
  output.set(rgba);
  const states = ditherRowStates(height, options.seed ?? 0);
  const stride = width * 4;
  for (let y = 0; y < height; y += 1) {
    const offset = y * stride;
    ditherRow(
      rgba.subarray(offset, offset + stride),
      output.subarray(offset, offset + stride),
      y,
      width,
      options.mode,
      tables,
      states[y]!,
    );
  }
  return output;
}
