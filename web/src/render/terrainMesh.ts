/**
 * The terrain mesh: chunked grid geometry with a shared index buffer per LOD
 * step.
 *
 * The renderer sweeps cells far→near and subdivides them adaptively
 * (terrain.md rules 4–6). The GPU version keeps only the *geometry* rules that
 * affect the picture:
 *
 *  - a leaf quad is two triangles on the **c0–c3 diagonal**
 *    (`(c0,c1,c3)` and `(c3,c2,c0)`, terrain.md rule 6), so the silhouette and
 *    the shading of a ridge match the renderer;
 *  - the grid is chunked (64 quads per side) so chunks can be frustum-,
 *    RenderRange- and bounding-box-culled individually;
 *  - every chunk shares one 65×65 vertex buffer of *local* grid coordinates —
 *    the chunk origin is a uniform — so the mesh costs one small buffer no
 *    matter how large the landscape is.
 *
 * LOD (preview only): every chunk is drawn at exactly one step — fine near the
 * camera, coarse beyond. Overlapping the two (a coarse pass over everything
 * plus a fine pass on top) does not work: in concave terrain the coarse chord
 * lies *above* the true surface and wins the depth test. Where a coarse chunk
 * borders a fine one the shared edge has T-junction cracks, so the coarse
 * chunk drops a vertical **skirt** along that edge (`drawSkirt`): a strip from
 * the edge vertices down by the chunk's height range, which bounds how far the
 * fine edge can deviate from the coarse chord. Skirts are drawn only on
 * coarse→fine edges, never on the landscape border. Final renders never use
 * LOD: the renderer sweeps at polygon size 1 (terrain.md rule 3), so the
 * parity renders must draw every sample.
 *
 * The **fine mesh** is a second shared 257×257 vertex buffer (four
 * samples per grid cell) whose index buffers connect every 4/S-th sample, so
 * one buffer serves the detail levels `S = 1, 2, 4` sub-quads per grid cell
 * (docs/architecture.md rule 7 — FrTextureSize/FrTextureDepth are the renderer's
 * subdivision area floor and depth cap, not texture settings). A final render
 * picks S per chunk (`detailSubdivision`) and draws the fine mesh; the preview
 * keeps the 65×65 mesh and its distance LOD. The fine buffer's local
 * coordinates are in **grid units** (`index / 4`), so the shader's
 * `uChunkOrigin + aGrid.xy` mapping is the same for both meshes and the coarse
 * path is bit-identical.
 */
import { IndexBuffer, VertexArray, VertexBuffer } from './gpu/resources';
import type { Program } from './gpu/program';
import type { Vec3 } from './camera';
import {
  DETAIL_BUFFER_LIMIT_BYTES,
  DETAIL_VERTEX_BYTES,
  DETAIL_VERTEX_FLOATS,
  fitsDetailBuffer,
} from './detailMesh';
import type { TerrainGrid } from '@/scene/terrain';

/** Quads per chunk side. */
export const CHUNK_QUADS = 64;
/** Vertices per chunk side (`CHUNK_QUADS + 1`). */
export const CHUNK_SAMPLES = CHUNK_QUADS + 1;
/** The LOD steps the index buffers cover (samples skipped per quad edge). */
export const LOD_STEPS = [1, 2, 4, 8] as const;
export type LodStep = (typeof LOD_STEPS)[number];

/** Fine samples per grid cell edge (the final render's detail mesh). */
export const FINE_PER_CELL = 4;
/** Fine samples per chunk side (`CHUNK_QUADS·4 + 1` = 257). */
export const FINE_SAMPLES = CHUNK_QUADS * FINE_PER_CELL + 1;
/** The subdivision factors the fine index buffers cover (sub-quads per cell). */
export const FINE_STEPS = [1, 2, 4] as const;
export type FineStep = (typeof FINE_STEPS)[number];

/** Chunk edges, in skirt order: west (col 0), east, south (row 0), north. */
export const CHUNK_EDGES = ['west', 'east', 'south', 'north'] as const;

