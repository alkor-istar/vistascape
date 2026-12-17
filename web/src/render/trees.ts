/**
 * The tree pass: instanced draws of the kernel's mesh templates.
 *
 * The kernel builds one mesh per (species, kind, depth, variant) — the 2D
 * blade fan or the 3D branch tree, a few real trees per species — and the
 * renderer buckets the scene's trees by the template their distance and their
 * own cell hash select, then draws each bucket as one `drawElementsInstanced`
 * call with the per-tree position, scale, colour jitter and tilt as instance
 * attributes (docs/architecture.md *Improvements*: "build one mesh per
 * (species, detail level) and instance it per cell").
 *
 * Two LOD policies on top of the renderer's `lod`/`n`/`depth` mapping:
 *
 *  - **Projected-size cap.** The renderer's depth is distance-only, so every
 *    tree at High detail gets ~13 000 branches even when it covers 20 px. The
 *    cap keeps the depth the picture needs — the branch differences are below a
 *    pixel at those sizes — and keeps the triangle count sane.
 *  - **Preview budget** (User input 3): in the preview, trees under
 *    `impostorPx` tall draw as their 2D blade fan, and the instance count that
 *    survives the frustum cull is capped at `cap` (nearest first). The final
 *    render draws everything.
 *
 * Per-frame cost: the layer is sorted into spatial chunks
 * once, the frustum culls whole chunks before any per-tree work, the cap is
 * applied to what survives, and when nothing that decides the buckets changed
 * (camera, lens, detail…) the previous frame's instance buffers are drawn
 * again without touching the CPU side.
 */
import type { Vec3 } from './camera';
import type { Program } from './gpu/program';

import { TREE_INSTANCE_STRIDE, type TreeLayer } from '@/scene/treeLayer';

import {
  impostorKey,
  templateBounds,
  type ImpostorBakeSource,
  type ImpostorBounds,
  type ImpostorSlot,
  type TreeImpostorAtlas,
} from './treeImpostors';

/** The 2D depth buckets the kernel builds (`lod/21`, 0..=6). */
const DEPTHS_2D = 7;
/** The 3D depth buckets the kernel builds (`clamp(lod/18 + detail, 4, 8)`). */
const DEPTHS_3D = [4, 5, 6, 7, 8];
/** Geometry variants per 2D template (the kernel's `trees::TEMPLATE_VARIANTS_2D`). */
export const TEMPLATE_VARIANTS_2D = 16;
/** Geometry variants per 3D template (the kernel's `trees::TEMPLATE_VARIANTS_3D`). */
export const TEMPLATE_VARIANTS_3D = 4;
/** The widest variant count: the dense key stride every kind is allocated with. */
const MAX_VARIANTS = TEMPLATE_VARIANTS_2D;

/** The preview's instance budget (User input 3). */
export const PREVIEW_INSTANCE_CAP = 200_000;
/** Preview: trees shorter than this draw as 2D impostors (User input 3). */
export const PREVIEW_IMPOSTOR_PX = 8;
/** Side of a culling chunk, in metres (≈ 17 cells of 30 m). */
export const TREE_CHUNK_METRES = 512;
/**
 * Floats per uploaded instance: position (3), scale (1), colour jitter (3) and
 * blade tilt (1). The layer's records carry four more (species, variant, and
 * the placement cell `col`/`row`), which only the CPU-side bucketing and the
 * RenderRange/bbox gate read, so a frame uploads 32 bytes a tree instead of 48.
 */
export const TREE_INSTANCE_FLOATS = 8;

/**
 * One template, ready for the GPU. Per frame it uploads only the 8 instance
 * floats the shader reads (position, scale, jitter, tilt) — the record's
 * species, variant and placement cell stay CPU-side (`docs/architecture.md`
 * *Per-frame cost*).
 */
interface GpuTemplate {
  species: number;
  depth: number;
  /** 0 = 2D blades, 1 = 3D branches, 2 = the textured billboard (part of the key). */
  kind: number;
  variant: number;
  vertexCount: number;
  indexCount: number;
  /** The 3D crown's bounding ellipsoid (`crownOf`); null for the 2D kinds. */
  crown: TreeCrown | null;
  /** The template's bounding sphere (the impostor bake's frame). */
  bounds: ImpostorBounds;
  vao: WebGLVertexArrayObject | null;
  vertexBuffer: WebGLBuffer | null;
  indexBuffer: WebGLBuffer | null;
  /** The per-frame instance data (`aPos`…`aYaw`, 8 floats a tree). */
  instanceBuffer: WebGLBuffer | null;
  /** Capacity of the instance buffer, in instances. */
  instanceCapacity: number;
  /** Instances uploaded for the current frame (redrawn while the key holds). */
  drawCount: number;
}

/** A template's GL object handles, complete or partially created. */
type TemplateObjects = Pick<GpuTemplate, 'vao' | 'vertexBuffer' | 'indexBuffer' | 'instanceBuffer'>;

/** Delete a partially created template's GL objects (a creation/upload failed). */
function deleteTemplateObjects(gl: WebGL2RenderingContext, objects: TemplateObjects): void {
  if (objects.vao) gl.deleteVertexArray(objects.vao);
  if (objects.vertexBuffer) gl.deleteBuffer(objects.vertexBuffer);
  if (objects.indexBuffer) gl.deleteBuffer(objects.indexBuffer);
  if (objects.instanceBuffer) gl.deleteBuffer(objects.instanceBuffer);
}

/**
 * Build one template's VAO and buffers. Returns null (after deleting whatever
 * it managed to create) when the driver refuses an object, and deletes them
 * before rethrowing when an upload throws — a `continue` at the call site must
 * not leak the attempt's VAO/buffers.
 */
function createTemplate(gl: WebGL2RenderingContext, template: ParsedTemplate): GpuTemplate | null {
  const objects: TemplateObjects = {
    vao: gl.createVertexArray(),
    vertexBuffer: gl.createBuffer(),
    indexBuffer: gl.createBuffer(),
    instanceBuffer: gl.createBuffer(),
  };
  if (!objects.vao || !objects.vertexBuffer || !objects.indexBuffer || !objects.instanceBuffer) {
    deleteTemplateObjects(gl, objects);
    return null;
  }
  const capacity = 256;
  try {
    gl.bindVertexArray(objects.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, objects.vertexBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, template.vertices, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, objects.indexBuffer);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, template.indices, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, objects.instanceBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, capacity * TREE_INSTANCE_FLOATS * 4, gl.DYNAMIC_DRAW);
    gl.bindVertexArray(null);
  } catch (error) {
    gl.bindVertexArray(null);
    deleteTemplateObjects(gl, objects);
    throw error;
  }
  return {
    species: template.species,
    depth: template.depth,
    kind: template.kind,
    variant: template.variant,
    vertexCount: template.vertexCount,
    indexCount: template.indexCount,
    crown: template.crown,
    bounds: templateBounds(template.vertices, template.vertexCount, TEMPLATE_VERTEX_FLOATS),
    vao: objects.vao,
    vertexBuffer: objects.vertexBuffer,
    indexBuffer: objects.indexBuffer,
    instanceBuffer: objects.instanceBuffer,
    instanceCapacity: capacity,
    drawCount: 0,
  };
}

