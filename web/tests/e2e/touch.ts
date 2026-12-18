/**
 * Multi-touch helpers for the `@touch` Playwright projects. Playwright has no
 * pinch API, so these drive Chromium through CDP `Input.dispatchTouchEvent`.
 * Only usable in Chromium-based projects (all of ours).
 */
import { expect, type CDPSession, type Locator, type Page } from '@playwright/test';

export type Point = { x: number; y: number };

type TouchPoint = Point & { id: number };

async function session(page: Page): Promise<CDPSession> {
  return page.context().newCDPSession(page);
}

async function send(
  cdp: CDPSession,
  type: 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel',
  points: TouchPoint[],
): Promise<void> {
  await cdp.send('Input.dispatchTouchEvent', {
    type,
    touchPoints: points.map((p) => ({ x: p.x, y: p.y, id: p.id })),
  });
}

const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

/** Single tap at `at`. */
export async function tap(page: Page, at: Point): Promise<void> {
  const cdp = await session(page);
  try {
    await send(cdp, 'touchStart', [{ ...at, id: 0 }]);
    await send(cdp, 'touchEnd', []);
  } finally {
    await cdp.detach();
  }
}

/** Press and hold at `at` for `holdMs` (default past the 500 ms long-press threshold). */
export async function longPress(page: Page, at: Point, holdMs = 700): Promise<void> {
  const cdp = await session(page);
  try {
    await send(cdp, 'touchStart', [{ ...at, id: 0 }]);
    await page.waitForTimeout(holdMs);
    await send(cdp, 'touchEnd', []);
  } finally {
    await cdp.detach();
  }
}

/**
 * Two fingers horizontally centred on `center`, moving from `fromDistance` to
 * `toDistance` apart (px) in `steps` moves.
 */
export async function pinch(
  page: Page,
  center: Point,
  fromDistance: number,
  toDistance: number,
  steps = 8,
): Promise<void> {
  const cdp = await session(page);
  const at = (d: number): TouchPoint[] => [
    { x: center.x - d / 2, y: center.y, id: 0 },
    { x: center.x + d / 2, y: center.y, id: 1 },
  ];
  try {
    await send(cdp, 'touchStart', at(fromDistance));
    for (let i = 1; i <= steps; i++) {
      await send(cdp, 'touchMove', at(lerp(fromDistance, toDistance, i / steps)));
    }
    await send(cdp, 'touchEnd', []);
  } finally {
    await cdp.detach();
  }
}

/** Two fingers (`spacing` px apart) starting at `from` and translating by `delta`. */
export async function twoFingerPan(
  page: Page,
  from: Point,
  delta: Point,
  spacing = 80,
  steps = 8,
): Promise<void> {
  const cdp = await session(page);
  const at = (t: number): TouchPoint[] => {
    const cx = from.x + delta.x * t;
    const cy = from.y + delta.y * t;
    return [
      { x: cx - spacing / 2, y: cy, id: 0 },
      { x: cx + spacing / 2, y: cy, id: 1 },
    ];
  };
  try {
    await send(cdp, 'touchStart', at(0));
    for (let i = 1; i <= steps; i++) await send(cdp, 'touchMove', at(i / steps));
    await send(cdp, 'touchEnd', []);
  } finally {
    await cdp.detach();
  }
}

/** Centre of a locator's bounding box (throws if it is not rendered). */
export async function centerOf(locator: Locator): Promise<Point> {
  const box = await locator.boundingBox();
  if (!box) throw new Error('element has no bounding box');
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/** Smallest push button at touch density (`TOUCH_BUTTON_PX`); other controls are 48 px. */
export const MIN_BUTTON_PX = 24;

/** Asserts a touch target is at least `min` CSS px in both dimensions (default 48). */
export async function expectMinTargetSize(locator: Locator, min = 48): Promise<void> {
  const box = await locator.boundingBox();
  expect(box, 'target has a bounding box').not.toBeNull();
  expect(box!.width, 'target width').toBeGreaterThanOrEqual(min);
  expect(box!.height, 'target height').toBeGreaterThanOrEqual(min);
}