/** Floats per vertex: local `(col, row)` plus the skirt flag (0 top, 1 skirt). */
const VERTEX_FLOATS = 3;
/** First skirt vertex: `CHUNK_SAMPLES` per edge after the 65×65 grid. */
const SKIRT_BASE = CHUNK_SAMPLES * CHUNK_SAMPLES;
/** First fine skirt vertex: `FINE_SAMPLES` per edge after the 257×257 grid. */
const FINE_SKIRT_BASE = FINE_SAMPLES * FINE_SAMPLES;

/** The local `(col, row)` of sample `k` along an edge. */
function edgeSample(edge: number, k: number, quads = CHUNK_QUADS): [number, number] {
  switch (edge) {
    case 0:
      return [0, k];
    case 1:
      return [quads, k];
    case 2:
      return [k, 0];
    default:
      return [k, quads];
  }
}

/** The shared vertex data: the 65×65 grid, then one skirt strip per edge. */
export function buildChunkVertices(): Float32Array {
  const out = new Float32Array((SKIRT_BASE + CHUNK_EDGES.length * CHUNK_SAMPLES) * VERTEX_FLOATS);
  let offset = 0;
  for (let row = 0; row < CHUNK_SAMPLES; row += 1) {
    for (let col = 0; col < CHUNK_SAMPLES; col += 1) {
      out[offset] = col;
      out[offset + 1] = row;
      out[offset + 2] = 0;
      offset += VERTEX_FLOATS;
    }
  }
  for (let edge = 0; edge < CHUNK_EDGES.length; edge += 1) {
    for (let k = 0; k < CHUNK_SAMPLES; k += 1) {
      const [col, row] = edgeSample(edge, k);
      out[offset] = col;
      out[offset + 1] = row;
      out[offset + 2] = 1;
      offset += VERTEX_FLOATS;
    }
  }
  return out;
}

/**
 * The fine mesh's shared vertex data: the 257×257 grid in **grid units**
 * (`index / 4`), then one skirt strip per edge. The skirts are unused today —
 * the final render draws no LOD — but they cost 1 % of the buffer and keep the
 * fine mesh able to carry the coarse mesh's crack-hiding strips.
 */
export function buildFineVertices(): Float32Array {
  const out = new Float32Array(
    (FINE_SKIRT_BASE + CHUNK_EDGES.length * FINE_SAMPLES) * VERTEX_FLOATS,
  );
  let offset = 0;
  for (let row = 0; row < FINE_SAMPLES; row += 1) {
    for (let col = 0; col < FINE_SAMPLES; col += 1) {
      out[offset] = col / FINE_PER_CELL;
      out[offset + 1] = row / FINE_PER_CELL;
      out[offset + 2] = 0;
      offset += VERTEX_FLOATS;
    }
  }
  for (let edge = 0; edge < CHUNK_EDGES.length; edge += 1) {
    for (let k = 0; k < FINE_SAMPLES; k += 1) {
      const [col, row] = edgeSample(edge, k, FINE_SAMPLES - 1);
      out[offset] = col / FINE_PER_CELL;
      out[offset + 1] = row / FINE_PER_CELL;
      out[offset + 2] = 1;
      offset += VERTEX_FLOATS;
    }
  }
  return out;
}

/**
 * Skirt indices for one edge at a LOD step: a strip between the edge's top
 * vertices (every `step`-th sample, as the chunk's own triangles use them) and
 * the dropped copies. Both windings are emitted — a crack can be looked
 * through from either side, and back-face culling stays on for the terrain.
 */
export function buildSkirtIndices(step: LodStep, edge: number): Uint16Array {
  const quads = CHUNK_QUADS / step;
  const out = new Uint16Array(quads * 12);
  let offset = 0;
  const top = (k: number) => {
    const [col, row] = edgeSample(edge, k);
    return row * CHUNK_SAMPLES + col;
  };
  const bottom = (k: number) => SKIRT_BASE + edge * CHUNK_SAMPLES + k;
  for (let i = 0; i < quads; i += 1) {
    const a = top(i * step);
    const b = top((i + 1) * step);
    const a2 = bottom(i * step);
    const b2 = bottom((i + 1) * step);
    out.set([a, b, b2, b2, a2, a, a, a2, b2, b2, b, a], offset);
    offset += 12;
  }
  return out;
}

