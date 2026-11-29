// @vitest-environment node
/**
 * M10 step 4a: the path runtime and its pure queries.
 *
 * The kernel's expansion is proven by `cargo test --test m10_path` (809/809
 * reference points); these tests cover the JavaScript side: decoding the
 * 12-float stride, the expected 5-cell ground max, the map's
 * node hit test and insert index, and the runtime's queue (a newer document
 * supersedes a running result, rapid edits do not stack kernel calls).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createPathNode } from '@/scene/path';
import {
  decodePathPoints,
  nearestPathNode,
  pathFrameCamera,
  pathNodeAltitude,
  segmentInsertIndex,
  terrainMaxAt,
  type PathPoint,
} from '@/scene/pathGeometry';
import {
  expandDocumentPath,
  getPathExpansion,
  resetPathExpansion,
  setPathExpansionKernel,
  whenPathExpansionSettled,
  type PathExpansionKernel,
} from '@/scene/pathRuntime';
import { createDefaultDocument, type PathNode } from '@/scene/document';
import { useSceneStore } from '@/scene/store';
import type { TerrainGrid, TerrainKernel } from '@/scene/terrain';
import { resetTerrainRuntime, setTerrainKernel } from '@/scene/terrainRuntime';

/** A flat 8×8 landscape at the default 30 m spacing. */
function flatTerrainKernel(): TerrainKernel {
  return {
    async generate(): Promise<TerrainGrid> {
      return { width: 8, height: 8, data: new Int16Array(10 * 10) };
    },
    async applyEdit(grid: TerrainGrid): Promise<TerrainGrid> {
      return grid;
    },
  };
}

/** Four nodes open along +x, the minimum a path needs to expand. */
function fourNodes(): PathNode[] {
  return [
    createPathNode(0, 0, 0, 3000),
    createPathNode(30, 0, 100, 3000),
    createPathNode(60, 0, 200, 3000),
    createPathNode(90, 0, 300, 3000),
  ];
}

/** Encode point records as the kernel's 12-float stride. */
function encodePoints(points: Array<Partial<PathPoint>>): Float32Array {
  const floats = new Float32Array(points.length * 12);
  points.forEach((point, index) => {
    const at = index * 12;
    const values = [
      point.x ?? 0,
      point.y ?? 0,
      point.z ?? 0,
      point.bank ?? 0,
      point.heading ?? 0,
      point.pitch ?? 0,
      point.targetX ?? 0,
      point.targetY ?? 0,
      point.targetZ ?? 0,
      point.hasTarget ? 1 : 0,
      point.segment ?? 0,
      0,
    ];
    floats.set(values, at);
  });
  return floats;
}

beforeEach(() => {
  setTerrainKernel(flatTerrainKernel());
  setPathExpansionKernel(null);
  useSceneStore.getState().replaceDocument(createDefaultDocument());
  resetTerrainRuntime();
  resetPathExpansion();
});

afterEach(() => {
  setPathExpansionKernel(null);
  setTerrainKernel(null);
  resetPathExpansion();
  resetTerrainRuntime();
});

