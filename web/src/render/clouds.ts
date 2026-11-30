/**
 * The cloud layer (docs/architecture.md rule 7).
 *
 * Classic draws a **single 256 × 256 patch** of 480-unit cells (at the sample
 * scene's 30 m spacing) spanning world `[-57600, +65280)` in x and y whose
 * height sags like a 600 km sphere. Enhanced repeats that patch as a tiled
 * layer around the camera (`TiledCloudLayerCache`, `CLOUD_DETAIL`). Each cell
 * is two triangles with a per-corner colour (the density → colour table
 * through the evaluator) and a per-corner alpha, Gouraud-interpolated.
 *
 * Cells are culled against the view pyramid on the *flat* layer plane (depth
 * pre-scaled by 1/F like the renderer's projector, so the pyramid is the real
 * frustum), then
 * optionally subdivided by the screen-size metric (`cloud_detail`), with the
 * midpoint noise the renderer uses. Everything here is deterministic.
 */
import {
  aerialInscatter,
  aerialOpticalDepth,
  aerialTransmittance,
  type AerialInputs,
} from './aerial';
import type { CameraFrame, Vec3 } from './camera';
import { evaluate, hazeH, hazeWeight, type AtmosphereInputs } from './atmosphere';
import type { AlphaMesh } from './atmosphereMesh';
import type { Rgb } from './lighting';

/** The patch's cell count per side and the index of the camera's cell. */
export const CLOUD_PATCH = 256;
const CLOUD_CENTRE = 120;
/** : 16 · spacing per index step. */
const CLOUD_INDEX_SCALE = 16;

/**
 * The Enhanced tiled layer (M11 decision 7).
 *
 * Classic draws one 256 × 256-cell patch, so its outer edge is always at a
 * fixed world position and a long camera move eventually walks off it. The
 * Enhanced layer repeats the same patch as a **3 × 3 grid around the camera's
 * patch** and depth-tests it against the terrain. Three tiles per side keep at
 * least a full patch of clouds in every direction from the camera; the radial
 * cull below throws away the cells outside the fade, so the cost is roughly
 * two single patches rather than nine.
 *
 * The pattern is not periodic (a diamond-square field), so a straight copy at
 * a tile seam would step. The tiles use a **mirror repeat** of the pattern
 * (`mirrorCloudCell`): the two copies share the seam row/column exactly, which
 * turns the join into a slope reversal instead of a visible density jump. The
 * radial fade then takes the layer to transparent before the outermost tile
 * edge, so the outside boundary never shows.
 */
export const CLOUD_TILE_RADIUS = 1;
/** Fraction of the tile span where the radial edge fade starts and ends. */
export const CLOUD_FADE_START = 0.6;
export const CLOUD_FADE_END = 0.9;

/** A patch in the 3 × 3 tile grid (the same units as the classic patch). */
export interface CloudTile {
  readonly x: number;
  readonly y: number;
}

/** The positive remainder of a cell index (the classic pattern wrap). */
export function wrapCloudCell(cell: number): number {
  const remainder = ((cell % CLOUD_PATCH) + CLOUD_PATCH) % CLOUD_PATCH;
  // Normalise -0 to 0 so callers/tests see one value.
  return remainder === 0 ? 0 : remainder;
}

/**
 * A mirrored pattern index: 0…255, then 254…1, repeating with period 510.
 * The seam cell (255) is visited once, so no two neighbouring corners share a
 * pattern texel (a duplicated seam row would make a flat 480 m band along
 * every tile edge). Handles negative world cells through a positive modulo.
 */
export function mirrorCloudCell(cell: number): number {
  const period = (CLOUD_PATCH - 1) * 2;
  const remainder = ((cell % period) + period) % period;
  return remainder < CLOUD_PATCH ? remainder : period - remainder;
}

/**
 * A per-mirror-copy offset for the midpoint-noise hash, so the fractal detail
 * of a mirrored copy differs from its neighbour's (the base densities are
 * mirror images; the subdivision noise is not). Zero for the home copy
 * `(0, 0)`, so the central patch matches the classic one. It is a function of
 * the corner alone, so both cells sharing a corner agree and the join stays
 * continuous.
 */
export function mirrorHashOffset(cell: number, other: number): number {
  const period = (CLOUD_PATCH - 1) * 2;
  const copy = Math.floor(cell / period);
  const otherCopy = Math.floor(other / period);
  const mixed = (((copy * 7 + otherCopy * 13) % 16) + 16) % 16;
  return mixed * CLOUD_PATCH;
}

/** The world cell index (`-(CENTRE … )`) holding a coordinate. */
export function cloudCellAt(value: number, spacing: number): number {
  const cell = CLOUD_INDEX_SCALE * (spacing || 1);
  return Math.floor(value / cell) + CLOUD_CENTRE;
}

/** The patch holding a world position. */
export function cloudTileAt(camera: Vec3, spacingX: number, spacingY: number): CloudTile {
  return {
    x: Math.floor(cloudCellAt(camera[0], spacingX) / CLOUD_PATCH),
    y: Math.floor(cloudCellAt(camera[1], spacingY) / CLOUD_PATCH),
  };
}

/**
 * The tiles around `camera`'s patch, row-major from the south-west corner.
 * The camera's own patch is always the middle element for the default radius.
 */
export function cloudTiles(
  camera: Vec3,
  spacingX: number,
  spacingY: number,
  radius = CLOUD_TILE_RADIUS,
): CloudTile[] {
  const centre = cloudTileAt(camera, spacingX, spacingY);
  const r = Math.max(0, Math.trunc(radius));
  const tiles: CloudTile[] = [];
  for (let dy = -r; dy <= r; dy += 1) {
    for (let dx = -r; dx <= r; dx += 1) {
      tiles.push({ x: centre.x + dx, y: centre.y + dy });
    }
  }
  return tiles;
}

/** A tile's world extent per side, in metres. */
export function cloudTileSpan(spacingX: number, spacingY: number): [number, number] {
  return [
    CLOUD_PATCH * CLOUD_INDEX_SCALE * (spacingX || 1),
    CLOUD_PATCH * CLOUD_INDEX_SCALE * (spacingY || 1),
  ];
}

/** The radial fade's `[start, end]` distances, in metres. */
export function cloudFadeRange(spacingX: number, spacingY: number): [number, number] {
  const [spanX, spanY] = cloudTileSpan(spacingX, spacingY);
  // The smaller span is the guarantee: the fade must finish before the
  // nearest tile edge even with anisotropic spacing.
  const span = Math.min(spanX, spanY);
  return [span * CLOUD_FADE_START, span * CLOUD_FADE_END];
}

/** Which pass draws the cloud layer (the depth-mode rule, rule 7). */
export type CloudDrawPass = 'before-terrain' | 'after-terrain' | 'depth-tested';

/**
 * Enhanced with `CLOUD_DETAIL` draws once, after the terrain, keeping its
 * depth buffer; Classic keeps the painter order relative to the layer altitude.
 */