/** One chunk: where it starts in the grid and its world-space bounds. */
export interface TerrainChunk {
  col0: number;
  row0: number;
  /** World AABB (metres), used for frustum/range culling. */
  min: [number, number, number];
  max: [number, number, number];
}

/** Chunk grid dimensions for a grid. */
export function chunkCounts(grid: Pick<TerrainGrid, 'width' | 'height'>): { x: number; y: number } {
  return {
    x: Math.max(1, Math.ceil(grid.width / CHUNK_QUADS)),
    y: Math.max(1, Math.ceil(grid.height / CHUNK_QUADS)),
  };
}

/**
 * Fill `out` with `quads²` quads over a `samples`-wide vertex grid, every
 * `stride`-th sample: (c0,c1,c3) and (c3,c2,c0), counter-clockwise seen from
 * above, on the shared diagonal c0–c3 = (col,row)–(col+1,row+1).
 */
function fillQuadIndices<T extends Uint16Array | Uint32Array>(
  out: T,
  quads: number,
  stride: number,
  samples: number,
): T {
  let offset = 0;
  for (let j = 0; j < quads; j += 1) {
    for (let i = 0; i < quads; i += 1) {
      const c0 = j * stride * samples + i * stride;
      const c1 = c0 + stride;
      const c2 = c0 + stride * samples;
      const c3 = c2 + stride;
      out[offset] = c0;
      out[offset + 1] = c1;
      out[offset + 2] = c3;
      out[offset + 3] = c3;
      out[offset + 4] = c2;
      out[offset + 5] = c0;
      offset += 6;
    }
  }
  return out;
}

/** Index data for one chunk at a LOD step, on the c0–c3 diagonal. */
export function buildChunkIndices(step: LodStep): Uint16Array {
  const quads = CHUNK_QUADS / step;
  return fillQuadIndices(new Uint16Array(quads * quads * 6), quads, step, CHUNK_SAMPLES);
}

/**
 * Index data for one chunk at a subdivision factor `step` on the fine mesh:
 * `CHUNK_QUADS·step` quads per side, every `4/step`-th fine sample, on the same
 * c0–c3 diagonal as the coarse mesh. 257² vertices overflow a Uint16 index, so
 * these are Uint32 (WebGL2 supports `UNSIGNED_INT`).
 */
export function buildFineIndices(step: FineStep): Uint32Array {
  const quads = CHUNK_QUADS * step;
  return fillQuadIndices(
    new Uint32Array(quads * quads * 6),
    quads,
    FINE_PER_CELL / step,
    FINE_SAMPLES,
  );
}

/** Distance from `camera` to the nearest point of a chunk's AABB. */
export function chunkDistance(camera: Vec3, min: Vec3, max: Vec3): number {
  const dx = Math.max(min[0] - camera[0], 0, camera[0] - max[0]);
  const dy = Math.max(min[1] - camera[1], 0, camera[1] - max[1]);
  const dz = Math.max(min[2] - camera[2], 0, camera[2] - max[2]);
  return Math.hypot(dx, dy, dz);
}

/**
 * The shared chunk geometry plus the per-chunk bounds. The renderer calls
 * `setGrid` whenever the heights change and then draws chunk by chunk.
 */
export class TerrainMesh {
  /** Row-major (`cy·countX + cx`), so a chunk's neighbours are index ± 1 / ± countX. */
  readonly chunks: TerrainChunk[] = [];
  countX = 0;
  countY = 0;
  /** Grid working dimensions the bounds were computed for. */
  gridWidth = 0;
  gridHeight = 0;