describe('the 5-cell ground max (rule 6)', () => {
  /** 4×4 cells of 10 m with distinct values at the cells the tests read. */
  function grid(): TerrainGrid {
    const width = 4;
    const height = 4;
    const stride = width + 2;
    const data = new Int16Array(stride * (height + 2));
    // Centre cell and its four neighbours at (2, 2).
    data[2 * stride + 2] = 5;
    data[1 * stride + 2] = 7; // north
    data[3 * stride + 2] = 9; // south
    data[2 * stride + 1] = 11; // west
    data[2 * stride + 3] = 13; // east
    // The corner and the col-4 boundary.
    data[0] = 1;
    data[1 * stride + 0] = 17;
    data[0 * stride + 1] = 19;
    data[0 * stride + 4] = 23;
    return { width, height, data };
  }

  it('takes the max of the centre, N, S, W and E inside the grid', () => {
    expect(terrainMaxAt(grid(), 10, 21, 21)).toBe(13);
  });

  it('clips the cross at the edges instead of wrapping', () => {
    // Cell (0, 0): only the centre and the two in-range neighbours exist.
    expect(terrainMaxAt(grid(), 10, 0, 0)).toBe(19);
    // Cell (4, 0) is inside `0..=width` (the border sample).
    expect(terrainMaxAt(grid(), 10, 45, 5)).toBe(23);
  });

  it('answers 0 (or the given min_elev) outside the grid', () => {
    expect(terrainMaxAt(grid(), 10, -10, 0)).toBe(0);
    // `trunc(-1/10)` is 0, like the kernel's `as i64`: just off the edge at the
    // origin clamps into cell 0, a whole cell out does not.
    expect(terrainMaxAt(grid(), 10, 0, -1)).toBe(19);
    expect(terrainMaxAt(grid(), 10, 0, -10)).toBe(0);
    expect(terrainMaxAt(grid(), 10, 50, 0)).toBe(0);
    expect(terrainMaxAt(grid(), 10, 0, 50)).toBe(0);
    // Node placement passes the scene's min_elev: the renderer answers min_elev
    // there, and adds the node height to it.
    expect(terrainMaxAt(grid(), 10, -10, 0, 111)).toBe(111);
    expect(terrainMaxAt(grid(), 10, 50, 0, 111)).toBe(111);
  });
});

describe('the node altitude', () => {
  /** The same 4×4 grid, all five cross cells known at (2, 2). */
  function grid(): TerrainGrid {
    const width = 4;
    const height = 4;
    const stride = width + 2;
    const data = new Int16Array(stride * (height + 2));
    data[2 * stride + 2] = 5;
    data[1 * stride + 2] = 7;
    data[3 * stride + 2] = 9;
    data[2 * stride + 1] = 11;
    data[2 * stride + 3] = 13;
    return { width, height, data };
  }

  it('adds the path node height to the 5-cell ground max', () => {
    // Ground max 13 at cell (2, 2) plus the Jet node height 100.
    expect(pathNodeAltitude(grid(), 10, 21, 21, -50, 100)).toBe(113);
    expect(pathNodeAltitude(grid(), 10, 21, 21, -50, 140)).toBe(153);
    // The node height alone when the ground under the point is 0.
    expect(pathNodeAltitude(grid(), 10, 45, 45, -50, 70)).toBe(70);
  });

  it('uses min_elev (not 0) off the grid, then adds the node height', () => {
    expect(pathNodeAltitude(grid(), 10, -10, 0, 111, 100)).toBe(211);
    expect(pathNodeAltitude(grid(), 10, 50, 0, -25, 70)).toBe(45);
  });

  it('samples the ground and min_elev in world metres at a non-1 scale (T17)', () => {
    const flat: TerrainGrid = { width: 8, height: 8, data: new Int16Array(10 * 10) };
    const stride = 10;
    flat.data[4 * stride + 4] = 500;
    // The 500 m peak is the world 250 m at scale 0.5.
    expect(terrainMaxAt(flat, 30, 120, 120, 0, 0.5)).toBe(250);
    // Off the grid, min_elev (111) is scaled too: 55.5.
    expect(terrainMaxAt(flat, 30, -30, 0, 111, 0.5)).toBe(55.5);
    // The node height is a world offset, not scaled.
    expect(pathNodeAltitude(flat, 30, 120, 120, 0, 100, 0.5)).toBe(350);
  });
});

