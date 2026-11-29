/**
 * The altitude display's geometry (`screens/path/profile.ts`) against the
 * renderer's profile draw, its node drag and the zoom routines.
 */
import { describe, expect, it } from 'vitest';

import {
  PROFILE_CURSOR,
  PROFILE_HEIGHT,
  PROFILE_ZOOM_MAX,
  PROFILE_ZOOM_MIN,
  draggedNodeZ,
  frameAtColumn,
  hitProfileNode,
  layoutProfile,
  nodeProfileFrames,
  profileOffset,
  profileRow,
  profileScale,
  zoomIn,
  zoomOut,
  type ProfilePoint,
} from '@/screens/path/profile';

/** `count` points along +x at 30 m, z rising 1 m per frame, tagged by `segment`. */
function line(count: number, segment: (index: number) => number = () => 1): ProfilePoint[] {
  return Array.from({ length: count }, (_, index) => ({
    x: index * 30,
    y: 0,
    z: 500 + index,
    segment: segment(index),
  }));
}

describe('zoom', () => {
  it('doubles up to 32768, halves down to 2^-15', () => {
    expect(zoomIn(1)).toBe(2);
    expect(zoomIn(PROFILE_ZOOM_MAX)).toBe(PROFILE_ZOOM_MAX);
    expect(zoomOut(1)).toBe(0.5);
    expect(zoomOut(PROFILE_ZOOM_MIN)).toBe(PROFILE_ZOOM_MIN);
    expect(zoomIn(Number.NaN)).toBe(2);
  });

  it('scales zoom·140/speed px per metre, 1 when degenerate', () => {
    expect(profileScale(1, 3000)).toBeCloseTo(140 / 3000);
    expect(profileScale(2, 1400)).toBeCloseTo(0.2);
    expect(profileScale(0, 3000)).toBe(1);
    expect(profileScale(1, 0)).toBe(1);
  });
});

describe('vertical mapping', () => {
  it('puts the current z 74 rows above the bottom', () => {
    const scale = profileScale(1, 3000);
    const offset = profileOffset(1000, scale);
    expect(offset).toBe(Math.trunc(1000 - 74 / scale));
    // Both truncations can lose up to one row, as in the renderer.
    const row = profileRow(1000, offset, scale);
    expect(row).toBeGreaterThanOrEqual(PROFILE_HEIGHT - 74);
    expect(row).toBeLessThanOrEqual(PROFILE_HEIGHT - 73);
  });
});

describe('nodeProfileFrames', () => {
  it('open: node k on its segment start, n−2 on the last frame, ends hidden', () => {
    // 6 nodes → segments 1, 2, 3 (10 frames each).
    const points = line(30, (index) => 1 + Math.floor(index / 10));
    expect(nodeProfileFrames(points, 6, false)).toEqual([null, 0, 10, 20, 29, null]);
  });

  it('closed: every node, node 0 on the wrap segment', () => {
    const tags = [1, 2, 3, 0];
    const points = line(40, (index) => tags[Math.floor(index / 10)]!);
    expect(nodeProfileFrames(points, 4, true)).toEqual([30, 0, 10, 20]);
  });

  it('no points → no frames', () => {
    expect(nodeProfileFrames([], 5, false)).toEqual([null, null, null, null, null]);
  });
});

describe('layoutProfile', () => {
  const base = {
    nodes: [{ z: 0 }, { z: 500 }, { z: 520 }, { z: 0 }],
    closed: false,
    zoom: 1,
    speed: 3000,
  };

  it('shows ±120 frames around the current one on the cursor column', () => {
    const points = line(300);
    const layout = layoutProfile({ ...base, points, frame: 150, ground: () => 0 });
    expect(layout.columns).toHaveLength(240);
    expect(layout.columns[0]!.frame).toBe(30);
    expect(layout.columns.find((column) => column.column === PROFILE_CURSOR)!.frame).toBe(150);
  });

  it('clips at the path ends', () => {
    const points = line(50);
    const layout = layoutProfile({ ...base, points, frame: 0, ground: () => 0 });
    expect(layout.columns).toHaveLength(50);
    expect(layout.columns[0]!.column).toBe(PROFILE_CURSOR);
  });

  it('reads out Z and H = Z − ground, and flags frames under the ground', () => {
    const points = line(20);
    const ground = (x: number) => (x >= 300 ? 600 : 100);
    const layout = layoutProfile({ ...base, points, frame: 3, ground });
    expect(layout.readout).toEqual({ z: 503, h: 403 });
    const under = layout.columns.find((column) => column.frame === 12)!;
    expect(under.clear).toBe(false);
    expect(layout.columns.find((column) => column.frame === 2)!.clear).toBe(true);
  });

  it('places node squares at the node z and drops ones outside the band', () => {
    const points = line(20, (index) => (index < 10 ? 1 : 2));
    // node 1 → frame 0, node 2 (n−2) → frame 19
    const layout = layoutProfile({ ...base, points, frame: 0, ground: () => 0 });
    const marks = layout.nodes.map((mark) => [mark.index, mark.frame]);
    expect(marks).toEqual([
      [1, 0],
      [2, 19],
    ]);
    const node2 = layout.nodes[1]!;
    expect(node2.row).toBe(profileRow(520, layout.offset, layout.scale));

    const far = layoutProfile({
      ...base,
      nodes: [{ z: 0 }, { z: 500 }, { z: 99999 }, { z: 0 }],
      points,
      frame: 0,
      ground: () => 0,
    });
    expect(far.nodes.map((mark) => mark.index)).toEqual([1]);
  });

  it('honours a pinned offset', () => {
    const points = line(10);
    const layout = layoutProfile({ ...base, points, frame: 5, ground: () => 0, offset: 42 });
    expect(layout.offset).toBe(42);
  });

  it('is empty without points', () => {
    const layout = layoutProfile({ ...base, points: [], frame: 0, ground: () => 0 });
    expect(layout.columns).toEqual([]);
    expect(layout.readout).toBeNull();
  });
});

describe('interaction helpers', () => {
  it('hits a node square within ±3 px', () => {
    const points = line(20, (index) => (index < 10 ? 1 : 2));
    const layout = layoutProfile({
      nodes: [{ z: 0 }, { z: 505 }, { z: 520 }, { z: 0 }],
      closed: false,
      zoom: 1,
      speed: 3000,
      points,
      frame: 5,
      ground: () => 0,
    });
    const mark = layout.nodes.find((entry) => entry.index === 1)!;
    expect(hitProfileNode(layout, mark.column + 2, mark.row - 3)?.index).toBe(1);
    expect(hitProfileNode(layout, mark.column + 5, mark.row)).toBeNull();
  });

  it('drags z by rows/scale and clamps to the ground', () => {
    expect(draggedNodeZ(500, 14, 0.1, 0)).toBeCloseTo(640);
    expect(draggedNodeZ(500, -100, 0.1, 200)).toBe(200);
  });

  it('maps a column to a clamped frame', () => {
    expect(frameAtColumn(50, PROFILE_CURSOR + 10, 100)).toBe(60);
    expect(frameAtColumn(50, 0, 100)).toBe(0);
    expect(frameAtColumn(90, 239, 100)).toBe(99);
  });
});