/** What one frame's tree draw needs. */
export interface TreeDrawOptions {
  /**
   * Cull and upload the instance buffers but issue no draw call. The shadow
   * pass prepares the frame's instances this way, draws them into the depth
   * map with its own program, and the lit pass then redraws the same buffers
   * (`reused`) — one CPU cull per frame instead of two.
   */
  skipDraw?: boolean;
}

export interface TreeDrawParams {
  camera: Vec3;
  /** Unit forward vector (behind-camera culling when no planes are given). */
  forward: Vec3;
  /** The view frustum (`frustumPlanes`, 6 normalised planes); optional. */
  planes?: Float32Array;
  /** The LOD's lens factor (`focal_mm/16`) and the Image size's larger dimension. */
  focal: number;
  maxdim: number;
  /** Screen pixels per metre at one metre: `(M/2)·F` for the M×M frame. */
  pixelsPerMetre: number;
  /** `tree_detail` (−1..2). */
  detail: number;
  /** `tree_3d`: 0 = the 2D blade fans, 1 = the 3D fractal trees. */
  threeD: boolean;
  /**
   * Per species: the 2D billboard's texture, or null when the blades draw
   * (docs/architecture.md rule 6 — the billboard replaces the blades only when
   * `tree_texture` is on *and* that species' texture is loaded).
   */
  billboards: readonly (TreeBillboard | null)[];
  /** Per-species configured size in metres (the instance scale's base). */
  sizes: readonly [number, number, number, number];
  /** True for the live preview (impostors + the instance cap). */
  preview: boolean;
  cap?: number;
  impostorPx?: number;
  /**
   * Per-cell visibility for the scene's RenderRange/bounding-box gate
   * (terrain.md rule 4, R6): `cellCols × cellRows` bytes, row-major, 1 = the
   * cell (and its trees) draws. `null`/absent when neither is set, which keeps
   * every existing frame pixel-identical.
   */
  cellVisible?: Uint8Array | null;
  cellCols?: number;
  cellRows?: number;
  /** What the mask was built from; a change rebuilds the instance buffers. */
  cellKey?: string;
  /**
   * Enhanced octahedral impostors (`TREE_IMPOSTORS`, render/treeImpostors.ts):
   * in the preview, a 3D tree under `impostorPx` draws from this atlas
   * (`drawImpostors`) instead of its blade fan. Null/absent keeps the blades.
   */
  impostors?: TreeImpostorAtlas | null;
}

export interface TreeDrawStats {
  instances: number;
  triangles: number;
  drawCalls: number;
  /** Templates the GPU holds (debugging aid). */
  templates: number;
  /** Instances per template key, for the debug global. */
  buckets: Record<number, number>;
  /** Chunks that survived the frustum cull, of `chunkCount`. */
  chunks: number;
  chunkCount: number;
  /** True when the previous frame's instance buffers were reused as-is. */
  reused: boolean;
  /** Instances that survived the frustum cull (before the preview cap trims). */
  culled: number;
  /** Wall-clock time this call spent on the CPU (the perf harness). */
  cpuMs: number;
  /** Instance bytes handed to `bufferSubData` this call (the perf harness). */
  uploadBytes: number;
  /** Where `cpuMs` went, in milliseconds. */
  phases: { cull: number; bucket: number; pack: number; upload: number };
  /** Of `instances`, the trees drawn as octahedral impostors. */
  impostors?: number;
}

/** The species' 2D billboard texture (rule 6): its size drives the mip level. */
export interface TreeBillboard {
  /** Texture width in texels. */
  width: number;
  /** Texture height in texels. */
  height: number;
}

/** One parsed template from the kernel's packed buffer. */
export interface ParsedTemplate {
  species: number;
  depth: number;
  kind: number;
  variant: number;
  vertexCount: number;
  indexCount: number;
  /** Interleaved `TEMPLATE_VERTEX_FLOATS` per vertex: x, y, z, slot, u, v, nx, ny, nz, mode. */
  vertices: Float32Array;
  indices: Uint32Array;
  /** The 3D crown's bounding ellipsoid (`crownOf`); null for the 2D kinds. */
  crown: TreeCrown | null;
}

/**
 * A 3D template's crown as an axis-aligned ellipsoid, in template-local metres
 * (the instance scale is uniform and a 3D tree is never yawed, so the shader
 * can test the template-local vertex against it directly).
 */
export interface TreeCrown {
  centre: [number, number, number];
  radius: [number, number, number];
}

/** The foliage colour slots (`0x22 + species`); the bark is `0x40 + species`. */
const FOLIAGE_SLOT_MIN = 0x22;
const FOLIAGE_SLOT_MAX = 0x25;

/**
 * The crown ellipsoid of a 3D template: the bounding box of its foliage-slot
 * vertices (the leaves and the foliage-coloured terminal branches), or of the
 * whole mesh when it has none. The Enhanced crown self-shadow reads it.
 */
export function crownOf(vertices: Float32Array, vertexCount: number): TreeCrown | null {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  const scan = (foliageOnly: boolean): boolean => {
    let found = false;
    for (let v = 0; v < vertexCount; v += 1) {
      const base = v * TEMPLATE_VERTEX_FLOATS;
      const slot = vertices[base + 3]!;
      if (foliageOnly && (slot < FOLIAGE_SLOT_MIN || slot > FOLIAGE_SLOT_MAX)) continue;
      found = true;
      for (let k = 0; k < 3; k += 1) {
        const value = vertices[base + k]!;
        if (value < min[k]!) min[k] = value;
        if (value > max[k]!) max[k] = value;
      }
    }
    return found;
  };
  if (!scan(true) && !scan(false)) return null;
  // A flat crown (a single leaf plane) still needs a non-zero radius.
  const radius = [0, 1, 2].map((k) => Math.max((max[k]! - min[k]!) / 2, 0.05)) as [
    number,
    number,
    number,
  ];
  const centre = [0, 1, 2].map((k) => (min[k]! + max[k]!) / 2) as [number, number, number];
  return { centre, radius };
}

/** Floats per packed vertex: position (3), colour slot (1), uv (2), shade (4). */
export const TEMPLATE_VERTEX_FLOATS = 10;

/** Template file version `trees::pack_templates` writes. */
export const TEMPLATE_VERSION = 4;

/** Parse the kernel's packed template buffer (see `trees::pack_templates`, v4). */
export function parseTemplates(packed: Float32Array): ParsedTemplate[] {
  if (packed.length < 2 || packed[0] !== TEMPLATE_VERSION) return [];
  const count = packed[1]!;
  const out: ParsedTemplate[] = [];
  let offset = 2;
  for (let index = 0; index < count; index += 1) {
    const species = packed[offset]!;
    const depth = packed[offset + 1]!;
    const kind = packed[offset + 2]!;
    const variant = packed[offset + 3]!;
    const vertexCount = packed[offset + 4]!;
    const indexCount = packed[offset + 5]!;
    offset += 6;
    const vertices = packed.slice(offset, offset + vertexCount * TEMPLATE_VERTEX_FLOATS);
    offset += vertexCount * TEMPLATE_VERTEX_FLOATS;
    const indices = Uint32Array.from(packed.subarray(offset, offset + indexCount));
    offset += indexCount;
    const crown = kind === KIND_3D ? crownOf(vertices, vertexCount) : null;
    out.push({ species, depth, kind, variant, vertexCount, indexCount, vertices, indices, crown });
  }
  return out;
}

