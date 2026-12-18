/**
 * Touch gesture recogniser (Android plan §4.6): synthetic pointer sequences
 * with a fake clock, so timing and slop are deterministic.
 */
import { describe, expect, it } from 'vitest';

import {
  createGestureRecognizer,
  pinchNotches,
  type GestureHandlers,
  type GestureOptions,
  type PointerSample,
} from '@/app/gestures';

/** A manual clock that implements the recogniser's injectable timers. */
function fakeClock() {
  let time = 0;
  let nextId = 1;
  const pending = new Map<number, { at: number; run: () => void }>();
  return {
    timers: {
      now: () => time,
      setTimeout: (run: () => void, ms: number) => {
        const id = nextId++;
        pending.set(id, { at: time + ms, run });
        return id;
      },
      clearTimeout: (id: unknown) => {
        pending.delete(id as number);
      },
    },
    advance(ms: number) {
      const target = time + ms;
      for (;;) {
        const due = [...pending.entries()]
          .filter(([, t]) => t.at <= target)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        pending.delete(due[0]);
        time = due[1].at;
        due[1].run();
      }
      time = target;
    },
    get pending() {
      return pending.size;
    },
  };
}

function setup(options: GestureOptions = {}) {
  const clock = fakeClock();
  const log: string[] = [];
  const pinches: Array<{
    ratio: number;
    total: number;
    mx: number;
    my: number;
    dx: number;
    dy: number;
  }> = [];
  const handlers: GestureHandlers = {
    onDragStart: (p) => log.push(`dragStart ${p.x},${p.y}`),
    onDrag: (p, dx, dy) => log.push(`drag ${p.x},${p.y} d${dx},${dy}`),
    onDragEnd: (p, reason) => log.push(`dragEnd ${p.x},${p.y} ${reason}`),
    onTap: (p) => log.push(`tap ${p.x},${p.y}`),
    onDoubleTap: (p) => log.push(`doubleTap ${p.x},${p.y}`),
    onLongPress: (p) => log.push(`long ${p.x},${p.y}`),
    onPinchStart: (m) => log.push(`pinchStart ${m.x},${m.y}`),
    onPinch: (u) => {
      log.push('pinch');
      pinches.push({
        ratio: u.ratio,
        total: u.totalRatio,
        mx: u.midpoint.x,
        my: u.midpoint.y,
        dx: u.dx,
        dy: u.dy,
      });
    },
    onPinchEnd: () => log.push('pinchEnd'),
  };
  const gestures = createGestureRecognizer(handlers, { timers: clock.timers, ...options });
  const ev = (id: number, x: number, y: number, type = 'touch'): PointerSample => ({
    pointerId: id,
    pointerType: type,
    clientX: x,
    clientY: y,
  });
  return { gestures, clock, log, pinches, ev };
}

