/**
 * S11 — the Image window's 1:1 pan math: the scroll extent, the clamp and the
 * renderer's corner/centre jumps (RENDER_EXIT). Pure, so
 * no layout is needed; the component wiring is in image-window.test.tsx.
 */
import { describe, expect, it } from 'vitest';

import { clampScroll, panBoxOf, panOffset, scrollExtent, type PanBox } from '@/app/imagePan';

/** A 1600 × 1200 image in a 400 × 300 viewport. */
const BOX: PanBox = { contentWidth: 1600, contentHeight: 1200, viewWidth: 400, viewHeight: 300 };

describe('image pan maths', () => {
  it('measures the scroll extent, and none when the image fits', () => {
    expect(scrollExtent(BOX)).toEqual({ left: 1200, top: 900 });
    expect(
      scrollExtent({ contentWidth: 200, contentHeight: 100, viewWidth: 400, viewHeight: 300 }),
    ).toEqual({ left: 0, top: 0 });
  });

  it('clamps a scroll offset to the image', () => {
    expect(clampScroll(BOX, -50, -10)).toEqual({ left: 0, top: 0 });
    expect(clampScroll(BOX, 5000, 5000)).toEqual({ left: 1200, top: 900 });
    expect(clampScroll(BOX, 300, 200)).toEqual({ left: 300, top: 200 });
    // A non-finite offset (a broken drag) falls back to the origin.
    expect(clampScroll(BOX, Number.NaN, Number.POSITIVE_INFINITY)).toEqual({ left: 0, top: 0 });
  });

  it('jumps to the four corners and the centre', () => {
    expect(panOffset(BOX, 'top-left')).toEqual({ left: 0, top: 0 });
    expect(panOffset(BOX, 'bottom-left')).toEqual({ left: 0, top: 900 });
    expect(panOffset(BOX, 'top-right')).toEqual({ left: 1200, top: 0 });
    expect(panOffset(BOX, 'bottom-right')).toEqual({ left: 1200, top: 900 });
    expect(panOffset(BOX, 'centre')).toEqual({ left: 600, top: 450 });
  });

  it('never scrolls when the image fits the viewport', () => {
    const small: PanBox = { contentWidth: 100, contentHeight: 80, viewWidth: 400, viewHeight: 300 };
    for (const target of ['top-left', 'bottom-right', 'centre'] as const) {
      expect(panOffset(small, target)).toEqual({ left: 0, top: 0 });
    }
  });

  it('reads a scroller’s content and viewport size', () => {
    expect(
      panBoxOf({ scrollWidth: 1600, scrollHeight: 1200, clientWidth: 400, clientHeight: 300 }),
    ).toEqual(BOX);
  });
});

describe('pinch zoom', () => {
  it('clamps between fit and the maximum and snaps back to fit', async () => {
    const { MAX_IMAGE_ZOOM, pinchImageZoom, toggleImageZoom, scrollForZoom } =
      await import('@/app/imagePan');
    expect(pinchImageZoom(0.5, 2, 0.5)).toBe(1);
    expect(pinchImageZoom(1, 100, 0.5)).toBe(MAX_IMAGE_ZOOM);
    expect(pinchImageZoom(1, 0.1, 0.5)).toBeNull();
    expect(pinchImageZoom(0.5, 0.9, 0.5)).toBeNull();
    expect(pinchImageZoom(1, 1, 0.5)).toBe(1);
    expect(toggleImageZoom(null)).toBe(1);
    expect(toggleImageZoom(1)).toBeNull();
    expect(toggleImageZoom(2.5)).toBeNull();
    // The image point under the anchor stays under it.
    const left = scrollForZoom(100, 50, 0, 1, 2);
    expect((left + 50) / 2).toBeCloseTo((100 + 50) / 1);
    // A centred fit image is offset inside the frame.
    expect((scrollForZoom(0, 80, 30, 0.5, 1) + 80) / 1).toBeCloseTo((80 - 30) / 0.5);
  });
});