/**
 * The depth bucket a tree draws at.
 *
 * `lod` is the renderer's ( step 5), `px` the tree's projected height
 * (`|vec|·focal·maxdim/dist` at the root length). The 3D depth is the
 * expected `clamp(lod/18 + detail, 4, 8)` capped by the projected size; the
 * 2D depth is its `lod/21`.
 */
export function treeDepth(lod: number, detail: number, threeD: boolean, px: number): number {
  if (!threeD) return clamp(Math.floor(lod / 21), 0, DEPTHS_2D - 1);
  const depth = clamp(
    Math.floor(lod / 18) + detail,
    DEPTHS_3D[0]!,
    DEPTHS_3D[DEPTHS_3D.length - 1]!,
  );
  const cap = px < 8 ? 4 : px < 16 ? 5 : px < 32 ? 6 : px < 64 ? 7 : 8;
  return Math.min(depth, cap);
}

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

/**
 *  step 5: `ftol(128 - (dist*625/focal/maxdim)/s)`.
 *
 * `focal` is the lens **factor** (`focal_mm/16`, ) and `maxdim` the
 * Image size's **larger dimension**, the pair `houseDraw` uses:
 * 2 × 800 = 1600 at the references, not the pre-TR11 `focal_mm × grid` 8256.
 * A 29 m oak at 1174 m is 112 (the old pair gave 124) — the 2D depth stays 5
 * and only the far trees thin by a level (docs/architecture.md rule 5).
 */
export function treeLod(dist: number, size: number, focal: number, maxdim: number): number {
  return Math.trunc(128 - (dist * 625) / focal / maxdim / Math.max(1, size));
}

/**
 * An approximate distance cutoff that keeps about `cap` of `count` instances.
 *
 * Sampling rather than sorting: the preview only needs a budget, and a partial
 * sort of a million distances every frame would cost more than the draw.
 */
export function capDistance(
  distances: Float32Array,
  count: number,
  cap: number,
  /** Reused sample buffer. */
  scratch: Float32Array = new Float32Array(4096),
): number {
  if (count <= cap) return Number.POSITIVE_INFINITY;
  const stride = Math.max(1, Math.floor(count / 4096));
  let n = 0;
  for (let index = 0; index < count && n < scratch.length; index += stride) {
    scratch[n] = distances[index]!;
    n += 1;
  }
  const sample = scratch.subarray(0, n);
  // In place, numeric: no comparator, no array allocation.
  sample.sort();
  const rank = Math.min(n - 1, Math.floor((cap / count) * n));
  return sample[rank] ?? Number.POSITIVE_INFINITY;
}

/**
 * Preset A/B (docs/architecture.md rule 8): the textured-quad subdivider
 * splits a 4-vertex polygon while its split count
 *
 * ```
 * n = (((xr + yr) / 2 · maxdim/640) << A) / minz
 * ```
 *
 * is ≥ 2 and the recursion counter is below **B**, giving each new vertex a
 * speckle of `rand_s8(hash)·32/(counter+3)` on the 0..65535 scale.
 *
 * **Inert in VistaScape:** the only caller is the 2D tree / textured
 * polygon writer. VistaScape's textured path is the billboard of
 * rule 6, a single quad drawn by the GPU with no sub-division, so the presets
 * still change nothing — the leftover. The formula lives here (and in
 * `kernel/src/textures.rs`) so the textured path has one place to call when it
 * lands; the tree emitter forces A/B = 6/5 for its duration.
 */
export function quadSplitCount(
  xRange: number,
  yRange: number,
  maxdim: number,
  presetA: number,
  minZ: number,
): number {
  const n = ((xRange + yRange) / 2) * (maxdim / 640) * (1 << presetA);
  return Math.trunc(n / Math.max(minZ, 1));
}

/** : the speckle amplitude of a split vertex, on the 0..255 scale. */
export function speckleAmplitude(counter: number): number {
  return (128 * 32) / (counter + 3) / 257;
}

/** Depth slots per (species, kind): the 3D depths reach 8, so 16. */
const DEPTH_SLOTS = 16;

/** Template kinds: 2D blades, 3D branches, the textured billboard. */
export const KIND_2D = 0;
export const KIND_3D = 1;
export const KIND_BILLBOARD = 2;
const TEMPLATE_KINDS = 3;

/** `((species·3 + kind)·16 + depth)·16 + variant` — a dense template id. */
export function templateKeyOf(species: number, depth: number, kind: number, variant: number) {
  return ((species * TEMPLATE_KINDS + kind) * DEPTH_SLOTS + depth) * MAX_VARIANTS + variant;
}
const TEMPLATE_SLOTS = 4 * TEMPLATE_KINDS * DEPTH_SLOTS * MAX_VARIANTS;
/** Impostor buckets (one per atlas layer) follow the template slots. */
const IMPOSTOR_BUCKETS = 16;
const BUCKET_SLOTS = TEMPLATE_SLOTS + IMPOSTOR_BUCKETS;
/** The 3D depths an impostor bakes from, best first. */
const IMPOSTOR_BAKE_DEPTHS = [6, 7, 5, 8, 4];

/** One atlas layer's instance buffer. */
interface ImpostorBucket {
  vao: WebGLVertexArrayObject | null;
  instanceBuffer: WebGLBuffer | null;
  capacity: number;
  drawCount: number;
  slot: ImpostorSlot | null;
}

/** The variant a missing deep 3D template falls back to (`trees::fallback_variant`). */
function fallbackVariant(kind: number, variant: number): number {
  if (kind !== KIND_3D) return 0;
  const half = TEMPLATE_VARIANTS_3D / 2;
  return variant - (variant % half);
}

/** The layer sorted into square chunks, with each chunk's padded bounds. */
interface ChunkedLayer {
  /** The instance records reordered chunk by chunk. */
  records: Float32Array;
  /** Per chunk: first record, count, then min xyz / max xyz. */
  start: Uint32Array;
  count: Uint32Array;
  bounds: Float32Array;
  /** Per record: the bounding radius (the jittered size, metres). */
  radius: Float32Array;
  /**
   * Per record: the bucket key's static parts — the species, the
   * geometry variant and the jittered size in metres. Kept in their own
   * contiguous arrays so the per-frame bucket pass does not stride through the
   * full instance records.
   */
  species: Uint8Array;
  variant: Uint8Array;
  /** Per record: the 3D variant (the kernel's `variant_3d_of`; the 2D one has
   * sixteen values, this one four, so they cannot share a byte). */
  variant3d: Uint8Array;
  size: Float32Array;
}

