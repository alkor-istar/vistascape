/**
 * The Image window's 1:1 panning (S11, docs/user-guide.md "Shortcuts",
 * ui.md RENDER_EXIT): the scroll extent of a natural-size image
 * inside its viewport, the clamped scroll offset and the renderer's five
 * corner/centre jumps (Pan ▸ Insert / Delete / Home / End / Keypad /).
 *
 * Pure arithmetic, no DOM: the window owns the scroller and this module owns
 * the mapping, so the clamp and the jump targets are unit-testable.
 */

/** The image's natural size and the visible viewport, in CSS pixels. */
export interface PanBox {
  contentWidth: number;
  contentHeight: number;
  viewWidth: number;
  viewHeight: number;
}

/** The renderer's Pan menu items (ui.md RENDER_EXIT). */
export type PanTarget = 'top-left' | 'bottom-left' | 'top-right' | 'bottom-right' | 'centre';

/** A scroll offset in CSS pixels. */
export interface ScrollOffset {
  left: number;
  top: number;
}

/** The largest scroll offset in each direction; 0 when the image fits. */
export function scrollExtent(box: PanBox): ScrollOffset {
  return {
    left: Math.max(0, box.contentWidth - box.viewWidth),
    top: Math.max(0, box.contentHeight - box.viewHeight),
  };
}

function clampOffset(value: number, max: number): number {
  if (!Number.isFinite(value)) return 0;
  return value < 0 ? 0 : value > max ? max : value;
}

/** Keep a scroll offset inside the image (the browser's own clamp, testable). */
export function clampScroll(box: PanBox, left: number, top: number): ScrollOffset {
  const extent = scrollExtent(box);
  return { left: clampOffset(left, extent.left), top: clampOffset(top, extent.top) };
}

/**
 * The scroll offset that shows a corner or the centre. The renderer's Pan
 * order (Insert top left, Delete bottom left, Home top right, End bottom
 * right, Keypad / centre) is the caller's key map, not this module's.
 */
export function panOffset(box: PanBox, target: PanTarget): ScrollOffset {
  const extent = scrollExtent(box);
  const right = target === 'top-right' || target === 'bottom-right';
  const bottom = target === 'bottom-left' || target === 'bottom-right';
  if (target === 'centre') return { left: extent.left / 2, top: extent.top / 2 };
  return { left: right ? extent.left : 0, top: bottom ? extent.top : 0 };
}

/** The sub-element metrics the pan box reads (an `HTMLElement` satisfies it). */
export interface ScrollMetrics {
  scrollWidth: number;
  scrollHeight: number;
  clientWidth: number;
  clientHeight: number;
}

/** A scroller's box: its content size and its visible size. */
export function panBoxOf(element: ScrollMetrics): PanBox {
  return {
    contentWidth: element.scrollWidth,
    contentHeight: element.scrollHeight,
    viewWidth: element.clientWidth,
    viewHeight: element.clientHeight,
  };
}

/** The largest pinch zoom (several times natural size). */
export const MAX_IMAGE_ZOOM = 4;

/**
 * The scale a pinch lands on: `current * ratio` kept between the fit scale and
 * `MAX_IMAGE_ZOOM`. Landing on the fit scale (within 1%) returns `null`, the
 * window's "fit" state, so a pinch-out never leaves a near-fit sliver.
 * `fitScale` is the displayed size over the natural size at fit.
 */
export function pinchImageZoom(current: number, ratio: number, fitScale: number): number | null {
  const floor = Math.min(Math.max(fitScale, 0.01), 1);
  if (!(ratio > 0) || !Number.isFinite(ratio)) return current <= floor * 1.01 ? null : current;
  const next = Math.min(MAX_IMAGE_ZOOM, current * ratio);
  return next <= floor * 1.01 ? null : next;
}

/** Double-tap: fit goes to 1:1, anything else goes back to fit. */
export function toggleImageZoom(zoom: number | null): number | null {
  return zoom === null ? 1 : null;
}

/**
 * The scroll offset that keeps the image point under `anchor` (a position in
 * the frame, CSS px) fixed when the scale changes from `from` to `to`.
 * `offset` is where the image's top-left sits inside the frame's scroll
 * content before the change (non-zero only while centred at fit).
 */
export function scrollForZoom(
  scroll: number,
  anchor: number,
  offset: number,
  from: number,
  to: number,
): number {
  if (!(from > 0) || !(to > 0)) return scroll;
  const imagePoint = (scroll + anchor - offset) / from;
  return imagePoint * to - anchor;
}
