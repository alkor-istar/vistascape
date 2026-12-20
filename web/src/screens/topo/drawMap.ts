/**
 * Painting the topo map canvas: the shaded elevation image, the bounding-box
 * overlay and the camera / target / view-cone markers
 * (docs/user-guide.md "Map markers", "Porting notes").
 *
 * Everything is drawn in CSS pixels — the caller has already applied the
 * device-pixel transform — so marker sizes stay constant at every zoom level
 * and the markers never blur.
 */
import type { PathNode } from '@/scene/document';
import type { PathPoint } from '@/scene/pathGeometry';

import {
  fovSegments,
  pixelsPerMetre,
  worldToPixel,
  type CanvasSize,
  type MapView,
  type WorldRect,
} from './mapView';

/** The well behind the map image. */
export const MAP_BACKGROUND = '#10140f';

/** The Placement screen's selection: a one-cell box over the selected cell. */
const SELECTION_COLOUR = '#ffffff';
const SELECTION_FILL = 'rgba(255, 255, 255, 0.22)';

/** Marker colours are the renderer's (topo-map.md "Map markers"). */
const CAMERA_COLOUR = '#ffd400';
const TARGET_COLOUR = '#ffd400';
const FOV_COLOUR = '#e33b2e';
const BBOX_COLOUR = '#7fd4ff';
const BORDER_COLOUR = 'rgba(190, 200, 190, 0.35)';
/** Dark edge under the yellow markers so they read on pale terrain. */
const MARKER_OUTLINE = 'rgba(16, 20, 15, 0.9)';

const CAMERA_SQUARE = 9;
const TARGET_ARM = 6;
/** The Move tool's selected-marker ring (the path nodes use the same radius). */
const MARKER_SELECTED_RADIUS = 9;

/**
 * The animation path overlay: the expanded line, the control
 * nodes with their indices, the selected ring, the node targets and the rolled
 * nodes. Colours are VistaScape's own — `docs/user-guide.md` gives none — and
 * chosen to read on both the pale hypsometric terrain and the dark well.
 */
const PATH_LINE_COLOUR = 'rgba(168, 230, 255, 0.9)';
const PATH_NODE_COLOUR = '#d8f4ff';
const PATH_NODE_FILL = 'rgba(16, 20, 15, 0.85)';
const PATH_SELECTED_COLOUR = '#ff9c2e';
const PATH_TARGET_COLOUR = '#ffcf4d';
const PATH_ROLL_COLOUR = '#ff7ad9';
const PATH_LABEL_COLOUR = '#eaf8ff';

const PATH_NODE_SIZE = 7;
const PATH_SELECTED_RADIUS = 9;
const PATH_ROLL_RADIUS = 7;
const PATH_TARGET_SIZE = 4;
/** Skip polyline vertices closer than this (CSS px): a 9999-point path stays cheap. */
const PATH_MIN_PIXEL_STEP = 1.5;

/**
 * The manual-placement overlays (T2, docs/architecture.md):
 * the tile the next click would place (the picker's `w × h` cell tile at the
 * hovered origin) and the region a smaller landscape was placed in.
 */
const PLACEMENT_COLOUR = '#ffb547';
const PLACEMENT_FILL = 'rgba(255, 181, 71, 0.16)';
const PLACEMENT_LABEL = 'rgba(16, 20, 15, 0.82)';
const PLACED_COLOUR = 'rgba(120, 230, 200, 0.75)';