/** Sort a layer's instance records into `TREE_CHUNK_METRES` chunks (once per layer). */
export function chunkLayer(
  layer: TreeLayer,
  sizes: readonly number[],
  chunkMetres = TREE_CHUNK_METRES,
): ChunkedLayer {
  const { instances, count } = layer;
  const stride = TREE_INSTANCE_STRIDE;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < count; i += 1) {
    const x = instances[i * stride]!;
    const y = instances[i * stride + 1]!;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  const cols = count > 0 ? Math.floor((maxX - minX) / chunkMetres) + 1 : 0;
  const rows = count > 0 ? Math.floor((maxY - minY) / chunkMetres) + 1 : 0;
  const chunkOf = new Uint32Array(count);
  const counts = new Uint32Array(cols * rows);
  for (let i = 0; i < count; i += 1) {
    const cx = Math.floor((instances[i * stride]! - minX) / chunkMetres);
    const cy = Math.floor((instances[i * stride + 1]! - minY) / chunkMetres);
    const chunk = cy * cols + cx;
    chunkOf[i] = chunk;
    counts[chunk]! += 1;
  }
  // Keep only the non-empty chunks.
  const remap = new Int32Array(cols * rows).fill(-1);
  let used = 0;
  for (let c = 0; c < counts.length; c += 1) if (counts[c]! > 0) remap[c] = used++;
  const start = new Uint32Array(used);
  const chunkCount = new Uint32Array(used);
  let offset = 0;
  for (let c = 0; c < counts.length; c += 1) {
    const slot = remap[c]!;
    if (slot < 0) continue;
    start[slot] = offset;
    offset += counts[c]!;
  }
  const records = new Float32Array(count * stride);
  const radius = new Float32Array(count);
  const speciesOf = new Uint8Array(count);
  const variantOf = new Uint8Array(count);
  const variant3dOf = new Uint8Array(count);
  const sizeOf = new Float32Array(count);
  const bounds = new Float32Array(used * 6);
  for (let k = 0; k < used; k += 1) {
    bounds.set([Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity], k * 6);
  }
  for (let i = 0; i < count; i += 1) {
    const slot = remap[chunkOf[i]!]!;
    const target = start[slot]! + chunkCount[slot]!;
    chunkCount[slot]! += 1;
    const base = i * stride;
    records.set(instances.subarray(base, base + stride), target * stride);
    const species = Math.round(instances[base + 8]!);
    // The jittered scale × the species' configured size: the bucket pass's
    // projected height and LOD read it every frame.
    const size = instances[base + 3]! * (sizes[species] ?? 1);
    speciesOf[target] = species;
    variantOf[target] = Math.round(instances[base + 9]!);
    variant3dOf[target] = Math.round(instances[base + 12]!);
    sizeOf[target] = size;
    // A tree spans about its size around its base (the crown, the tilt and
    // the 2D blades all stay within it); pad by half again to be safe.
    const r = size * 1.5 + 1;
    radius[target] = r;
    const b = slot * 6;
    const x = instances[base]!;
    const y = instances[base + 1]!;
    const z = instances[base + 2]!;
    bounds[b] = Math.min(bounds[b]!, x - r);
    bounds[b + 1] = Math.min(bounds[b + 1]!, y - r);
    bounds[b + 2] = Math.min(bounds[b + 2]!, z - r);
    bounds[b + 3] = Math.max(bounds[b + 3]!, x + r);
    bounds[b + 4] = Math.max(bounds[b + 4]!, y + r);
    bounds[b + 5] = Math.max(bounds[b + 5]!, z + r);
  }
  return {
    records,
    start,
    count: chunkCount,
    bounds,
    radius,
    species: speciesOf,
    variant: variantOf,
    variant3d: variant3dOf,
    size: sizeOf,
  };
}

/** The template vertex's attributes: name, float count, byte offset. */
const TEMPLATE_ATTRIBUTES = [
  ['aLocal', 3, 0],
  ['aSlot', 1, 12],
  ['aUv', 2, 16],
  ['aNormal', 3, 24],
  ['aMode', 1, 36],
] as const;

/** The instance attributes (`TREE_INSTANCE_FLOATS` a tree). */
const INSTANCE_ATTRIBUTES = [
  ['aPos', 3, 0],
  ['aScale', 1, 12],
  ['aJitter', 3, 16],
  ['aYaw', 1, 28],
] as const;

/** The instanced tree pass: owns one VAO per template. */
export class TreeRenderer {
  private readonly gl: WebGL2RenderingContext;
  /** Dense by `templateKeyOf`; null where the kernel built no template. */
  private slots: Array<GpuTemplate | null> = new Array<GpuTemplate | null>(TEMPLATE_SLOTS).fill(
    null,
  );
  private templates: GpuTemplate[] = [];
  /** The template set the VAOs were built for (the kernel's packed buffer). */
  private templateKey = '';
  /** The program the VAOs' attribute locations belong to. */
  private programKey = '';
  /** The attribute locations the VAOs currently enable (the last bound program's). */
  private enabledLocations: number[] = [];
  /** The chunked layer, rebuilt when the layer or the sizes change. */
  private chunked: ChunkedLayer | null = null;
  private chunkedFor: { layer: TreeLayer | null; sizes: string } = { layer: null, sizes: '' };
  /** What decided the uploaded buckets; equal → redraw without CPU work. */
  private frameKey = '';
  private lastStats: TreeDrawStats | null = null;
  /** `lookup()`'s answers, cached per `templateKeyOf` slot (−2 = unknown). */
  private resolvedSlots = new Int16Array(TEMPLATE_SLOTS).fill(-2);
  // Per-frame scratch, grown on demand.
  private survivors = new Uint32Array(0);
  private distances = new Float32Array(0);
  private capScratch = new Float32Array(4096);
  private slotOf = new Uint16Array(0);
  /** Per-frame packed instance data, bucket by bucket (8 floats a tree). */
  private scratch = new Float32Array(0);
  /** The visible chunks' indices (the first `visibleCount` entries). */
  private visibleChunks = new Uint32Array(0);
  /** Per chunk: its distance² to the camera (the nearest-first sort key). */
  private chunkDistance = new Float64Array(0);
  /** Nearest first, ties by chunk index (so the order is deterministic). */
  private readonly byChunkDistance = (a: number, b: number): number =>
    this.chunkDistance[a]! - this.chunkDistance[b]! || a - b;
  /** Per chunk: 1 when its padded AABB is entirely inside the frustum. */
  private insideChunk = new Uint8Array(0);
  private bucketCounts = new Uint32Array(BUCKET_SLOTS);
  private bucketOffsets = new Uint32Array(BUCKET_SLOTS);
  private bucketCursor = new Uint32Array(BUCKET_SLOTS);
  /** The impostor buckets' GL objects (by atlas layer), created on first use. */
  private impostorBuckets: ImpostorBucket[] = [];
  private impostorQuad: WebGLBuffer | null = null;
  private impostorProgramKey = '';
  /** The (species, variant) keys the chunked layer uses, for the bake. */
  private usedKeys: { chunked: ChunkedLayer | null; keys: number[] } = { chunked: null, keys: [] };

  constructor(gl: WebGL2RenderingContext) {
    this.gl = gl;
  }

