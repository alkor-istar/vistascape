/** The topo map's two-finger step: zoom about the midpoint, then pan. */
import { describe, expect, it } from 'vitest';

import {
  fitView,
  panBy,
  pinchView,
  pixelToWorld,
  worldRectFor,
  zoomAt,
} from '@/screens/topo/mapView';

const rect = worldRectFor(256, 256, 10);
const size = { width: 400, height: 300 };
const start = fitView(rect);

describe('pinchView', () => {
  it('keeps the world point under the midpoint fixed while zooming', () => {
    const mid = { x: 300, y: 80 };
    const before = pixelToWorld(start, size, rect, mid.x, mid.y);
    const next = pinchView(start, size, rect, 3, mid, 0, 0);
    expect(next.zoom).toBeCloseTo(start.zoom * 3);
    const after = pixelToWorld(next, size, rect, mid.x, mid.y);
    expect(after.x).toBeCloseTo(before.x, 5);
    expect(after.y).toBeCloseTo(before.y, 5);
  });

  it('equals zoomAt when the midpoint does not move, and panBy when the ratio is 1', () => {
    const mid = { x: 120, y: 200 };
    expect(pinchView(start, size, rect, 2, mid, 0, 0)).toEqual(zoomAt(start, size, rect, 2, mid));
    const zoomed = zoomAt(start, size, rect, 4, { x: 200, y: 150 });
    expect(pinchView(zoomed, size, rect, 1, mid, 30, -12)).toEqual(
      panBy(zoomed, size, rect, 30, -12),
    );
  });

  it('ignores a degenerate ratio and clamps the zoom range', () => {
    expect(pinchView(start, size, rect, 0, { x: 1, y: 1 }, 0, 0)).toEqual(start);
    expect(pinchView(start, size, rect, Number.NaN, { x: 1, y: 1 }, 0, 0)).toEqual(start);
    expect(pinchView(start, size, rect, 1e9, { x: 1, y: 1 }, 0, 0).zoom).toBeLessThanOrEqual(32);
  });
});
