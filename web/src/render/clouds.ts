/**
 * The cloud layer (docs/architecture.md rule 7).
 *
 * The renderer draws a **single 256 × 256 patch** of 480-unit cells (at the
 * sample scene's 30 m spacing) spanning world `[-57600, +65280)` in x and y —
 * not tiled — whose height sags like a 600 km sphere. Each cell is two
 * triangles with a per-corner colour (the density → colour table through the
 * evaluator) and a per-corner alpha, Gouraud-interpolated.
 *
 * Cells are culled against the view pyramid on the *flat* layer plane (depth
 * pre-scaled by 1/F like the renderer's projector, so the pyramid is the real
 * frustum), then
 * optionally subdivided by the screen-size metric (`cloud_detail`), with the
 * midpoint noise the renderer uses. Everything here is deterministic.
 */
import type { AerialInputs } from './aerial';
import type { CameraFrame, Vec3 } from './camera';
import { evaluate, hazeH, hazeWeight, type AtmosphereInputs } from './atmosphere';
import type { AlphaMesh } from './atmosphereMesh';
import type { Rgb } from './lighting';

/** The patch's cell count per side and the index of the camera's cell. */
export const CLOUD_PATCH = 256;
const CLOUD_CENTRE = 120;
/** : 16 · spacing per index step. */
const CLOUD_INDEX_SCALE = 16;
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
