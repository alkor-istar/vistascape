/**
 * The viewport preview's adaptive detail mesh: the renderer's terrain
 * quadtree at a bounded cost, built **incrementally**.
 *
 * `detailMesh.ts` builds the final render's quadtree in one synchronous call.
 * That mesh is not usable for a live preview: `3d_trees.v4s` at
 * 800×600 builds 4.87 M triangles (642 MB) in about a second, so rebuilding it
 * per camera move would freeze the frame loop. This module walks the *same*
 * `DetailQuadtree` but pauses between units of work, so the preview loop can
 * spend a few milliseconds a frame while it is idle and keep drawing the
 * coarse mesh in the meantime. Drained in one go with the same inputs it
 * produces a **byte-identical** mesh (`tests/unit/preview-detail.test.ts`).
 *
 * Two knobs make the preview cheap even before the triangle cap bites:
 *
 *  - `PREVIEW_DETAIL_SIZE_SCALE` raises the projected-area floor
 *    (FrTextureSize), which coarsens the whole frame *uniformly* — a coarser
 *    leaf everywhere rather than the budget's "detailed here, single leaves
 *    there" tearing;
 *  - `PREVIEW_DETAIL_DEPTH_CAP` clips the recursion depth
 *    (min of the scene's FrTextureDepth and the cap), which bounds the near
 *    field, where the floor alone would still ask for thousands of leaves per
 *    cell.
 *
 * Measured on `3d_trees.v4s` (camera z = 19 m, 800×600, Node on the
 * reference machine, one full build):
 *
 * | configuration | triangles | build |
 * | --- | --- | --- |
 * | final knobs, 5 M budget | 4,773,640 | 1119 ms |
 * | preview: size ×4, depth cap 5 | 178,588 | 58 ms |
 * | preview: size ×4, depth cap 4 | 116,872 | 38 ms |
 * | preview: size ×8, depth cap 5 | 78,352 | 29 ms |
 *
 * The triangle budget stays as the hard fail-safe on top (`advance` never emits
 * more than it, except for a cell's unavoidable two leaf triangles), so a
 * pathological camera degrades to coarse leaves instead of an unbounded
 * allocation — the same guarantee the final path gives.
 */
import {
  CellList,
  DETAIL_VERTEX_BYTES,
  DetailQuadtree,
  smoothVertexNormals,
  type DetailChunkRect,
  type DetailMesh,
  type DetailMeshInputs,
} from './detailMesh';

/**
 * The preview's hard triangle cap. The final render's budget is 5 M per tile;
 * the preview only has to *look* like the final from a normal viewing distance,
 * so a tenth of that is plenty (the size scale below keeps the usual build well
 * under it — 178 k on the reference close-camera scene).
 */
export const DEFAULT_PREVIEW_DETAIL_TRIANGLE_BUDGET = 400_000;

/**
 * The deepest split the preview allows (`depthCap` is inclusive: leaves reach
 * `cap + 1`), i.e. at most 32 sub-quads — 0.94 m facets on a 30 m grid — in
 * front of the camera. The final path uses the scene's own FrTextureDepth (up
 * to 8); the preview stops earlier because the deepest two levels cost three
 * quarters of a close camera's leaves and are invisible at preview size.
 */
export const PREVIEW_DETAIL_DEPTH_CAP = 5;

/**
 * The preview's multiplier on FrTextureSize. 4 is two levels coarser than the
 * final mesh's floor, which is the same 4× the preview's lack of AA costs the
 * final's 2×2 supersample — and it lands the reference scene's build at 178 k
 * triangles instead of 4.8 M, uniformly.
 */
export const PREVIEW_DETAIL_SIZE_SCALE = 4;

/** Work one `advance` call should do before yielding (~1 ms on the reference box). */
export const PREVIEW_DETAIL_BATCH_TRIANGLES = 4_000;
export const PREVIEW_DETAIL_BATCH_CELLS = 1_024;

/** The preview's FrTextureSize / FrTextureDepth for a scene's detail settings. */
export function previewDetailKnobs(settings: {
  fractal_texture_size: number;
  fractal_texture_depth: number;
}): { size: number; depthCap: number } {
  return {
    size: Math.max(1, settings.fractal_texture_size) * PREVIEW_DETAIL_SIZE_SCALE,
    depthCap: Math.min(
      Math.max(0, Math.trunc(settings.fractal_texture_depth)),
      PREVIEW_DETAIL_DEPTH_CAP,
    ),
  };
}

/** How far `advance` got. */
export interface PreviewDetailProgress {
  done: boolean;
  /** Vertices written so far (`triangles` is a third of it). */
  count: number;
  triangles: number;
  /** Candidate cells found in the collect phase (0 until it finishes). */
  cells: number;
  /** True while the build is still counting cells. */
  collecting: boolean;
}

