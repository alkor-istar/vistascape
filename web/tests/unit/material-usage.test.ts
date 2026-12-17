// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { slotUsage, usageFraction } from '@/scene/materialUsage';

describe('slot usage', () => {
  it('counts samples per slot and memoises on the array', () => {
    const color = new Uint8Array([1, 1, 1, 1, 2, 2, 3, 0]);
    const usage = slotUsage(color);
    expect(usage.counts[1]).toBe(4);
    expect(usage.counts[2]).toBe(2);
    expect(usage.counts[3]).toBe(1);
    expect(usage.counts[0]).toBe(1);
    expect(usage.total).toBe(8);
    expect(usage.max).toBe(4);
    expect(slotUsage(color)).toBe(usage);
  });

  it('scales the bar with a floor for tiny shares and zero for unused slots', () => {
    const color = new Uint8Array(10000).fill(5);
    color[0] = 6;
    const usage = slotUsage(color);
    expect(usageFraction(usage, 5)).toBe(1);
    expect(usageFraction(usage, 6)).toBeGreaterThanOrEqual(0.06);
    expect(usageFraction(usage, 7)).toBe(0);
    expect(usageFraction(null, 5)).toBe(0);
  });
});
