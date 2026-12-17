import { describe, expect, it } from 'vitest';

import {
  placementArmed,
  resolveGesture,
  viewportHint,
  type GestureInput,
} from '@/app/layout/viewportGestures';

const base: GestureInput = {
  button: 0,
  shiftKey: false,
  placement: 'none',
  tool: 'orbit',
  sunKeyHeld: false,
};

describe('resolveGesture precedence', () => {
  it.each<[string, Partial<GestureInput>, string]>([
    ['left drag orbits by default', {}, 'orbit'],
    ['right button always looks', { button: 2 }, 'look'],
    ['right button looks even with a placement armed', { button: 2, placement: 'camera' }, 'look'],
    ['an armed placement mode wins over orbit', { placement: 'target' }, 'place'],
    [
      'an armed placement mode wins over shift-pan',
      { placement: 'target', shiftKey: true },
      'place',
    ],
    ['an armed placement mode wins over the sun tool', { placement: 'road', tool: 'sun' }, 'place'],
    ['the Move tool is a map drag, so the viewport navigates', { placement: 'move' }, 'orbit'],
    ['middle button pans', { button: 1 }, 'pan'],
    ['shift + left pans', { shiftKey: true }, 'pan'],
    ['shift wins over the sun tool', { shiftKey: true, tool: 'sun' }, 'pan'],
    ['the Sun tool drags the sun', { tool: 'sun' }, 'sun'],
    ['holding L drags the sun over Orbit', { sunKeyHeld: true }, 'sun'],
    ['the Fly tool leaves the left button idle', { tool: 'fly' }, 'none'],
    ['holding L works from the Fly tool', { tool: 'fly', sunKeyHeld: true }, 'sun'],
    ['other buttons do nothing', { button: 3 }, 'none'],
  ])('%s', (_name, input, expected) => {
    expect(resolveGesture({ ...base, ...input })).toBe(expected);
  });

  it('placementArmed excludes none and move', () => {
    expect(placementArmed('none')).toBe(false);
    expect(placementArmed('move')).toBe(false);
    expect(placementArmed('camera')).toBe(true);
  });

  it('the hint follows the tool and the armed placement', () => {
    expect(viewportHint('target', 'orbit')).toBe('click to place target');
    expect(viewportHint('none', 'sun')).toContain('drag sun');
    expect(viewportHint('none', 'fly')).toContain('WASD');
  });
});