/** One pending quad of the depth-first walk (corner handles, not objects). */
interface QuadFrame {
  kind: 'quad';
  tl: number;
  tr: number;
  bl: number;
  br: number;
  depth: number;
  cellFacingSize: number;
  limit: number;
}

/**
 * A marker pushed under a split's four child quads: when it is popped, every
 * corner the split allocated is dead, so the arena can rewind to `mark`. This
 * is the explicit-stack form of `buildDetailMesh`'s `releaseCorners(mark)`
 * after the last child returns, and it keeps the live set O(depth · 5).
 */
interface ReleaseFrame {
  kind: 'release';
  mark: number;
}

type Frame = QuadFrame | ReleaseFrame;

/**
 * Pre-size the vertex sink to the budget, capped: a growth copy of a 400 k
 * triangle mesh is a 90 MB transient spike for nothing.
 */
const PRESIZE_TRIANGLES = 200_000;

/**
 * The incremental quadtree. `advance` does a bounded amount of work and
 * returns; `mesh` is set once the walk is complete. The build is throwaway —
 * a camera move starts a new one.
 */
export class PreviewDetailBuilder {
  private readonly tree: DetailQuadtree;
  private readonly chunks: readonly DetailChunkRect[];
  private readonly maxTriangles: number;

  /** Candidate cells (time-sliced collect). */
  private readonly cellList = new CellList();
  /** Collect cursors: the chunk being scanned and the next cell in it. */
  private collectChunk = 0;
  private collectRow = -1;
  private collectCol = -1;
  private collecting = true;

  /** Build state: the next cell to set up and the pending frames. */
  private cellIndex = 0;
  private stack: Frame[] = [];
  private budget = 0;
  private finished = false;
  private result: DetailMesh | null = null;
  /** The scene's smooth-shading flag: emit displaced vertex normals or not. */
  private readonly smoothShading: boolean;

  constructor(inputs: DetailMeshInputs) {
    this.chunks = inputs.chunks;
    this.maxTriangles = inputs.maxTriangles ?? DEFAULT_PREVIEW_DETAIL_TRIANGLE_BUDGET;
    this.smoothShading = inputs.smoothShading === true;
    this.tree = new DetailQuadtree(inputs, Math.min(this.maxTriangles, PRESIZE_TRIANGLES) * 3);
  }

  /** Vertices emitted so far. */
  get count(): number {
    return this.tree.sink.length;
  }

  /** Triangles emitted so far. */
  get emitted(): number {
    return this.tree.triangles;
  }

  /** Candidate cells found (meaningful once `collecting` is false). */
  get cells(): number {
    return this.cellList.count;
  }

  get done(): boolean {
    return this.finished;
  }

  /** The finished mesh, or null while the build is running. */
  get mesh(): DetailMesh | null {
    return this.result;
  }

  /**
   * Do at most `maxTriangles` emitted triangles (or, while counting cells,
   * `maxCells` tested cells) and return. A leaf emits two triangles, so a call
   * may overshoot the triangle quota by at most one leaf.
   */
  advance(
    maxTriangles = PREVIEW_DETAIL_BATCH_TRIANGLES,
    maxCells = PREVIEW_DETAIL_BATCH_CELLS,
  ): PreviewDetailProgress {
    if (this.collecting) {
      this.collect(maxCells);
      if (this.collecting) return this.progress();
      // The cell set is known: the budget (and each cell's share of it) can be
      // pinned down exactly as `buildDetailMesh` does.
      this.budget = Math.max(this.maxTriangles, 2 * this.cellList.count);
    }
    const tree = this.tree;
    const start = tree.triangles;
    while (!this.finished) {
      const frame = this.stack.pop();
      if (!frame) {
        if (this.cellIndex >= this.cellList.count) {
          this.complete();
          break;
        }
        this.beginCell();
        continue;
      }
      if (frame.kind === 'release') {
        tree.releaseCorners(frame.mark);
        continue;
      }
      this.expand(frame);
      if (tree.triangles - start >= maxTriangles) break;
    }
    return this.progress();
  }

  /** Run to completion (the test/`buildPreviewDetailMesh` path). */
  finish(): DetailMesh {
    while (!this.finished) this.advance(Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY);
    return this.result!;
  }

