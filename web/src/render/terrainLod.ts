/**
 * Enhanced continuous terrain LOD.
 *
 * The preview's coarse chunk mesh draws each chunk at exactly one step: step 1
 * in the near field and step 4 beyond a distance radius (`terrainMesh.ts`).
 * Two artefacts follow from that hard switch:
 *
 *  - **Cracks.** A step-1 chunk and a step-4 neighbour only share the samples
 *    on the step-4 lattice. Between them the fine edge can sit above or below
 *    the coarse chord. The existing skirt hides one sign of that gap; the
 *    Enhanced path draws a skirt from *both* sides (see `skirtDepthForEdge`)
 *    so the gap is closed whichever surface is higher.
 *  - **Popping.** The interior detail disappears the instant a chunk crosses
 *    the radius. The Enhanced path keeps the step-1 topology through a short
 *    band inside the radius and geomorphs every vertex from the fine surface
 *    to the step-4 surface. At the band's outer edge the vertices lie exactly
 *    on the step-4 triangles, so switching to the step-4 index buffer there is
 *    invisible.
 *
 * The geomorph factor is a function of **world position**, not of the chunk,
 * so two chunks that meet at a band boundary always agree on the shared edge.
 * The shader (`shaders/terrain.ts`, `#if CONTINUOUS_LOD`) mirrors
 * `coarseHeightAt` below.
 *
 * None of this runs unless the `continuousLod` flag is on; Classic and the
 * flag-off Enhanced path keep the original coarse-only-skirt code.
 */
import type { TerrainGrid } from '@/scene/terrain';

/** The LOD step the preview falls back to outside the fine radius. */
export const LOD_COARSE_STEP = 4;
/** Fraction of the fine radius occupied by the geomorph band (outer 25 %). */
export const LOD_MORPH_BAND = 0.25;