describe('map-tool hit tests', () => {
  const nodes = [
    { x: 0, y: 0 },
    { x: 100, y: 0 },
    { x: 100, y: 100 },
  ];

  it('finds the nearest node in world distance', () => {
    expect(nearestPathNode(nodes, 40, 0)).toBe(0);
    expect(nearestPathNode(nodes, 60, 0)).toBe(1);
    expect(nearestPathNode(nodes, 95, 95)).toBe(2);
  });

  it('refuses a click beyond the radius and accepts one at it', () => {
    // (60, 0) is 40 m from node 1 and 60 m from node 0.
    expect(nearestPathNode(nodes, 60, 0, 40)).toBe(1);
    expect(nearestPathNode(nodes, 60, 0, 39.9)).toBeNull();
    expect(nearestPathNode([], 0, 0)).toBeNull();
  });

  it('inserts after the node that starts the nearest segment', () => {
    // An open 5-node path has segments 0 and 1. Segment 0 runs from node 1 to
    // node 2 (0-based), so a click between nodes 2 and 3 (1-based) inserts
    // after index 1; segment 1 runs node 2 → 3, so its clicks insert after 2.
    const points = [
      { x: 30, y: 0, segment: 0 },
      { x: 45, y: 0, segment: 0 },
      { x: 60, y: 0, segment: 1 },
      { x: 75, y: 0, segment: 1 },
    ] as PathPoint[];
    expect(segmentInsertIndex(points, 45, 0, 5)).toBe(1);
    expect(segmentInsertIndex(points, 75, 0, 5)).toBe(2);
    // A path that does not expand yet appends.
    expect(segmentInsertIndex([], 0, 0, 5)).toBe(5);
    // The answer never exceeds the node count.
    expect(segmentInsertIndex(points, 75, 0, 2)).toBe(2);
  });
});

describe('decoding and expandDocumentPath', () => {
  it('decodes the 12-float stride, including the flags', () => {
    const floats = encodePoints([
      { x: 1, y: 2, z: 3, bank: -4, heading: 5, pitch: 6, segment: 2 },
      {
        x: 7,
        y: 8,
        z: 9,
        targetX: 10,
        targetY: 11,
        targetZ: 12,
        hasTarget: true,
        segment: 3,
      },
    ]);
    expect(decodePathPoints(floats)).toEqual([
      {
        x: 1,
        y: 2,
        z: 3,
        bank: -4,
        heading: 5,
        pitch: 6,
        targetX: 0,
        targetY: 0,
        targetZ: 0,
        hasTarget: false,
        segment: 2,
      },
      {
        x: 7,
        y: 8,
        z: 9,
        bank: 0,
        heading: 0,
        pitch: 0,
        targetX: 10,
        targetY: 11,
        targetZ: 12,
        hasTarget: true,
        segment: 3,
      },
    ]);
  });

  it('builds the kernel request from the document and decodes the answer', async () => {
    const document = createDefaultDocument();
    document.path.nodes = fourNodes();
    let seen: Parameters<PathExpansionKernel['expandPath']>[0] | null = null;
    setPathExpansionKernel({
      async expandPath(request) {
        seen = request;
        return encodePoints([{ x: 30, y: 0, z: 100, segment: 1 }]);
      },
    });
    const grid: TerrainGrid = { width: 8, height: 8, data: new Int16Array(100) };

    const points = await expandDocumentPath(document, grid, 25);

    expect(points).toHaveLength(1);
    expect(points[0]).toMatchObject({ x: 30, z: 100, segment: 1 });
    expect(seen!.nodes).toHaveLength(4);
    expect(seen!.nodes[0]).toMatchObject({ x: 0, y: 0, z: 0, speed: 3000 });
    expect(seen!.settings).toMatchObject({ spline: 1, type: 2, speed: 3000 });
    expect(seen!.cellX).toBe(25);
    expect(seen!.cellY).toBe(25);
    expect(seen!.grid).toBe(grid);
  });

  it('expands nothing below four nodes, without calling the kernel', async () => {
    const document = createDefaultDocument();
    document.path.nodes = fourNodes().slice(0, 3);
    let called = 0;
    setPathExpansionKernel({
      async expandPath() {
        called += 1;
        return new Float32Array(0);
      },
    });
    expect(await expandDocumentPath(document, null, 30)).toEqual([]);
    expect(called).toBe(0);
  });

  it('builds the camera state the frame loop needs', () => {
    const point = {
      x: 1,
      y: 2,
      z: 3,
      bank: -4,
      heading: 5,
      pitch: 6,
      targetX: 0,
      targetY: 0,
      targetZ: 0,
      hasTarget: false,
      segment: 0,
    } as PathPoint;
    expect(pathFrameCamera(point)).toEqual({
      position: [1, 2, 3],
      bank: -4,
      heading: 5,
      pitch: 6,
    });
  });
});