  private readonly gl: WebGL2RenderingContext;
  private readonly vertexArray: VertexArray;
  private readonly vertices: VertexBuffer;
  private readonly indices = new Map<number, IndexBuffer>();
  private readonly skirts = new Map<number, IndexBuffer[]>();
  /** The 257×257 fine mesh and its per-factor index buffers. */
  private readonly fineVertexArray: VertexArray;
  private readonly fineVertices: VertexBuffer;
  private readonly fineIndices = new Map<FineStep, IndexBuffer>();

  constructor(gl: WebGL2RenderingContext) {
    this.gl = gl;
    // One shared vertex buffer: local (col,row) offsets 0..64 plus the skirts.
    this.vertices = new VertexBuffer(gl, buildChunkVertices());
    this.vertexArray = new VertexArray(gl);
    for (const step of LOD_STEPS) {
      this.indices.set(step, new IndexBuffer(gl, buildChunkIndices(step)));
      this.skirts.set(
        step,
        CHUNK_EDGES.map((_, edge) => new IndexBuffer(gl, buildSkirtIndices(step, edge))),
      );
    }
    this.fineVertices = new VertexBuffer(gl, buildFineVertices());
    this.fineVertexArray = new VertexArray(gl);
    for (const step of FINE_STEPS) {
      this.fineIndices.set(step, new IndexBuffer(gl, buildFineIndices(step)));
    }
  }

  /**
   * Recompute the chunk list and bounds. `verticalScale`/`seaLevel` are the
   * non-destructive scene parameters (terrain.md rule 2, port improvement):
   * the shader applies them, so the bounds must too.
   */
  setGrid(
    grid: TerrainGrid,
    dx: number,
    dy: number,
    verticalScale: number,
    seaLevel: number,
  ): void {
    this.chunks.length = 0;
    this.gridWidth = grid.width;
    this.gridHeight = grid.height;
    const counts = chunkCounts(grid);
    this.countX = counts.x;
    this.countY = counts.y;
    const stride = grid.width + 2;
    for (let cy = 0; cy < counts.y; cy += 1) {
      for (let cx = 0; cx < counts.x; cx += 1) {
        const col0 = cx * CHUNK_QUADS;
        const row0 = cy * CHUNK_QUADS;
        const col1 = Math.min(grid.width, col0 + CHUNK_QUADS);
        const row1 = Math.min(grid.height, row0 + CHUNK_QUADS);
        let low = Number.POSITIVE_INFINITY;
        let high = Number.NEGATIVE_INFINITY;
        for (let row = row0; row <= row1; row += 1) {
          const base = row * stride;
          for (let col = col0; col <= col1; col += 1) {
            const value = grid.data[base + col] ?? 0;
            if (value < low) low = value;
            if (value > high) high = value;
          }
        }
        if (!Number.isFinite(low)) {
          low = 0;
          high = 0;
        }
        this.chunks.push({
          col0,
          row0,
          min: [col0 * dx, row0 * dy, low * verticalScale - seaLevel],
          max: [col1 * dx, row1 * dy, high * verticalScale - seaLevel],
        });
      }
    }
  }

  /** Bind the shared vertex buffer to the program's `aGrid` attribute. */
  bind(program: Program): void {
    const location = program.attribute('aGrid');
    if (location < 0) return;
    this.vertexArray.attribute(location, this.vertices, VERTEX_FLOATS);
    this.vertexArray.bind();
  }

  /**
   * The neighbour across `edge` of chunk `index` in `chunks`, or -1 on the
   * landscape border.
   */
  neighbour(index: number, edge: number): number {
    const cx = index % this.countX;
    const cy = Math.floor(index / this.countX);
    switch (edge) {
      case 0:
        return cx > 0 ? index - 1 : -1;
      case 1:
        return cx + 1 < this.countX ? index + 1 : -1;
      case 2:
        return cy > 0 ? index - this.countX : -1;
      default:
        return cy + 1 < this.countY ? index + this.countX : -1;
    }
  }

