/**
 * Viewport-aware placement for the help tooltip. Kept pure so the flip and
 * clamp rules can be tested without layout: jsdom has no box model.
 */
export interface TooltipRect {
  top: number;
  left: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface TooltipSize {
  width: number;
  height: number;
}

export interface TooltipPoint {
  top: number;
  left: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

/**
 * Place a tooltip beside its anchor, flipping to the other side when it would
 * leave the viewport and clamping as a last resort. The tip is anchored to the
 * document body (position: fixed), so the result is viewport coordinates.
 */
export function placeTooltip(
  anchor: TooltipRect,
  tip: TooltipSize,
  viewport: TooltipSize,
  gap = 6,
  margin = 8,
): TooltipPoint {
  const alignedTop = anchor.top + anchor.height / 2 - tip.height / 2;
  const maxLeft = Math.max(margin, viewport.width - margin - tip.width);
  const maxTop = Math.max(margin, viewport.height - margin - tip.height);

  let left: number;
  let top: number;

  const fitsRight = anchor.right + gap + tip.width <= viewport.width - margin;
  const fitsLeft = anchor.left - gap - tip.width >= margin;

  if (fitsRight) {
    left = anchor.right + gap;
    top = alignedTop;
  } else if (fitsLeft) {
    left = anchor.left - gap - tip.width;
    top = alignedTop;
  } else {
    // Neither side has room: go above the anchor, or below when the top edge
    // is too close to the viewport.
    left = anchor.left + anchor.width / 2 - tip.width / 2;
    const above = anchor.top - gap - tip.height;
    top = above >= margin ? above : anchor.bottom + gap;
  }

  return {
    left: clamp(left, margin, maxLeft),
    top: clamp(top, margin, maxTop),
  };
}