describe('the expansion runtime', () => {
  it('recomputes when the path changes and commits the newest result', async () => {
    let calls = 0;
    setPathExpansionKernel({
      async expandPath() {
        calls += 1;
        return encodePoints([
          { x: 1, y: 0, z: 0, segment: 1 },
          { x: 2, y: 0, z: 0, segment: 1 },
        ]);
      },
    });
    useSceneStore.getState().update((draft) => {
      draft.path.nodes = fourNodes();
    });
    await whenPathExpansionSettled();
    expect(calls).toBe(1);
    expect(getPathExpansion().points).toHaveLength(2);
    expect(getPathExpansion().status).toBe('idle');

    // A node edit is a new expansion, not a reused one.
    useSceneStore.getState().update((draft) => {
      draft.path.nodes[1]!.x = 45;
    });
    await whenPathExpansionSettled();
    expect(calls).toBe(2);
    expect(getPathExpansion().points.map((point) => point.x)).toEqual([1, 2]);
    expect(getPathExpansion().status).toBe('idle');
  });

  it('drops a running result when a newer document supersedes it', async () => {
    const pending: Array<(floats: Float32Array) => void> = [];
    setPathExpansionKernel({
      expandPath() {
        return new Promise<Float32Array>((resolve) => pending.push(resolve));
      },
    });
    useSceneStore.getState().update((draft) => {
      draft.path.nodes = fourNodes();
    });

    const settled = whenPathExpansionSettled();
    expect(pending).toHaveLength(1);
    // A newer path arrives while the first call is in flight: its result must
    // be thrown away, not committed.
    useSceneStore.getState().update((draft) => {
      draft.path.nodes[0]!.x = -50;
    });
    pending[0]!(encodePoints([{ x: 111, segment: 1 }]));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(pending).toHaveLength(2);
    pending[1]!(encodePoints([{ x: 222, segment: 1 }]));
    await settled;

    expect(getPathExpansion().points.map((point) => point.x)).toEqual([222]);
    expect(getPathExpansion().status).toBe('idle');
    expect(getPathExpansion().error).toBeNull();
  });

  it('debounces a burst of edits into one kernel call', async () => {
    let calls = 0;
    setPathExpansionKernel({
      async expandPath() {
        calls += 1;
        return encodePoints([{ x: calls, segment: 1 }]);
      },
    });
    useSceneStore.getState().update((draft) => {
      draft.path.nodes = fourNodes();
    });
    // A drag-like burst: every pointer move is a store write.
    for (let x = 30; x <= 33; x += 1) {
      useSceneStore.getState().update((draft) => {
        draft.path.nodes[1]!.x = x;
      });
    }
    await whenPathExpansionSettled();
    expect(calls).toBe(1);
    expect(getPathExpansion().points[0]!.x).toBe(1);
  });

  it('answers empty when the path is emptied while a call is in flight', async () => {
    const pending: Array<(floats: Float32Array) => void> = [];
    setPathExpansionKernel({
      expandPath() {
        return new Promise<Float32Array>((resolve) => pending.push(resolve));
      },
    });
    useSceneStore.getState().update((draft) => {
      draft.path.nodes = fourNodes();
    });

    const settled = whenPathExpansionSettled();
    expect(pending).toHaveLength(1);
    useSceneStore.getState().update((draft) => {
      draft.path.nodes = [];
    });
    pending[0]!(encodePoints([{ x: 111, segment: 1 }]));
    await settled;

    expect(getPathExpansion().points).toEqual([]);
    expect(getPathExpansion().status).toBe('idle');
  });

  it('answers empty and idle for an empty path', async () => {
    await whenPathExpansionSettled();
    expect(getPathExpansion().points).toEqual([]);
    expect(getPathExpansion().status).toBe('idle');
  });
});