  /** Upload a new template set; a no-op when it is the same buffer. */
  setTemplates(packed: Float32Array, key: string): void {
    if (key === this.templateKey && this.templates.length > 0) return;
    this.templateKey = key;
    this.programKey = '';
    this.frameKey = '';
    this.disposeTemplates();
    const gl = this.gl;
    for (const template of parseTemplates(packed)) {
      const gpu = createTemplate(gl, template);
      if (!gpu) continue;
      const slot = templateKeyOf(gpu.species, gpu.depth, gpu.kind, gpu.variant);
      if (slot >= 0 && slot < TEMPLATE_SLOTS) this.slots[slot] = gpu;
      this.templates.push(gpu);
    }
  }

  /** The template a (species, depth, kind, variant) draws with, or −1. */
  private lookup(species: number, depth: number, kind: number, variant: number): number {
    const key = templateKeyOf(species, depth, kind, variant);
    const cached = this.resolvedSlots[key] ?? -2;
    if (cached !== -2) return cached;
    let slot = key;
    if (!this.slots[slot]) {
      slot = templateKeyOf(species, depth, kind, fallbackVariant(kind, variant));
      if (!this.slots[slot]) {
        slot = templateKeyOf(species, depth, kind, 0);
        if (!this.slots[slot]) slot = -1;
      }
    }
    this.resolvedSlots[key] = slot;
    return slot;
  }

  /**
   * The uniforms that depend on the template — the 2D/3D switch, the billboard
   * switch and the two sizes its mip level is computed from (rule 6).
   */
  private bindTemplateUniforms(program: Program, template: GpuTemplate, params: TreeDrawParams) {
    const gl = this.gl;
    const billboard = template.kind === KIND_BILLBOARD;
    gl.uniform1f(program.uniform('uFlat'), template.kind === KIND_2D ? 1 : 0);
    gl.uniform1f(program.uniform('uBillboard'), billboard ? 1 : 0);
    gl.uniform1f(program.uniform('uTreeSize'), params.sizes[template.species] ?? 1);
    const texture = params.billboards[template.species] ?? null;
    gl.uniform2f(program.uniform('uTexSize'), texture?.width ?? 0, texture?.height ?? 0);
    // The Enhanced crown self-shadow's ellipsoid; a zero radius turns it off.
    const crown = template.crown;
    gl.uniform3f(
      program.uniform('uCrownCentre'),
      crown?.centre[0] ?? 0,
      crown?.centre[1] ?? 0,
      crown?.centre[2] ?? 0,
    );
    gl.uniform3f(
      program.uniform('uCrownRadius'),
      crown?.radius[0] ?? 0,
      crown?.radius[1] ?? 0,
      crown?.radius[2] ?? 0,
    );
  }

  /** Draw every visible tree; returns the counters the status bar reports. */
  draw(
    program: Program,
    layer: TreeLayer | null,
    params: TreeDrawParams,
    options: TreeDrawOptions = {},
  ): TreeDrawStats {
    const skipDraw = options.skipDraw === true;
    const stats: TreeDrawStats = {
      instances: 0,
      triangles: 0,
      drawCalls: 0,
      templates: this.templates.length,
      buckets: {},
      chunks: 0,
      chunkCount: 0,
      reused: false,
      culled: 0,
      cpuMs: 0,
      uploadBytes: 0,
      phases: { cull: 0, bucket: 0, pack: 0, upload: 0 },
    };
    if (!layer || layer.count === 0 || this.templates.length === 0) return stats;
    const started = performance.now();
    const gl = this.gl;
    if (this.programKey !== program.key) {
      // The instance buffers do not depend on the program: only the VAO's
      // attribute locations do, so rebinding them keeps the frame's cull (and
      // the uploaded buffers) valid for the next program — the shadow pass's
      // depth program and the lit program share one frame.
      this.programKey = program.key;
      this.bindAttributes(program);
    }

    const sizesKey = params.sizes.join(',');
    if (this.chunkedFor.layer !== layer || this.chunkedFor.sizes !== sizesKey || !this.chunked) {
      this.chunked = chunkLayer(layer, params.sizes);
      this.chunkedFor = { layer, sizes: sizesKey };
      this.frameKey = '';
    }
    const chunked = this.chunked;
    stats.chunkCount = chunked.start.length;

    const frameKey = JSON.stringify([
      params.camera,
      params.forward,
      params.planes ? Array.from(params.planes) : null,
      params.focal,
      params.maxdim,
      params.pixelsPerMetre,
      params.detail,
      params.threeD,
      params.billboards.map((board) => (board ? [board.width, board.height] : null)),
      params.preview,
      params.cap ?? null,
      params.impostorPx ?? null,
      // The cell gate (R6): same camera/spacing/range/box ⇒ same mask.
      params.cellKey ?? '',
      // The impostor atlas (a rebake moves the slots).
      params.preview && params.threeD && params.impostors ? params.impostors.generation : -1,
    ]);

    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.depthMask(true);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.BLEND);

    if (frameKey === this.frameKey && this.lastStats) {
      // Nothing that decides the buckets moved: the instance buffers on the
      // GPU are still this frame's.
      if (!skipDraw) this.drawUploaded(program, params);
      return {
        ...this.lastStats,
        reused: true,
        cpuMs: performance.now() - started,
        uploadBytes: 0,
        phases: { cull: 0, bucket: 0, pack: 0, upload: 0 },
      };
    }