  /**
   * Draw one edge's skirt at a LOD step. The origin uniform and the skirt
   * depth uniform must already be set. Returns the triangle count.
   */
  drawSkirt(step: LodStep, edge: number): number {
    return this.drawIndexed(this.skirts.get(step)?.[edge]);
  }

  /** Draw one chunk at a LOD step (the origin uniform must already be set). */
  drawChunk(step: LodStep): void {
    this.drawIndexed(this.indices.get(step));
  }

  /** Bind the fine mesh's vertex buffer to the program's `aGrid` attribute. */
  bindFine(program: Program): void {
    const location = program.attribute('aGrid');
    if (location < 0) return;
    this.fineVertexArray.attribute(location, this.fineVertices, VERTEX_FLOATS);
    this.fineVertexArray.bind();
  }

  /**
   * Draw one chunk of the fine mesh at a subdivision factor (the origin and
   * `uSubdiv` uniforms must already be set).
   */
  drawChunkFine(step: FineStep): number {
    return this.drawIndexed(this.fineIndices.get(step));
  }

  /** Draw an index buffer as triangles; returns the triangle count. */
  private drawIndexed(index: IndexBuffer | undefined): number {
    if (!index) return 0;
    const gl = this.gl;
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, index.buffer);
    gl.drawElements(gl.TRIANGLES, index.count, index.type, 0);
    return index.count / 3;
  }

  dispose(): void {
    this.vertexArray.dispose();
    this.vertices.dispose();
    for (const index of this.indices.values()) index.dispose();
    this.indices.clear();
    for (const edges of this.skirts.values()) for (const index of edges) index.dispose();
    this.skirts.clear();
    this.fineVertexArray.dispose();
    this.fineVertices.dispose();
    for (const index of this.fineIndices.values()) index.dispose();
    this.fineIndices.clear();
  }
}

/** The detail vertex's attributes: name, float count, byte offset (`detailMesh.ts`). */
const DETAIL_ATTRIBUTES = [
  ['aPos', 3, 0],
  ['aZone', 1, 12],
  ['aNoise', 1, 16],
  ['aSubdiv', 1, 20],
  ['aLeafNormal', 3, 24],
  // water class · 32 + self-shadow (packed)
  ['aLeafWater', 1, 36],
  ['aValley', 1, 40],
  // R·V (15 bits) · 512 + sky facing (9 bits) (packed)
  ['aLeafSpec', 1, 44],
] as const;

/**
 * Empty the GL error queue so the `getError` after an upload attributes only
 * that upload's own failure. Bounded because a lost context may keep reporting
 * `CONTEXT_LOST_WEBGL` instead of `NO_ERROR`.
 */
function drainGlErrors(gl: WebGL2RenderingContext): void {
  for (let drained = 0; drained < 16; drained += 1) {
    if (gl.getError() === gl.NO_ERROR) return;
  }
}

/**
 * The adaptive detail mesh's GL buffer (`detailMesh.ts`).
 *
 * One non-indexed triangle list, rebuilt per final render: the builder's
 * interleaved vertices are uploaded as-is and the VAO's attributes are bound
 * from the same buffer at fixed offsets. A tiled final render builds one
 * mesh per tile (`drawDetailMesh` keys on the tile rectangle, because each tile
 * culls and clips to its own sub-frustum), reusing this buffer's allocation
 * when the next tile's mesh fits. The `key` is the mesh currently in the
 * buffer: a single-pass render can skip an unchanged upload, while a tiled
 * render overwrites the buffer for every tile (the key then ends on the last
 * tile).
 *
 * Failure is recoverable: `upload` rejects buffers over the builder's cap
 * (`DetailMesh.maxBytes`, default `DETAIL_BUFFER_LIMIT_BYTES`) before
 * allocating, checks `getError()` after the one `bufferData` that may fail, and
 * resets `buffer`/`capacity`/`key` on failure so the next frame rebuilds
 * instead of reusing a dead buffer (which would draw nothing for the rest of
 * the page).
 *
 * `getError` reads a queue, so a stale error would be blamed on this upload.
 * The queue is drained first: the first preview frame after a scene load can
 * leave one `INVALID_OPERATION` queued (`placed.v4s`), which would otherwise
 * reject the first final frame's mesh.
 */
