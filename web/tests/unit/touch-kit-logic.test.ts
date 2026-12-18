import { describe, expect, it } from 'vitest';

import { axesFromKeys } from '@/render/navigation';
import {
  clampSideWidth,
  clampToRadius,
  dragHeight,
  PEEK_HEIGHT_PX,
  resolveSnap,
  snapHeights,
  stepSnap,
  stickAxes,
  STICK_DEAD_ZONE,
  verticalAxis,
  ZERO_AXES,
} from '@/app/ui';

describe('sheet snap maths', () => {
  const heights = snapHeights(800);

  it('derives peek, half and full from the container', () => {
    expect(heights).toEqual({ peek: PEEK_HEIGHT_PX, half: 400, full: 800 });
    // A tiny container never inverts the order.
    const tiny = snapHeights(60);
    expect(tiny.peek).toBeLessThanOrEqual(tiny.half);
    expect(tiny.half).toBeLessThanOrEqual(tiny.full);
  });

  it('clamps a drag between zero and full', () => {
    expect(dragHeight(400, 100, heights)).toBe(500);
    expect(dragHeight(400, 1000, heights)).toBe(800);
    expect(dragHeight(400, -1000, heights)).toBe(0);
  });

  it('settles on the nearest snap, projecting the fling velocity', () => {
    expect(resolveSnap(380, 0, heights, false)).toBe('half');
    expect(resolveSnap(650, 0, heights, false)).toBe('full');
    expect(resolveSnap(120, 0, heights, false)).toBe('peek');
    // A fast upward fling from near peek reaches half.
    expect(resolveSnap(120, 2, heights, false)).toBe('half');
    // A fast downward fling from half drops to peek.
    expect(resolveSnap(400, -2.5, heights, false)).toBe('peek');
  });

  it('closes a dismissible sheet dragged below half the peek height', () => {
    expect(resolveSnap(20, 0, heights, true)).toBe('close');
    expect(resolveSnap(20, 0, heights, false)).toBe('peek');
    expect(resolveSnap(80, 0, heights, true)).toBe('peek');
  });

  it('steps between snaps and stops at the ends', () => {
    expect(stepSnap('peek', 1)).toBe('half');
    expect(stepSnap('half', 1)).toBe('full');
    expect(stepSnap('full', 1)).toBe('full');
    expect(stepSnap('half', -1)).toBe('peek');
    expect(stepSnap('peek', -1)).toBe('peek');
  });
});

describe('SideSheet width', () => {
  it('stays within 320-420 px', () => {
    expect(clampSideWidth(100)).toBe(320);
    expect(clampSideWidth(360)).toBe(360);
    expect(clampSideWidth(999)).toBe(420);
    expect(clampSideWidth(Number.NaN)).toBe(360);
  });
});

describe('joystick axes', () => {
  it('reads centred inside the dead zone', () => {
    expect(stickAxes(0, 0, 50)).toEqual({ right: 0, forward: 0 });
    expect(stickAxes(50 * STICK_DEAD_ZONE * 0.9, 0, 50)).toEqual({ right: 0, forward: 0 });
  });

  it('maps up on screen to forward and right to right', () => {
    expect(stickAxes(50, 0, 50)).toEqual({ right: 1, forward: 0 });
    expect(stickAxes(-50, 0, 50)).toEqual({ right: -1, forward: 0 });
    expect(stickAxes(0, -50, 50)).toEqual({ right: 0, forward: 1 });
    expect(stickAxes(0, 50, 50)).toEqual({ right: 0, forward: -1 });
  });

  it('clips beyond the radius and keeps the direction', () => {
    const far = stickAxes(300, -300, 50);
    expect(Math.hypot(far.right, far.forward)).toBeCloseTo(1, 6);
    expect(far.right).toBeCloseTo(far.forward, 6);
  });

  it('is proportional between the dead zone and the rim', () => {
    const half = stickAxes(25, 0, 50);
    expect(half.right).toBeGreaterThan(0.3);
    expect(half.right).toBeLessThan(0.7);
  });

  it('clamps the knob to the radius', () => {
    expect(clampToRadius(30, 40, 100)).toEqual({ x: 30, y: 40 });
    const out = clampToRadius(300, 400, 50);
    expect(Math.hypot(out.x, out.y)).toBeCloseTo(50, 6);
  });

  it('combines the up and down buttons', () => {
    expect(verticalAxis(true, false)).toBe(1);
    expect(verticalAxis(false, true)).toBe(-1);
    expect(verticalAxis(true, true)).toBe(0);
    expect(verticalAxis(false, false)).toBe(0);
  });

  it('has the same shape as the keyboard axes', () => {
    expect(Object.keys(ZERO_AXES).sort()).toEqual(Object.keys(axesFromKeys(new Set())).sort());
  });
});
