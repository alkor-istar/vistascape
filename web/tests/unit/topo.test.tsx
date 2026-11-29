/**
 * Unit tests for the topo map's pure parts (docs/user-guide.md/topo-map.md): the
 * hypsometric shading, the world↔pixel transform and hit test, the view cone
 * clip and the placement math. Canvas pixels are not asserted — jsdom has no 2D
 * context — the drawing itself is checked by eye in the app.
 */
import { fireEvent, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';

import { TopoScreen } from '@/screens/TopoScreen';
import {
  applyPlacement,
  buildMapImage,
  centreView,
  clampView,
  clipRayToRect,
  drawTopoMap,
  fitView,
  fovSegments,
  hypsometricColor,
  imageRectFor,
  panBy,
  pixelToWorld,
  placementPatch,
  placementPosition,
  sunDirection,
  worldAtPixel,
  worldRectFor,
  worldToPixel,
  zoomAt,
  type CanvasSize,
  type MapView,
  type WorldRect,
} from '@/screens/topo';
import { TopoMapView } from '@/screens/topo/TopoMapView';
import { createDefaultDocument } from '@/scene/document';
import { useSceneStore } from '@/scene/store';
import { useUiStore } from '@/scene/uiState';
import type { TerrainGrid, TerrainKernel } from '@/scene/terrain';
import {
  getTerrainRuntime,
  refreshTerrain,
  resetTerrainRuntime,
  setTerrainKernel,
} from '@/scene/terrainRuntime';

import { renderWithTheme } from './helpers';

/** 10×10 cells of 30 m: a 300 × 300 m landscape. */
const RECT: WorldRect = worldRectFor(10, 10, 30);
const SIZE: CanvasSize = { width: 300, height: 200 };

/** A grid whose elevation is `south + 100·row`. */
function slopedGrid(): TerrainGrid {
  const width = 2;
  const height = 2;
  const stride = width + 2;
  const data = new Int16Array(stride * stride);
  for (let row = 0; row <= height; row += 1) {
    for (let col = 0; col <= width; col += 1) {
      data[row * stride + col] = row * 100;
    }
  }
  return { width, height, data };
}

function luminance(data: Uint8ClampedArray, offset: number): number {
  return (data[offset] ?? 0) + (data[offset + 1] ?? 0) + (data[offset + 2] ?? 0);
}

/** A kernel stand-in: an 8×8 flat grid, enough for the map to have a rect. */
function flatKernel(): TerrainKernel {
  return {
    async generate(): Promise<TerrainGrid> {
      return { width: 8, height: 8, data: new Int16Array(10 * 10) };
    },
    async applyEdit(grid: TerrainGrid): Promise<TerrainGrid> {
      return grid;
    },
  };
}

/** A kernel stand-in: a 2×2 grid whose north row is 100 m higher. */
function slopedKernel(): TerrainKernel {
  return {
    async generate(): Promise<TerrainGrid> {
      return slopedGrid();
    },
    async applyEdit(grid: TerrainGrid): Promise<TerrainGrid> {
      return grid;
    },
  };
}

// `beforeEach`, not `afterEach`: the store, the terrain runtime and the UI
// store are module globals, so this file's *first* test would otherwise inherit
// whatever the previously run test file left behind.
beforeEach(() => {
  setTerrainKernel(null);
  useSceneStore.getState().replaceDocument(createDefaultDocument());
  resetTerrainRuntime();
  useUiStore.setState({ placement: 'none', topoCursor: null });
});

describe('hypsometric ramp', () => {
  it('runs from the low stop to the high stop and clamps outside 0…1', () => {
    expect(hypsometricColor(0)).toEqual([46, 92, 58]);
    expect(hypsometricColor(1)).toEqual([246, 246, 242]);
    expect(hypsometricColor(-3)).toEqual(hypsometricColor(0));
    expect(hypsometricColor(4)).toEqual(hypsometricColor(1));
    expect(hypsometricColor(Number.NaN)).toEqual(hypsometricColor(0));
  });

  it('interpolates between the stops around a fraction', () => {
    const low = hypsometricColor(0.18);
    const high = hypsometricColor(0.36);
    const middle = hypsometricColor(0.27);
    expect(middle[0]).toBeGreaterThan(low[0]);
    expect(middle[0]).toBeLessThan(high[0]);
  });
});

describe('hillshade', () => {
  it('points the light vector at the sun from azimuth and declination', () => {
    const light = sunDirection(-90, 45);
    expect(light[0]).toBeCloseTo(Math.SQRT1_2, 6);
    expect(light[1]).toBeCloseTo(0, 6);
    expect(light[2]).toBeCloseTo(Math.SQRT1_2, 6);
  });

  it('shades every sample and puts north at the top of the image', () => {
    const image = buildMapImage(slopedGrid(), {
      spacing: 30,
      min: 0,
      max: 200,
      azimuth: -90,
      declination: 45,
    });
    expect(image.width).toBe(3);
    expect(image.height).toBe(3);
    expect(image.data).toHaveLength(3 * 3 * 4);
    for (let pixel = 0; pixel < 9; pixel += 1) {
      expect(image.data[pixel * 4 + 3]).toBe(255);
    }
    // Grid row 0 is the south edge, so the image's last row is the dark one.
    expect(luminance(image.data, 0)).toBeGreaterThan(luminance(image.data, 8 * 4));
  });

  it('darkens a flat grid below the full ramp colour (ambient only)', () => {
    const flat: TerrainGrid = {
      width: 2,
      height: 2,
      data: new Int16Array(16).fill(0),
    };
    const image = buildMapImage(flat, {
      spacing: 30,
      min: 0,
      max: 1000,
      azimuth: -90,
      declination: 45,
    });
    const ramp = hypsometricColor(0);
    expect(image.data[0]).toBeLessThan(ramp[0]);
    expect(image.data[1]).toBeLessThan(ramp[1]);
    expect(image.data[2]).toBeLessThan(ramp[2]);
  });

  it('scales the ramp range and the hillshade slopes by the render-time factor (T17)', () => {
    const shading = { spacing: 30, min: 0, max: 200, azimuth: -90, declination: 45 } as const;
    // On flat ground there is no slope, so scaling the samples *and* the ramp
    // endpoints leaves the relative tint unchanged: the two images are equal.
    // (Scaling only one of the two would shift every ramp pick.)
    const flat: TerrainGrid = { width: 2, height: 2, data: new Int16Array(16).fill(50) };
    const rawFlat = buildMapImage(flat, shading);
    const scaledFlat = buildMapImage(flat, { ...shading, verticalScale: 0.5 });
    expect(Array.from(scaledFlat.data)).toEqual(Array.from(rawFlat.data));

    // The slope does follow the scale: the raw north face is steeper, so its
    // normal tips further from the light and the pixel is darker.
    const rawSlope = buildMapImage(slopedGrid(), shading);
    const scaledSlope = buildMapImage(slopedGrid(), { ...shading, verticalScale: 0.5 });
    expect(luminance(scaledSlope.data, 0)).toBeGreaterThan(luminance(rawSlope.data, 0));
    expect(Array.from(scaledSlope.data)).not.toEqual(Array.from(rawSlope.data));

    // An explicit 1 is the absent default, byte for byte (scale-1 regression).
    const explicitOne = buildMapImage(slopedGrid(), { ...shading, verticalScale: 1 });
    expect(Array.from(explicitOne.data)).toEqual(Array.from(rawSlope.data));
  });
});

describe('water overlay', () => {
  /** A 2×2 flat grid with a 4-sample-stride slot buffer. */
  const STRIDE = 4;
  const SHADING = {
    spacing: 30,
    min: 0,
    max: 200,
    azimuth: -90,
    declination: 45,
  } as const;

  /** The RGBA offset of image pixel `(row, col)` in the 3×3 image. */
  const offsetOf = (row: number, col: number): number => (row * 3 + col) * 4;

  it('paints a water cell in the scene colour and leaves its land neighbour green', () => {
    const grid: TerrainGrid = { width: 2, height: 2, data: new Int16Array(16) };
    const waterSlots = new Uint8Array(STRIDE * STRIDE);
    // Image row 2 is grid row 0 (the map is north-up).
    waterSlots[0] = 0x34;
    const colourSlots: { rgb: readonly [number, number, number] }[] = [];
    colourSlots[0x34] = { rgb: [64, 96, 112] };
    const image = buildMapImage(grid, { ...SHADING, waterSlots, colourSlots });

    const water = offsetOf(2, 0);
    expect(image.data[water + 2]).toBeGreaterThan(image.data[water]!);
    expect(image.data[water + 2]).toBeGreaterThan(image.data[water + 1]!);
    expect(image.data[water + 3]).toBe(255);

    // The neighbouring land sample stays on the hypsometric ramp (green).
    const land = offsetOf(2, 1);
    expect(image.data[land + 1]).toBeGreaterThan(image.data[land]!);
    expect(image.data[land + 1]).toBeGreaterThan(image.data[land + 2]!);
  });

  it('uses the beach slot colour for beach cells', () => {
    const grid: TerrainGrid = { width: 2, height: 2, data: new Int16Array(16) };
    const waterSlots = new Uint8Array(STRIDE * STRIDE);
    waterSlots[0] = 0x32;
    const colourSlots: { rgb: readonly [number, number, number] }[] = [];
    colourSlots[0x32] = { rgb: [240, 200, 100] };
    const image = buildMapImage(grid, { ...SHADING, waterSlots, colourSlots });

    const beach = offsetOf(2, 0);
    expect(image.data[beach]).toBeGreaterThan(190);
    expect(image.data[beach]).toBeGreaterThan(image.data[beach + 1]!);
    expect(image.data[beach + 1]).toBeGreaterThan(image.data[beach + 2]!);
  });

  it('paints a Placement Water/Beach cell over a land slot (O5)', () => {
    const grid: TerrainGrid = { width: 2, height: 2, data: new Int16Array(16) };
    const colourSlots: { rgb: readonly [number, number, number] }[] = [];
    colourSlots[0x33] = { rgb: [40, 80, 120] };
    // No runtime water: the paint alone marks the cell.
    const image = buildMapImage(grid, {
      ...SHADING,
      colourSlots,
      paints: [{ cell: [0, 0], slot: 0x33 }],
    });
    const water = offsetOf(2, 0);
    expect(image.data[water + 2]).toBeGreaterThan(image.data[water]!);
    expect(image.data[water + 3]).toBe(255);
    // The neighbouring cell stays on the hypsometric ramp.
    const land = offsetOf(2, 1);
    expect(image.data[land + 1]).toBeGreaterThan(image.data[land + 2]!);
  });

  it('falls back to a blue when the scene has no water slot', () => {
    const grid: TerrainGrid = { width: 2, height: 2, data: new Int16Array(16) };
    const waterSlots = new Uint8Array(STRIDE * STRIDE);
    waterSlots[0] = 0x33;
    // An empty slot list (and a short slot buffer) must not throw or paint green.
    const image = buildMapImage(grid, { ...SHADING, waterSlots, colourSlots: [] });
    const water = offsetOf(2, 0);
    expect(image.data[water + 2]).toBeGreaterThan(image.data[water + 1]!);
    expect(image.data[water + 1]).toBeGreaterThan(image.data[water]!);
    expect(image.data[water + 3]).toBe(255);
  });

  it('flat-shades the water surface: every water pixel has the same colour', () => {
    const grid = slopedGrid();
    const waterSlots = new Uint8Array(STRIDE * STRIDE).fill(0x33);
    const image = buildMapImage(grid, { ...SHADING, waterSlots });
    const first = [image.data[0], image.data[1], image.data[2]];
    for (let pixel = 1; pixel < 9; pixel += 1) {
      expect([image.data[pixel * 4], image.data[pixel * 4 + 1], image.data[pixel * 4 + 2]]).toEqual(
        first,
      );
    }
  });

  it('leaves the image unchanged when no slots are given', () => {
    const grid: TerrainGrid = { width: 2, height: 2, data: new Int16Array(16) };
    const absent = buildMapImage(grid, SHADING);
    const nulled = buildMapImage(grid, { ...SHADING, waterSlots: null, colourSlots: null });
    expect(Array.from(nulled.data)).toEqual(Array.from(absent.data));
    // The plain map is the terrain ramp: green-dominant, never blue-dominant.
    for (let pixel = 0; pixel < 9; pixel += 1) {
      const offset = pixel * 4;
      expect(absent.data[offset + 1]).toBeGreaterThan(absent.data[offset]!);
      expect(absent.data[offset + 1]).toBeGreaterThan(absent.data[offset + 2]!);
    }
  });
});

describe('world ↔ pixel transform', () => {
  it('fits the grid into the canvas with north up', () => {
    const view = fitView(RECT);
    const centre = worldToPixel(view, SIZE, RECT, 150, 150);
    expect(centre.x).toBeCloseTo(150, 6);
    expect(centre.y).toBeCloseTo(100, 6);
    // The grid's north edge is the canvas' top edge (the height is the
    // limiting dimension: 200/300 px per metre).
    const north = worldToPixel(view, SIZE, RECT, 150, 300);
    expect(north.y).toBeCloseTo(0, 6);
    const south = worldToPixel(view, SIZE, RECT, 150, 0);
    expect(south.y).toBeCloseTo(200, 6);
    const east = worldToPixel(view, SIZE, RECT, 300, 150);
    expect(east.x).toBeCloseTo(250, 6);
  });

  it('round-trips a pixel through world space', () => {
    const view = fitView(RECT);
    const world = pixelToWorld(view, SIZE, RECT, 42, 17);
    const pixel = worldToPixel(view, SIZE, RECT, world.x, world.y);
    expect(pixel.x).toBeCloseTo(42, 6);
    expect(pixel.y).toBeCloseTo(17, 6);
  });

  it('hits the grid only inside the map', () => {
    const view = fitView(RECT);
    const inside = worldAtPixel(view, SIZE, RECT, 150, 100);
    expect(inside).not.toBeNull();
    expect(inside!.x).toBeCloseTo(150, 6);
    expect(inside!.y).toBeCloseTo(150, 6);
    // The canvas is wider than the grid, so its left edge is off the map.
    expect(worldAtPixel(view, SIZE, RECT, 0, 100)).toBeNull();
    expect(worldAtPixel(view, SIZE, RECT, 400, 100)).toBeNull();
  });

  it('zooms about the pointer and pans with the drag', () => {
    const view = fitView(RECT);
    const anchor = { x: 200, y: 120 };
    const before = pixelToWorld(view, SIZE, RECT, anchor.x, anchor.y);
    const zoomed = zoomAt(view, SIZE, RECT, 2, anchor);
    expect(zoomed.zoom).toBe(2);
    const after = pixelToWorld(zoomed, SIZE, RECT, anchor.x, anchor.y);
    expect(after.x).toBeCloseTo(before.x, 6);
    expect(after.y).toBeCloseTo(before.y, 6);

    const panned = panBy(view, SIZE, RECT, 10, 0);
    const moved = worldToPixel(panned, SIZE, RECT, 150, 150);
    expect(moved.x).toBeCloseTo(160, 6);
    expect(moved.y).toBeCloseTo(100, 6);

    // North is up: dragging down by 10 px moves the content down by 10 px.
    const pannedY = panBy(view, SIZE, RECT, 0, 10);
    const movedY = worldToPixel(pannedY, SIZE, RECT, 150, 150);
    expect(movedY.x).toBeCloseTo(150, 6);
    expect(movedY.y).toBeCloseTo(110, 6);
    expect(pannedY.centerY).toBeGreaterThan(view.centerY);
  });

  it('keeps the zoom in range and the centre on the grid', () => {
    const view = fitView(RECT);
    expect(zoomAt(view, SIZE, RECT, 1000, { x: 150, y: 100 }).zoom).toBe(32);
    expect(zoomAt(view, SIZE, RECT, 0.0001, { x: 150, y: 100 }).zoom).toBe(0.5);
    expect(panBy(view, SIZE, RECT, -100000, 0).centerX).toBe(300);
  });
});

describe('centre on the camera / target (S10)', () => {
  it('puts the world point at the map centre and keeps the zoom', () => {
    const zoomed: MapView = { zoom: 4, centerX: 150, centerY: 150 };
    const camera = centreView(zoomed, RECT, 60, 240);
    expect(camera.zoom).toBe(4);
    const pixel = worldToPixel(camera, SIZE, RECT, 60, 240);
    expect(pixel.x).toBeCloseTo(SIZE.width / 2, 6);
    expect(pixel.y).toBeCloseTo(SIZE.height / 2, 6);
  });

  it('clamps a marker outside the grid to the nearest map edge', () => {
    const view: MapView = { zoom: 2, centerX: 150, centerY: 150 };
    const outside = centreView(view, RECT, -500, 999);
    expect(outside.centerX).toBe(RECT.minX);
    expect(outside.centerY).toBe(RECT.maxY);
    const past = centreView(view, RECT, 5000, 5000);
    expect(past.centerX).toBe(RECT.maxX);
    expect(past.centerY).toBe(RECT.maxY);
  });

  it('keeps a wild zoom in range', () => {
    expect(centreView({ zoom: 999, centerX: 0, centerY: 0 }, RECT, 10, 20).zoom).toBe(32);
    expect(centreView({ zoom: 0.01, centerX: 0, centerY: 0 }, RECT, 10, 20).zoom).toBe(0.5);
  });

  it('agrees with clampView on a point already inside', () => {
    const view: MapView = { zoom: 3, centerX: 150, centerY: 150 };
    expect(centreView(view, RECT, 90, 210)).toEqual(
      clampView({ zoom: 3, centerX: 90, centerY: 210 }, RECT),
    );
  });
});

describe('view cone', () => {
  it('clips a ray to the map border', () => {
    const segment = clipRayToRect({ x: 150, y: 150 }, { x: 1, y: 0 }, RECT);
    expect(segment).not.toBeNull();
    expect(segment!.from.x).toBeCloseTo(150, 6);
    expect(segment!.to.x).toBeCloseTo(300, 6);
    expect(segment!.to.y).toBeCloseTo(150, 6);
  });

  it('draws nothing when the camera looks away from the map', () => {
    expect(clipRayToRect({ x: -50, y: 150 }, { x: -1, y: 0 }, RECT)).toBeNull();
    expect(fovSegments({ x: -50, y: 150 }, 90, 60, RECT)).toHaveLength(0);
  });

  it('opens the wedge at the horizontal FOV around the heading', () => {
    // Heading 0 looks along +Y; a 60° cone ends on the north edge.
    const segments = fovSegments({ x: 150, y: 150 }, 0, 60, RECT);
    expect(segments).toHaveLength(2);
    const ends = segments.map((segment) => segment.to).sort((a, b) => a.x - b.x);
    expect(ends[0]!.y).toBeCloseTo(300, 6);
    expect(ends[0]!.x).toBeCloseTo(150 - Math.tan(Math.PI / 6) * 150, 6);
    expect(ends[1]!.x).toBeCloseTo(150 + Math.tan(Math.PI / 6) * 150, 6);
    // Heading 90 turns left, i.e. towards −X.
    const west = fovSegments({ x: 150, y: 150 }, 90, 0, RECT);
    expect(west[0]!.to.x).toBeCloseTo(0, 6);
    expect(west[0]!.to.y).toBeCloseTo(150, 6);
  });
});

describe('placement', () => {
  it('puts the camera Height above the terrain and the target on it', () => {
    expect(placementPosition('camera', { x: 123.4, y: 567.8 }, 1306.4, 100)).toEqual([
      123, 568, 1406,
    ]);
    expect(placementPosition('target', { x: 123.4, y: 567.8 }, 1306.4, 100)).toEqual([
      123, 568, 1306,
    ]);
  });

  it('re-derives heading and pitch from the new position', () => {
    const settings = createDefaultDocument().settings;
    // Straight below the camera: heading 0 (along +Y), looking straight down.
    const patch = placementPatch(settings, 'target', [3840, 0, 2505]);
    expect(patch.target_position).toEqual([3840, 0, 2505]);
    expect(patch.heading).toBeCloseTo(0, 6);
    expect(patch.pitch).toBeCloseTo(-90, 6);
  });

  it('leaves a locked axis at its current value (camera.md Locks)', () => {
    const settings = createDefaultDocument().settings;
    const locked = { ...settings, camera_locks: [1, 0, 0] as [number, number, number] };
    const patch = placementPatch(locked, 'camera', [1000, 2000, 600]);
    // X is locked: the camera keeps its X, free axes take the clicked point.
    expect(patch.camera_position).toEqual([3840, 2000, 600]);
    // The target never moves when the camera is placed.
    expect(patch.target_position).toEqual(settings.target_position);
  });

  it('writes one undoable step through the store', () => {
    applyPlacement('camera', { x: 1000, y: 2000 }, 500);
    const after = useSceneStore.getState();
    expect(after.document.settings.camera_position).toEqual([1000, 2000, 600]);
    expect(after.document.settings.target_position).toEqual([3840, 3840, 1306]);
    expect(after.past).toHaveLength(1);

    after.undo();
    expect(useSceneStore.getState().document.settings.camera_position).toEqual([3840, 0, 3505]);
  });

  it('places the camera on the cell maximum, leaving the target bilinear (S12)', async () => {
    setTerrainKernel(slopedKernel());
    await refreshTerrain();
    expect(getTerrainRuntime().grid).not.toBeNull();

    // The clicked node (col 1, row 0) is at 0 m; its cell's north corners are
    // at 100 m, so Height 100 puts the camera at 200 m (the expected max of
    // the four corners, not the node).
    applyPlacement('camera', { x: 30, y: 0 }, 0);
    expect(useSceneStore.getState().document.settings.camera_position).toEqual([30, 0, 200]);

    // Place target was not probed and keeps the bilinear sample.
    applyPlacement('target', { x: 30, y: 0 }, 0);
    expect(useSceneStore.getState().document.settings.target_position).toEqual([30, 0, 0]);
  });

  it('places the camera on the scaled cell maximum at a non-1 vertical scale (T17)', async () => {
    setTerrainKernel(slopedKernel());
    await refreshTerrain();
    useSceneStore.getState().update((document) => {
      document.settings.vertical_scale = 0.5;
    });

    // Raw cell max 100 m is the drawn 50 m at scale 0.5; Height stays 100 m.
    applyPlacement('camera', { x: 30, y: 0 }, 0);
    expect(useSceneStore.getState().document.settings.camera_position).toEqual([30, 0, 150]);
  });
});

describe('canvas drawing', () => {
  it('draws the image, the cone and the markers at their world positions', () => {
    const calls: string[] = [];
    const rectangles: number[][] = [];
    const moves: number[][] = [];
    const context = {
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
      lineCap: 'round',
      imageSmoothingEnabled: true,
      fillRect: (...args: number[]) => {
        calls.push('fillRect');
        rectangles.push(args);
      },
      strokeRect: () => calls.push('strokeRect'),
      drawImage: () => calls.push('drawImage'),
      beginPath: () => calls.push('beginPath'),
      moveTo: (x: number, y: number) => moves.push([x, y]),
      lineTo: () => calls.push('lineTo'),
      stroke: () => calls.push('stroke'),
      save: () => undefined,
      restore: () => undefined,
      setLineDash: () => undefined,
    } as unknown as CanvasRenderingContext2D;

    drawTopoMap(context, {
      size: SIZE,
      view: fitView(RECT),
      rect: RECT,
      image: {} as CanvasImageSource,
      imageRect: imageRectFor(RECT, 30),
      magnified: false,
      camera: [150, 150, 200],
      target: [150, 150, 0],
      heading: 0,
      fov: 60,
      bbox: [0, 0, 0, 10, 10],
      spacing: 30,
      selection: null,
      path: [],
      pathNodes: [],
      selectedPathNode: null,
    });

    expect(calls).toContain('drawImage');
    // The camera square is centred on the camera's pixel (150, 100).
    expect(rectangles[1]).toEqual([145.5, 95.5, 9, 9]);
    // Both cone edges start at the camera.
    expect(moves[0]).toEqual([150, 100]);
    expect(moves[1]).toEqual([150, 100]);
  });

  it('draws the Placement selection as a one-cell box', () => {
    const rectangles: number[][] = [];
    const context = {
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
      lineCap: 'round',
      imageSmoothingEnabled: true,
      fillRect: (...args: number[]) => rectangles.push(args),
      strokeRect: () => undefined,
      drawImage: () => undefined,
      beginPath: () => undefined,
      moveTo: () => undefined,
      lineTo: () => undefined,
      stroke: () => undefined,
      save: () => undefined,
      restore: () => undefined,
      setLineDash: () => undefined,
    } as unknown as CanvasRenderingContext2D;

    drawTopoMap(context, {
      size: SIZE,
      view: fitView(RECT),
      rect: RECT,
      image: null,
      imageRect: imageRectFor(RECT, 30),
      magnified: false,
      camera: [150, 150, 200],
      target: [150, 150, 0],
      heading: 0,
      fov: 60,
      bbox: [0, 0, 0, 10, 10],
      spacing: 30,
      selection: { cell: [3, 4], kind: 'object' },
      path: [],
      pathNodes: [],
      selectedPathNode: null,
    });

    // The map fits a 300 × 300 m grid into 300 × 200 px (2/3 px per metre), so
    // cell (3, 4) is centred on world (90, 120) = pixel (110, 120) and its box
    // is one 30 m cell = 20 px wide. The selection box is the last fill (the
    // background and the camera square come first).
    expect(rectangles.at(-1)).toEqual([100, 110, 20, 20]);
  });
});

describe('topo map component', () => {
  it('shows the empty state before a landscape exists', () => {
    renderWithTheme(<TopoMapView />);
    expect(screen.getByTestId('topo-empty')).toHaveTextContent('No landscape yet');
    expect(screen.getByLabelText('Zoom in')).toBeDisabled();
    expect(screen.getByLabelText('Centre on camera')).toBeDisabled();
    expect(screen.getByLabelText('Centre on target')).toBeDisabled();
    expect(screen.getByRole('img', { name: /Topographic map/ })).toBeInTheDocument();
  });

  it('centres the map on the camera and the target from the zoom row (S10)', async () => {
    setTerrainKernel(flatKernel());
    await refreshTerrain();
    expect(getTerrainRuntime().grid).not.toBeNull();

    const user = userEvent.setup();
    renderWithTheme(<TopoScreen />);
    const camera = screen.getByRole('button', { name: 'Centre on camera' });
    const target = screen.getByRole('button', { name: 'Centre on target' });
    expect(camera).toBeEnabled();
    expect(target).toBeEnabled();
    await user.click(camera);
    await user.click(target);
    // The C / T keys are a local shortcut (the map's own handler), so a plain
    // keydown from the body is the same request as the buttons.
    fireEvent.keyDown(document, { key: 'c' });
    fireEvent.keyDown(document, { key: 'T' });
  });

  it('arms and disarms the placement modes from the Topo screen', async () => {
    const user = userEvent.setup();
    renderWithTheme(<TopoScreen />);
    const placeCamera = screen.getByRole('button', { name: 'Place camera' });
    expect(placeCamera).toHaveAttribute('aria-pressed', 'false');
    await user.click(placeCamera);
    expect(placeCamera).toHaveAttribute('aria-pressed', 'true');
    await user.click(placeCamera);
    expect(placeCamera).toHaveAttribute('aria-pressed', 'false');
  });

  it('edits the bounding box through the store', async () => {
    // The box is clamped to the grid, so the fields need a landscape.
    setTerrainKernel(flatKernel());
    await refreshTerrain();
    expect(getTerrainRuntime().grid).not.toBeNull();

    const user = userEvent.setup();
    renderWithTheme(<TopoScreen />);
    const west = screen.getByLabelText('Bounding box west');
    await user.clear(west);
    await user.type(west, '6{Enter}');
    expect(useSceneStore.getState().document.settings.bbox[1]).toBe(6);
  });
});
