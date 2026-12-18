import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  combineAxes,
  getTouchFlight,
  resetTouchFlight,
  setTouchAxes,
  setTouchFast,
  subscribeTouchFlight,
  touchFlightActive,
} from '@/app/layout/touchFlight';
import { axesFromKeys, flyPatch } from '@/render/navigation';
import { createDefaultDocument } from '@/scene/document';

afterEach(resetTouchFlight);

describe('touch flight', () => {
  it('stores the joystick axes and the fast toggle, and tells listeners', () => {
    const listener = vi.fn();
    const off = subscribeTouchFlight(listener);
    expect(touchFlightActive()).toBe(false);
    setTouchAxes({ right: 0.5, forward: -1, up: 0 });
    expect(getTouchFlight().axes).toEqual({ right: 0.5, forward: -1, up: 0 });
    expect(touchFlightActive()).toBe(true);
    setTouchFast(true);
    expect(getTouchFlight().fast).toBe(true);
    resetTouchFlight();
    expect(touchFlightActive()).toBe(false);
    expect(listener).toHaveBeenCalledTimes(3);
    off();
    setTouchAxes({ right: 1, forward: 0, up: 0 });
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it('adds the key axes and the stick, clipped to one', () => {
    const keys = axesFromKeys(new Set(['w', 'd']));
    expect(combineAxes(keys, { right: 0, forward: 0, up: 1 })).toEqual({
      right: 1,
      forward: 1,
      up: 1,
    });
    expect(combineAxes(keys, { right: 0.5, forward: -0.25, up: 0 })).toEqual({
      right: 1,
      forward: 0.75,
      up: 0,
    });
  });

  it('feeds flyPatch like the keys: the stick moves the camera, fast goes further', () => {
    const settings = createDefaultDocument().settings;
    const slow = flyPatch(
      settings,
      combineAxes(axesFromKeys(new Set()), { right: 0, forward: 1, up: 0 }),
      0.05,
    );
    const fast = flyPatch(
      settings,
      combineAxes(axesFromKeys(new Set()), { right: 0, forward: 1, up: 0 }),
      0.05,
      true,
    );
    expect(slow).not.toBeNull();
    const travel = (patch: typeof slow) => {
      const [x, y, z] = patch!.camera_position!;
      const [x0, y0, z0] = settings.camera_position;
      return Math.hypot(x - x0, y - y0, z - z0);
    };
    expect(travel(fast)).toBeGreaterThan(travel(slow));
    // A centred stick asks for nothing.
    expect(
      flyPatch(
        settings,
        combineAxes(axesFromKeys(new Set()), { right: 0, forward: 0, up: 0 }),
        0.05,
      ),
    ).toBeNull();
  });
});