/** A distance interval `[inner, outer]`: fine at/below `inner`, coarse at/above `outer`. */
export interface LodMorphBand {
  inner: number;
  outer: number;
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

/**
 * The geomorph band for a fine radius. A non-positive/non-finite radius has no
 * band (both bounds 0), which the shader treats as "morphing off".
 */
export function lodMorphBand(radius: number, band = LOD_MORPH_BAND): LodMorphBand {
  if (!Number.isFinite(radius) || radius <= 0) return { inner: 0, outer: 0 };
  const width = clamp(band, 0, 1);
  return { inner: radius * (1 - width), outer: radius };
}

/**
 * The per-vertex geomorph factor in `[0, 1]` for a camera distance: 0 on the
 * fine side, 1 on the coarse side, a smoothstep in between. A degenerate band
 * (inner ≥ outer) returns 0, matching the shader's guard.
 */
export function lodMorphFactor(distance: number, band: LodMorphBand): number {
  if (Number.isNaN(distance) || !(band.outer > band.inner)) return 0;
  if (distance <= band.inner) return 0;
  if (distance >= band.outer) return 1;
  const t = (distance - band.inner) / (band.outer - band.inner);
  return t * t * (3 - 2 * t);
}

// ---------------------------------------------------------------------------
// Grid sampling (the CPU mirror of the shader's height helpers)
// ---------------------------------------------------------------------------

function gridValue(grid: Pick<TerrainGrid, 'width' | 'height' | 'data'>, col: number, row: number) {
  const c = clamp(Math.trunc(col), 0, Math.max(0, grid.width));
  const r = clamp(Math.trunc(row), 0, Math.max(0, grid.height));
  return grid.data[r * (grid.width + 2) + c] ?? 0;
}

/** A sample's unscaled height. */
function sampleHeight(
  grid: Pick<TerrainGrid, 'width' | 'height' | 'data'>,
  col: number,
  row: number,
  verticalScale: number,
): number {
  return gridValue(grid, col, row) * verticalScale;
}

/**
 * The coarse (step-`step`) surface's land height at a fractional grid point.
 *
 * This reproduces the coarse index buffer's **two-triangle** surface, not a
 * bilinear patch: quads split on the c0–c3 diagonal (`(c0,c1,c3)` where
 * `fx ≥ fy`, `(c3,c2,c0)` otherwise), exactly as `buildChunkIndices` does. At
 * `morph = 1` every fine vertex therefore lies on the same plane as the
 * step-4 mesh, so the topology swap has no geometric pop. The shader adds the
 * water wave at each corner; this reference uses land heights only.
 */
export function coarseHeightAt(
  grid: Pick<TerrainGrid, 'width' | 'height' | 'data'>,
  x: number,
  y: number,
  verticalScale = 1,
  step = LOD_COARSE_STEP,
): number {
  const width = Math.max(0, grid.width);
  const height = Math.max(0, grid.height);
  const gx = clamp(Number.isFinite(x) ? x : 0, 0, width);
  const gy = clamp(Number.isFinite(y) ? y : 0, 0, height);
  const s = Math.max(1, Math.trunc(step));
  const bx = Math.floor(gx / s) * s;
  const by = Math.floor(gy / s) * s;
  // The mesh clamps its vertices to the grid edge, so a last cell that is
  // narrower than `s` ends at the clamped corner and the fraction spans it.
  const ex = Math.min(bx + s, width);
  const ey = Math.min(by + s, height);
  const fx = ex > bx ? (gx - bx) / (ex - bx) : 0;
  const fy = ey > by ? (gy - by) / (ey - by) : 0;
  const h00 = sampleHeight(grid, bx, by, verticalScale);
  const h10 = sampleHeight(grid, ex, by, verticalScale);
  const h01 = sampleHeight(grid, bx, ey, verticalScale);
  const h11 = sampleHeight(grid, ex, ey, verticalScale);
  if (fx >= fy) return h00 + fx * (h10 - h00) + fy * (h11 - h10);
  return h00 + fy * (h01 - h00) + fx * (h11 - h01);
}

// ---------------------------------------------------------------------------
// LOD boundary skirts
// ---------------------------------------------------------------------------

/** The column of sample `k` along a chunk edge (`CHUNK_EDGES` order). */
function edgeCol(edge: number, k: number, col0: number, col1: number): number {
  if (edge === 0) return col0;
  if (edge === 1) return col1;
  return col0 + k;
}

/** The row of sample `k` along a chunk edge (`CHUNK_EDGES` order). */
function edgeRow(edge: number, k: number, row0: number, row1: number): number {
  if (edge === 2) return row0;
  if (edge === 3) return row1;
  return row0 + k;
}

/** The number of samples along a chunk edge. */
export function edgeLength(
  edge: number,
  col0: number,
  row0: number,
  col1: number,
  row1: number,
): number {
  return Math.max(0, edge < 2 ? row1 - row0 : col1 - col0);
}

/**
 * The largest vertical distance between an edge's fine samples and the coarse
 * chord that replaces them at `step`. This is the amount a skirt must hang
 * below its top to close a crack whichever surface is higher. The result is in
 * world units (already multiplied by `verticalScale`).
 *
 * Degenerate or one-sample edges return 0.
 */
export function edgeHeightDeviation(
  grid: Pick<TerrainGrid, 'width' | 'height' | 'data'>,
  col0: number,
  row0: number,
  col1: number,
  row1: number,
  edge: number,
  step = LOD_COARSE_STEP,
  verticalScale = 1,
): number {
  const length = edgeLength(edge, col0, row0, col1, row1);
  if (length <= 0) return 0;
  const s = Math.max(1, Math.trunc(step));
  let deviation = 0;
  for (let k = 0; k <= length; k += 1) {
    const here = sampleHeight(
      grid,
      edgeCol(edge, k, col0, col1),
      edgeRow(edge, k, row0, row1),
      verticalScale,
    );
    const k0 = Math.floor(k / s) * s;
    const k1 = Math.min(k0 + s, length);
    const h0 = sampleHeight(
      grid,
      edgeCol(edge, k0, col0, col1),
      edgeRow(edge, k0, row0, row1),
      verticalScale,
    );
    const h1 = sampleHeight(
      grid,
      edgeCol(edge, k1, col0, col1),
      edgeRow(edge, k1, row0, row1),
      verticalScale,
    );
    const t = k1 === k0 ? 0 : (k - k0) / (k1 - k0);
    const chord = h0 + (h1 - h0) * t;
    deviation = Math.max(deviation, Math.abs(here - chord));
  }
  return deviation;
}

/**
 * The skirt drop for one LOD boundary edge: the coarse chord's maximum
 * deviation plus twice the water-wave amplitude (the fine and coarse samples
 * both carry the wave displacement) plus a 1 m safety margin.
 */
export function skirtDepthForEdge(deviation: number, waveMargin = 0): number {
  const d = Number.isFinite(deviation) ? Math.abs(deviation) : 0;
  const w = Number.isFinite(waveMargin) ? Math.abs(waveMargin) : 0;
  return d + 2 * w + 1;
}