export interface TopoDrawState {
  /** Canvas size in CSS pixels. */
  size: CanvasSize;
  view: MapView;
  /** The grid's world extent: the map border and the FOV clip. */
  rect: WorldRect;
  /** The shaded elevation image, or null before the first grid. */
  image: CanvasImageSource | null;
  /** The world rect the image covers (sample centres ± half a cell). */
  imageRect: WorldRect;
  /** True when one grid cell is at least one pixel (nearest-neighbour draw). */
  magnified: boolean;
  /** Camera position, world metres. */
  camera: readonly [number, number, number];
  /** Target position, world metres. */
  target: readonly [number, number, number];
  /** View heading in degrees (0 = +Y, positive turns left). */
  heading: number;
  /** Horizontal field of view in degrees. */
  fov: number;
  /** `settings.bbox`: `[on, x0, y0, x1, y1]`, grid cells. */
  bbox: readonly [number, number, number, number, number];
  /** Cell spacing in metres: the runtime's edit-derived `spacing` (terrain.md rule 8). */
  spacing: number;
  /** The Placement screen's selected cell (`useUiStore.selection`), or null. */
  selection: { cell: readonly [number, number]; kind: 'object' | 'road' } | null;
  /** The placed houses (cell + rotation), drawn as small oriented footprints. */
  houses?: readonly { cell: readonly [number, number]; rotation: number }[];
  /** The expanded path, one world x/y per frame (`scene/pathRuntime.ts`). */
  path: readonly PathPoint[];
  /** The path's control nodes (`document.path.nodes`). */
  pathNodes: readonly PathNode[];
  /** The selected control node (`useUiStore.selectedPathNode`), or null. */
  selectedPathNode: number | null;
  /**
   * The map marker the Move tool selected (`useUiStore.markerSelection`),
   * ringed so the click's choice is visible; null when the tool is not armed
   * or nothing is selected.
   */
  markerSelection?: 'camera' | 'target' | null;
  /**
   * The tile the next placement click would take (T2): a world rect and its
   * caption, or null when no file is waiting for a corner.
   */
  placement?: { rect: WorldRect; label: string } | null;
  /**
   * The region a smaller landscape was placed in (`document.terrain.origin`),
   * drawn as a thin outline so the import stays visible. Null for the normal
   * whole-grid case.
   */
  placedRegion?: { rect: WorldRect } | null;
}

export function drawTopoMap(context: CanvasRenderingContext2D, state: TopoDrawState): void {
  const { size, view, rect } = state;

  context.fillStyle = MAP_BACKGROUND;
  context.fillRect(0, 0, size.width, size.height);

  if (state.image) {
    const topLeft = worldToPixel(view, size, rect, state.imageRect.minX, state.imageRect.maxY);
    const bottomRight = worldToPixel(view, size, rect, state.imageRect.maxX, state.imageRect.minY);
    // Magnified terrain is drawn nearest-neighbour so single cells stay
    // readable; zoomed out, smoothing avoids aliasing the whole grid.
    context.imageSmoothingEnabled = !state.magnified;
    context.drawImage(
      state.image,
      topLeft.x,
      topLeft.y,
      bottomRight.x - topLeft.x,
      bottomRight.y - topLeft.y,
    );
  }

  drawBoundingBox(context, state);
  drawViewCone(context, state);
  drawHouses(context, state);
  drawPath(context, state);
  drawMarkers(context, state);
  drawSelection(context, state);
  drawPlacedRegion(context, state);
  drawPlacement(context, state);

  const borderTopLeft = worldToPixel(view, size, rect, rect.minX, rect.maxY);
  const borderBottomRight = worldToPixel(view, size, rect, rect.maxX, rect.minY);
  context.strokeStyle = BORDER_COLOUR;
  context.lineWidth = 1;
  context.strokeRect(
    borderTopLeft.x + 0.5,
    borderTopLeft.y + 0.5,
    borderBottomRight.x - borderTopLeft.x,
    borderBottomRight.y - borderTopLeft.y,
  );
}

const HOUSE_FILL = '#d9774a';
const HOUSE_OUTLINE = '#2b1a10';
const HOUSE_MIN_PIXELS = 5;

/**
 * The placed houses: one rectangle per house centred on its cell, one cell
 * wide (at least `HOUSE_MIN_PIXELS` so it stays visible zoomed out), turned by
 * the house's rotation (degrees anticlockwise, as the 3D view).
 */
function drawHouses(context: CanvasRenderingContext2D, state: TopoDrawState): void {
  const houses = state.houses;
  if (!houses || houses.length === 0) return;
  const { size, view, rect, spacing } = state;
  const scale = pixelsPerMetre(view, size, rect);
  const side = Math.max(HOUSE_MIN_PIXELS, spacing * scale);
  context.save();
  context.fillStyle = HOUSE_FILL;
  context.strokeStyle = HOUSE_OUTLINE;
  context.lineWidth = 1;
  for (const house of houses) {
    const pixel = worldToPixel(view, size, rect, house.cell[0] * spacing, house.cell[1] * spacing);
    if (
      pixel.x < -side ||
      pixel.y < -side ||
      pixel.x > size.width + side ||
      pixel.y > size.height + side
    ) {
      continue;
    }
    context.save();
    context.translate(pixel.x, pixel.y);
    context.rotate(-(house.rotation * Math.PI) / 180);
    context.fillRect(-side / 2, -side / 2, side, side);
    context.strokeRect(-side / 2, -side / 2, side, side);
    context.restore();
  }
  context.restore();
}