export function cloudDrawPass(
  mode: 'classic' | 'enhanced',
  cloudDetail: boolean,
  cloudsBeforeTerrain: boolean,
): CloudDrawPass {
  if (mode === 'enhanced' && cloudDetail) return 'depth-tested';
  return cloudsBeforeTerrain ? 'before-terrain' : 'after-terrain';
}
/**  /  /  / : the dome sag constants. */
const DOME_RADIUS = 600000;
const DOME_RADIUS2 = 3.6e11;
const DOME_SPACING = 30;
const DOME_DROP_SCALE = 4000;
/** The record's fields: x, y, z, dist, haze, hash, density, cell size. */
const RECORD = 8;

export interface CloudInputs {
  camera: Vec3;
  frame: CameraFrame;
  /** The lens factor F: the cull pyramid is `|vx|, |vy| < vz / F`. */
  factor: number;
  minElevation: number;
  maxElevation: number;
  altitude: number;
  /** Max subdivision depth (`cloud_detail`; 0 = off). */
  detail: number;
  /** The screen-size threshold in px (`cloud_detail_scale`; 11 when on). */
  detailScale: number;
  /** `polygon_size` — the cell step (1 in every sample scene). */
  polygonSize: number;
  spacingX: number;
  spacingY: number;
  pattern: Uint8Array;
  /** 256 × 4 `R,G,B,A` from the kernel's `cloud_table`. */
  table: Uint8Array;
  hazeDensity: number;
  /** The lit haze colour of the slot in force at this point in the frame. */
  hazeColour: Rgb;
  /** Unit vector toward the sun (the Enhanced in-scatter lobe). */
  sunDir: Vec3;
  /** True when Enhanced aerial perspective replaces the Classic haze blend. */
  aerialPerspective: boolean;
  imageSize: [number, number];
  light: Pick<AtmosphereInputs, 'sun' | 'ambient' | 'gain'>;
  reference: number;
}

/** : the per-corner hash used by the midpoint noise. */
export function cloudHash(ci: number, cj: number): number {
  const i = ci | 0x7b;
  const j = cj | 0xea;
  const lo = Math.trunc(0x499602d2 / i) >>> 0;
  const hi = Math.trunc(0xedaec6b1 / j) >>> 0;
  const state0 = (Math.imul((lo ^ hi) | 0, 0xb7e7759) >>> 0) | 0;
  const u1 = (Math.imul(state0, 0x41c64e6d) + 0x3039) | 0;
  const state = (Math.imul(u1, 0x41c64e6d) + 0x3039) | 0;
  const part1 = ((u1 >>> 16) - 0x8000) * 0x10000;
  const part2 = (state >>> 16) - 0x8000;
  return part1 + part2;
}

/** : `((rng8(seed)) · amp) / 256`. */
function noise(seed: number, amplitude: number): number {
  const s = (Math.imul(seed | 0, 0x41c64e6d) + 0x3039) | 0;
  const draw = ((s >>> 16) & 0xff) - 0x80;
  return (draw * amplitude) / 256;
}

/** : the cloud layer's z with the dome sag. */
export function cloudDomeZ(
  x: number,
  y: number,
  camera: Vec3,
  altitude: number,
  minElevation: number,
  spacingX: number,
): number {
  const dx = x - camera[0];
  const dy = y - camera[1];
  const d = (Math.sqrt(dx * dx + dy * dy) * DOME_SPACING) / spacingX;
  const inside = DOME_RADIUS2 - d * d;
  if (inside < 0) return Number.NaN;
  const drop = DOME_RADIUS - Math.sqrt(inside);
  return Math.trunc(altitude - ((altitude - minElevation) * drop) / DOME_DROP_SCALE);
}

/** A growable triangle-soup writer. */
class Builder {
  positions = new Float32Array(3 * 4096);
  colours = new Float32Array(3 * 4096);
  alphas = new Float32Array(4096);
  count = 0;

  private ensure(extra: number): void {
    const needed = (this.count + extra) * 3;
    if (needed <= this.positions.length) return;
    let size = this.positions.length;
    while (size < needed) size *= 2;
    const positions = new Float32Array(size);
    positions.set(this.positions);
    this.positions = positions;
    const colours = new Float32Array(size);
    colours.set(this.colours);
    this.colours = colours;
    const alphas = new Float32Array(size / 3);
    alphas.set(this.alphas);
    this.alphas = alphas;
  }

  vertex(x: number, y: number, z: number, colour: Rgb, alpha: number): void {
    this.ensure(1);
    const i = this.count;
    this.positions[i * 3] = x;
    this.positions[i * 3 + 1] = y;
    this.positions[i * 3 + 2] = z;
    this.colours[i * 3] = colour[0] / 255;
    this.colours[i * 3 + 1] = colour[1] / 255;
    this.colours[i * 3 + 2] = colour[2] / 255;
    this.alphas[i] = alpha;
    this.count += 1;
  }
}

/** The per-corner record cache, reused across frames. */
class CornerCache {
  private readonly data = new Float64Array(CLOUD_PATCH * CLOUD_PATCH * RECORD);
  private readonly valid = new Uint8Array(CLOUD_PATCH * CLOUD_PATCH);

  reset(): void {
    this.valid.fill(0);
  }

  get(ci: number, cj: number): Float64Array {
    const index = cj * CLOUD_PATCH + ci;
    return this.data.subarray(index * RECORD, index * RECORD + RECORD);
  }

  has(ci: number, cj: number): boolean {
    return this.valid[cj * CLOUD_PATCH + ci] === 1;
  }

  mark(ci: number, cj: number): void {
    this.valid[cj * CLOUD_PATCH + ci] = 1;
  }
}

/**
 * Everything a cell's geometry depends on — every input but the view
 * orientation (`frame`) and lens (`factor`), which only decide *which* cells
 * the cull keeps. The pattern and table are compared by identity.
 */
function cellKey(inputs: CloudInputs): string {
  return JSON.stringify([
    inputs.camera,
    inputs.minElevation,
    inputs.maxElevation,
    inputs.altitude,
    inputs.detail,
    inputs.detailScale,
    inputs.polygonSize,
    inputs.spacingX,
    inputs.spacingY,
    inputs.hazeDensity,
    inputs.hazeColour,
    inputs.sunDir,
    inputs.aerialPerspective,
    inputs.imageSize,
    inputs.light.sun,
    inputs.light.ambient,
    inputs.light.gain,
    inputs.reference,
  ]);
}

const CELLS = CLOUD_PATCH * CLOUD_PATCH;

/**
 * The cloud layer builder with a per-cell geometry cache.
 *
 * A cell's triangles (corners, subdivision, shading) depend on the camera
 * *position* but not on its orientation or lens: those only drive the cull.
 * So a heading, pitch, bank or focal change re-runs the cheap cull over the
 * flat rows and reassembles the mesh from the cells already built, building
 * only the cells that newly came into view. Any other input change drops the
 * cache. The result is identical to a from-scratch build.
 */