    // 1. Chunk cull, then the per-tree sphere/forward test and distance.
    const stride = TREE_INSTANCE_STRIDE;
    const records = chunked.records;
    const total = layer.count;
    if (this.survivors.length < total) {
      this.survivors = new Uint32Array(total);
      this.distances = new Float32Array(total);
      this.slotOf = new Uint16Array(total);
    }
    const survivors = this.survivors;
    const distances = this.distances;
    const camera = params.camera;
    const forward = params.forward;
    const planes = params.planes;
    let alive = 0;
    // Visible chunks, nearest first: with a preview budget the walk stops
    // once the budget is filled, so a 2.5 M-tree layer costs about `cap`
    // per-tree tests rather than one per placed tree. The chunk indices and
    // their distances live in two reused typed arrays (a large grid has far
    // more than 2^16 chunks, so they cannot share one packed number), and a
    // sort is only paid when the cap binds.
    const cap = params.cap ?? PREVIEW_INSTANCE_CAP;
    const budget = params.preview ? cap : Number.POSITIVE_INFINITY;
    const chunkTotal = chunked.start.length;
    // A chunk whose padded AABB is entirely inside the frustum needs no
    // per-tree plane test at all (the tree spheres sit inside the AABB).
    if (this.insideChunk.length < chunkTotal) {
      this.insideChunk = new Uint8Array(chunkTotal);
      this.visibleChunks = new Uint32Array(chunkTotal);
      this.chunkDistance = new Float64Array(chunkTotal);
    }
    const insideChunk = this.insideChunk;
    const visible = this.visibleChunks;
    const chunkDistance = this.chunkDistance;
    const mask = params.cellVisible ?? null;
    const cellCols = params.cellCols ?? 0;
    const cellRows = params.cellRows ?? 0;
    let visibleCount = 0;
    let visibleTrees = 0;
    const bounds = chunked.bounds;
    for (let c = 0; c < chunked.start.length; c += 1) {
      const b = c * 6;
      const minX = bounds[b]!;
      const minY = bounds[b + 1]!;
      const minZ = bounds[b + 2]!;
      const maxX = bounds[b + 3]!;
      const maxY = bounds[b + 4]!;
      const maxZ = bounds[b + 5]!;
      insideChunk[c] = 1;
      if (planes) {
        const cx = (minX + maxX) * 0.5;
        const cy = (minY + maxY) * 0.5;
        const cz = (minZ + maxZ) * 0.5;
        const hx = (maxX - minX) * 0.5;
        const hy = (maxY - minY) * 0.5;
        const hz = (maxZ - minZ) * 0.5;
        let outside = false;
        for (let p = 0; p < 24; p += 4) {
          const nx = planes[p]!;
          const ny = planes[p + 1]!;
          const nz = planes[p + 2]!;
          const distance = nx * cx + ny * cy + nz * cz + planes[p + 3]!;
          const extent = Math.abs(nx) * hx + Math.abs(ny) * hy + Math.abs(nz) * hz;
          if (distance + extent < 0) {
            outside = true;
            break;
          }
          if (distance - extent < 0) insideChunk[c] = 0;
        }
        if (outside) continue;
      }
      const ex = Math.max(minX - camera[0], 0, camera[0] - maxX);
      const ey = Math.max(minY - camera[1], 0, camera[1] - maxY);
      const ez = Math.max(minZ - camera[2], 0, camera[2] - maxZ);
      chunkDistance[c] = ex * ex + ey * ey + ez * ez;
      visible[visibleCount] = c;
      visibleCount += 1;
      visibleTrees += chunked.count[c]!;
    }
    if (visibleTrees > budget) visible.subarray(0, visibleCount).sort(this.byChunkDistance);
    for (let v = 0; v < visibleCount; v += 1) {
      if (alive >= budget) break;
      const c = visible[v]!;
      stats.chunks += 1;
      const testPlanes = planes !== undefined && insideChunk[c] === 0;
      const first = chunked.start[c]!;
      const end = first + chunked.count[c]!;
      for (let i = first; i < end; i += 1) {
        const base = i * stride;
        // The cell gate (terrain.md rule 4, R6): the renderer tests the
        // placement cell's RenderRange/box before its code switch, so a tree
        // outside the window or box is culled with its cell. Trees carry their
        // un-jittered cell (the jitter can cross the recovered floor). The
        // chunk walk above is only the conservative frustum pre-pass.
        if (mask) {
          const col = records[base + 10]!;
          const row = records[base + 11]!;
          if (
            col < 0 ||
            row < 0 ||
            col >= cellCols ||
            row >= cellRows ||
            mask[row * cellCols + col] === 0
          ) {
            continue;
          }
        }
        const x = records[base]!;
        const y = records[base + 1]!;
        const z = records[base + 2]!;
        const dx = x - camera[0];
        const dy = y - camera[1];
        const dz = z - camera[2];
        const r = chunked.radius[i]!;
        if (testPlanes) {
          let inside = true;
          for (let p = 0; p < 24; p += 4) {
            if (planes[p]! * x + planes[p + 1]! * y + planes[p + 2]! * z + planes[p + 3]! < -r) {
              inside = false;
              break;
            }
          }
          if (!inside) continue;
        } else if (dx * forward[0] + dy * forward[1] + dz * forward[2] <= -r) {
          continue;
        }
        survivors[alive] = i;
        distances[alive] = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
        alive += 1;
      }
    }

    // 2. The preview budget applies to what survived the cull (the chunk walk
    // above overshoots by up to one chunk; trim it to the nearest `cap`).
    const cutoff =
      params.preview && alive > cap
        ? capDistance(distances, alive, cap, this.capScratch)
        : Number.POSITIVE_INFINITY;
    stats.culled = alive;
    const afterCull = performance.now();
    stats.phases.cull = afterCull - started;

    // 3. Template per survivor, counted per bucket. The key's static parts
    // come from the chunked layer's own contiguous arrays, and
    // `lookup` is cached per template slot.
    const counts = this.bucketCounts;
    counts.fill(0);
    const slotOf = this.slotOf;
    const impostorPx = params.impostorPx ?? PREVIEW_IMPOSTOR_PX;
    const speciesOf = chunked.species;
    const variantOf = chunked.variant;
    const variant3dOf = chunked.variant3d;
    const sizeOf = chunked.size;
    const billboards = params.threeD ? null : params.billboards;
    const ppm = params.pixelsPerMetre;
    const impostors = params.preview && params.threeD ? (params.impostors ?? null) : null;
    let kept = 0;
    let impostorCount = 0;
    for (let k = 0; k < alive; k += 1) {
      const dist = distances[k]!;
      if (dist > cutoff) {
        slotOf[k] = 0xffff;
        continue;
      }
      const i = survivors[k]!;
      const species = speciesOf[i]!;
      const size = sizeOf[i]!;
      const lod = treeLod(dist, size, params.focal, params.maxdim);
      // The *screen* height of the tree: `h·(M/2)·F/d`, not the renderer's
      // `h·focal·maxdim/d` (which is the bend test's unit and ~10x larger).
      const px = (size * ppm) / Math.max(dist, 1e-9);
      const far = params.preview && px < impostorPx;
      if (impostors && far) {
        // Enhanced: the far tree draws from its octahedral impostor.
        const baked = impostors.slotFor(species, variant3dOf[i]!);
        if (baked && baked.layer < IMPOSTOR_BUCKETS) {
          const slot = TEMPLATE_SLOTS + baked.layer;
          slotOf[k] = slot;
          counts[slot]! += 1;
          kept += 1;
          impostorCount += 1;
          continue;
        }
      }
      const threeD = params.threeD && !far;
      // Rule 6: the textured billboard replaces the blades only in 2D mode, and
      // only for a species whose texture is loaded. The 3D path ignores
      // `tree_texture`, and the preview's impostor stays a blade fan.
      const billboard = billboards !== null && billboards[species] != null;
      const depth = treeDepth(lod, params.detail, threeD, px);
      // A billboard template the kernel has not delivered yet (the flag moved
      // and the template set is still the previous one) falls back to blades.
      let slot = billboard ? this.lookup(species, 0, KIND_BILLBOARD, 0) : -1;
      if (slot < 0) {
        slot = threeD
          ? this.lookup(species, depth, KIND_3D, variant3dOf[i]!)
          : this.lookup(species, depth, KIND_2D, variantOf[i]!);
      }
      if (slot < 0) {
        slotOf[k] = 0xffff;
        continue;
      }
      slotOf[k] = slot;
      counts[slot]! += 1;
      kept += 1;
    }
    const afterBucket = performance.now();
    stats.phases.bucket = afterBucket - afterCull;