describe('one finger', () => {
  it('starts a drag at touch-down with the default slop 0 and reports deltas', () => {
    const { gestures, log, ev } = setup();
    gestures.pointerDown(ev(1, 10, 10));
    gestures.pointerMove(ev(1, 14, 12));
    gestures.pointerMove(ev(1, 20, 12));
    gestures.pointerUp(ev(1, 20, 12));
    expect(log).toEqual([
      'dragStart 10,10',
      'drag 14,12 d4,2',
      'drag 20,12 d6,0',
      'dragEnd 20,12 up',
    ]);
  });

  it('defers the drag until the finger leaves dragSlop and keeps the full movement', () => {
    const { gestures, log, ev } = setup({ dragSlop: 6 });
    gestures.pointerDown(ev(1, 10, 10));
    gestures.pointerMove(ev(1, 13, 10));
    expect(log).toEqual([]);
    gestures.pointerMove(ev(1, 20, 10));
    expect(log).toEqual(['dragStart 10,10', 'drag 20,10 d10,0']);
  });

  it('classifies a short press as a tap, and a drag release as no tap', () => {
    const { gestures, clock, log, ev } = setup({ dragSlop: 6 });
    gestures.pointerDown(ev(1, 50, 50));
    clock.advance(100);
    gestures.pointerUp(ev(1, 51, 50));
    expect(log).toEqual(['tap 51,50']);
    log.length = 0;
    gestures.pointerDown(ev(1, 50, 50));
    gestures.pointerMove(ev(1, 90, 50));
    gestures.pointerUp(ev(1, 90, 50));
    expect(log.some((l) => l.startsWith('tap'))).toBe(false);
  });

  it('does not tap a press held longer than tapMs', () => {
    const { gestures, clock, log, ev } = setup({ dragSlop: 6, longPressMs: 5000, tapMs: 500 });
    gestures.pointerDown(ev(1, 5, 5));
    clock.advance(800);
    gestures.pointerUp(ev(1, 5, 5));
    expect(log).toEqual([]);
  });

  it('fires a long-press once, and the release afterwards is not a tap', () => {
    const { gestures, clock, log, ev } = setup();
    gestures.pointerDown(ev(1, 30, 40));
    clock.advance(599);
    expect(log).toEqual(['dragStart 30,40']);
    clock.advance(1);
    expect(log).toEqual(['dragStart 30,40', 'long 30,40']);
    gestures.pointerUp(ev(1, 30, 40));
    expect(log).toEqual(['dragStart 30,40', 'long 30,40', 'dragEnd 30,40 up']);
  });

  it('cancels the long-press when the finger moves beyond the slop', () => {
    const { gestures, clock, log, ev } = setup({ slop: 6 });
    gestures.pointerDown(ev(1, 0, 0));
    gestures.pointerMove(ev(1, 4, 0));
    expect(clock.pending).toBe(1);
    gestures.pointerMove(ev(1, 10, 0));
    expect(clock.pending).toBe(0);
    clock.advance(2000);
    expect(log.some((l) => l.startsWith('long'))).toBe(false);
  });

  it('cancels the long-press on release', () => {
    const { gestures, clock, ev } = setup();
    gestures.pointerDown(ev(1, 0, 0));
    gestures.pointerUp(ev(1, 0, 0));
    expect(clock.pending).toBe(0);
  });

  it('ends the drag on pointercancel without a tap', () => {
    const { gestures, log, ev } = setup();
    gestures.pointerDown(ev(1, 1, 1));
    gestures.pointerCancel(ev(1, 2, 2));
    expect(log).toEqual(['dragStart 1,1', 'dragEnd 2,2 cancel']);
  });
});

describe('double-tap', () => {
  const tap = (s: ReturnType<typeof setup>, x: number, y: number) => {
    s.gestures.pointerDown(s.ev(1, x, y));
    s.clock.advance(60);
    s.gestures.pointerUp(s.ev(1, x, y));
  };

  it('reports the second close tap as a double-tap instead of a second tap', () => {
    const s = setup({ dragSlop: 6 });
    tap(s, 100, 100);
    s.clock.advance(120);
    tap(s, 104, 98);
    expect(s.log).toEqual(['tap 100,100', 'doubleTap 104,98']);
  });

  it('needs the taps to be close in time', () => {
    const s = setup({ dragSlop: 6 });
    tap(s, 100, 100);
    s.clock.advance(400);
    tap(s, 100, 100);
    expect(s.log).toEqual(['tap 100,100', 'tap 100,100']);
  });

  it('needs the taps to be close in space', () => {
    const s = setup({ dragSlop: 6 });
    tap(s, 100, 100);
    s.clock.advance(100);
    tap(s, 200, 100);
    expect(s.log).toEqual(['tap 100,100', 'tap 200,100']);
  });

  it('a third tap starts a fresh sequence', () => {
    const s = setup({ dragSlop: 6 });
    tap(s, 10, 10);
    s.clock.advance(50);
    tap(s, 10, 10);
    s.clock.advance(50);
    tap(s, 10, 10);
    expect(s.log).toEqual(['tap 10,10', 'doubleTap 10,10', 'tap 10,10']);
  });
});