export class DetailMeshBuffer {
  count = 0;
  triangles = 0;
  key = '';

  private readonly gl: WebGL2RenderingContext;
  private buffer: VertexBuffer | null = null;
  /** The per-vertex smooth normals (`aSmoothNormal`), smooth-shading builds only. */
  private normals: VertexBuffer | null = null;
  /** Byte size of the allocated normals buffer, 0 when there is none. */
  private normalsCapacity = 0;
  private vertexArray: VertexArray | null = null;
  /** The program the VAO's attribute locations were bound for. */
  private vaoProgram = '';
  /** Byte size of the allocated buffer, 0 when there is none. */
  private capacity = 0;

  constructor(gl: WebGL2RenderingContext) {
    this.gl = gl;
  }

  /**
   * Upload a new mesh (`count` vertices) and invalidate the VAO's bindings.
   * Returns false when the mesh is too large or the driver rejected it; the
   * buffer is then empty and `key` is blank, so the next render tries again.
   *
   * `limitBytes` is the builder's own cap (`DetailMesh.maxBytes`): the budget's
   * bytes, or the unavoidable one-leaf-per-cell floor for a frame whose floor
   * is larger. It defaults to the budget's cap for other callers.
   *
   * `orphan` makes the write go to fresh storage (`bufferData` before the
   * `bufferSubData`), so a draw queued earlier keeps the old contents. The
   * streaming detail build draws several batches into one frame; a plain
   * update in place made SwiftShader's earlier batches draw the *last* batch's
   * vertices — a hole where a batch's terrain should be
   * (`mountain7.v4s`, 2× AA 1920×1080, Ultra). Orphaning is the
   * spec's pattern for updating a buffer between draws; it keeps one buffer
   * object (the old storage is released when its draw completes).
   */
  upload(
    vertices: Float32Array,
    count: number,
    key: string,
    limitBytes = DETAIL_BUFFER_LIMIT_BYTES,
    orphan = false,
    smoothNormals?: Float32Array,
  ): boolean {
    const gl = this.gl;
    const drawCount = Math.min(count, Math.floor(vertices.byteLength / DETAIL_VERTEX_BYTES));
    this.clearMesh();
    this.key = key;
    if (drawCount === 0) return false;
    const bytes = drawCount * DETAIL_VERTEX_BYTES;
    if (!fitsDetailBuffer(bytes, limitBytes)) {
      // Too big even for the driver (a caller's own budget above the cap):
      // reject before touching the GL state, and let the next frame retry.
      this.discardBuffer();
      this.key = '';
      return false;
    }
    if (this.buffer && bytes <= this.capacity) {
      // The fast path: reuse the existing allocation. Only reachable when
      // `buffer` was successfully allocated (failure clears both).
      gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer.buffer);
      if (orphan) {
        // Orphan the old storage before writing: a queued draw keeps the old
        // allocation, the new data goes to fresh storage.
        gl.bufferData(gl.ARRAY_BUFFER, this.capacity, gl.STREAM_DRAW);
      }
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, vertices.subarray(0, drawCount * DETAIL_VERTEX_FLOATS));
      this.count = drawCount;
      this.triangles = Math.floor(drawCount / 3);
      this.uploadNormals(smoothNormals, drawCount, orphan);
      return true;
    }
    this.discardBuffer();
    drainGlErrors(gl);
    let uploaded: VertexBuffer | null = null;
    let error: number;
    try {
      uploaded = new VertexBuffer(
        gl,
        vertices.subarray(0, drawCount * DETAIL_VERTEX_FLOATS),
        gl.DYNAMIC_DRAW,
      );
      // The one place a synchronous `getError` is appropriate: it attributes a
      // failed `bufferData` (e.g. INVALID_VALUE / OUT_OF_MEMORY for a buffer
      // the driver cannot allocate) to this upload, before any draw consumes
      // it. Nothing has been drawn since the buffer was built.
      error = gl.getError();
    } catch {
      error = gl.INVALID_OPERATION;
    }
    if (error !== gl.NO_ERROR || !uploaded) {
      uploaded?.dispose();
      this.discardBuffer();
      // The blank `key` also forces the renderer to rebuild the mesh next time.
      this.key = '';
      return false;
    }
    this.buffer = uploaded;
    this.capacity = bytes;
    this.count = drawCount;
    this.triangles = Math.floor(drawCount / 3);
    this.uploadNormals(smoothNormals, drawCount, orphan);
    return true;
  }

  /**
   * The per-vertex smooth normals (`DetailMesh.smoothNormals`), uploaded
   * beside the mesh and bound as `aSmoothNormal` — present only in
   * smooth-shading builds. The allocation follows the main buffer's
   * discipline: reuse while it fits (orphaning the storage when the draw is
   * streamed), recreate when it must grow; a mesh without normals (the flag
   * off) drops the buffer so no stale attribute stays bound.
   */
  private uploadNormals(
    smoothNormals: Float32Array | undefined,
    count: number,
    orphan: boolean,
  ): void {
    const gl = this.gl;
    if (!smoothNormals || smoothNormals.length < count * 3) {
      this.normals?.dispose();
      this.normals = null;
      this.normalsCapacity = 0;
      return;
    }
    const data = smoothNormals.subarray(0, count * 3);
    const bytes = data.byteLength;
    if (this.normals && bytes <= this.normalsCapacity) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.normals.buffer);
      if (orphan) gl.bufferData(gl.ARRAY_BUFFER, this.normalsCapacity, gl.STREAM_DRAW);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, data);
      return;
    }
    this.normals?.dispose();
    this.normals = new VertexBuffer(gl, data, gl.DYNAMIC_DRAW);
    this.normalsCapacity = bytes;
  }

  /** Forget the mesh's bindings and counts, keeping any allocated buffer. */
  private clearMesh(): void {
    this.vertexArray?.dispose();
    this.vertexArray = null;
    this.count = 0;
    this.triangles = 0;
  }

  /** Drop the allocation (a failed upload leaves nothing behind). */
  private discardBuffer(): void {
    this.buffer?.dispose();
    this.buffer = null;
    this.capacity = 0;
  }

  /** Bind the mesh to the program's attributes; false when there is nothing to draw. */
  bind(program: Program): boolean {
    if (!this.buffer || this.count === 0) return false;
    // Attribute locations are a property of the linked program, so a different
    // program (the Enhanced mode's variant) needs a fresh VAO.
    if (this.vertexArray && this.vaoProgram !== program.key) {
      this.vertexArray.dispose();
      this.vertexArray = null;
    }
    if (!this.vertexArray) {
      this.vaoProgram = program.key;
      const array = new VertexArray(this.gl);
      for (const [name, size, offset] of DETAIL_ATTRIBUTES) {
        const location = program.attribute(name);
        if (location >= 0)
          array.attribute(location, this.buffer, size, DETAIL_VERTEX_BYTES, offset);
      }
      // The smooth-shading variant's `aSmoothNormal` lives in its own buffer;
      // the attribute exists only in programs compiled with SMOOTH_SHADING.
      if (this.normals) {
        const location = program.attribute('aSmoothNormal');
        if (location >= 0) array.attribute(location, this.normals, 3, 12, 0);
      }
      this.vertexArray = array;
    }
    this.vertexArray.bind();
    return true;
  }

  /** Draw the whole mesh; returns the triangle count (0 with nothing uploaded). */
  draw(): number {
    if (this.count === 0) return 0;
    const gl = this.gl;
    gl.drawArrays(gl.TRIANGLES, 0, this.count);
    return this.triangles;
  }

  dispose(): void {
    this.clearMesh();
    this.discardBuffer();
    this.normals?.dispose();
    this.normals = null;
    this.normalsCapacity = 0;
    this.key = '';
  }
}