    // 4. Pack each bucket's 8 instance floats, then upload them (32 bytes a
    // tree; the species and variant stay in the CPU-side arrays).
    const offsets = this.bucketOffsets;
    let running = 0;
    for (let s = 0; s < BUCKET_SLOTS; s += 1) {
      offsets[s] = running;
      running += counts[s]!;
    }
    const floatsPer = TREE_INSTANCE_FLOATS;
    if (this.scratch.length < kept * floatsPer) {
      this.scratch = new Float32Array(Math.max(256, kept * 2) * floatsPer);
    }
    const scratch = this.scratch;
    const cursor = this.bucketCursor;
    cursor.fill(0);
    for (let k = 0; k < alive; k += 1) {
      const slot = slotOf[k]!;
      if (slot === 0xffff) continue;
      const target = (offsets[slot]! + cursor[slot]!) * floatsPer;
      cursor[slot]! += 1;
      const base = survivors[k]! * stride;
      // Position, scale, jitter and tilt: the record's first 8 floats, which
      // is exactly the instance layout the shader reads.
      scratch[target] = records[base]!;
      scratch[target + 1] = records[base + 1]!;
      scratch[target + 2] = records[base + 2]!;
      scratch[target + 3] = records[base + 3]!;
      scratch[target + 4] = records[base + 4]!;
      scratch[target + 5] = records[base + 5]!;
      scratch[target + 6] = records[base + 6]!;
      scratch[target + 7] = records[base + 7]!;
    }
    const afterPack = performance.now();
    stats.phases.pack = afterPack - afterBucket;
    let uploaded = 0;