export class CloudLayerCache {
  private key: string | null = null;
  private pattern: Uint8Array | null = null;
  private table: Uint8Array | null = null;
  private readonly corners = new CornerCache();
  private store = new Builder();
  /** Vertex range `[start, end)` in `store` of each built cell. */
  private readonly cellStart = new Int32Array(CELLS);
  private readonly cellEnd = new Int32Array(CELLS);
  private readonly cellBuilt = new Uint8Array(CELLS);
  /** Cells built (not reused) by the last `build` call. */
  lastBuiltCells = 0;

  /** Build the mesh for one frame (see `cloudLayer`). */
  build(inputs: CloudInputs): AlphaMesh {
    const key = cellKey(inputs);
    if (key !== this.key || inputs.pattern !== this.pattern || inputs.table !== this.table) {
      this.key = key;
      this.pattern = inputs.pattern;
      this.table = inputs.table;
      this.corners.reset();
      this.store = new Builder();
      this.cellBuilt.fill(0);
    }
    this.lastBuiltCells = 0;

    const step = Math.max(1, Math.trunc(inputs.polygonSize));
    const visible = this.cull(inputs, step);
    const builder = this.makeCellBuilder(inputs, step);

    let vertices = 0;
    for (const cell of visible) {
      if (!this.cellBuilt[cell]) {
        const start = this.store.count;
        builder(cell % CLOUD_PATCH, Math.trunc(cell / CLOUD_PATCH));
        this.cellStart[cell] = start;
        this.cellEnd[cell] = this.store.count;
        this.cellBuilt[cell] = 1;
        this.lastBuiltCells += 1;
      }
      vertices += this.cellEnd[cell]! - this.cellStart[cell]!;
    }

    // Assemble in the cull order (rows ascending, columns ascending), copying
    // contiguous runs of the store at once.
    const positions = new Float32Array(vertices * 3);
    const colours = new Float32Array(vertices * 3);
    const alphas = new Float32Array(vertices);
    const store = this.store;
    let out = 0;
    let runStart = -1;
    let runEnd = -1;
    const flush = (): void => {
      if (runEnd <= runStart) return;
      const n = runEnd - runStart;
      positions.set(store.positions.subarray(runStart * 3, runEnd * 3), out * 3);
      colours.set(store.colours.subarray(runStart * 3, runEnd * 3), out * 3);
      alphas.set(store.alphas.subarray(runStart, runEnd), out);
      out += n;
    };
    for (const cell of visible) {
      const start = this.cellStart[cell]!;
      const end = this.cellEnd[cell]!;
      if (start === end) continue;
      if (start === runEnd) {
        runEnd = end;
      } else {
        flush();
        runStart = start;
        runEnd = end;
      }
    }
    flush();
    return { positions, colours, alphas, triangles: Math.floor(vertices / 3) };
  }

  /** 's row loop: the cells that pass the  cull, in order. */
  private cull(inputs: CloudInputs, step: number): number[] {
    const sx = inputs.spacingX || 1;
    const sy = inputs.spacingY || 1;
    const { camera, frame } = inputs;
    //  pre-scales the depth by  = 1/F, so the cull's
    // `|v| < vz'` pyramid is the real frustum (|NDC| < 1), not a fixed 45°.
    const depthScale = 1 / (inputs.factor > 0 ? inputs.factor : 1);

    // The flat-plane projection used for culling (`project_row` the implementation).
    const projectRow = (row: number, out: Float32Array): void => {
      for (let col = 0; col < CLOUD_PATCH; col += 1) {
        const x = (col - CLOUD_CENTRE) * CLOUD_INDEX_SCALE * sx;
        const y = (row - CLOUD_CENTRE) * CLOUD_INDEX_SCALE * sy;
        const dx = x - camera[0];
        const dy = y - camera[1];
        const dz = inputs.altitude - camera[2];
        out[col * 3] = dx * frame.right[0] + dy * frame.right[1] + dz * frame.right[2];
        out[col * 3 + 1] = dx * frame.up[0] + dy * frame.up[1] + dz * frame.up[2];
        out[col * 3 + 2] =
          (dx * frame.forward[0] + dy * frame.forward[1] + dz * frame.forward[2]) * depthScale;
      }
    };

    /** : the view-pyramid reject on integer camera-space z' = vz/F. */
    const culled = (rowA: Float32Array, rowB: Float32Array, i: number): boolean => {
      const i0 = i * 3;
      const i1 = (i + step) * 3;
      const x0 = rowA[i0]!;
      const x1 = rowA[i1]!;
      const x2 = rowB[i0]!;
      const x3 = rowB[i1]!;
      const y0 = rowA[i0 + 1]!;
      const y1 = rowA[i1 + 1]!;
      const y2 = rowB[i0 + 1]!;
      const y3 = rowB[i1 + 1]!;
      const z0 = Math.trunc(rowA[i0 + 2]!);
      const z1 = Math.trunc(rowA[i1 + 2]!);
      const z2 = Math.trunc(rowB[i0 + 2]!);
      const z3 = Math.trunc(rowB[i1 + 2]!);
      if (z0 <= 0 && z1 <= 0 && z2 <= 0 && z3 <= 0) return true;
      if (x0 <= -z0 && x1 <= -z1 && x2 <= -z2 && x3 <= -z3) return true;
      if (y0 <= -z0 && y1 <= -z1 && y2 <= -z2 && y3 <= -z3) return true;
      if (x0 >= z0 && x1 >= z1 && x2 >= z2 && x3 >= z3) return true;
      if (y0 >= z0 && y1 >= z1 && y2 >= z2 && y3 >= z3) return true;
      return false;
    };

    const visible: number[] = [];
    let rowA = new Float32Array(CLOUD_PATCH * 3);
    let rowB = new Float32Array(CLOUD_PATCH * 3);
    projectRow(0, rowA);
    for (let j = 0; j + step < CLOUD_PATCH; j += step) {
      projectRow(j + step, rowB);
      for (let i = 0; i + step < CLOUD_PATCH; i += step) {
        if (!culled(rowA, rowB, i)) visible.push(j * CLOUD_PATCH + i);
      }
      const swap = rowA;
      rowA = rowB;
      rowB = swap;
    }
    return visible;
  }

