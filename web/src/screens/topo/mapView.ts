/**
 * The topo map's view transform: world metres ↔ canvas pixels, the zoom/pan
 * state and the hit test (docs/user-guide.md "Porting notes" — the map
 * is a plain elevation image and zoom/scroll are transforms on it, not a
 * re-render of the landscape).
 *
 * Pure arithmetic, no DOM: the component owns the canvas, this module owns the
 * mapping, so the transform, the hit test and the FOV clip are unit-testable.
 *
 * Conventions: world metres are X east / Y north (terrain.md rule 1), canvas
 * pixels are CSS pixels with Y down, so north is up on the map.
 */

/** The map's world extent, metres (the grid's working samples). */
export interface WorldRect {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/** A canvas size in CSS pixels. */
export interface CanvasSize {
  width: number;
  height: number;
}

/** A point in either space; the caller knows which one it holds. */
export interface Point {
  x: number;
  y: number;
}

/** Zoom/pan state: the magnification and the world point at the canvas centre. */
export interface MapView {
  /** Magnification over the fit-to-canvas scale (1 = the whole grid visible). */
  zoom: number;
  centerX: number;
  centerY: number;
}

/** Zoomed further out than fit, so the grid sits inside the canvas. */
export const MIN_ZOOM = 0.5;
/** 32× fit: one 30 m cell is ~100 px on a 300 px panel. */
export const MAX_ZOOM = 32;
/** One press of + or − (the renderer's zoom buttons are discrete levels). */
export const ZOOM_STEP = 2;

export function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

/**
 * The world rect a grid covers: sample 0 sits at the origin and sample
 * `width`/`height` at `width·spacing` (terrain.md rule 1).
 */
export function worldRectFor(width: number, height: number, spacing: number): WorldRect {
  return { minX: 0, minY: 0, maxX: width * spacing, maxY: height * spacing };
}

/**
 * The world rect the elevation image covers: the sample centres ± half a cell,
 * so image pixel `(col, row)` is centred exactly on world `(col·dx, row·dy)`.
 * Without the half-cell margin the image would be off by half a cell against
 * the markers and the click placement.
 */
export function imageRectFor(rect: WorldRect, spacing: number): WorldRect {
  const half = spacing / 2;
  return {
    minX: rect.minX - half,
    minY: rect.minY - half,
    maxX: rect.maxX + half,
    maxY: rect.maxY + half,
  };
}

/** The whole grid, centred, at fit scale. */
export function fitView(rect: WorldRect): MapView {
  return {
    zoom: 1,
    centerX: (rect.minX + rect.maxX) / 2,
    centerY: (rect.minY + rect.maxY) / 2,
  };
}

/** CSS pixels per world metre at the current zoom (fit scale × zoom). */
export function pixelsPerMetre(view: MapView, size: CanvasSize, rect: WorldRect): number {
  const worldWidth = Math.max(1e-6, rect.maxX - rect.minX);
  const worldHeight = Math.max(1e-6, rect.maxY - rect.minY);
  const fit = Math.min(size.width / worldWidth, size.height / worldHeight);
  return Math.max(1e-9, fit) * view.zoom;
}

/** World metres → canvas pixels (north up: a larger Y is a smaller pixel Y). */
export function worldToPixel(
  view: MapView,
  size: CanvasSize,
  rect: WorldRect,
  x: number,
  y: number,
): Point {
  const scale = pixelsPerMetre(view, size, rect);
  return {
    x: size.width / 2 + (x - view.centerX) * scale,
    y: size.height / 2 - (y - view.centerY) * scale,
  };
}

/** Canvas pixels → world metres. */
export function pixelToWorld(
  view: MapView,
  size: CanvasSize,
  rect: WorldRect,
  px: number,
  py: number,
): Point {
  const scale = pixelsPerMetre(view, size, rect);
  return {
    x: view.centerX + (px - size.width / 2) / scale,
    y: view.centerY - (py - size.height / 2) / scale,
  };
}

/** Keep the zoom in range and the centre on the grid (no panning into the void). */
export function clampView(view: MapView, rect: WorldRect): MapView {
  return {
    zoom: clamp(view.zoom, MIN_ZOOM, MAX_ZOOM),
    centerX: clamp(view.centerX, rect.minX, rect.maxX),
    centerY: clamp(view.centerY, rect.minY, rect.maxY),
  };
}

/**
 * The map marker (the camera square or the target cross) nearest to a canvas
 * point, or null when neither is within `maxDistancePx` CSS pixels. The Move
 * tool's click-select hit test: the same ~8 px radius the path nodes use, so
 * the tool feels the same at every magnification.
 */
export function nearestMapMarker(
  view: MapView,
  size: CanvasSize,
  rect: WorldRect,
  camera: Point,
  target: Point,
  px: number,
  py: number,
  maxDistancePx: number,
): 'camera' | 'target' | null {
  let best: 'camera' | 'target' | null = null;
  let bestDistance = maxDistancePx;
  for (const marker of ['camera', 'target'] as const) {
    const world = marker === 'camera' ? camera : target;
    const pixel = worldToPixel(view, size, rect, world.x, world.y);
    const distance = Math.hypot(pixel.x - px, pixel.y - py);
    if (distance <= bestDistance) {
      best = marker;
      bestDistance = distance;
    }
  }
  return best;
}

/**
 * The current zoom, centred on a world point — the C / T buttons (manual
 * 1009): the camera or the target sits at the map centre at the zoom the user
 * chose. `clampView` keeps a marker outside the grid from scrolling the map
 * into the void (the centre stops at the nearest edge).
 */
export function centreView(view: MapView, rect: WorldRect, x: number, y: number): MapView {
  return clampView({ zoom: view.zoom, centerX: x, centerY: y }, rect);
}

/**
 * Zoom by `factor` about a canvas anchor (the wheel's pointer), keeping the
 * world point under the anchor fixed.
 */
export function zoomAt(
  view: MapView,
  size: CanvasSize,
  rect: WorldRect,
  factor: number,
  anchor: Point,
): MapView {
  const zoom = clamp(view.zoom * factor, MIN_ZOOM, MAX_ZOOM);
  if (zoom === view.zoom) return view;
  const before = pixelToWorld(view, size, rect, anchor.x, anchor.y);
  const after = pixelToWorld({ ...view, zoom }, size, rect, anchor.x, anchor.y);
  return clampView(
    {
      zoom,
      centerX: view.centerX + (before.x - after.x),
      centerY: view.centerY + (before.y - after.y),
    },
    rect,
  );
}

/**
 * Drag the map by a pointer delta in CSS pixels (content follows the pointer).
 * Pixel Y grows downwards while world Y grows northwards (`worldToPixel`), so
 * a downward drag moves the centre *north*: X subtracts, Y adds.
 */
export function panBy(
  view: MapView,
  size: CanvasSize,
  rect: WorldRect,
  deltaX: number,
  deltaY: number,
): MapView {
  const scale = pixelsPerMetre(view, size, rect);
  return clampView(
    {
      zoom: view.zoom,
      centerX: view.centerX - deltaX / scale,
      centerY: view.centerY + deltaY / scale,
    },
    rect,
  );
}

/**
 * One two-finger step: zoom by the incremental pinch `ratio` about the
 * midpoint (the world point under it stays put), then pan by the midpoint's
 * movement. `mid` is in canvas pixels, `dx`/`dy` the midpoint's movement.
 */
export function pinchView(
  view: MapView,
  size: CanvasSize,
  rect: WorldRect,
  ratio: number,
  mid: Point,
  dx: number,
  dy: number,
): MapView {
  const zoomed = ratio > 0 && Number.isFinite(ratio) ? zoomAt(view, size, rect, ratio, mid) : view;
  return dx === 0 && dy === 0 ? zoomed : panBy(zoomed, size, rect, dx, dy);
}

/**
 * The world point under a canvas pixel, or null when the pixel is off the
 * canvas or outside the grid (the hit test: no readout, no placement there).
 */
export function worldAtPixel(
  view: MapView,
  size: CanvasSize,
  rect: WorldRect,
  px: number,
  py: number,
): Point | null {
  if (px < 0 || py < 0 || px > size.width || py > size.height) return null;
  const world = pixelToWorld(view, size, rect, px, py);
  if (world.x < rect.minX || world.x > rect.maxX) return null;
  if (world.y < rect.minY || world.y > rect.maxY) return null;
  return world;
}

/** A clipped line in world metres. */
export interface Segment {
  from: Point;
  to: Point;
}

/**
 * Clip the ray `origin + t·direction, t ≥ 0` against a world rect (slab
 * method). Returns the part inside the rect, or null when the ray misses it —
 * camera.md's open question about FOV lines from a camera outside the map
 * resolves to "draw the visible part, draw nothing when it points away".
 */
export function clipRayToRect(origin: Point, direction: Point, rect: WorldRect): Segment | null {
  let tMin = 0;
  let tMax = Number.POSITIVE_INFINITY;
  const slabs: readonly [number, number, number, number][] = [
    [origin.x, direction.x, rect.minX, rect.maxX],
    [origin.y, direction.y, rect.minY, rect.maxY],
  ];
  for (const [start, delta, min, max] of slabs) {
    if (Math.abs(delta) < 1e-12) {
      if (start < min || start > max) return null;
      continue;
    }
    const t1 = (min - start) / delta;
    const t2 = (max - start) / delta;
    tMin = Math.max(tMin, Math.min(t1, t2));
    tMax = Math.min(tMax, Math.max(t1, t2));
  }
  if (!(tMax > tMin)) return null;
  return {
    from: { x: origin.x + direction.x * tMin, y: origin.y + direction.y * tMin },
    to: { x: origin.x + direction.x * tMax, y: origin.y + direction.y * tMax },
  };
}

/**
 * The two view-cone edges (topo-map.md "Map markers": two red lines from the
 * camera at the horizontal FOV), clipped at the map border.
 *
 * Heading 0 looks along +Y and positive heading turns left, so the direction
 * of heading `h` is `(−sin h, cos h)` (projection.md rule 2). The frame is the
 * expected square `M×M`, so the horizontal FOV is the stored FOV.
 */
export function fovSegments(
  camera: Point,
  heading: number,
  fovDegrees: number,
  rect: WorldRect,
): Segment[] {
  const half = clamp(fovDegrees, 0, 179) / 2;
  const radians = Math.PI / 180;
  const segments: Segment[] = [];
  for (const sign of [-1, 1]) {
    const angle = (heading + sign * half) * radians;
    const segment = clipRayToRect(camera, { x: -Math.sin(angle), y: Math.cos(angle) }, rect);
    if (segment) segments.push(segment);
  }
  return segments;
}
