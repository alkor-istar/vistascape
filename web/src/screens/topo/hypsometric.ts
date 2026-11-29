/**
 * The topo map's height shading: a hypsometric colour ramp plus a hillshade
 * from the scene's sun (docs/user-guide.md "Porting notes" — the map is
 * a plain elevation image with the markers drawn on top).
 *
 * Pure: `buildMapImage` returns an RGBA buffer instead of painting a canvas,
 * so the ramp and the shading are unit-testable without a DOM.
 *
 * The ramp is the classic hypsometric tint (green valleys → tan/brown slopes →
 * grey rock → white peaks), not the renderer's palette: VistaScape does not
 * reproduce the renderer's look (AGENTS.md "Frontend guidelines").
 *
 * Water is overlaid on top of the ramp: the runtime's water/beach slots
 * (`waterSlots`, 0x32–0x37) are painted in the scene's colour slots,
 * flat-shaded, so sea level, lakes and rivers preview in blue instead of the
 * terrain's green.
 */
import { sunVector } from '@/scene/derived';
import type { TerrainGrid } from '@/scene/terrain';

/** Ramp stops: `[elevation fraction, r, g, b]`, low → high. */
const RAMP: readonly (readonly [number, number, number, number])[] = [
  [0, 46, 92, 58],
  [0.18, 74, 118, 62],
  [0.36, 132, 148, 84],
  [0.52, 186, 178, 118],
  [0.68, 168, 138, 96],
  [0.82, 148, 130, 122],
  [0.93, 190, 188, 184],
  [1, 246, 246, 242],
];

/** The hypsometric colour of an elevation fraction `t` (0 = lowest, 1 = highest). */
export function hypsometricColor(t: number): [number, number, number] {
  const clamped = Number.isFinite(t) ? Math.min(1, Math.max(0, t)) : 0;
  let low = RAMP[0]!;
  let high = RAMP[RAMP.length - 1]!;
  for (let index = 0; index < RAMP.length - 1; index += 1) {
    const from = RAMP[index]!;
    const to = RAMP[index + 1]!;
    if (clamped >= from[0] && clamped <= to[0]) {
      low = from;
      high = to;
      break;
    }
  }
  const span = high[0] - low[0];
  const k = span <= 0 ? 0 : (clamped - low[0]) / span;
  return [
    Math.round(low[1] + (high[1] - low[1]) * k),
    Math.round(low[2] + (high[2] - low[2]) * k),
    Math.round(low[3] + (high[3] - low[3]) * k),
  ];
}

/**
 * The unit vector towards the sun, from the scene's light (`sun_azimuth` /
 * `sun_declination`, parameters.md `sun_pos` via `scene/derived.ts`).
 */
export function sunDirection(azimuth: number, declination: number): [number, number, number] {
  const vector = sunVector(azimuth, declination, 1);
  const length = Math.hypot(vector[0], vector[1], vector[2]) || 1;
  return [vector[0] / length, vector[1] / length, vector[2] / length];
}

/** An RGBA image, row-major. */
export interface MapImage {
  width: number;
  height: number;
  /**
   * `width · height · 4` bytes, row 0 = the map's top (north) edge. Backed by
   * a plain `ArrayBuffer` so it can go straight into `new ImageData(...)`.
   */
  data: Uint8ClampedArray<ArrayBuffer>;
}

/** One colour slot as the map needs it (the document's `ColourSlot` fits). */
export interface MapColourSlot {
  rgb: readonly [number, number, number];
}

/** The beach colour slot (`document.colours.slots[0x32]`). */
export const BEACH_SLOT = 0x32;
/** The water colour slots, deep → shallow (`0x33` water1 … `0x37` water5). */
export const WATER_SLOT_FIRST = 0x33;
export const WATER_SLOT_LAST = 0x37;

/**
 * The renderer's default colours for the beach and water slots
 * (parameters.json), used when the document carries no slot of its own so
 * water is never painted with the terrain's green.
 */
const DEFAULT_WATER_RGB: Readonly<Record<number, readonly [number, number, number]>> = {
  [BEACH_SLOT]: [176, 160, 128],
  [WATER_SLOT_FIRST]: [32, 64, 80],
  0x34: [64, 96, 112],
  0x35: [112, 144, 160],
  0x36: [160, 176, 192],
  [WATER_SLOT_LAST]: [208, 208, 208],
};

export interface MapShading {
  /** Cell spacing in metres (terrain.md rule 1). */
  spacing: number;
  /** Elevation range the ramp spans (the runtime's grid range, raw units). */
  min: number;
  max: number;
  /**
   * The render-time vertical factor (`settings.vertical_scale`, T17): the
   * grid's samples are raw, so the ramp and the hillshade normals use the
   * world heights `sample · verticalScale`. Defaults to 1 (raw units).
   */
  verticalScale?: number;
  /** Sun azimuth / declination in degrees (`settings.sun_azimuth` / `settings.sun_declination`). */
  azimuth: number;
  declination: number;
  /**
   * The runtime's water/beach slots (`TerrainRuntimeState.waterSlots`): one
   * byte per grid buffer sample, stride `width + 2`. Absent or null paints no
   * water (the plain hypsometric map).
   */
  waterSlots?: Uint8Array | null;
  /**
   * The Placement Water/Beach paints (`document.paints`): a cell whose slot is
   * overridden regardless of the runtime's water pass (O5 — the renderer's
   * Water tool writes `0x0033`, Beach `0x0032`).
   */
  paints?: readonly { cell: readonly [number, number]; slot: number }[] | null;
  /** The scene's colour slots (`document.colours.slots`), indexed by slot id. */
  colourSlots?: readonly MapColourSlot[] | null;
}