  /** A function that appends cell `(i, j)`'s triangles to the store. */
  private makeCellBuilder(inputs: CloudInputs, step: number): (i: number, j: number) => void {
    const builder = this.store;
    const cache = this.corners;
    const maxDim = Math.max(inputs.imageSize[0], inputs.imageSize[1]);
    const sx = inputs.spacingX || 1;
    const sy = inputs.spacingY || 1;
    const { camera } = inputs;

    const corner = (ci: number, cj: number): Float64Array => {
      if (cache.has(ci, cj)) return cache.get(ci, cj);
      const record = cache.get(ci, cj);
      const x = (ci - CLOUD_CENTRE) * CLOUD_INDEX_SCALE * sx;
      const y = (cj - CLOUD_CENTRE) * CLOUD_INDEX_SCALE * sy;
      const z = cloudDomeZ(x, y, camera, inputs.altitude, inputs.minElevation, sx);
      const h = hazeH(camera, [x, y, inputs.maxElevation], inputs.minElevation, inputs.hazeDensity);
      //  passes `the argument` (= max elevation) to , so the
      // record's distance — and with it the detail metric — is measured to
      // `(x, y, max_elev)`, *not* to the dome-sagged cloud point.
      const dx = x - camera[0];
      const dy = y - camera[1];
      const dz = inputs.maxElevation - camera[2];
      record[0] = x;
      record[1] = y;
      record[2] = z;
      record[3] = Math.sqrt(dx * dx + dy * dy + dz * dz);
      record[4] = h;
      record[5] = cloudHash(ci, cj);
      record[6] = inputs.pattern[ci + cj * CLOUD_PATCH] ?? 0;
      record[7] = step * CLOUD_INDEX_SCALE * sx;
      cache.mark(ci, cj);
      return record;
    };

    const emitVertex = (record: Float64Array): void => {
      const index = Math.min(255, Math.max(0, Math.trunc(record[6]!)));
      const base = index * 4;
      const rgb: Rgb = [
        inputs.table[base] ?? 0,
        inputs.table[base + 1] ?? 0,
        inputs.table[base + 2] ?? 0,
      ];
      const alpha = (inputs.table[base + 3] ?? 0) / 255;
      const weight = hazeWeight(inputs.hazeDensity, record[4]!);
      // Cloud specular is always zero in the renderer (rule 7.4). Enhanced
      // aerial perspective reads the emitted corner's own altitude, so the
      // layer's sag changes its optical depth just like a terrain fragment.
      const aerial: AerialInputs | undefined = inputs.aerialPerspective
        ? {
            camera: inputs.camera,
            point: [record[0]!, record[1]!, record[2]!],
            density: inputs.hazeDensity,
            hazeColour: inputs.hazeColour,
            sunDir: inputs.sunDir,
            sun: inputs.light.sun,
            ambient: inputs.light.ambient,
            baseAltitude: inputs.minElevation,
          }
        : undefined;
      const colour = evaluate(
        rgb,
        inputs.reference,
        0,
        0,
        weight,
        inputs.hazeColour,
        inputs.light,
        aerial,
      );
      builder.vertex(record[0]!, record[1]!, record[2]!, colour, alpha);
    };

    /** Two triangles on the a–d diagonal: (a, b, d) and (a, d, c). */
    const emitLeaf = (a: Float64Array, b: Float64Array, c: Float64Array, d: Float64Array): void => {
      emitVertex(a);
      emitVertex(b);
      emitVertex(d);
      emitVertex(a);
      emitVertex(d);
      emitVertex(c);
    };

    const midpoint = (a: Float64Array, b: Float64Array, size: number): Float64Array => {
      const out = new Float64Array(RECORD);
      for (let k = 0; k < 7; k += 1) out[k] = (a[k]! + b[k]!) / 2;
      const seed = Math.trunc((a[5]! + b[5]!) / 2);
      const amplitude = Math.abs(a[6]! - b[6]!) + 0.01;
      out[6] = (a[6]! + b[6]!) / 2 + noise(seed, amplitude);
      out[7] = size;
      return out;
    };

    const centrePoint = (
      a: Float64Array,
      b: Float64Array,
      c: Float64Array,
      d: Float64Array,
      size: number,
    ): Float64Array => {
      const out = new Float64Array(RECORD);
      for (let k = 0; k < 7; k += 1) out[k] = (a[k]! + b[k]! + c[k]! + d[k]!) / 4;
      const seed = Math.trunc((a[5]! + b[5]! + c[5]! + d[5]!) / 4);
      const min = Math.min(a[6]!, b[6]!, c[6]!, d[6]!);
      const max = Math.max(a[6]!, b[6]!, c[6]!, d[6]!);
      out[6] = out[6]! + noise(seed, max - min + 0.01);
      out[7] = size;
      return out;
    };

    /**
     * : subdivide while the cell is bigger than `detailScale` px.
     *
     * The size is a *per-level* value: the renderer reads it from the record
     * block's fifth slot (`*(float *)(block + 0x70)`, written by
     * from the step and halved for each child), not from a corner record — the
     * four corners of a level carry no size of their own. Reading a corner's
     * `[7]` would mix levels and keep subdividing cells already far below the
     * pixel threshold into sub-pixel triangles the rasterizer drops (1-px holes).
     */
    const subdivide = (
      a: Float64Array,
      b: Float64Array,
      c: Float64Array,
      d: Float64Array,
      size: number,
      depth: number,
    ): void => {
      const sum = a[3]! + b[3]! + c[3]! + d[3]!;
      const metric = inputs.detail === 0 || sum === 0 ? -1 : (maxDim * size * 2 * 16) / (sum * 8);
      if (inputs.detailScale > metric || depth > inputs.detail) {
        emitLeaf(a, b, c, d);
        return;
      }
      const half = size / 2;
      const ab = midpoint(a, b, half);
      const ac = midpoint(a, c, half);
      const bd = midpoint(b, d, half);
      const cd = midpoint(c, d, half);
      const centre = centrePoint(a, b, c, d, half);
      subdivide(a, ab, ac, centre, half, depth + 1);
      subdivide(ab, b, centre, bd, half, depth + 1);
      subdivide(ac, centre, c, cd, half, depth + 1);
      subdivide(centre, bd, cd, d, half, depth + 1);
    };

    return (i: number, j: number): void => {
      const c0 = corner(i, j);
      const c1 = corner(i + step, j);
      const c2 = corner(i, j + step);
      const c3 = corner(i + step, j + step);
      // A NaN z means the cell is beyond the dome's radius: skip it.
      if (Number.isNaN(c0[2]! + c1[2]! + c2[2]! + c3[2]!)) return;
      subdivide(c0, c1, c2, c3, c0[7]!, 0);
    };
  }
}

/** Cells per cull block: a tile is rejected, then its blocks, then its cells. */
const CULL_BLOCK = 16;
/** Corners per tile side (cells + 1): the per-frame corner grid. */
const TILE_CORNERS = CLOUD_PATCH + 1;
/** Floats per cached leaf: four corners of `(u, v, density)`. */
const LEAF_FLOATS = 12;
/** The leaf store is cleared (cheap compaction) above this many leaves. */
const MAX_STORE_LEAVES = 1_000_000;
/** The tile map (with its per-frame corner grids) is cleared above this. */
const MAX_TILES = 48;
/** Sort key layout: `distance · 4` above, the visible-cell index below. */
const SORT_INDEX_RANGE = 2 ** 22;

