import { beforeEach, describe, expect, it } from 'vitest';

import { LOSS_WINDOW_MS, LossTracker } from '@/render/gpu/lossTracker';
import {
  contextLossCount,
  readDeviceTierInputs,
  recordContextLoss,
  resetTierRuntime,
  subscribeTierInputs,
} from '@/render/gpu/tierRuntime';
import { deviceTier } from '@/render/gpu/tier';

describe('LossTracker', () => {
  it('steps down on the second loss inside five minutes only', () => {
    const tracker = new LossTracker();
    expect(tracker.recordLoss(0)).toEqual({ count: 1, stepDown: false });
    expect(tracker.recordLoss(LOSS_WINDOW_MS - 1)).toEqual({ count: 2, stepDown: true });
    // The pair was consumed: a third loss starts a new window.
    expect(tracker.recordLoss(LOSS_WINDOW_MS)).toEqual({ count: 3, stepDown: false });
    expect(tracker.recordLoss(LOSS_WINDOW_MS + 1000).stepDown).toBe(true);
  });

  it('forgets a loss older than the window', () => {
    const tracker = new LossTracker();
    tracker.recordLoss(0);
    expect(tracker.recordLoss(LOSS_WINDOW_MS + 1).stepDown).toBe(false);
    expect(tracker.count).toBe(2);
  });

  it('resets', () => {
    const tracker = new LossTracker();
    tracker.recordLoss(0);
    tracker.reset();
    expect(tracker.count).toBe(0);
    expect(tracker.recordLoss(1).stepDown).toBe(false);
  });
});

describe('tier runtime (session state)', () => {
  beforeEach(() => resetTierRuntime());

  it('counts losses, steps down once and persists it for the session', () => {
    let notified = 0;
    const off = subscribeTierInputs(() => {
      notified += 1;
    });
    expect(recordContextLoss(1000)).toEqual({ count: 1, steppedDown: false });
    expect(readDeviceTierInputs('x').stepDown).toBe(0);
    expect(recordContextLoss(2000)).toEqual({ count: 2, steppedDown: true });
    expect(contextLossCount()).toBe(2);
    expect(notified).toBe(1);
    const inputs = readDeviceTierInputs('x');
    expect(inputs.stepDown).toBe(1);
    expect(sessionStorage.getItem('vistascape.tier-stepdown')).toBe('1');
    expect(deviceTier('high', inputs)).toBe('mid');
    off();
  });
});