/**
 * Vertical exaggeration of the hillshade normals. At the default 30 m cell
 * spacing a real slope is a few degrees, which shades almost flat; the map
 * exists to be read, so the normals are exaggerated.
 */
const HILLSHADE_EXAGGERATION = 2;
/** Light that reaches a surface facing away from the sun. */
const AMBIENT = 0.45;

/**
 * Shade the grid into an RGBA image of `(width+1) × (height+1)` pixels — one
 * per sample, including the grid's last row and column (`x = col·dx`).
 *
 * Row 0 of the image is the grid's last row: the map is drawn north-up, while
 * grid row 0 is the south edge (terrain.md rule 1).
 */
export function buildMapImage(grid: TerrainGrid, shading: MapShading): MapImage {
  const width = grid.width + 1;
  const height = grid.height + 1;
  const stride = grid.width + 2;
  const data = new Uint8ClampedArray(width * height * 4);
  // The grid is raw; the map shows the world heights the mesh draws (T17).
  // Scaling the ramp's endpoints by the same factor keeps the tint unchanged
  // (the fraction is relative) while the hillshade's slopes — the part the
  // scale really affects — follow the drawn surface.
  const scale = Number.isFinite(shading.verticalScale) ? (shading.verticalScale as number) : 1;
  const min = shading.min * scale;
  const max = shading.max * scale;
  const span = Math.max(1, max - min);
  const light = sunDirection(shading.azimuth, shading.declination);
  const spacing = Math.max(1e-6, shading.spacing);
  const waterSlots = shading.waterSlots ?? null;
  const colourSlots = shading.colourSlots ?? null;
  // Painted cells win over the runtime's water pass at their own sample.
  let painted: Map<number, number> | null = null;
  if (shading.paints && shading.paints.length > 0) {
    painted = new Map();
    for (const entry of shading.paints) {
      const [col, row] = entry.cell;
      if (col < 0 || row < 0 || col >= width || row >= height) continue;
      painted.set(row * stride + col, entry.slot);
    }
  }
  // The water surface is flat (normal (0, 0, 1)): waves read as one uniform
  // colour instead of the terrain's relief.
  const flatShade = AMBIENT + (1 - AMBIENT) * light[2];

  for (let row = 0; row < height; row += 1) {
    const gridRow = grid.height - row;
    const rowSouth = Math.max(0, gridRow - 1);
    const rowNorth = Math.min(grid.height, gridRow + 1);
    for (let col = 0; col < width; col += 1) {
      const offset = (row * width + col) * 4;
      const key = gridRow * stride + col;
      const slot = painted?.get(key) ?? (waterSlots ? (waterSlots[key] ?? 0) : 0);
      if (slot >= BEACH_SLOT && slot <= WATER_SLOT_LAST) {
        const rgb = colourSlots?.[slot]?.rgb ?? DEFAULT_WATER_RGB[slot] ?? [32, 64, 80];
        data[offset] = rgb[0] * flatShade;
        data[offset + 1] = rgb[1] * flatShade;
        data[offset + 2] = rgb[2] * flatShade;
        data[offset + 3] = 255;
        continue;
      }
      const colWest = Math.max(0, col - 1);
      const colEast = Math.min(grid.width, col + 1);
      const elevation = (grid.data[gridRow * stride + col] ?? 0) * scale;
      // Central differences, clamped at the border samples. The samples are
      // scaled before the subtraction so scale 1 is the renderer arithmetic
      // exactly (x · 1 is exact), not a multiply by 1/(2·spacing).
      const east = (grid.data[gridRow * stride + colEast] ?? 0) * scale;
      const west = (grid.data[gridRow * stride + colWest] ?? 0) * scale;
      const north = (grid.data[rowNorth * stride + col] ?? 0) * scale;
      const south = (grid.data[rowSouth * stride + col] ?? 0) * scale;
      const dzdx = (east - west) / (2 * spacing);
      const dzdy = (north - south) / (2 * spacing);
      // Surface normal (−∂z/∂x, −∂z/∂y, 1), normalised.
      const nx = -dzdx * HILLSHADE_EXAGGERATION;
      const ny = -dzdy * HILLSHADE_EXAGGERATION;
      const length = Math.hypot(nx, ny, 1);
      const lambert = Math.max(0, (nx * light[0] + ny * light[1] + light[2]) / length);
      const shade = AMBIENT + (1 - AMBIENT) * lambert;
      const [red, green, blue] = hypsometricColor((elevation - min) / span);
      data[offset] = red * shade;
      data[offset + 1] = green * shade;
      data[offset + 2] = blue * shade;
      data[offset + 3] = 255;
    }
  }

  return { width, height, data };
}