describe('two fingers', () => {
  it('turns a one-finger drag into a pinch and ends the drag cleanly', () => {
    const { gestures, log, ev } = setup();
    gestures.pointerDown(ev(1, 100, 100));
    gestures.pointerMove(ev(1, 110, 100));
    gestures.pointerDown(ev(2, 200, 100));
    expect(log).toEqual([
      'dragStart 100,100',
      'drag 110,100 d10,0',
      'dragEnd 110,100 second-finger',
      'pinchStart 155,100',
    ]);
    // Moving the first finger is a pinch now, not a drag.
    gestures.pointerMove(ev(1, 110, 100));
    expect(log.at(-1)).toBe('pinch');
  });

  it('never starts the one-finger drag when the second finger comes before the slop', () => {
    const { gestures, log, ev } = setup({ dragSlop: 6 });
    gestures.pointerDown(ev(1, 0, 0));
    gestures.pointerDown(ev(2, 100, 0));
    gestures.pointerMove(ev(1, 2, 0));
    expect(log).toEqual(['pinchStart 50,0', 'pinch']);
    expect(log.some((l) => l.startsWith('drag'))).toBe(false);
  });

  it('cancels a pending long-press and the tap', () => {
    const { gestures, clock, log, ev } = setup({ dragSlop: 6 });
    gestures.pointerDown(ev(1, 0, 0));
    gestures.pointerDown(ev(2, 100, 0));
    expect(clock.pending).toBe(0);
    gestures.pointerUp(ev(2, 100, 0));
    gestures.pointerUp(ev(1, 0, 0));
    expect(log).toEqual(['pinchStart 50,0', 'pinchEnd']);
  });

  it('reports the incremental and total scale ratio and the midpoint movement', () => {
    const { gestures, pinches, ev } = setup();
    gestures.pointerDown(ev(1, 100, 100));
    gestures.pointerDown(ev(2, 200, 100));
    gestures.pointerMove(ev(2, 300, 100)); // distance 100 -> 200
    gestures.pointerMove(ev(1, 150, 120)); // distance ~158.1
    expect(pinches[0]).toEqual({ ratio: 2, total: 2, mx: 200, my: 100, dx: 50, dy: 0 });
    const second = pinches[1]!;
    const d = Math.hypot(150, 20);
    expect(second.ratio).toBeCloseTo(d / 200);
    expect(second.total).toBeCloseTo(d / 100);
    expect(second.mx).toBe(225);
    expect(second.my).toBe(110);
    expect(second.dx).toBe(25);
    expect(second.dy).toBe(10);
  });

  it('is a pure pan when the fingers move together', () => {
    const { gestures, pinches, ev } = setup();
    gestures.pointerDown(ev(1, 100, 100));
    gestures.pointerDown(ev(2, 200, 100));
    gestures.pointerMove(ev(1, 110, 130));
    gestures.pointerMove(ev(2, 210, 130));
    const last = pinches.at(-1)!;
    // The fingers move one after the other, but end up the same distance apart.
    expect(last.total).toBeCloseTo(1);
    expect(pinches.reduce((sum, p) => sum + p.dx, 0)).toBeCloseTo(10);
    expect(pinches.reduce((sum, p) => sum + p.dy, 0)).toBeCloseTo(30);
  });

  it('lifting one finger ends the pinch and silences the other until it lifts', () => {
    const { gestures, log, ev } = setup();
    gestures.pointerDown(ev(1, 0, 0));
    gestures.pointerDown(ev(2, 100, 0));
    gestures.pointerUp(ev(2, 100, 0));
    gestures.pointerMove(ev(1, 50, 50));
    gestures.pointerUp(ev(1, 50, 50));
    expect(log).toEqual([
      'dragStart 0,0',
      'dragEnd 0,0 second-finger',
      'pinchStart 50,0',
      'pinchEnd',
    ]);
    // A new touch afterwards works normally.
    log.length = 0;
    gestures.pointerDown(ev(3, 5, 5));
    expect(log).toEqual(['dragStart 5,5']);
  });

  it('ignores a third finger', () => {
    const { gestures, log, ev } = setup();
    gestures.pointerDown(ev(1, 0, 0));
    gestures.pointerDown(ev(2, 100, 0));
    const before = log.length;
    gestures.pointerDown(ev(3, 50, 50));
    gestures.pointerMove(ev(3, 60, 60));
    gestures.pointerUp(ev(3, 60, 60));
    expect(log.length).toBe(before);
    expect(gestures.activeCount).toBe(2);
  });

  it('pointercancel of a pinch finger ends the pinch', () => {
    const { gestures, log, ev } = setup();
    gestures.pointerDown(ev(1, 0, 0));
    gestures.pointerDown(ev(2, 100, 0));
    gestures.pointerCancel(ev(1, 0, 0));
    expect(log.at(-1)).toBe('pinchEnd');
  });
});