/** Per-tile cached geometry ranges plus the per-frame corner grid. */
interface TileCells {
  /** The leaf range `[start, end)` in the leaf store, per cell. */
  start: Int32Array;
  end: Int32Array;
  built: Uint8Array;
  /** Frame stamp of each corner's `cornerZ` / `cornerH` (0 = never). */
  cornerStamp: Uint32Array;
  cornerZ: Float64Array;
  cornerH: Float64Array;
  /** Aerial `T, Lr, Lg, Lb` per corner (Enhanced aerial perspective only). */
  cornerAir: Float32Array;
  originX: number;
  originY: number;
}

/**
 * The camera snapped to whole cells. Only the *cell-reuse bookkeeping* uses
 * it: the subdivision depth of a cached cell is measured from this point. The
 * dome sag, haze, colour and the cull all use the real camera, so nothing on
 * screen steps when the snapped value changes.
 */
function tiledCamera(inputs: CloudInputs): Vec3 {
  const cellX = CLOUD_INDEX_SCALE * (inputs.spacingX || 1);
  const cellY = CLOUD_INDEX_SCALE * (inputs.spacingY || 1);
  const cellZ = Math.min(cellX, cellY);
  return [
    Math.floor(inputs.camera[0] / cellX) * cellX,
    Math.floor(inputs.camera[1] / cellY) * cellY,
    Math.floor(inputs.camera[2] / cellZ) * cellZ,
  ];
}

/**
 * Everything a cached cell's *flat* geometry depends on, with the camera
 * quantised: the subdivision (distance metric, depth, threshold, step) and the
 * density it reads. Z, haze, colour, alpha and lighting are applied per frame,
 * so they are not part of it.
 */
function tiledCellKey(inputs: CloudInputs, camera: Vec3): string {
  return JSON.stringify([
    camera,
    inputs.maxElevation,
    inputs.detail,
    inputs.detailScale,
    inputs.polygonSize,
    inputs.spacingX,
    inputs.spacingY,
    inputs.imageSize,
  ]);
}

/** A numeric tile key (tile coordinates stay far inside ±2048). */
function tileKey(x: number, y: number): number {
  return (x + 2048) * 4096 + (y + 2048);
}

/**
 * The tiled Enhanced cloud layer builder.
 *
 * What is cached per tile cell is the *flat* leaf structure: the subdivision
 * (chosen from the camera snapped to a whole cell, `tiledCamera`) and each leaf
 * corner's density and position inside its cell. Every frame then evaluates
 * the dome sag, the haze or aerial perspective and the colour with the **real**
 * camera, so the layer never steps when the snapped camera changes; only the
 * level of detail is quantised. A heading, pitch or lens change re-runs the
 * cull and the colour pass but builds no cell.
 *
 * The cull works tile → block → cell within the radial fade distance, the
 * corner values are shared between neighbouring cells through a per-tile grid,
 * and the output arrays are reused between frames (the returned mesh is a
 * view of them: it is valid until the next `build`). The visible cells are
 * assembled near-to-far: with the terrain's depth buffer kept, the nearest
 * cell writes first and farther cells fail `LEQUAL`, so a cloud cell cannot
 * blend over another one.
 *
 * The cached leaf store is bounded: past `MAX_STORE_LEAVES` (or `MAX_TILES`
 * tiles) it is cleared at the start of the next build and refills with the
 * cells in view.
 */
export class TiledCloudLayerCache {
  private key: string | null = null;
  private pattern: Uint8Array | null = null;
  private leaves = new Float32Array(LEAF_FLOATS * 4096);
  private leafCount = 0;
  private readonly tiles = new Map<number, TileCells>();
  private frameStamp = 0;
  /** The visible cells of the current build (reused arrays). */
  private readonly visTile: TileCells[] = [];
  private readonly visI: number[] = [];
  private readonly visJ: number[] = [];
  private readonly visDistance: number[] = [];
  private order = new Float64Array(0);
  private outPositions = new Float32Array(0);
  private outColours = new Float32Array(0);
  private outAlphas = new Float32Array(0);
  /** Cells built (not reused) by the last `build` call. */
  lastBuiltCells = 0;
  /** Cells that survived the cull in the last `build` call. */
  lastCullCells = 0;

  /** The leaves currently cached (for tests and diagnostics). */
  get cachedLeaves(): number {
    return this.leafCount;
  }

  /**
   * Build the mesh for one frame. The returned arrays are views of buffers the
   * cache reuses: they are valid until the next `build`.
   */
  build(inputs: CloudInputs): AlphaMesh {
    const snapped = tiledCamera(inputs);
    const key = tiledCellKey(inputs, snapped);
    if (
      key !== this.key ||
      inputs.pattern !== this.pattern ||
      this.leafCount > MAX_STORE_LEAVES ||
      this.tiles.size > MAX_TILES
    ) {
      this.key = key;
      this.pattern = inputs.pattern;
      this.leafCount = 0;
      this.tiles.clear();
    }
    this.lastBuiltCells = 0;
    this.frameStamp = (this.frameStamp + 1) >>> 0 || 1;

    const step = Math.max(1, Math.trunc(inputs.polygonSize));
    this.cull(inputs, step);
    const count = this.visTile.length;
    this.lastCullCells = count;

    // Near first, by a numeric sort of `(distance, index)` keys.
    if (this.order.length < count) this.order = new Float64Array(Math.max(count, 1024) * 2);
    const order = this.order.subarray(0, count);
    for (let k = 0; k < count; k += 1) {
      order[k] = Math.floor(this.visDistance[k]! * 4) * SORT_INDEX_RANGE + (k % SORT_INDEX_RANGE);
    }
    order.sort();

    const builder = this.makeCellBuilder(inputs, snapped, step);
    let leaves = 0;
    for (let k = 0; k < count; k += 1) {
      const cell = order[k]! % SORT_INDEX_RANGE;
      const tile = this.visTile[cell]!;
      const i = this.visI[cell]!;
      const j = this.visJ[cell]!;
      const index = j * CLOUD_PATCH + i;
      if (tile.built[index] !== 1) {
        const start = this.leafCount;
        builder(tile, i, j);
        tile.start[index] = start;
        tile.end[index] = this.leafCount;
        tile.built[index] = 1;
        this.lastBuiltCells += 1;
      }
      leaves += tile.end[index]! - tile.start[index]!;
    }

    this.ensureOutput(leaves * 6);
    const written = this.emit(inputs, step, order);
    return {
      positions: this.outPositions.subarray(0, written * 3),
      colours: this.outColours.subarray(0, written * 3),
      alphas: this.outAlphas.subarray(0, written),
      triangles: Math.floor(written / 3),
    };
  }

  private ensureOutput(vertices: number): void {
    if (this.outAlphas.length >= vertices) return;
    const size = Math.max(vertices, Math.ceil(this.outAlphas.length * 1.5), 4096);
    this.outPositions = new Float32Array(size * 3);
    this.outColours = new Float32Array(size * 3);
    this.outAlphas = new Float32Array(size);
  }