    for (let s = 0; s < TEMPLATE_SLOTS; s += 1) {
      const template = this.slots[s];
      if (!template) continue;
      const n = counts[s]!;
      template.drawCount = n;
      if (n === 0) continue;
      gl.bindVertexArray(template.vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, template.instanceBuffer);
      if (template.instanceCapacity < n) {
        template.instanceCapacity = Math.max(n, template.instanceCapacity * 2);
        gl.bufferData(gl.ARRAY_BUFFER, template.instanceCapacity * floatsPer * 4, gl.DYNAMIC_DRAW);
      }
      const from = offsets[s]! * floatsPer;
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, scratch.subarray(from, from + n * floatsPer));
      uploaded += n * floatsPer * 4;
      stats.buckets[s] = n;
      stats.instances += n;
      stats.triangles += (template.indexCount / 3) * n;
      stats.drawCalls += 1;
    }
    for (const bucket of this.impostorBuckets) bucket.drawCount = 0;
    if (impostors) {
      for (let layer = 0; layer < IMPOSTOR_BUCKETS; layer += 1) {
        const s = TEMPLATE_SLOTS + layer;
        const n = counts[s]!;
        if (n === 0) continue;
        const bucket = this.impostorBucket(layer);
        if (!bucket) continue;
        bucket.drawCount = n;
        bucket.slot = this.bucketSlot(impostors, layer);
        gl.bindVertexArray(bucket.vao);
        gl.bindBuffer(gl.ARRAY_BUFFER, bucket.instanceBuffer);
        if (bucket.capacity < n) {
          bucket.capacity = Math.max(n, bucket.capacity * 2);
          gl.bufferData(gl.ARRAY_BUFFER, bucket.capacity * floatsPer * 4, gl.DYNAMIC_DRAW);
        }
        const from = offsets[s]! * floatsPer;
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, scratch.subarray(from, from + n * floatsPer));
        uploaded += n * floatsPer * 4;
        stats.buckets[s] = n;
        stats.instances += n;
        stats.triangles += 2 * n;
        stats.drawCalls += 1;
      }
    }
    stats.impostors = impostorCount;
    gl.bindVertexArray(null);
    const finished = performance.now();
    stats.phases.upload = finished - afterPack;
    stats.uploadBytes = uploaded;
    stats.cpuMs = finished - started;
    this.frameKey = frameKey;
    this.lastStats = { ...stats, buckets: { ...stats.buckets } };
    if (!skipDraw) this.drawUploaded(program, params);
    return stats;
  }

  /**
   * Draw the instance buffers the last `draw` uploaded, under `program` (the
   * lit pass and the shadow depth pass both call it, so the frame's cull and
   * upload are shared).
   */
  drawUploaded(program: Program, params: TreeDrawParams): void {
    if (this.templates.length === 0) return;
    const gl = this.gl;
    for (const template of this.templates) {
      if (template.drawCount === 0) continue;
      this.bindTemplateUniforms(program, template, params);
      gl.bindVertexArray(template.vao);
      gl.drawElementsInstanced(
        gl.TRIANGLES,
        template.indexCount,
        gl.UNSIGNED_INT,
        0,
        template.drawCount,
      );
    }
    gl.bindVertexArray(null);
  }

  /**
   * The (species, 3D variant) keys the layer's trees use (`impostorKey`): what
   * the impostor atlas bakes. Cached per chunked layer.
   */
  impostorKeys(layer: TreeLayer | null, sizes: readonly number[]): number[] {
    if (!layer || layer.count === 0) return [];
    const sizesKey = sizes.join(',');
    if (this.chunkedFor.layer !== layer || this.chunkedFor.sizes !== sizesKey || !this.chunked) {
      this.chunked = chunkLayer(layer, sizes);
      this.chunkedFor = { layer, sizes: sizesKey };
      this.frameKey = '';
    }
    const chunked = this.chunked;
    if (this.usedKeys.chunked === chunked) return this.usedKeys.keys;
    const seen = new Uint8Array(16);
    for (let i = 0; i < chunked.species.length; i += 1) {
      seen[impostorKey(chunked.species[i]! & 3, chunked.variant3d[i]! & 3)] = 1;
    }
    const keys: number[] = [];
    seen.forEach((flag, key) => {
      if (flag) keys.push(key);
    });
    this.usedKeys = { chunked, keys };
    return keys;
  }

  /** The 3D template an impostor of (species, variant) bakes from, or null. */
  impostorSource(species: number, variant: number): ImpostorBakeSource | null {
    for (const depth of IMPOSTOR_BAKE_DEPTHS) {
      const slot = this.lookup(species, depth, KIND_3D, variant);
      const template = slot >= 0 ? this.slots[slot] : null;
      if (!template?.vertexBuffer || !template.indexBuffer) continue;
      return {
        vertexBuffer: template.vertexBuffer,
        indexBuffer: template.indexBuffer,
        indexCount: template.indexCount,
        vertexFloats: TEMPLATE_VERTEX_FLOATS,
        bounds: template.bounds,
        crown: template.crown,
      };
    }
    return null;
  }

  /** The baked slot an atlas layer holds (any key drawing from it). */
  private bucketSlot(atlas: TreeImpostorAtlas, layer: number): ImpostorSlot | null {
    for (let key = 0; key < 16; key += 1) {
      const slot = atlas.slotFor(key >> 2, key & 3);
      if (slot && slot.layer === layer) return slot;
    }
    return null;
  }

  /** The GL objects of impostor bucket `layer`, created on first use. */
  private impostorBucket(layer: number): ImpostorBucket | null {
    const gl = this.gl;
    while (this.impostorBuckets.length <= layer) {
      this.impostorBuckets.push({
        vao: null,
        instanceBuffer: null,
        capacity: 0,
        drawCount: 0,
        slot: null,
      });
    }
    const bucket = this.impostorBuckets[layer]!;
    if (bucket.vao) return bucket;
    if (!this.impostorQuad) {
      this.impostorQuad = gl.createBuffer();
      if (!this.impostorQuad) return null;
      gl.bindBuffer(gl.ARRAY_BUFFER, this.impostorQuad);
      gl.bufferData(
        gl.ARRAY_BUFFER,
        new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
        gl.STATIC_DRAW,
      );
    }
    bucket.vao = gl.createVertexArray();
    bucket.instanceBuffer = gl.createBuffer();
    if (!bucket.vao || !bucket.instanceBuffer) {
      if (bucket.vao) gl.deleteVertexArray(bucket.vao);
      if (bucket.instanceBuffer) gl.deleteBuffer(bucket.instanceBuffer);
      bucket.vao = null;
      bucket.instanceBuffer = null;
      return null;
    }
    bucket.capacity = 256;
    gl.bindBuffer(gl.ARRAY_BUFFER, bucket.instanceBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, bucket.capacity * TREE_INSTANCE_FLOATS * 4, gl.DYNAMIC_DRAW);
    // A new VAO needs its attributes bound for the impostor program.
    this.impostorProgramKey = '';
    return bucket;
  }

  /**
   * Draw the impostor buckets the last `draw` uploaded, under the impostor
   * program (`TREE_IMPOSTOR_VERTEX`/`_FRAGMENT`); the atlas must be bound.
   */
  drawImpostors(program: Program, sizes: readonly number[]): void {
    const gl = this.gl;
    if (!this.impostorBuckets.some((bucket) => bucket.drawCount > 0)) return;
    if (this.impostorProgramKey !== program.key) {
      this.impostorProgramKey = program.key;
      const corner = program.attribute('aCorner');
      const perInstance = INSTANCE_ATTRIBUTES.map(
        ([name, size, offset]) => [program.attribute(name), size, offset] as const,
      );
      for (const bucket of this.impostorBuckets) {
        if (!bucket.vao) continue;
        gl.bindVertexArray(bucket.vao);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.impostorQuad);
        if (corner >= 0) {
          gl.enableVertexAttribArray(corner);
          gl.vertexAttribPointer(corner, 2, gl.FLOAT, false, 8, 0);
          gl.vertexAttribDivisor(corner, 0);
        }
        gl.bindBuffer(gl.ARRAY_BUFFER, bucket.instanceBuffer);
        for (const [location, size, offset] of perInstance) {
          if (location < 0) continue;
          gl.enableVertexAttribArray(location);
          gl.vertexAttribPointer(location, size, gl.FLOAT, false, TREE_INSTANCE_FLOATS * 4, offset);
          gl.vertexAttribDivisor(location, 1);
        }
      }
    }
    for (const bucket of this.impostorBuckets) {
      const slot = bucket.slot;
      if (bucket.drawCount === 0 || !slot || !bucket.vao) continue;
      const { centre, radius } = slot.bounds;
      gl.uniform3f(program.uniform('uImpostorCentre'), centre[0], centre[1], centre[2]);
      gl.uniform1f(program.uniform('uImpostorRadius'), radius);
      gl.uniform1f(program.uniform('uImpostorLayer'), slot.layer);
      gl.uniform1f(program.uniform('uTreeSize'), sizes[slot.species] ?? 1);
      const crown = slot.crown;
      gl.uniform3f(
        program.uniform('uCrownCentre'),
        crown?.centre[0] ?? 0,
        crown?.centre[1] ?? 0,
        crown?.centre[2] ?? 0,
      );
      gl.uniform3f(
        program.uniform('uCrownRadius'),
        crown?.radius[0] ?? 0,
        crown?.radius[1] ?? 0,
        crown?.radius[2] ?? 0,
      );
      gl.bindVertexArray(bucket.vao);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, bucket.drawCount);
    }
    gl.bindVertexArray(null);
  }

  /** Bind the template and instance attributes to the program's locations. */
  private bindAttributes(program: Program): void {
    const gl = this.gl;
    const locate = (attributes: readonly (readonly [string, number, number])[]) =>
      attributes.map(([name, size, offset]) => [program.attribute(name), size, offset] as const);
    const perVertex = locate(TEMPLATE_ATTRIBUTES);
    const perInstance = locate(INSTANCE_ATTRIBUTES);
    const vertexStride = TEMPLATE_VERTEX_FLOATS * 4;
    const instanceStride = TREE_INSTANCE_FLOATS * 4;
    // The VAOs keep the previous program's state. The lit and depth programs
    // need not agree on locations (Firefox packs the depth program's fewer
    // attributes densely, so its instanced aPos lands on the lit aNormal's
    // slot), so a location this program does not use is disabled and a
    // per-vertex one gets its divisor reset — a stale divisor of 1 reads the
    // template buffer per instance, out of range, and WebGL drops the draw.
    const used = new Set(
      [...perVertex, ...perInstance].map(([location]) => location).filter((l) => l >= 0),
    );
    const stale = this.enabledLocations.filter((location) => !used.has(location));
    this.enabledLocations = [...used];
    for (const template of this.templates) {
      gl.bindVertexArray(template.vao);
      for (const location of stale) gl.disableVertexAttribArray(location);
      gl.bindBuffer(gl.ARRAY_BUFFER, template.vertexBuffer);
      for (const [location, size, offset] of perVertex) {
        if (location < 0) continue;
        gl.enableVertexAttribArray(location);
        gl.vertexAttribPointer(location, size, gl.FLOAT, false, vertexStride, offset);
        gl.vertexAttribDivisor(location, 0);
      }
      gl.bindBuffer(gl.ARRAY_BUFFER, template.instanceBuffer);
      for (const [location, size, offset] of perInstance) {
        if (location < 0) continue;
        gl.enableVertexAttribArray(location);
        gl.vertexAttribPointer(location, size, gl.FLOAT, false, instanceStride, offset);
        gl.vertexAttribDivisor(location, 1);
      }
    }
    gl.bindVertexArray(null);
  }

  dispose(): void {
    this.disposeTemplates();
    const gl = this.gl;
    for (const bucket of this.impostorBuckets) {
      if (bucket.vao) gl.deleteVertexArray(bucket.vao);
      if (bucket.instanceBuffer) gl.deleteBuffer(bucket.instanceBuffer);
    }
    this.impostorBuckets = [];
    if (this.impostorQuad) gl.deleteBuffer(this.impostorQuad);
    this.impostorQuad = null;
    this.chunked = null;
    this.chunkedFor = { layer: null, sizes: '' };
  }

  private disposeTemplates(): void {
    const gl = this.gl;
    for (const template of this.templates) {
      if (template.vao) gl.deleteVertexArray(template.vao);
      if (template.vertexBuffer) gl.deleteBuffer(template.vertexBuffer);
      if (template.indexBuffer) gl.deleteBuffer(template.indexBuffer);
      if (template.instanceBuffer) gl.deleteBuffer(template.instanceBuffer);
    }
    this.templates = [];
    this.slots.fill(null);
    this.resolvedSlots.fill(-2);
    this.lastStats = null;
    this.frameKey = '';
  }
}