/**
 * The animation path, drawn after the view cone and before the
 * camera/target markers so a path node at the camera is still visible under the
 * yellow square.
 *
 * Everything is in CSS pixels (the caller has applied the device transform), so
 * squares, labels and rings keep their size at any zoom. A long path is thinned
 * to one vertex per 1.5 px, and drawing is skipped entirely when there is no
 * path (the common case).
 */
function drawPath(context: CanvasRenderingContext2D, state: TopoDrawState): void {
  const { size, view, rect, path, pathNodes } = state;
  if (path.length === 0 && pathNodes.length === 0) return;

  context.save();

  // The expanded line: one thin light stroke, with the halo of the dark well
  // behind it so it reads over pale snow as well as over forest.
  if (path.length > 0) {
    context.beginPath();
    let lastX = 0;
    let lastY = 0;
    let started = false;
    for (const point of path) {
      const pixel = worldToPixel(view, size, rect, point.x, point.y);
      if (!started) {
        context.moveTo(pixel.x, pixel.y);
        lastX = pixel.x;
        lastY = pixel.y;
        started = true;
        continue;
      }
      const dx = pixel.x - lastX;
      const dy = pixel.y - lastY;
      if (dx * dx + dy * dy < PATH_MIN_PIXEL_STEP * PATH_MIN_PIXEL_STEP) continue;
      context.lineTo(pixel.x, pixel.y);
      lastX = pixel.x;
      lastY = pixel.y;
    }
    context.lineJoin = 'round';
    context.lineCap = 'round';
    context.strokeStyle = PATH_NODE_FILL;
    context.lineWidth = 3;
    context.stroke();
    context.strokeStyle = PATH_LINE_COLOUR;
    context.lineWidth = 1.5;
    context.stroke();
  }

  // Node targets: a dotted leader from the node to its look-at cross (rule 10).
  // The dotted line is the renderer's target association; the cross marks the
  // look-at point itself.
  for (const node of pathNodes) {
    if (node.targetState !== 1) continue;
    const from = worldToPixel(view, size, rect, node.x, node.y);
    const to = worldToPixel(view, size, rect, node.targetX, node.targetY);
    context.save();
    context.setLineDash([3, 3]);
    context.strokeStyle = PATH_TARGET_COLOUR;
    context.lineWidth = 1;
    context.beginPath();
    context.moveTo(from.x, from.y);
    context.lineTo(to.x, to.y);
    context.stroke();
    context.restore();
    context.strokeStyle = PATH_TARGET_COLOUR;
    context.lineWidth = 1.5;
    context.beginPath();
    context.moveTo(to.x - PATH_TARGET_SIZE, to.y);
    context.lineTo(to.x + PATH_TARGET_SIZE, to.y);
    context.moveTo(to.x, to.y - PATH_TARGET_SIZE);
    context.lineTo(to.x, to.y + PATH_TARGET_SIZE);
    context.stroke();
  }

  // The control nodes: a small square with its index, and a ring for a rolled
  // node (rule 8's roll needs a full 360° turn, so it is worth spotting).
  const half = PATH_NODE_SIZE / 2;
  context.font = '10px sans-serif';
  context.textAlign = 'center';
  context.textBaseline = 'bottom';
  for (let index = 0; index < pathNodes.length; index += 1) {
    const node = pathNodes[index]!;
    const pixel = worldToPixel(view, size, rect, node.x, node.y);
    if (node.roll !== 0) {
      context.strokeStyle = PATH_ROLL_COLOUR;
      context.lineWidth = 1.5;
      context.beginPath();
      context.arc(pixel.x, pixel.y, PATH_ROLL_RADIUS, 0, Math.PI * 2);
      context.stroke();
    }
    context.fillStyle = PATH_NODE_COLOUR;
    context.fillRect(pixel.x - half, pixel.y - half, PATH_NODE_SIZE, PATH_NODE_SIZE);
    context.strokeStyle = PATH_NODE_FILL;
    context.lineWidth = 1;
    context.strokeRect(
      pixel.x - half + 0.5,
      pixel.y - half + 0.5,
      PATH_NODE_SIZE - 1,
      PATH_NODE_SIZE - 1,
    );
    context.lineWidth = 3;
    context.strokeStyle = PATH_NODE_FILL;
    context.strokeText(String(index), pixel.x, pixel.y - half - 2);
    context.fillStyle = PATH_LABEL_COLOUR;
    context.fillText(String(index), pixel.x, pixel.y - half - 2);
  }

  // The selected node: a ring outside the square, so the square's fill and the
  // roll ring stay readable.
  const selected = state.selectedPathNode;
  if (selected !== null && selected >= 0 && selected < pathNodes.length) {
    const node = pathNodes[selected]!;
    const pixel = worldToPixel(view, size, rect, node.x, node.y);
    context.strokeStyle = PATH_SELECTED_COLOUR;
    context.lineWidth = 2;
    context.beginPath();
    context.arc(pixel.x, pixel.y, PATH_SELECTED_RADIUS, 0, Math.PI * 2);
    context.stroke();
  }

  context.restore();
}

