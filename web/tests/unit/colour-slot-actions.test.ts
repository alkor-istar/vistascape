/**
 * The Colors dialog's two-slot actions (docs/user-guide.md).
 *
 * Every expectation here is a measured value: the probe diffed the
 * whole 256-slot table after each action and fits the formula exactly on all
 * 24 channels. The spread cases therefore pin the arithmetic (the truncation
 * and the higher-slot anchoring), not just "some gradient".
 */
import { describe, expect, it } from 'vitest';

import {
  actionWrites,
  copyWrites,
  spreadChannel,
  spreadWrites,
  swapWrites,
  type Rgb,
} from '@/screens/colours/slotActions';

/** The startup water page (q2 evidence). */
const BEACH: Rgb = [176, 160, 128]; // 0x32
const WATER1: Rgb = [32, 64, 80]; // 0x33
const WATER5: Rgb = [208, 208, 208]; // 0x37
const WATER3: Rgb = [112, 144, 160]; // 0x35

const bySlot = (writes: ReturnType<typeof spreadWrites>) =>
  Object.fromEntries(writes.map((write) => [write.slot, write.rgb]));

describe('spreadChannel', () => {
  it('keeps both endpoints exactly', () => {
    expect(spreadChannel(176, 208, 2, 0)).toBe(176);
    expect(spreadChannel(176, 208, 2, 2)).toBe(208);
  });

  it('truncates toward zero, which matters when hi < lo', () => {
    // Beach -> Water 3, channel R: 112 - trunc((112-176)*2/3) = 112 + 42 = 154.
    // floor/round of the quotient would give 155, which q2 rejects; the whole
    // measured triple is pinned in the spread case below.
    expect(spreadChannel(176, 112, 3, 1)).toBe(154);
  });
});

describe('spreadWrites', () => {
  it('matches the measured Water 1 -> Water 5 gradient (0x34..0x36)', () => {
    const writes = spreadWrites(0x33, WATER1, 0x37, WATER5);
    expect(writes.map((write) => write.slot)).toEqual([0x34, 0x35, 0x36]);
    expect(writes.map((write) => write.rgb)).toEqual([
      [76, 100, 112],
      [120, 136, 144],
      [164, 172, 176],
    ]);
  });

  it('is independent of click order and keeps the endpoints out of the writes', () => {
    const forward = spreadWrites(0x32, BEACH, 0x37, WATER5);
    const backward = spreadWrites(0x37, WATER5, 0x32, BEACH);
    expect(backward).toEqual(forward);
    expect(forward.map((write) => write.slot)).toEqual([0x33, 0x34, 0x35, 0x36]);
    expect(forward.map((write) => write.rgb)).toEqual([
      [183, 170, 144],
      [189, 180, 160],
      [196, 189, 176],
      [202, 199, 192],
    ]);
    expect(bySlot(forward)[0x32]).toBeUndefined();
    expect(bySlot(forward)[0x37]).toBeUndefined();
  });

  it('matches the measured Beach -> Water 3 gradient (0x33..0x34)', () => {
    expect(spreadWrites(0x32, BEACH, 0x35, WATER3)).toEqual([
      { slot: 0x33, rgb: [154, 154, 139] },
      { slot: 0x34, rgb: [133, 149, 150] },
    ]);
  });

  it('leaves adjacent or identical slots alone', () => {
    expect(spreadWrites(0x34, WATER1, 0x35, WATER3)).toEqual([]);
    expect(spreadWrites(0x33, WATER1, 0x33, WATER1)).toEqual([]);
  });
});

describe('copyWrites / swapWrites', () => {
  it('copies the source RGB onto the target only', () => {
    expect(copyWrites(0x33, WATER1, 0x36)).toEqual([{ slot: 0x36, rgb: [32, 64, 80] }]);
    expect(copyWrites(0x33, WATER1, 0x33)).toEqual([]);
  });

  it('exchanges the two RGB triples', () => {
    expect(swapWrites(0x34, [64, 96, 112], 0x37, WATER5)).toEqual([
      { slot: 0x34, rgb: [208, 208, 208] },
      { slot: 0x37, rgb: [64, 96, 112] },
    ]);
    expect(swapWrites(0x34, WATER1, 0x34, WATER5)).toEqual([]);
  });
});

describe('actionWrites', () => {
  it('dispatches the three actions', () => {
    expect(actionWrites('copy', 0x33, WATER1, 0x36, WATER5)).toEqual(
      copyWrites(0x33, WATER1, 0x36),
    );
    expect(actionWrites('swap', 0x33, WATER1, 0x38, WATER5)).toEqual(
      swapWrites(0x33, WATER1, 0x38, WATER5),
    );
    expect(actionWrites('spread', 0x33, WATER1, 0x37, WATER5)).toEqual(
      spreadWrites(0x33, WATER1, 0x37, WATER5),
    );
  });
});