  private storage(tx: number, ty: number): TileCells {
    const key = tileKey(tx, ty);
    let storage = this.tiles.get(key);
    if (!storage) {
      storage = {
        start: new Int32Array(CELLS),
        end: new Int32Array(CELLS),
        built: new Uint8Array(CELLS),
        cornerStamp: new Uint32Array(TILE_CORNERS * TILE_CORNERS),
        cornerZ: new Float64Array(TILE_CORNERS * TILE_CORNERS),
        cornerH: new Float64Array(TILE_CORNERS * TILE_CORNERS),
        cornerAir: new Float32Array(TILE_CORNERS * TILE_CORNERS * 4),
        originX: tx * CLOUD_PATCH,
        originY: ty * CLOUD_PATCH,
      };
      this.tiles.set(key, storage);
    }
    return storage;
  }

  /**
   * The cull, with the **real** camera: tiles within the fade distance, then
   * 16 × 16-cell blocks (distance and view pyramid on the block's four
   * corners, valid because the flat layer plane is convex), then cells. Fills
   * the `vis*` arrays.
   */
  private cull(inputs: CloudInputs, step: number): void {
    const sx = inputs.spacingX || 1;
    const sy = inputs.spacingY || 1;
    const cellX = CLOUD_INDEX_SCALE * sx;
    const cellY = CLOUD_INDEX_SCALE * sy;
    const { frame, camera } = inputs;
    const depthScale = 1 / (inputs.factor > 0 ? inputs.factor : 1);
    const reach = cloudFadeRange(sx, sy)[1] + step * Math.max(cellX, cellY) * Math.SQRT1_2;
    const dz = inputs.altitude - camera[2];
    const blockCells = step * Math.ceil(CULL_BLOCK / step);

    this.visTile.length = 0;
    this.visI.length = 0;
    this.visJ.length = 0;
    this.visDistance.length = 0;

    /** Horizontal distance from the camera to a world rectangle. */
    const rectDistance = (x0: number, y0: number, x1: number, y1: number): number => {
      const ex = Math.max(x0 - camera[0], 0, camera[0] - x1);
      const ey = Math.max(y0 - camera[1], 0, camera[1] - y1);
      return Math.hypot(ex, ey);
    };
    const project = (x: number, y: number, out: Float32Array, at: number): void => {
      const dx = x - camera[0];
      const dy = y - camera[1];
      out[at] = dx * frame.right[0] + dy * frame.right[1] + dz * frame.right[2];
      out[at + 1] = dx * frame.up[0] + dy * frame.up[1] + dz * frame.up[2];
      out[at + 2] =
        (dx * frame.forward[0] + dy * frame.forward[1] + dz * frame.forward[2]) * depthScale;
    };

    const quadA = new Float32Array(6);
    const quadB = new Float32Array(6);
    const side = blockCells / step + 1;
    let rowA = new Float32Array(side * 3);
    let rowB = new Float32Array(side * 3);

    for (const tile of cloudTiles(camera, sx, sy)) {
      const originX = tile.x * CLOUD_PATCH;
      const originY = tile.y * CLOUD_PATCH;
      const worldX0 = (originX - CLOUD_CENTRE) * cellX;
      const worldY0 = (originY - CLOUD_CENTRE) * cellY;
      const span = rectDistance(
        worldX0,
        worldY0,
        worldX0 + CLOUD_PATCH * cellX,
        worldY0 + CLOUD_PATCH * cellY,
      );
      if (span > reach) continue;
      let storage: TileCells | null = null;
      for (let bj = 0; bj + step <= CLOUD_PATCH; bj += blockCells) {
        const bj1 = Math.min(bj + blockCells, CLOUD_PATCH);
        for (let bi = 0; bi + step <= CLOUD_PATCH; bi += blockCells) {
          const bi1 = Math.min(bi + blockCells, CLOUD_PATCH);
          const x0 = (originX + bi - CLOUD_CENTRE) * cellX;
          const x1 = (originX + bi1 - CLOUD_CENTRE) * cellX;
          const y0 = (originY + bj - CLOUD_CENTRE) * cellY;
          const y1 = (originY + bj1 - CLOUD_CENTRE) * cellY;
          if (rectDistance(x0, y0, x1, y1) > reach) continue;
          project(x0, y0, quadA, 0);
          project(x1, y0, quadA, 3);
          project(x0, y1, quadB, 0);
          project(x1, y1, quadB, 3);
          if (culled(quadA, quadB, 0, 1)) continue;

          // The per-cell pass over the surviving block's corner rows.
          for (let col = 0; bi + col <= bi1; col += step) {
            project((originX + bi + col - CLOUD_CENTRE) * cellX, y0, rowA, (col / step) * 3);
          }
          for (let j = bj; j + step <= bj1; j += step) {
            const yNext = (originY + j + step - CLOUD_CENTRE) * cellY;
            for (let col = 0; bi + col <= bi1; col += step) {
              project((originX + bi + col - CLOUD_CENTRE) * cellX, yNext, rowB, (col / step) * 3);
            }
            const cy = (originY + j + step / 2 - CLOUD_CENTRE) * cellY;
            for (let i = bi; i + step <= bi1; i += step) {
              if (culled(rowA, rowB, (i - bi) / step, 1)) continue;
              const cx = (originX + i + step / 2 - CLOUD_CENTRE) * cellX;
              const distance = Math.hypot(cx - camera[0], cy - camera[1]);
              if (distance > reach) continue;
              storage ??= this.storage(tile.x, tile.y);
              this.visTile.push(storage);
              this.visI.push(i);
              this.visJ.push(j);
              this.visDistance.push(distance);
            }
            const swap = rowA;
            rowA = rowB;
            rowB = swap;
          }
        }
      }
    }
  }