  /** Scan candidate cells from the cursors. */
  private collect(maxCells: number): void {
    const tree = this.tree;
    let worked = 0;
    while (this.collectChunk < this.chunks.length) {
      const chunk = this.chunks[this.collectChunk]!;
      const colStart = Math.max(chunk.col0, tree.minCol);
      const colEnd = Math.min(chunk.col1, tree.maxCol);
      const rowEnd = Math.min(chunk.row1, tree.maxRow);
      if (this.collectRow < 0) {
        this.collectRow = Math.max(chunk.row0, tree.minRow);
        this.collectCol = colStart;
      }
      while (this.collectRow < rowEnd) {
        if (this.collectCol >= colEnd) {
          this.collectRow += 1;
          this.collectCol = colStart;
          continue;
        }
        if (tree.candidateCell(this.collectCol, this.collectRow)) {
          this.cellList.push(this.collectCol, this.collectRow);
        }
        this.collectCol += 1;
        worked += 1;
        if (worked >= maxCells) return;
      }
      this.collectChunk += 1;
      this.collectRow = -1;
      this.collectCol = -1;
    }
    this.collecting = false;
  }

  /** The exact cull for cell `cellIndex`, then push its root quad. */
  private beginCell(): void {
    const index = this.cellIndex;
    this.cellIndex += 1;
    const cells = this.cellList;
    const tree = this.tree;
    // The cell's four grid corners live across its whole subtree: take the
    // mark and push a release frame *under* the root quad, so it fires after
    // the subtree is done (a rejected cell releases at once).
    const mark = tree.markCorners();
    const root = tree.rootQuad(cells.col(index), cells.row(index));
    if (!root) {
      tree.releaseCorners(mark);
      return;
    }
    const tl = root[0]!;
    const tr = root[1]!;
    const bl = root[2]!;
    const br = root[3]!;
    this.stack.push({ kind: 'release', mark });
    this.stack.push({
      kind: 'quad',
      tl,
      tr,
      bl,
      br,
      depth: 0,
      cellFacingSize: tree.facingSize(tl, tr, bl, br),
      limit: this.budget - 2 * (cells.count - 1 - index) - tree.stopSlack,
    });
  }

  /**
   * One step of the recursion: cull the quad against the clip planes, emit a
   * leaf, or push its four children (in reverse, so the stack pops them in the
   * recursive order and the vertex stream matches `buildDetailMesh`) with a
   * release frame under them for the corners the split allocated.
   */
  private expand(frame: QuadFrame): void {
    const tree = this.tree;
    const { tl, tr, bl, br, depth, cellFacingSize, limit } = frame;
    if (tree.clipped(tl, tr, bl, br, depth)) return;
    if (tree.isLeaf(tl, tr, bl, br, depth, cellFacingSize, limit)) {
      tree.emit(tl, tr, bl, br, depth);
      return;
    }
    const mark = tree.markCorners();
    const edge = tree.cellEdgeAt(depth);
    const mt = tree.midpoint(tl, tr, depth, edge);
    const mr = tree.midpoint(tr, br, depth, edge);
    const mb = tree.midpoint(bl, br, depth, edge);
    const ml = tree.midpoint(tl, bl, depth, edge);
    const c = tree.centre(tl, tr, bl, br, depth, edge);
    const next = depth + 1;
    // Halving the projected facing size per level is exact (see buildDetailMesh).
    const leafSize = cellFacingSize / 2;
    this.stack.push({ kind: 'release', mark });
    this.stack.push({
      kind: 'quad',
      tl: c,
      tr: mr,
      bl: mb,
      br,
      depth: next,
      cellFacingSize: leafSize,
      limit,
    });
    this.stack.push({
      kind: 'quad',
      tl: ml,
      tr: c,
      bl,
      br: mb,
      depth: next,
      cellFacingSize: leafSize,
      limit,
    });
    this.stack.push({
      kind: 'quad',
      tl: mt,
      tr,
      bl: c,
      br: mr,
      depth: next,
      cellFacingSize: leafSize,
      limit,
    });
    this.stack.push({
      kind: 'quad',
      tl,
      tr: mt,
      bl: ml,
      br: c,
      depth: next,
      cellFacingSize: leafSize,
      limit,
    });
  }

  private complete(): void {
    this.finished = true;
    const vertices = this.tree.sink.finish();
    this.result = {
      vertices,
      count: this.tree.sink.length,
      maxBytes: this.budget * 3 * DETAIL_VERTEX_BYTES,
      ...(this.smoothShading
        ? { smoothNormals: smoothVertexNormals(vertices, this.tree.sink.length) }
        : {}),
    };
  }

  private progress(): PreviewDetailProgress {
    return {
      done: this.finished,
      count: this.tree.sink.length,
      triangles: this.tree.triangles,
      cells: this.cellList.count,
      collecting: this.collecting,
    };
  }
}

/** Build the preview's mesh in one go (tests, and any non-incremental caller). */
export function buildPreviewDetailMesh(inputs: DetailMeshInputs): DetailMesh {
  return new PreviewDetailBuilder(inputs).finish();
}
