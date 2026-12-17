/**
 * How much of the terrain each colour slot paints: the cell count per slot
 * from the derived colour map (`DerivedMaps.color`, one slot per sample).
 * Memoised on the map's array, so it runs once per colour-map change.
 */
export interface SlotUsage {
  /** Samples painted with each slot. */
  counts: Uint32Array;
  /** Total samples counted. */
  total: number;
  /** The largest single count (the bar scale). */
  max: number;
}

const cache = new WeakMap<Uint8Array, SlotUsage>();

export function slotUsage(color: Uint8Array): SlotUsage {
  const cached = cache.get(color);
  if (cached) return cached;
  const counts = new Uint32Array(256);
  for (let index = 0; index < color.length; index += 1) counts[color[index]!]! += 1;
  let max = 0;
  for (const count of counts) if (count > max) max = count;
  const usage: SlotUsage = { counts, total: color.length, max };
  cache.set(color, usage);
  return usage;
}

/** 0..1 bar length for a slot; 0 when it paints nothing. A tiny share still shows a sliver. */
export function usageFraction(usage: SlotUsage | null, slot: number): number {
  if (!usage || usage.max === 0) return 0;
  const count = usage.counts[slot] ?? 0;
  if (count === 0) return 0;
  return Math.max(0.06, Math.sqrt(count / usage.max));
}