describe('pointer types', () => {
  it('passes mouse and pen through unchanged', () => {
    const { gestures, log, ev } = setup();
    for (const type of ['mouse', 'pen']) {
      expect(gestures.pointerDown(ev(1, 0, 0, type))).toBe(false);
      expect(gestures.pointerMove(ev(1, 5, 5, type))).toBe(false);
      expect(gestures.pointerUp(ev(1, 5, 5, type))).toBe(false);
      expect(gestures.pointerCancel(ev(1, 5, 5, type))).toBe(false);
    }
    expect(log).toEqual([]);
    expect(gestures.activeCount).toBe(0);
  });

  it('does not let a mouse press disturb a touch gesture', () => {
    const { gestures, log, ev } = setup();
    gestures.pointerDown(ev(1, 0, 0));
    gestures.pointerDown(ev(9, 50, 50, 'mouse'));
    expect(log).toEqual(['dragStart 0,0']);
  });

  it('reports handled for touch', () => {
    const { gestures, ev } = setup();
    expect(gestures.pointerDown(ev(1, 0, 0))).toBe(true);
    expect(gestures.pointerMove(ev(1, 1, 1))).toBe(true);
    expect(gestures.pointerUp(ev(1, 1, 1))).toBe(true);
  });

  it('can be configured to handle pen as well', () => {
    const { gestures, log, ev } = setup({ pointerTypes: ['touch', 'pen'] });
    expect(gestures.pointerDown(ev(1, 0, 0, 'pen'))).toBe(true);
    expect(log).toEqual(['dragStart 0,0']);
  });
});

describe('reset and handler swapping', () => {
  it('reset ends an open drag as cancelled and clears the timers', () => {
    const { gestures, clock, log, ev } = setup();
    gestures.pointerDown(ev(1, 3, 4));
    gestures.reset();
    expect(log).toEqual(['dragStart 3,4', 'dragEnd 3,4 cancel']);
    expect(clock.pending).toBe(0);
    expect(gestures.activeCount).toBe(0);
  });

  it('setHandlers replaces the callbacks', () => {
    const { gestures, ev } = setup({ dragSlop: 6 });
    const seen: string[] = [];
    gestures.setHandlers({ onTap: () => seen.push('new tap') });
    gestures.pointerDown(ev(1, 0, 0));
    gestures.pointerUp(ev(1, 0, 0));
    expect(seen).toEqual(['new tap']);
  });
});

describe('pinchNotches', () => {
  it('is zero for no change and symmetric for zoom in and out', () => {
    expect(pinchNotches(1)).toBe(0);
    expect(pinchNotches(2)).toBeCloseTo(-pinchNotches(0.5));
    expect(pinchNotches(2)).toBeGreaterThan(0);
  });

  it('is log2(ratio) times k', () => {
    expect(pinchNotches(4, 3)).toBeCloseTo(6);
    expect(pinchNotches(2, 1)).toBeCloseTo(1);
  });

  it('guards degenerate ratios', () => {
    expect(pinchNotches(0)).toBe(0);
    expect(pinchNotches(-1)).toBe(0);
    expect(pinchNotches(Number.NaN)).toBe(0);
    expect(pinchNotches(Number.POSITIVE_INFINITY)).toBe(0);
  });
});