  /** Append cell `(i, j)` of a tile's flat leaves to the store. */
  private makeCellBuilder(
    inputs: CloudInputs,
    snapped: Vec3,
    step: number,
  ): (tile: TileCells, i: number, j: number) => void {
    const maxDim = Math.max(inputs.imageSize[0], inputs.imageSize[1]);
    const cellX = CLOUD_INDEX_SCALE * (inputs.spacingX || 1);
    const cellY = CLOUD_INDEX_SCALE * (inputs.spacingY || 1);
    const pattern = inputs.pattern;

    // Record: [0] u, [1] v (position inside the cell), [2] distance to the
    // snapped camera, [3] hash, [4] density.
    const corner = (
      tile: TileCells,
      gi: number,
      gj: number,
      u: number,
      v: number,
    ): Float64Array => {
      const globalX = tile.originX + gi;
      const globalY = tile.originY + gj;
      const x = (globalX - CLOUD_CENTRE) * cellX;
      const y = (globalY - CLOUD_CENTRE) * cellY;
      const patternX = mirrorCloudCell(globalX);
      const patternY = mirrorCloudCell(globalY);
      const dx = x - snapped[0];
      const dy = y - snapped[1];
      const dz = inputs.maxElevation - snapped[2];
      const record = new Float64Array(RECORD);
      record[0] = u;
      record[1] = v;
      record[2] = Math.sqrt(dx * dx + dy * dy + dz * dz);
      record[3] = cloudHash(
        patternX + mirrorHashOffset(globalX, globalY),
        patternY + mirrorHashOffset(globalY, globalX),
      );
      record[4] = pattern[patternX + patternY * CLOUD_PATCH] ?? 0;
      return record;
    };

    const emitLeaf = (a: Float64Array, b: Float64Array, c: Float64Array, d: Float64Array): void => {
      if ((this.leafCount + 1) * LEAF_FLOATS > this.leaves.length) {
        const grown = new Float32Array(this.leaves.length * 2);
        grown.set(this.leaves);
        this.leaves = grown;
      }
      let at = this.leafCount * LEAF_FLOATS;
      for (const record of [a, b, c, d]) {
        this.leaves[at] = record[0]!;
        this.leaves[at + 1] = record[1]!;
        this.leaves[at + 2] = record[4]!;
        at += 3;
      }
      this.leafCount += 1;
    };

    const midpoint = (a: Float64Array, b: Float64Array): Float64Array => {
      const out = new Float64Array(RECORD);
      for (let k = 0; k < 4; k += 1) out[k] = (a[k]! + b[k]!) / 2;
      const seed = Math.trunc((a[3]! + b[3]!) / 2);
      const amplitude = Math.abs(a[4]! - b[4]!) + 0.01;
      out[4] = (a[4]! + b[4]!) / 2 + noise(seed, amplitude);
      return out;
    };

    const centrePoint = (
      a: Float64Array,
      b: Float64Array,
      c: Float64Array,
      d: Float64Array,
    ): Float64Array => {
      const out = new Float64Array(RECORD);
      for (let k = 0; k < 5; k += 1) out[k] = (a[k]! + b[k]! + c[k]! + d[k]!) / 4;
      const seed = Math.trunc((a[3]! + b[3]! + c[3]! + d[3]!) / 4);
      const min = Math.min(a[4]!, b[4]!, c[4]!, d[4]!);
      const max = Math.max(a[4]!, b[4]!, c[4]!, d[4]!);
      out[4] = out[4]! + noise(seed, max - min + 0.01);
      return out;
    };

    const subdivide = (
      a: Float64Array,
      b: Float64Array,
      c: Float64Array,
      d: Float64Array,
      size: number,
      depth: number,
    ): void => {
      const sum = a[2]! + b[2]! + c[2]! + d[2]!;
      const metric = inputs.detail === 0 || sum === 0 ? -1 : (maxDim * size * 2 * 16) / (sum * 8);
      if (inputs.detailScale > metric || depth > inputs.detail) {
        emitLeaf(a, b, c, d);
        return;
      }
      const half = size / 2;
      const ab = midpoint(a, b);
      const ac = midpoint(a, c);
      const bd = midpoint(b, d);
      const cd = midpoint(c, d);
      const centre = centrePoint(a, b, c, d);
      subdivide(a, ab, ac, centre, half, depth + 1);
      subdivide(ab, b, centre, bd, half, depth + 1);
      subdivide(ac, centre, c, cd, half, depth + 1);
      subdivide(centre, bd, cd, d, half, depth + 1);
    };

    return (tile: TileCells, i: number, j: number): void => {
      const size = step * cellX;
      const c0 = corner(tile, i, j, 0, 0);
      const c1 = corner(tile, i + step, j, 1, 0);
      const c2 = corner(tile, i, j + step, 0, 1);
      const c3 = corner(tile, i + step, j + step, 1, 1);
      subdivide(c0, c1, c2, c3, size, 0);
    };
  }

