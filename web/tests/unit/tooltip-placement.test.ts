import { describe, expect, it } from 'vitest';

import { placeTooltip, type TooltipRect } from '@/app/ui/tooltipPlacement';

function rect(left: number, top: number, width: number, height: number): TooltipRect {
  return { left, top, width, height, right: left + width, bottom: top + height };
}

const VIEWPORT = { width: 800, height: 600 };

describe('placeTooltip', () => {
  it('sits to the right of the trigger when there is room', () => {
    // 115 + gap(6) = 121; vertically centred on the 15px anchor.
    expect(placeTooltip(rect(100, 100, 15, 15), { width: 100, height: 30 }, VIEWPORT)).toEqual({
      left: 121,
      top: 92.5,
    });
  });

  it('flips to the left when the right edge would clip', () => {
    // The right-hand column's help icons: a right-side tip would leave the viewport.
    expect(placeTooltip(rect(700, 100, 15, 15), { width: 100, height: 30 }, VIEWPORT)).toEqual({
      left: 594,
      top: 92.5,
    });
  });

  it('goes above the trigger when neither side fits', () => {
    expect(
      placeTooltip(rect(250, 300, 20, 20), { width: 400, height: 40 }, { width: 600, height: 600 }),
    ).toEqual({ left: 60, top: 254 });
  });

  it('clamps a tip wider than the viewport to the margin', () => {
    expect(placeTooltip(rect(300, 300, 20, 20), { width: 700, height: 30 }, VIEWPORT)).toEqual({
      left: 8,
      top: 264,
    });
  });

  it('clamps the vertical position when the tip is taller than the room', () => {
    // Above is negative and below would leave the viewport: clamp to 8.
    expect(
      placeTooltip(rect(250, 2, 20, 15), { width: 400, height: 590 }, { width: 600, height: 600 }),
    ).toEqual({ left: 60, top: 8 });
  });
});