function drawBoundingBox(context: CanvasRenderingContext2D, state: TopoDrawState): void {
  const [on, x0, y0, x1, y1] = state.bbox;
  if (on === 0) return;
  const { size, view, rect, spacing } = state;
  // The renderer sorts the two clicks; the numeric fields can be typed in any
  // order, so the drawn box always uses the sorted corners.
  const west = Math.min(x0, x1) * spacing;
  const east = Math.max(x0, x1) * spacing;
  const south = Math.min(y0, y1) * spacing;
  const north = Math.max(y0, y1) * spacing;
  const topLeft = worldToPixel(view, size, rect, west, north);
  const bottomRight = worldToPixel(view, size, rect, east, south);
  context.save();
  context.setLineDash([5, 4]);
  context.strokeStyle = BBOX_COLOUR;
  context.lineWidth = 1.5;
  context.strokeRect(topLeft.x, topLeft.y, bottomRight.x - topLeft.x, bottomRight.y - topLeft.y);
  context.restore();
}

function drawViewCone(context: CanvasRenderingContext2D, state: TopoDrawState): void {
  const { size, view, rect, camera } = state;
  const segments = fovSegments({ x: camera[0], y: camera[1] }, state.heading, state.fov, rect);
  context.save();
  context.strokeStyle = FOV_COLOUR;
  context.lineWidth = 1.5;
  context.beginPath();
  for (const segment of segments) {
    const from = worldToPixel(view, size, rect, segment.from.x, segment.from.y);
    const to = worldToPixel(view, size, rect, segment.to.x, segment.to.y);
    context.moveTo(from.x, from.y);
    context.lineTo(to.x, to.y);
  }
  context.stroke();
  context.restore();
}

/**
 * The selected cell as a one-cell box. The map image centres cell `(col, row)`
 * on world `(col·spacing, row·spacing)` (`imageRectFor`), so the box spans half
 * a cell either side of that centre.
 */
function drawSelection(context: CanvasRenderingContext2D, state: TopoDrawState): void {
  const selection = state.selection;
  if (!selection) return;
  const { size, view, rect, spacing } = state;
  const [col, row] = selection.cell;
  const centreX = col * spacing;
  const centreY = row * spacing;
  const topLeft = worldToPixel(view, size, rect, centreX - spacing / 2, centreY + spacing / 2);
  const bottomRight = worldToPixel(view, size, rect, centreX + spacing / 2, centreY - spacing / 2);
  const width = bottomRight.x - topLeft.x;
  const height = bottomRight.y - topLeft.y;
  context.save();
  context.fillStyle = SELECTION_FILL;
  context.fillRect(topLeft.x, topLeft.y, width, height);
  context.strokeStyle = SELECTION_COLOUR;
  context.lineWidth = 2;
  context.strokeRect(topLeft.x + 1, topLeft.y + 1, width - 2, height - 2);
  context.restore();
}

