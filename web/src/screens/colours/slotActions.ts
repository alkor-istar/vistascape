/**
 * The Colors dialog's two-slot actions (ui.md § Colors dialog):
 * pick a slot, press Copy / Swap / Spread, pick a second slot.
 *
 * All three move RGB only — the five attribute bytes never travel — and the
 * original writes the live table at once, so the editor applies the returned
 * writes in one store update (one undo step).
 *
 * Spread is pinned to the renderer's arithmetic (driven 2026-11-26, `q2-colors-
 * copy-swap-spread.txt`): both endpoints are kept and every slot id strictly
 * between them is rewritten with
 *
 *     C(k) = C_hi − trunc((C_hi − C_lo) · (n − k) / n)
 *
 * where lo/hi are the lower/higher **slot ids** (independent of click order),
 * n = hi − lo and k = slot − lo. `trunc` is toward zero, not `round`/`floor`/
 * `ceil` — the measured channels rule those out.
 */

export type Rgb = readonly [number, number, number];

/** The three armed actions of the Colors dialog. */
export type SlotAction = 'copy' | 'swap' | 'spread';

/** One slot's new RGB. */
export interface SlotWrite {
  slot: number;
  rgb: [number, number, number];
}

const copy = (rgb: Rgb): [number, number, number] => [rgb[0], rgb[1], rgb[2]];

/** Copy: the first slot's RGB onto the second (nothing for the same slot). */
export function copyWrites(sourceSlot: number, source: Rgb, targetSlot: number): SlotWrite[] {
  if (sourceSlot === targetSlot) return [];
  return [{ slot: targetSlot, rgb: copy(source) }];
}

/** Swap: exchange the two slots' RGB (attributes stay put). */
export function swapWrites(aSlot: number, a: Rgb, bSlot: number, b: Rgb): SlotWrite[] {
  if (aSlot === bSlot) return [];
  return [
    { slot: aSlot, rgb: copy(b) },
    { slot: bSlot, rgb: copy(a) },
  ];
}

/** One channel of the spread, at `k` slots above the lower endpoint. */
export function spreadChannel(lo: number, hi: number, n: number, k: number): number {
  return hi - Math.trunc(((hi - lo) * (n - k)) / n);
}

/**
 * Spread: keep both endpoints and rewrite every slot id strictly between them,
 * in ascending slot order. Click order does not matter.
 */
export function spreadWrites(aSlot: number, a: Rgb, bSlot: number, b: Rgb): SlotWrite[] {
  const loSlot = Math.min(aSlot, bSlot);
  const hiSlot = Math.max(aSlot, bSlot);
  if (loSlot === hiSlot) return [];
  const lo = aSlot < bSlot ? a : b;
  const hi = aSlot < bSlot ? b : a;
  const n = hiSlot - loSlot;
  const writes: SlotWrite[] = [];
  for (let k = 1; k < n; k += 1) {
    writes.push({
      slot: loSlot + k,
      rgb: [
        spreadChannel(lo[0], hi[0], n, k),
        spreadChannel(lo[1], hi[1], n, k),
        spreadChannel(lo[2], hi[2], n, k),
      ],
    });
  }
  return writes;
}

/** Every slot an action rewrites, given the two picked slots. */
export function actionWrites(
  action: SlotAction,
  firstSlot: number,
  firstRgb: Rgb,
  secondSlot: number,
  secondRgb: Rgb,
): SlotWrite[] {
  switch (action) {
    case 'copy':
      return copyWrites(firstSlot, firstRgb, secondSlot);
    case 'swap':
      return swapWrites(firstSlot, firstRgb, secondSlot, secondRgb);
    case 'spread':
      return spreadWrites(firstSlot, firstRgb, secondSlot, secondRgb);
  }
}