  /**
   * The per-frame pass: for each visible cell (near to far) evaluate the base
   * corners' dome z and haze with the real camera, then place, shade and emit
   * every cached leaf. Returns the vertex count written.
   */
  private emit(inputs: CloudInputs, step: number, order: Float64Array): number {
    const cellX = CLOUD_INDEX_SCALE * (inputs.spacingX || 1);
    const cellY = CLOUD_INDEX_SCALE * (inputs.spacingY || 1);
    const spacingX = inputs.spacingX || 1;
    const { camera, light, table, reference } = inputs;
    const stamp = this.frameStamp;
    const leaves = this.leaves;
    const positions = this.outPositions;
    const colours = this.outColours;
    const alphas = this.outAlphas;

    // The lit material before haze, per table index: `ambient + diffuse`.
    const lit = new Int32Array(256 * 3);
    for (let index = 0; index < 256; index += 1) {
      for (let c = 0; c < 3; c += 1) {
        const m = table[index * 4 + c] ?? 0;
        const ambient = (m * light.ambient[c]!) >> 8;
        const diffuse = Math.trunc((((m * reference) >> 8) * light.sun[c]!) / 256);
        lit[index * 3 + c] = ambient + diffuse;
      }
    }
    const point: [number, number, number] = [0, 0, 0];
    const aerial: AerialInputs | undefined = inputs.aerialPerspective
      ? {
          camera,
          point,
          density: inputs.hazeDensity,
          hazeColour: inputs.hazeColour,
          sunDir: inputs.sunDir,
          sun: light.sun,
          ambient: light.ambient,
          baseAltitude: inputs.minElevation,
        }
      : undefined;
    const gain = light.gain;
    const hazeColour = inputs.hazeColour;
    const density = inputs.hazeDensity;

    // The four leaf corners' shaded vertex data, written then replayed in the
    // `a b d a d c` triangle order.
    const cornerPos = new Float32Array(12);
    const cornerCol = new Float32Array(12);
    const cornerAlpha = new Float32Array(4);
    const replay = [0, 1, 3, 0, 3, 2];
    const hazePoint: [number, number, number] = [0, 0, inputs.maxElevation];

    const cornerValue = (tile: TileCells, gi: number, gj: number): number => {
      const at = gj * TILE_CORNERS + gi;
      if (tile.cornerStamp[at] !== stamp) {
        const x = (tile.originX + gi - CLOUD_CENTRE) * cellX;
        const y = (tile.originY + gj - CLOUD_CENTRE) * cellY;
        tile.cornerZ[at] = cloudDomeZ(x, y, camera, inputs.altitude, inputs.minElevation, spacingX);
        if (aerial === undefined) {
          hazePoint[0] = x;
          hazePoint[1] = y;
          tile.cornerH[at] = hazeH(camera, hazePoint, inputs.minElevation, density);
        } else {
          // The aerial blend at the base corner, with the real camera; the
          // leaves interpolate it across the cell like the GPU's Gouraud
          // (the optical depth is smooth over a cell, and Classic does the
          // same through its haze weight).
          point[0] = x;
          point[1] = y;
          point[2] = tile.cornerZ[at]!;
          const depth = aerialOpticalDepth(camera, point, density, inputs.minElevation);
          const air = tile.cornerAir;
          if (depth > 0) {
            const t = aerialTransmittance(depth);
            const scatter = aerialInscatter(aerial);
            air[at * 4] = t;
            air[at * 4 + 1] = scatter[0] * (1 - t);
            air[at * 4 + 2] = scatter[1] * (1 - t);
            air[at * 4 + 3] = scatter[2] * (1 - t);
          } else {
            air[at * 4] = 1;
            air[at * 4 + 1] = 0;
            air[at * 4 + 2] = 0;
            air[at * 4 + 3] = 0;
          }
        }
        tile.cornerStamp[at] = stamp;
      }
      return at;
    };

    let out = 0;
    for (let k = 0; k < order.length; k += 1) {
      const cell = order[k]! % SORT_INDEX_RANGE;
      const tile = this.visTile[cell]!;
      const i = this.visI[cell]!;
      const j = this.visJ[cell]!;
      const index = j * CLOUD_PATCH + i;
      const first = tile.start[index]!;
      const last = tile.end[index]!;
      if (first === last) continue;

      const a0 = cornerValue(tile, i, j);
      const a1 = cornerValue(tile, i + step, j);
      const a2 = cornerValue(tile, i, j + step);
      const a3 = cornerValue(tile, i + step, j + step);
      const z0 = tile.cornerZ[a0]!;
      const z1 = tile.cornerZ[a1]!;
      const z2 = tile.cornerZ[a2]!;
      const z3 = tile.cornerZ[a3]!;
      // A NaN z means the cell is beyond the dome's radius: skip it.
      if (Number.isNaN(z0 + z1 + z2 + z3)) continue;
      const h0 = tile.cornerH[a0]!;
      const h1 = tile.cornerH[a1]!;
      const h2 = tile.cornerH[a2]!;
      const h3 = tile.cornerH[a3]!;
      const air = tile.cornerAir;
      const x0 = (tile.originX + i - CLOUD_CENTRE) * cellX;
      const y0 = (tile.originY + j - CLOUD_CENTRE) * cellY;
      const width = step * cellX;
      const height = step * cellY;

      for (let leaf = first; leaf < last; leaf += 1) {
        for (let corner = 0; corner < 4; corner += 1) {
          const at = leaf * LEAF_FLOATS + corner * 3;
          const u = leaves[at]!;
          const v = leaves[at + 1]!;
          const dens = leaves[at + 2]!;
          const x = x0 + u * width;
          const y = y0 + v * height;
          const z = (1 - v) * ((1 - u) * z0 + u * z1) + v * ((1 - u) * z2 + u * z3);
          const idx = Math.min(255, Math.max(0, Math.trunc(dens)));
          const a = (1 - u) * (1 - v);
          const b = u * (1 - v);
          const c2 = (1 - u) * v;
          const d = u * v;
          if (aerial !== undefined) {
            const t = a * air[a0 * 4]! + b * air[a1 * 4]! + c2 * air[a2 * 4]! + d * air[a3 * 4]!;
            for (let c = 0; c < 3; c += 1) {
              const scatter =
                a * air[a0 * 4 + 1 + c]! +
                b * air[a1 * 4 + 1 + c]! +
                c2 * air[a2 * 4 + 1 + c]! +
                d * air[a3 * 4 + 1 + c]!;
              const value = lit[idx * 3 + c]! * t + scatter;
              cornerCol[corner * 3 + c] =
                Math.min(255, Math.max(0, Math.trunc((value * gain) / 128))) / 255;
            }
          } else {
            const weight = hazeWeight(density, a * h0 + b * h1 + c2 * h2 + d * h3);
            for (let c = 0; c < 3; c += 1) {
              let value = lit[idx * 3 + c]!;
              if (weight !== 0) {
                value = Math.trunc((value * 256 + hazeColour[c]! * weight) / (weight + 256));
              }
              cornerCol[corner * 3 + c] =
                Math.min(255, Math.max(0, Math.trunc((value * gain) / 128))) / 255;
            }
          }
          cornerPos[corner * 3] = x;
          cornerPos[corner * 3 + 1] = y;
          cornerPos[corner * 3 + 2] = z;
          cornerAlpha[corner] = (table[idx * 4 + 3] ?? 0) / 255;
        }
        for (let n = 0; n < 6; n += 1) {
          const from = replay[n]!;
          positions[out * 3] = cornerPos[from * 3]!;
          positions[out * 3 + 1] = cornerPos[from * 3 + 1]!;
          positions[out * 3 + 2] = cornerPos[from * 3 + 2]!;
          colours[out * 3] = cornerCol[from * 3]!;
          colours[out * 3 + 1] = cornerCol[from * 3 + 1]!;
          colours[out * 3 + 2] = cornerCol[from * 3 + 2]!;
          alphas[out] = cornerAlpha[from]!;
          out += 1;
        }
      }
    }
    return out;
  }
}

/** The view-pyramid reject on integer camera-space z' = vz/F. */
function culled(rowA: Float32Array, rowB: Float32Array, i: number, step: number): boolean {
  const i0 = i * 3;
  const i1 = (i + step) * 3;
  const x0 = rowA[i0]!;
  const x1 = rowA[i1]!;
  const x2 = rowB[i0]!;
  const x3 = rowB[i1]!;
  const y0 = rowA[i0 + 1]!;
  const y1 = rowA[i1 + 1]!;
  const y2 = rowB[i0 + 1]!;
  const y3 = rowB[i1 + 1]!;
  const z0 = Math.trunc(rowA[i0 + 2]!);
  const z1 = Math.trunc(rowA[i1 + 2]!);
  const z2 = Math.trunc(rowB[i0 + 2]!);
  const z3 = Math.trunc(rowB[i1 + 2]!);
  if (z0 <= 0 && z1 <= 0 && z2 <= 0 && z3 <= 0) return true;
  if (x0 <= -z0 && x1 <= -z1 && x2 <= -z2 && x3 <= -z3) return true;
  if (y0 <= -z0 && y1 <= -z1 && y2 <= -z2 && y3 <= -z3) return true;
  if (x0 >= z0 && x1 >= z1 && x2 >= z2 && x3 >= z3) return true;
  if (y0 >= z0 && y1 >= z1 && y2 >= z2 && y3 >= z3) return true;
  return false;
}

/**
 * Build the tiled Enhanced cloud layer for one frame, from scratch. The
 * renderer keeps a `TiledCloudLayerCache` so repeated frames reuse the cells.
 */
export function tiledCloudLayer(inputs: CloudInputs): AlphaMesh {
  return new TiledCloudLayerCache().build(inputs);
}

/**
 * Build the cloud layer mesh for one frame, from scratch.
 *
 * Returns an empty mesh when the layer is entirely outside the view. The
 * caller draws it before the horizon+terrain when the camera is *below* the
 * layer and after the terrain when it is at or above (rule 1). The renderer
 * keeps a `CloudLayerCache` instead, so view changes reuse the built cells.
 */
export function cloudLayer(inputs: CloudInputs): AlphaMesh {
  return new CloudLayerCache().build(inputs);
}