function drawMarkers(context: CanvasRenderingContext2D, state: TopoDrawState): void {
  const { size, view, rect, camera, target } = state;

  const cameraPixel = worldToPixel(view, size, rect, camera[0], camera[1]);
  const half = CAMERA_SQUARE / 2;
  context.fillStyle = CAMERA_COLOUR;
  context.fillRect(cameraPixel.x - half, cameraPixel.y - half, CAMERA_SQUARE, CAMERA_SQUARE);
  context.strokeStyle = MARKER_OUTLINE;
  context.lineWidth = 1;
  context.strokeRect(
    cameraPixel.x - half + 0.5,
    cameraPixel.y - half + 0.5,
    CAMERA_SQUARE - 1,
    CAMERA_SQUARE - 1,
  );

  const targetPixel = worldToPixel(view, size, rect, target[0], target[1]);
  context.save();
  context.lineCap = 'round';
  for (const [width, colour] of [
    [3, MARKER_OUTLINE],
    [1.5, TARGET_COLOUR],
  ] as const) {
    context.strokeStyle = colour;
    context.lineWidth = width;
    context.beginPath();
    context.moveTo(targetPixel.x - TARGET_ARM, targetPixel.y);
    context.lineTo(targetPixel.x + TARGET_ARM, targetPixel.y);
    context.moveTo(targetPixel.x, targetPixel.y - TARGET_ARM);
    context.lineTo(targetPixel.x, targetPixel.y + TARGET_ARM);
    context.stroke();
  }
  context.restore();

  // The Move tool's selection: a ring around the clicked marker, drawn after
  // the marker so the yellow square or cross stays readable inside it.
  const selected = state.markerSelection;
  if (selected) {
    const pixel = selected === 'camera' ? cameraPixel : targetPixel;
    context.save();
    context.strokeStyle = SELECTION_COLOUR;
    context.lineWidth = 2;
    context.beginPath();
    context.arc(pixel.x, pixel.y, MARKER_SELECTED_RADIUS, 0, 2 * Math.PI);
    context.stroke();
    context.restore();
  }
}

/**
 * The tile the next click would place (T2): a translucent fill, a dashed
 * outline and a caption at the tile's south-west corner, so the picker shows
 * exactly what the click will take (the tile-snapped origin, not the raw cell).
 */
function drawPlacement(context: CanvasRenderingContext2D, state: TopoDrawState): void {
  const placement = state.placement;
  if (!placement) return;
  const { size, view, rect } = state;
  const { rect: area, label } = placement;
  const topLeft = worldToPixel(view, size, rect, area.minX, area.maxY);
  const bottomRight = worldToPixel(view, size, rect, area.maxX, area.minY);
  const width = bottomRight.x - topLeft.x;
  const height = bottomRight.y - topLeft.y;
  context.save();
  context.fillStyle = PLACEMENT_FILL;
  context.fillRect(topLeft.x, topLeft.y, width, height);
  context.setLineDash([6, 3]);
  context.strokeStyle = PLACEMENT_COLOUR;
  context.lineWidth = 2;
  context.strokeRect(topLeft.x, topLeft.y, width, height);
  context.setLineDash([]);
  context.font = '10px sans-serif';
  context.textAlign = 'left';
  context.textBaseline = 'middle';
  const textWidth = context.measureText(label).width;
  const labelX = Math.min(Math.max(2, topLeft.x), Math.max(2, size.width - textWidth - 8));
  const labelY = Math.min(size.height - 8, Math.max(10, topLeft.y - 9));
  context.fillStyle = PLACEMENT_LABEL;
  context.fillRect(labelX - 3, labelY - 7, textWidth + 6, 14);
  context.fillStyle = PLACEMENT_COLOUR;
  context.fillText(label, labelX, labelY);
  context.restore();
}

/**
 * The region a smaller landscape was imported into (`document.terrain.origin`):
 * a thin outline, drawn under the placement preview, so the bake stays visible
 * after the picker closes.
 */
function drawPlacedRegion(context: CanvasRenderingContext2D, state: TopoDrawState): void {
  const placed = state.placedRegion;
  if (!placed) return;
  const { size, view, rect } = state;
  const topLeft = worldToPixel(view, size, rect, placed.rect.minX, placed.rect.maxY);
  const bottomRight = worldToPixel(view, size, rect, placed.rect.maxX, placed.rect.minY);
  context.save();
  context.setLineDash([2, 4]);
  context.strokeStyle = PLACED_COLOUR;
  context.lineWidth = 1;
  context.strokeRect(
    topLeft.x + 0.5,
    topLeft.y + 0.5,
    bottomRight.x - topLeft.x,
    bottomRight.y - topLeft.y,
  );
  context.restore();
}
