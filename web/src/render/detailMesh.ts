/**
 * The adaptive detail mesh (the renderer's terrain quadtree, terrain.md rule 5).
 *
 * The renderer does not draw a fixed grid: every cell quad recurses while its
 * projected area exceeds **FrTextureSize** px² and the recursion depth is below
 * **FrTextureDepth** (the Detail level's two knobs — despite the names they are
 * the terrain *geometry* criteria, docs/architecture.md rule 7). Each split adds four
 * edge midpoints and the centre, interpolating the corner fields, and every new
 * vertex gets
 *
 *  - a z kick `rand_s8(seed) · T[depth] · edge / 250000` (docs/architecture.md rule 5),
 *  - a horizontal jitter `rand_s8(ftol(seed·0.9864213579)) · edge / 750` when
 *    HorizontalDeformation is on,
 *  - a zone-picker elevation dither `((rand_s8(seed)·30 >> 6) · Dither) >> 8`
 * that breaks the tree/snow zone bands into flecks.
 *
 * The leaves are two triangles on the c0–c3 diagonal (terrain.md rule 6), and
 * each is shaded flat from its own facet normal — which is why the renderer's
 * cliff faces are a fine, high-contrast grain rather than a few big facets.
 *
 * The static mesh in `terrainMesh.ts` can only subdivide uniformly (4 samples
 * per cell), so a near-field cell gets 7.5 m facets where the renderer gets
 * 0.5 m. This module builds the real quadtree per final render instead: the
 * output is a non-indexed triangle list (three vertices per triangle, so the
 * per-leaf normal / water class / specular terms can be `flat` varyings), a few
 * hundred thousand triangles for
 * an 800×600 frame.
 *
 * Vertex layout (`DETAIL_VERTEX_FLOATS`): world x, y, z, the zone-picker
 * elevation, the interpolated per-point irregularity noise, the leaf's
 * subdivision factor,
 * the leaf triangle's own facet normal (docs/architecture.md rule 4: the renderer shades
 * each leaf flat from its triangle's facet normal — the screen-space derivative
 * of a 1–3 px facet is not that normal, it straddles the neighbours), the
 * leaf triangle's water/beach class (`waterClass`: 0 = land, 0x32 = a beach
 * candidate, 0x33–0x37 = the water slot  picked) packed with the
 * quad's **self-shadow magnitude** (docs/architecture.md rule 8: the tri-1 three-corner
 * average the renderer's quadtree builds, flat over the leaf — 0, or
 * `(rand&15)+16` averaged; `packLeafWater`), the leaf quad's valley term `[0xe]`
 * (`leafFields.ts`, flat per leaf) and the two **specular terms** per triangle
 * ('s `R·V` and 's sky-reflection facing;
 * computes them once per triangle from its facet normal and the view from
 * corner 1, so a 200 px facet gets one highlight, not a per-pixel one) packed
 * into one float (`packSpecular`).
 *
 * The shadow magnitude and the shade byte are per **quad** (the renderer
 * computes them once, in the tri-1 block); the water class, the normal and the
 * specular terms are per triangle (a quad folded across the diagonal can have
 * one culled and one visible triangle, and the visible triangle's facet is what
 * the specular lights).
 *
 * The two packed slots keep the stride at 12 floats (48 B) after NF1 added its
 * three values (14 floats / 56 B, 840 MB at the 5 M-triangle budget). The
 * self-shadow is an exact integer in the water class's low 5 bits; `R·V` and
 * the sky facing are quantised to 15 and 9 bits, which is below the fragment's
 * own byte quantisation (see `packSpecular`).
 */
import type { Vec3 } from './camera';
import { boxInFrustum } from './camera';
import {
  averageHash2,
  averageHash4,
  cornerHash,
  isZoneSlot,
  jitterDraw,
  midpointDither,
  splitKick,
  zoneElevationTable,
  randS8,
} from './detail';
import { valleyTerm, type ValleyInputs } from './leafFields';
import { TerrainSurface, steepKickScale, type SurfaceParams } from './terrainSurface';
import type { TerrainGrid } from '@/scene/terrain';

/**
 * Floats per vertex: position (3), zone elevation, interpolated noise, subdivision,
 * normal (3), water class + self-shadow (packed), valley term, specular `R·V`
 * + sky facing (packed).
 */
export const DETAIL_VERTEX_FLOATS = 12;

/** Bytes per detail vertex (one non-indexed triangle is three of them). */
export const DETAIL_VERTEX_BYTES = DETAIL_VERTEX_FLOATS * 4;

/**
 * Bits the leaf's water/beach class is shifted by to carry the quad's
 * self-shadow magnitude: `aLeafWater = class·32 + shadow`.
 *
 * The water class is an exact integer (0, 0x32, 0x33–0x37), the shadow
 * magnitude is 0..31 ('s three-corner average of 0 or
 * `(rand&15)+16`), so the packed value is ≤ 1791 — exact in f32, and the
 * vertex shader recovers `floor(v/32)` and `v − 32·class` bit-exactly.
 */
export const WATER_SHADOW_STRIDE = 32;

/**
 * Steps of the two specular terms packed into `aLeafSpec`:
 * `aLeafSpec = spec·512 + facing`, with
 * `spec = round(32767·R·V) ∈ 0..32767` and `facing = round(511·f) ∈ 0..511`.
 * The odd ranges keep 1.0 representable (a flat water surface seen from above
 * has exactly `f = 1`, docs/architecture.md rule 9).
 *
 * The packed value is ≤ 2^24 − 1, the largest integer an f32 holds exactly, so
 * the attribute crosses the buffer exactly. The fragment quantises both terms
 * to a byte anyway (`floor(256·pow(d, sharpness))` and
 * `floor(128·pow(f, sharpness/20))`): at the largest sharpness in the reference
 * scenes (100) the 15-bit `R·V` step moves that byte by at most one level, and
 * the 9-bit facing step by at most two — below the renderer's own f64-vs-f32
 * `pow` noise, so the packing is lossless where the frame can see it. Eight-bit
 * steps would move a sharpness-100 highlight by ~30 levels, which is why `R·V`
 * gets 15.
 */
export const SPEC_RV_STEPS = 32767;
export const SPEC_FACING_STEPS = 511;

/** `aLeafWater`: the leaf triangle's water class plus the quad's self-shadow. */
export function packLeafWater(waterClass: number, selfShadow: number): number {
  return waterClass * WATER_SHADOW_STRIDE + selfShadow;
}

/** The inverse of `packLeafWater`: `[waterClass, selfShadow]`. */
export function unpackLeafWater(packed: number): [number, number] {
  const waterClass = Math.floor(packed / WATER_SHADOW_STRIDE);
  return [waterClass, packed - waterClass * WATER_SHADOW_STRIDE];
}

/** `aLeafSpec`: the triangle's `R·V` and sky-reflection facing in one float. */
export function packSpecular(specDot: number, glint: number): number {
  const spec = Math.min(SPEC_RV_STEPS, Math.max(0, Math.round(specDot * SPEC_RV_STEPS)));
  const facing = Math.min(SPEC_FACING_STEPS, Math.max(0, Math.round(glint * SPEC_FACING_STEPS)));
  return spec * (SPEC_FACING_STEPS + 1) + facing;
}

/** The inverse of `packSpecular`: `[R·V, sky facing]`. */
export function unpackSpecular(packed: number): [number, number] {
  const stride = SPEC_FACING_STEPS + 1;
  const spec = Math.floor(packed / stride);
  return [spec / SPEC_RV_STEPS, (packed - spec * stride) / SPEC_FACING_STEPS];
}

/**
 * The default triangle budget for one detail-mesh build (`buildDetailMesh`'s
 * `maxTriangles`).
 *
 * The renderer quadtree has no cap: `FrTextureSize 3` at 800×600 asks for
 * 9,326,176 triangles, a 1.57 GB vertex buffer that the driver refuses to
 * allocate (`INVALID_VALUE`). The guard in `buildDetailMesh` emits a coarser
 * leaf once the budget is spent, so an extreme setting degrades instead of
 * failing.
 *
 * 5,000,000 comes from the measured counts at 800×600. The built-in presets
 * need at most Ultra's 1,769,260 (the largest passing preset, so the Ultra
 * frame stays exact); a close-ground camera can legitimately need more —
 * `3d_trees.v4s` (FrTextureSize 10 / depth 8, camera z = 19 m)
 * builds 4,869,630 triangles at 800×600 (700 MB at this layout's 48 B per
 * vertex) and renders correctly, while the pathological `FrTextureSize 3` case
 * wants 9,326,176 (1.34 GB) and still degrades. 5 M caps at 720 MB, below that
 * failure and above the measured legitimate 1× frame.
 *
 * A final render is drawn in tiles (`DEFAULT_FINAL_TILE_LIMIT`, 800 px), and
 * each tile builds its own mesh from its sub-frustum, so this budget is per
 * tile rather than per frame. A 2× AA frame is therefore four 800×600 tiles
 * (the 1× frame's density each), measured at 0.83–2.11 M triangles each,
 * instead of one 1600×1200 build that closes to the cap. Larger frames get more
 * tiles, not a larger budget; the 2048×1536 baselines do not need a multi-GB
 * allocation.
 *
 * The final render does **not** coarsen a tile that exceeds the budget: a
 * 2× AA 1920×1080 Ultra frame (`mountain7.v4s`) needs 8–12 M
 * triangles in several of its 800 px tiles, and a capped build came out with
 * whole distant mountains as unsubdivided 30 m quads. `buildDetailMeshes`
 * streams the same quadtree in batches that each fit this budget, so the
 * geometry is exact and only one buffer is live (`DetailMeshBuffer.upload` is
 * called per batch). The cap below still bounds that one buffer.
 *
 * The single-buffer `buildDetailMesh` keeps the budget as a hard cap: each
 * visible cell costs at least its two leaf triangles (skipping it would leave a
 * hole), so it reserves those first and spends only the rest on splits, and a
 * tile whose cell floor is already above the budget is built at its floor
 * instead — unless the caller passes `rejectOverBudget` and takes `overBudget`.
 */
export const DEFAULT_DETAIL_TRIANGLE_BUDGET = 5_000_000;

/**
 * The largest detail vertex buffer the renderer will allocate: the budget's
 * bytes plus a 1 % margin (a leaf is emitted whole, and a caller may pass a
 * budget a little above the default).
 */
export const DETAIL_BUFFER_LIMIT_BYTES = Math.ceil(
  DEFAULT_DETAIL_TRIANGLE_BUDGET * 3 * DETAIL_VERTEX_BYTES * 1.01,
);

/** True when a detail vertex buffer of `byteLength` may be uploaded. */
export function fitsDetailBuffer(
  byteLength: number,
  limitBytes = DETAIL_BUFFER_LIMIT_BYTES,
): boolean {
  return byteLength <= limitBytes;
}

/**
 * : a grid corner's material depth-bias code (record field `0xd`,
 * b6-shading §1). Water slots 0x33–0x37 → `−0x7594 − (hash & 0xff)`
 * (−30355..−30100), beach 0x32 → `−0x7544 − (hash & 0xf)` (−30035..−30020),
 * everything else `(hash & 0x1ff) − 0x74cc` (−29900..−29389); `hash` is the
 * corner's `cornerHash(col, row)` — the same call as the corner hash above,
 * whose low 16 bits are the second LCG draw's `s >> 16` (not the bare
 * `positionHash`). The subdivision averages it and the leaf tests it, so
 * water/land boundaries resolve per leaf, not per cell.
 */
export function depthBiasCode(slot: number, hash: number): number {
  if (slot >= 0x33 && slot <= 0x37) return -0x7594 - (hash & 0xff);
  if (slot === 0x32) return -0x7544 - (hash & 0xf);
  return (hash & 0x1ff) - 0x74cc;
}

/**
 * True when a colour map contains a water/beach slot (0x32–0x37). A build over
 * a map with none of them cannot produce a water or beach leaf (a land corner
 * code is −29900..−29389 and the midpoint dither cannot cross −30000 at the
 * Dither values this test admits), so `DetailQuadtree` skips the per-leaf water
 * classification and the code arithmetic for the whole build.
 */
function colorMapHasWater(map: Uint8Array): boolean {
  for (let index = 0; index < map.length; index += 1) {
    const slot = map[index]!;
    if (slot >= 0x32 && slot <= 0x37) return true;
  }
  return false;
}

/** : a corner / triangle is water when its code is below −0x7562. */
const WATER_CODE = -0x7562;
/**  / : below −30000 a midpoint halves its kick and a leaf is beach. */
const SHORE_CODE = -30000;

/**
 * : the water slot a leaf triangle's tilt (whole degrees, before the
 * waves) picks — water1 when flat, water3 from 11°, water4 from 26°, water5
 * from 46°. On the flat branch the renderer draws **once** from the render LCG
 * and bumps to water2 for `draw <= -0x60`, i.e. 33 of the 256 byte values =
 * 12.9 % — the measured
 * water2 *area* fraction is 13.3 % (docs/architecture.md rule 10, W1). The renderer's
 * draw is the first draw after the last subdivision re-seed, a hash of the
 * last edge; VistaScape hashes the leaf triangle instead (see `waterClass`),
 * because its tiled quadtree does not reproduce the emission order. The rate
 * is what the render shows.
 */
export function waterSlotByAngle(angle: number, draw: number): number {
  if (angle >= 0x2e) return 0x37;
  if (angle >= 0x1a) return 0x36;
  if (angle >= 0xb) return 0x35;
  return draw <= -0x60 ? 0x34 : 0x33;
}

/** C integer division by a power of two, truncating toward zero (keeps −0). */
function truncDiv(value: number, divisor: number): number {
  return Math.trunc(value / divisor);
}

/** One cell rectangle of a visible chunk: `[col0, col1)` × `[row0, row1)`. */
export interface DetailChunkRect {
  col0: number;
  row0: number;
  col1: number;
  row1: number;
}

export interface DetailMeshInputs {
  grid: TerrainGrid;
  /** Per-sample colour slots, `(w+2)·(h+2)` row-major — water corners wave. */
  colorMap: Uint8Array | null;
  /** Per-sample wave heights, or null when the waves are off. */
  wave: Float32Array | null;
  wavesOn: boolean;
  /**
   * The shade map (`shade | shadowed<<8 | tree stamp<<9`, `(w+2)·(h+2)`), or
   * null. Only its self-shadow bit `0x100` is read: the quad's three-corner
   * magnitude is what the shader uses for the penumbra on the adaptive mesh
   * (docs/architecture.md rule 8).
   */
  shadeMap?: Uint16Array | null;
  /**
   * The unit vector toward the sun (docs/architecture.md rule 1). The specular terms are
   * computed per triangle in the builder, from its facet normal and the view
   * from corner 1 ( evaluates them in each triangle's block).
   */
  sun: Vec3;
  /**
   * The wave height at any world position (`wave.ts`), or null when the waves
   * are off. The renderer evaluates it at every leaf corner, so the water
   * surface keeps its ripple at the leaf scale instead of becoming the
   * bilinear interpolation of the 30 m grid samples.
   */
  waveHeightAt?: ((x: number, y: number) => number) | null;
  dx: number;
  dy: number;
  verticalScale: number;
  /** FrTextureSize: the projected-area floor in px². */
  size: number;
  /** FrTextureDepth: the recursion depth cap. */
  depthCap: number;
  /** The 8-entry roughness gain table (`roughnessTable`). */
  roughness: readonly number[];
  horizontalDeformation: boolean;
  /** The scene's Dither (the zone elevation noise amplitude). */
  dither: number;
  /**
   * Per-colour-slot roughness attributes (`attributes.roughness`, 0..255).
   * Every subdivision displacement is scaled by the quad's corner
   * roughness / 100 (`amp`), and the grid-corner jitter by the corner's own.
   * Omitted or all 100 = the reference scenes' uniform behaviour.
   */
  slotRoughness?: Uint8Array | null;
  /** LightingRoughness: the per-leaf shade noise amplitude. */
  irregularity: number;
  /**
   * Enhanced only (`continuousLod`): carry the irregularity as a smooth
   * per-grid-point field the rasteriser interpolates, instead of the Classic
   * per-leaf value that is flat across each leaf. Omitted/false = Classic.
   */
  smoothNoise?: boolean;
  /**
   * Enhanced only (the scene's `smooth_shading` flag): emit per-vertex smooth
   * normals of the *displaced* mesh (`smoothNormals`, one vec3 per vertex —
   * the average of the incident leaf facets, kicks and jitter included), so
   * smooth shading shades the subdivided surface instead of the coarse
   * heightfield. Omitted/false keeps the 12-float vertex layout alone.
   */
  smoothShading?: boolean;
  /**
   * Enhanced only (`smoothTerrain`, the scene's `surface_smoothness`): the
   * sub-cell surface is the monotone bicubic of `terrainSurface.ts` instead of
   * linear. A split's new vertex sits on that surface at its (jittered)
   * position plus the mean of its parents' accumulated kicks plus its own
   * kick, damped on steep faces; a jittered grid corner re-samples the surface
   * (the jitter is tangential). Implies `smoothShading`, whose normals then
   * take the analytic surface gradient plus the displaced detail's averaged
   * gradient. Omitted/null = the Classic linear midpoints, byte for byte.
   */
  surface?: SurfaceParams | null;
  /**
   * The zone picker's inputs, for the canonical per-slot elevation table
   * (, `zoneElevationTable`). Omitted falls back to the real
   * elevation for every corner.
   */
  zoneLines?: { minElev: number; maxElev: number; treeLine: number; snowLine: number } | null;
  /**
   * The valley term's parameters (, `leafFields.ts`): the leaf zone
   * picker shifts the snow/tree tests by it. Omitted = no valley term.
   */
  valley?: ValleyInputs | null;
  camera: Vec3;
  /** The focal factor (mm) and the square frame's side (px). */
  factor: number;
  maxdim: number;
  planes: Float32Array;
  /**
   * A final-render tile's sub-frustum. When set, a sub-quad whose padded bounds
   * lie entirely outside it is skipped instead of built — the visible leaves
   * are unchanged (the test is conservative), but a cell the tile shows only a
   * sliver of does not pay for its whole quadtree. Omitted for full-frame
   * builds.
   */
  clipPlanes?: Float32Array | null;
  renderRange: number;
  bbox: readonly [number, number, number, number, number];
  /** The cells of the chunks that survived the chunk-level cull. */
  chunks: readonly DetailChunkRect[];
  /**
   * A hard stop for pathological cameras (the renderer has no such guard).
   * Defaults to `DEFAULT_DETAIL_TRIANGLE_BUDGET`; see there for the measured
   * value and why it is what it is.
   */
  maxTriangles?: number;
  /**
   * When the one-leaf-per-cell floor alone is above `maxTriangles`, build
   * nothing and report `overBudget` instead of raising the cap to the floor.
   * Off by default: the build stops at the floor. Only `buildDetailMesh` reads
   * it — the final render streams batches (`buildDetailMeshes`), so the floor
   * is spread over batches instead of rejected.
   */
  rejectOverBudget?: boolean;
}

/**
 * How one builder input enters the mesh's cache key (`detailMeshKey`):
 *
 *  - `value`: serialised by value (typed arrays element by element);
 *  - `identity`: a large buffer whose producer never mutates it in place, keyed
 *    by object identity;
 *  - `derived`: a pure function of inputs that are already in the key.
 */
export type DetailKeyRule = 'value' | 'identity' | 'derived';

/**
 * Every `DetailMeshInputs` field and how it is keyed. The mapped type makes
 * this exhaustive: a field added to the builder's inputs is a type error here
 * until it is classified, so the key cannot silently leave out a geometry input
 * again (the Large/Small texture roughness gains once were).
 */
export const DETAIL_MESH_KEY_RULES: {
  readonly [K in keyof DetailMeshInputs]-?: DetailKeyRule;
} = {
  grid: 'identity',
  colorMap: 'identity',
  wave: 'identity',
  wavesOn: 'value',
  // The self-shadow magnitudes come from the map's flag bits; a rebuilt map is
  // a new buffer.
  shadeMap: 'identity',
  sun: 'value',
  // A closure over the wave field (`wave`, whose identity carries its phase)
  // and the document's wave settings, which recompute that field.
  waveHeightAt: 'derived',
  dx: 'value',
  dy: 'value',
  verticalScale: 'value',
  size: 'value',
  depthCap: 'value',
  roughness: 'value',
  horizontalDeformation: 'value',
  dither: 'value',
  slotRoughness: 'value',
  irregularity: 'value',
  smoothNoise: 'value',
  smoothShading: 'value',
  surface: 'value',
  zoneLines: 'value',
  valley: 'value',
  camera: 'value',
  factor: 'value',
  maxdim: 'value',
  planes: 'value',
  clipPlanes: 'value',
  renderRange: 'value',
  bbox: 'value',
  // The chunk-level cull of the chunk bounds (grid, dx, dy, verticalScale)
  // against camera, planes, renderRange and bbox — all keyed.
  chunks: 'derived',
  maxTriangles: 'value',
  rejectOverBudget: 'value',
};

/** The builder's inputs minus the derived chunk list (what a key is taken from). */
export type DetailMeshKeyInputs = Omit<DetailMeshInputs, 'chunks'> &
  Partial<Pick<DetailMeshInputs, 'chunks'>>;

const DETAIL_KEY_FIELDS = Object.keys(DETAIL_MESH_KEY_RULES) as (keyof DetailMeshInputs)[];
const detailObjectIds = new WeakMap<object, number>();
let nextDetailObjectId = 1;

function detailObjectId(value: unknown): number {
  if (typeof value !== 'object' || value === null) return 0;
  let id = detailObjectIds.get(value);
  if (id === undefined) {
    id = nextDetailObjectId;
    nextDetailObjectId += 1;
    detailObjectIds.set(value, id);
  }
  return id;
}

/**
 * The identity of a detail-mesh build: every builder input that shapes the
 * mesh, per `DETAIL_MESH_KEY_RULES`. Two builds with equal keys produce the
 * same vertices. `scope` separates meshes that live in different buffers or
 * tiles.
 */
export function detailMeshKey(inputs: DetailMeshKeyInputs, scope = ''): string {
  const parts: unknown[] = [scope];
  for (const field of DETAIL_KEY_FIELDS) {
    const rule = DETAIL_MESH_KEY_RULES[field];
    if (rule === 'derived') continue;
    const value = inputs[field];
    if (rule === 'identity') parts.push(detailObjectId(value));
    else if (value === undefined) parts.push(null);
    else if (ArrayBuffer.isView(value)) parts.push(Array.from(value as Float32Array));
    else parts.push(value);
  }
  return JSON.stringify(parts);
}

export interface DetailMesh {
  /** Interleaved vertices (`DETAIL_VERTEX_FLOATS` floats each). */
  vertices: Float32Array;
  /** Vertices written; `count / 3` triangles. */
  count: number;
  /**
   * The byte cap this build respected: the budget's bytes, raised only when
   * the unavoidable one-leaf-per-cell floor is above it. `DetailMeshBuffer`
   * takes it as its upload limit, so a mesh the builder produced is never
   * rejected by the buffer's default cap.
   */
  maxBytes: number;
  /**
   * True when `rejectOverBudget` was set and the floor (`2 · visible cells`)
   * is above the budget: nothing was built (`count` is 0).
   */
  overBudget?: boolean;
  /**
   * True when the budget stopped a recursion before its natural leaf, so part
   * of this mesh is coarser than `FrTextureSize` asks. The final render does
   * not use a truncated mesh: it streams the same build through
   * `buildDetailMeshes`, whose batches have no per-build cap.
   */
  truncated?: boolean;
  /** The unavoidable floor: two triangles per candidate cell. */
  floorTriangles?: number;
  /**
   * Per-vertex smooth normals of the **displaced** mesh (x, y, z per vertex,
   * normalized): the average of the facet normals of every triangle incident
   * to the vertex's grid point, kicks and jitter included. Present only when
   * the build ran with `smoothShading`; the renderer uploads it beside
   * `vertices` and the shader's `SMOOTH_SHADING` branch shades from it. This
   * is what makes smooth shading follow the subdivided surface — the
   * in-shader heightfield normal misses the subdivision kicks entirely (and
   * its central difference flattens by the subdivision factor), which reads as
   * "the shadows disappear" on detail scenes.
   */
  smoothNormals?: Float32Array;
}

/**
 * Offsets of a corner's fields inside one `CORNER_STRIDE`-long arena record:
 *
 *  - `GX`/`GY`: un-jittered grid position (col, row) as floats;
 *  - `X`/`Y`: world position (the horizontal jitter applied);
 *  - `Z`: world elevation, including the surface-detail kick. The wave is *not*
 *    in it: the renderer adds the wave to the leaf's own corner copies in
 *    , after the subdivision (docs/architecture.md rule 8);
 *  - `CODE`: the material depth-bias code (record field `0xd`, `depthBiasCode`);
 *  - `ZONE`: the elevation the leaf zone picker bands (base + the
 *    dither);
 *  - `SLOT`: the colour slot whose roughness attribute scales the displacements;
 *  - `HASH`: field 0x10, the corner hash (`cornerHash`); midpoints carry their
 *    seed;
 *  - `VALLEY`: `[0xe]`, the valley term, integer-averaged at
 *    midpoints.
 *  - `SHADOW`: field 0xa, the self-shadow magnitude (0, or `(rand&15)+16` from
 *    the shade map's `0x100` bit at a grid corner;  interpolates it
 *    with the same truncating averages as the valley term, which is the
 *    penumbra ramp).
 *  - `DIST`: the corner's distance to the camera. It never changes once the
 *    corner exists, and `projectedSize` needs it at every node the corner
 *    bounds; caching it turns four `Math.hypot`s per node into four loads
 *    (same inputs, same `hypot`, so the sum is bit-identical).
 */
const CORNER_GX = 0;
const CORNER_GY = 1;
const CORNER_X = 2;
const CORNER_Y = 3;
const CORNER_Z = 4;
const CORNER_CODE = 5;
const CORNER_ZONE = 6;
const CORNER_SLOT = 7;
const CORNER_HASH = 8;
const CORNER_VALLEY = 9;
const CORNER_DIST = 10;
const CORNER_SHADOW = 11;
const CORNER_NOISE = 12;
/**
 * The vertex's accumulated subdivision displacement above the smooth surface
 * (`surface` builds only): 0 at a grid corner, the mean of the parents' plus
 * the split's own kick at a midpoint or centre.
 */
const CORNER_DETAIL = 13;
const CORNER_STRIDE = 14;

/**
 * A quad corner, stored as a `CORNER_STRIDE`-slot record in a `Float64Array`
 * and addressed by an integer handle. This started as one object per corner
 * (`{ gx, gy, x, y, z, code, zone, slot, hash, valley }`), but a close camera
 * splits ~2.4 M quads and five corners per split is ~12 M allocations per
 * frame; the arena makes a split five integer bumps instead. A `Float64Array`
 * keeps every value bit-exact (the vertex sink is what rounds to f32), so the
 * emitted mesh is byte-identical to the object version.
 *
 * **Lifetime discipline — LIFO.** A corner is live from the split that creates
 * it until the split's four child quads are done; `mark()` before allocating
 * the five corners, `release(mark)` after the last child returns. Both callers
 * obey this (the recursive `buildDetailMesh` and `PreviewDetailBuilder`'s
 * explicit stack, which pushes a release frame under the four child frames).
 * Because a subtree releases before its parent, the live set is only the
 * five corners of each ancestor queued below the walk plus the pending
 * sibling quads' own corners — O(depth · 5 + 4) corners, tens of KB, never a
 * per-frame high-water mark. The backing array therefore stays small; it grows
 * by doubling only if a caller breaks the discipline.
 */
class CornerArena {
  data: Float64Array;
  /** Live corners: a stack pointer, not the capacity. */
  private live = 0;

  constructor(capacity: number) {
    this.data = new Float64Array(Math.max(1, capacity) * CORNER_STRIDE);
  }

  /** The current stack pointer: the value to pass to `release` later. */
  mark(): number {
    return this.live;
  }

  /** Drop every corner allocated since `mark` (LIFO: nothing live may point at them). */
  release(mark: number): void {
    this.live = mark;
  }

  /** Allocate one corner and return its handle. Re-`alloc` before reading `data`. */
  alloc(): number {
    const index = this.live;
    this.live = index + 1;
    if (this.live * CORNER_STRIDE > this.data.length) {
      const next = new Float64Array(this.data.length * 2);
      next.set(this.data);
      this.data = next;
    }
    return index;
  }
}

/** -style 32-bit mixer (the shader's `hashU`). */
function hashU(value: number): number {
  let x = value >>> 0;
  x = (x ^ (x >>> 16)) >>> 0;
  x = Math.imul(x, 0x7feb352d) >>> 0;
  x = (x ^ (x >>> 15)) >>> 0;
  x = Math.imul(x, 0x846ca68b) >>> 0;
  x = (x ^ (x >>> 16)) >>> 0;
  return x;
}

/** One  draw: bits 16..23 as −128..127. */
function rnd(seed: number): number {
  return (hashU(seed) & 0xff) - 128;
}

/** A growable interleaved float buffer. */
class VertexSink {
  /** The live buffer (replaced when it grows); `emit` writes through it. */
  data: Float32Array;
  length = 0;

  constructor(initialVertices: number) {
    this.data = new Float32Array(Math.max(1, initialVertices) * DETAIL_VERTEX_FLOATS);
  }

  /** Make room for `vertices` more writes (`emit` writes through `data`). */
  reserve(vertices: number): void {
    const needed = (this.length + vertices) * DETAIL_VERTEX_FLOATS;
    if (needed <= this.data.length) return;
    let size = this.data.length * 2;
    while (size < needed) size *= 2;
    const next = new Float32Array(size);
    next.set(this.data.subarray(0, this.length * DETAIL_VERTEX_FLOATS));
    this.data = next;
  }

  finish(): Float32Array {
    const used = this.length * DETAIL_VERTEX_FLOATS;
    // Drop a large unused tail (an aggressive initial reservation or a doubling
    // that overshot) so the returned mesh does not pin the whole buffer.
    if (this.data.length > used * 1.5) return this.data.slice(0, used);
    return this.data.subarray(0, used);
  }

  /**
   * A view of the live vertices without dropping the (reusable) tail. The
   * streaming builder (`buildDetailMeshes`) hands it to the sink's callback and
   * overwrites it after the callback returns, so the caller must consume it
   * synchronously — the renderer uploads it before the next batch starts.
   */
  view(): Float32Array {
    return this.data.subarray(0, this.length * DETAIL_VERTEX_FLOATS);
  }

  /** Start a new batch in the same allocation (the streaming builder). */
  reset(): void {
    this.length = 0;
  }
}

/**
 * The smooth (Gouraud) normals of the **displaced** detail mesh: one normal
 * per emitted vertex, the average of the facet normals of every triangle
 * incident to the vertex's grid point.
 *
 * The sink is a triangle list with duplicated vertices, but a grid point
 * shared by adjacent leaves is emitted with bit-identical x/y floats (the same
 * deterministic kicks and jitter), so the pass groups the vertices by their
 * exact f32 x/y bits — no other mesh state is needed. Each triangle's facet
 * normal is already in the layout (slots 6..8, flat across its three
 * vertices), so the accumulation is six adds per triangle and the result
 * survives the sink's reuse (the output is its own array).
 *
 * With a smooth `surface` (Enhanced `smoothTerrain`) the normal is the
 * surface's **analytic** gradient at the vertex plus the averaged gradient of
 * the displacement above it (`z − S(x, y)`, the kicks and the waves) over the
 * incident triangles: the base shape shades as a smooth curve at any leaf
 * size, and the subdivision relief keeps its own shading on top.
 */
export function smoothVertexNormals(
  vertices: Float32Array,
  count: number,
  surface: TerrainSurface | null = null,
  dx = 1,
  dy = 1,
): Float32Array {
  if (surface) return surfaceVertexNormals(vertices, count, surface, dx, dy);
  const out = new Float32Array(count * 3);
  if (count === 0) return out;
  // f32(x/y) bits as exact group keys, nested so each lookup is two number-keyed
  // Map gets. The accumulator is a doubling Float64Array of [nx, ny, nz] rows.
  const scratch = new ArrayBuffer(4);
  const scratchF32 = new Float32Array(scratch);
  const scratchU32 = new Uint32Array(scratch);
  const bits = (value: number): number => {
    scratchF32[0] = value;
    return scratchU32[0]!;
  };
  const groups = new Map<number, Map<number, number>>();
  const owner = new Int32Array(count);
  let accCount = 0;
  let acc = new Float64Array(64 * 3);
  for (let v = 0; v < count; v += 1) {
    const at = v * DETAIL_VERTEX_FLOATS;
    const xb = bits(vertices[at]!);
    const yb = bits(vertices[at + 1]!);
    let byX = groups.get(xb);
    if (byX === undefined) {
      byX = new Map();
      groups.set(xb, byX);
    }
    let group = byX.get(yb);
    if (group === undefined) {
      if ((accCount + 1) * 3 > acc.length) {
        const next = new Float64Array(acc.length * 2);
        next.set(acc);
        acc = next;
      }
      group = accCount * 3;
      byX.set(yb, group);
      accCount += 1;
    }
    owner[v] = group;
  }
  // Every triangle adds its own facet normal to its three corners' groups.
  for (let v = 0; v < count; v += 3) {
    const at = v * DETAIL_VERTEX_FLOATS;
    const nx = vertices[at + 6]!;
    const ny = vertices[at + 7]!;
    const nz = vertices[at + 8]!;
    for (let k = 0; k < 3; k += 1) {
      const g = owner[v + k]!;
      acc[g] = (acc[g] ?? 0) + nx;
      acc[g + 1] = (acc[g + 1] ?? 0) + ny;
      acc[g + 2] = (acc[g + 2] ?? 0) + nz;
    }
  }
  for (let v = 0; v < count; v += 1) {
    const g = owner[v]!;
    const nx = acc[g]!;
    const ny = acc[g + 1]!;
    const nz = acc[g + 2]!;
    const length = Math.hypot(nx, ny, nz);
    if (length === 0) {
      out[v * 3] = 0;
      out[v * 3 + 1] = 0;
      out[v * 3 + 2] = 1;
    } else {
      out[v * 3] = nx / length;
      out[v * 3 + 1] = ny / length;
      out[v * 3 + 2] = nz / length;
    }
  }
  return out;
}

/** `smoothVertexNormals` over a smooth surface: analytic base + detail. */
function surfaceVertexNormals(
  vertices: Float32Array,
  count: number,
  surface: TerrainSurface,
  dx: number,
  dy: number,
): Float32Array {
  const out = new Float32Array(count * 3);
  if (count === 0) return out;
  const scratch = new ArrayBuffer(4);
  const scratchF32 = new Float32Array(scratch);
  const scratchU32 = new Uint32Array(scratch);
  const bits = (value: number): number => {
    scratchF32[0] = value;
    return scratchU32[0]!;
  };
  // Per group: [S, ∂S/∂x, ∂S/∂y, Σ∂D/∂x, Σ∂D/∂y, n] (world units).
  const ROW = 6;
  const groups = new Map<number, Map<number, number>>();
  const owner = new Int32Array(count);
  const sample = new Float64Array(3);
  let accCount = 0;
  let acc = new Float64Array(64 * ROW);
  for (let v = 0; v < count; v += 1) {
    const at = v * DETAIL_VERTEX_FLOATS;
    const x = vertices[at]!;
    const y = vertices[at + 1]!;
    const xb = bits(x);
    const yb = bits(y);
    let byX = groups.get(xb);
    if (byX === undefined) {
      byX = new Map();
      groups.set(xb, byX);
    }
    let group = byX.get(yb);
    if (group === undefined) {
      if ((accCount + 1) * ROW > acc.length) {
        const next = new Float64Array(acc.length * 2);
        next.set(acc);
        acc = next;
      }
      group = accCount * ROW;
      byX.set(yb, group);
      accCount += 1;
      surface.sample(x / dx, y / dy, sample);
      acc[group] = sample[0]!;
      acc[group + 1] = sample[1]! / dx;
      acc[group + 2] = sample[2]! / dy;
    }
    owner[v] = group;
  }
  // Each triangle's displacement plane, added to its three corners' groups.
  for (let v = 0; v < count; v += 3) {
    const a = v * DETAIL_VERTEX_FLOATS;
    const b = a + DETAIL_VERTEX_FLOATS;
    const c = b + DETAIL_VERTEX_FLOATS;
    const ga = owner[v]!;
    const gb = owner[v + 1]!;
    const gc = owner[v + 2]!;
    const e1x = vertices[b]! - vertices[a]!;
    const e1y = vertices[b + 1]! - vertices[a + 1]!;
    const e2x = vertices[c]! - vertices[a]!;
    const e2y = vertices[c + 1]! - vertices[a + 1]!;
    const det = e1x * e2y - e2x * e1y;
    if (!(Math.abs(det) > 1e-12)) continue;
    const da = vertices[a + 2]! - acc[ga]!;
    const e1d = vertices[b + 2]! - acc[gb]! - da;
    const e2d = vertices[c + 2]! - acc[gc]! - da;
    const gx = (e1d * e2y - e2d * e1y) / det;
    const gy = (e2d * e1x - e1d * e2x) / det;
    for (const g of [ga, gb, gc]) {
      acc[g + 3] = acc[g + 3]! + gx;
      acc[g + 4] = acc[g + 4]! + gy;
      acc[g + 5] = acc[g + 5]! + 1;
    }
  }
  for (let v = 0; v < count; v += 1) {
    const g = owner[v]!;
    const n = acc[g + 5]!;
    const gx = acc[g + 1]! + (n > 0 ? acc[g + 3]! / n : 0);
    const gy = acc[g + 2]! + (n > 0 ? acc[g + 4]! / n : 0);
    const length = Math.hypot(gx, gy, 1);
    out[v * 3] = -gx / length;
    out[v * 3 + 1] = -gy / length;
    out[v * 3 + 2] = 1 / length;
  }
  return out;
}

/** A growable list of `[col, row]` cells, flattened. */
export class CellList {
  private data = new Int32Array(2048);
  count = 0;

  push(col: number, row: number): void {
    const at = this.count * 2;
    if (at + 2 > this.data.length) {
      const next = new Int32Array(this.data.length * 2);
      next.set(this.data);
      this.data = next;
    }
    this.data[at] = col;
    this.data[at + 1] = row;
    this.count += 1;
  }

  col(index: number): number {
    return this.data[index * 2]!;
  }

  row(index: number): number {
    return this.data[index * 2 + 1]!;
  }
}

/**
 * One build's quadtree: the per-build constants and the per-quad geometry.
 * `buildDetailMesh` walks it recursively and `PreviewDetailBuilder` with a
 * time-sliced stack; sharing it keeps both vertex streams byte-identical.
 */
export class DetailQuadtree {
  readonly sink: VertexSink;
  /** Triangles emitted so far. */
  triangles = 0;
  /**
   * True when the budget stopped a recursion before its natural leaf: the
   * mesh has a cell emitted coarser than `FrTextureSize` asks. `buildDetailMesh`
   * reports it (the streaming builder has no per-build cap, so it never sets
   * it unless a single cell exceeds the whole budget).
   */
  truncated = false;
  /** The recursion depth cap (FrTextureDepth, clamped to 0..8). */
  readonly cap: number;
  /** The cell range the bounding box allows: `[minCol, maxCol)` × `[minRow, maxRow)`. */
  readonly minCol: number;
  readonly maxCol: number;
  readonly minRow: number;
  readonly maxRow: number;
  /**
   * Triangles reserved for the leaves a stopped traversal still emits: when
   * the budget trips inside a cell, its pending siblings (three per level, at
   * most `cap + 1` levels) each emit one leaf before the cell's traversal
   * ends. Without this the mesh overshoots the budget by up to 2·3·(cap+1);
   * with it the budget is a hard cap.
   */
  readonly stopSlack: number;

  /**
   * The build's corner store (LIFO; see `CornerArena`). A close camera's
   * quadtree would otherwise allocate millions of corner objects.
   */
  private readonly corners = new CornerArena(64);
  /** Scratch `rootQuad` writes the four root handles into (reused). */
  private readonly rootHandles = new Int32Array(4);

  private readonly grid: TerrainGrid;
  private readonly colorMap: Uint8Array | null;
  private readonly wave: Float32Array | null;
  private readonly wavesOn: boolean;
  private readonly shadeMap: Uint16Array | null;
  private readonly sunX: number;
  private readonly sunY: number;
  private readonly sunZ: number;
  /** Whether any wave field can move a leaf corner (`waveOf` or the samples). */
  private readonly wavesInPlay: boolean;
  /**
   * True when the colour map holds no water/beach slot and the dither is small
   * enough that no midpoint code can dip below the shore threshold: every leaf
   * is land and every corner code is 0 (see `colorMapHasWater`).
   */
  private readonly noWater: boolean;
  /** The per-leaf wave evaluator, when the caller has one (docs/architecture.md rule 2). */
  private readonly waveOf: ((x: number, y: number) => number) | null;
  private readonly dx: number;
  private readonly dy: number;
  private readonly verticalScale: number;
  private readonly roughness: readonly number[];
  private readonly horizontalDeformation: boolean;
  private readonly dither: number;
  private readonly irregularity: number;
  private readonly smoothNoise: boolean;
  private readonly slotRoughness: Uint8Array | null;
  private readonly valley: ValleyInputs | null;
  private readonly cx: number;
  private readonly cy: number;
  private readonly cz: number;
  private readonly factor: number;
  private readonly maxdim: number;
  private readonly planes: Float32Array;
  private readonly clipPlanes: Float32Array | null;
  private readonly renderRange: number;
  private readonly stride: number;
  /**
   * The finest leaf lattice (leaves reach depth `cap + 1`): fractional grid
   * coordinates × this are integers, used as per-leaf water/slot seeds.
   */
  private readonly finePerCell: number;
  private readonly floor: number;
  /** `rec[0x50]` at depth 0: `step · (dx + dy) / 2` (z-kick edge, item 6). */
  private readonly cellEdge: number;
  /** The per-cell cull's jitter pad (terrain.md rule 4: (dx+dy)·step/4). */
  private readonly padding: number;
  private readonly zoneTable: Int16Array | null;
  private readonly valleyRange: number;
  /** The largest per-slot roughness, which bounds the grid-corner jitter. */
  private readonly maxRoughness: number;
  /** The largest split-kick gain (`T[d]`), which bounds a descendant's z. */
  private readonly maxGain: number;
  /** The largest grid-corner jitter (`candidateCell`'s lattice pad). */
  private readonly jitterPad: number;
  /**
   * Whether the build emits per-vertex smooth normals: the scene's
   * `smoothShading`, implied by the smooth surface.
   */
  readonly smoothShading: boolean;
  /** The smooth sub-cell surface (Enhanced `smoothTerrain`), or null for linear. */
  private readonly surface: TerrainSurface | null;
  /** `surface.sample`'s output: `[h, ∂h/∂gx, ∂h/∂gy]` (reused). */
  private readonly surfaceOut = new Float64Array(3);

  constructor(inputs: DetailMeshInputs, initialVertices: number) {
    this.grid = inputs.grid;
    this.colorMap = inputs.colorMap;
    this.wave = inputs.wave;
    this.wavesOn = inputs.wavesOn;
    this.shadeMap = inputs.shadeMap ?? null;
    [this.sunX, this.sunY, this.sunZ] = inputs.sun;
    this.waveOf = inputs.waveHeightAt ?? null;
    // `dither >= 0` matters: a negative Dither (the script command takes any
    // int) flips `midpointDither`'s sign, and a large negative value can push a
    // land code below the shore threshold. Only the 0..199 window is provably
    // water-free: the land codes are −29900..−29413 and a midpoint's dither
    // term is at most 46 there.
    this.noWater =
      inputs.dither >= 0 &&
      inputs.dither < 200 &&
      (this.colorMap === null || !colorMapHasWater(this.colorMap));
    this.wavesInPlay = !this.noWater && (this.waveOf !== null || this.wavesOn);
    this.dx = inputs.dx;
    this.dy = inputs.dy;
    this.verticalScale = inputs.verticalScale;
    this.roughness = inputs.roughness;
    this.horizontalDeformation = inputs.horizontalDeformation;
    this.dither = inputs.dither;
    this.irregularity = inputs.irregularity;
    this.smoothNoise = inputs.smoothNoise === true;
    this.slotRoughness = inputs.slotRoughness ?? null;
    [this.cx, this.cy, this.cz] = inputs.camera;
    this.factor = inputs.factor;
    this.maxdim = inputs.maxdim;
    this.planes = inputs.planes;
    this.clipPlanes = inputs.clipPlanes ?? null;
    this.renderRange = inputs.renderRange;

    this.stride = this.grid.width + 2;
    this.cap = Math.max(0, Math.min(8, Math.trunc(inputs.depthCap)));
    this.finePerCell = 1 << (this.cap + 1);
    this.floor = Math.max(1, inputs.size);
    this.cellEdge = (this.dx + this.dy) / 2;
    this.padding = this.horizontalDeformation ? (this.dx + this.dy) / 4 : 0;
    this.stopSlack = 6 * (this.cap + 2);

    const [bboxOn, bx0, by0, bx1, by1] = inputs.bbox;
    this.minCol = bboxOn ? Math.min(bx0, bx1) : 0;
    this.maxCol = bboxOn ? Math.max(bx0, bx1) : this.grid.width;
    this.minRow = bboxOn ? Math.min(by0, by1) : 0;
    this.maxRow = bboxOn ? Math.max(by0, by1) : this.grid.height;

    //  / : the canonical elevation of each zone slot, which
    // is what  stores in field 0xb for a zone cell.
    const zoneLines = inputs.zoneLines ?? null;
    this.zoneTable = zoneLines
      ? zoneElevationTable(
          zoneLines.minElev,
          zoneLines.maxElev,
          zoneLines.treeLine,
          zoneLines.snowLine,
        )
      : null;
    //  runs on the scaled grid the zone lines live in.
    this.valley = zoneLines ? (inputs.valley ?? null) : null;
    this.valleyRange = zoneLines ? zoneLines.maxElev - zoneLines.minElev : 0;

    let maxRoughness = 1;
    if (this.slotRoughness) {
      for (const value of this.slotRoughness) maxRoughness = Math.max(maxRoughness, value / 100);
    }
    this.maxRoughness = maxRoughness;
    let maxGain = 1;
    for (const value of this.roughness) maxGain = Math.max(maxGain, Math.abs(value));
    this.maxGain = maxGain;
    this.jitterPad = this.horizontalDeformation
      ? (128 / 750) * Math.max(this.dx, this.dy) * maxRoughness
      : 0;

    this.surface = inputs.surface
      ? new TerrainSurface(this.grid, this.verticalScale, inputs.surface)
      : null;
    this.smoothShading = inputs.smoothShading === true || this.surface !== null;

    this.sink = new VertexSink(initialVertices);
  }

  /**
   * The smooth surface's height at world `(x, y)`, with its world-space
   * gradient left in `surfaceOut[1..2]` (m/m). Only called with a surface.
   */
  private surfaceAt(x: number, y: number): number {
    const out = this.surfaceOut;
    this.surface!.sample(x / this.dx, y / this.dy, out);
    out[1] = out[1]! / this.dx;
    out[2] = out[2]! / this.dy;
    return out[0]!;
  }

  /** The smooth normals of `count` emitted vertices (see `smoothVertexNormals`). */
  smoothNormals(vertices: Float32Array, count: number): Float32Array {
    return smoothVertexNormals(vertices, count, this.surface, this.dx, this.dy);
  }

  /** The steep-face factor of a kick at the last `surfaceAt` point. */
  private steepScale(): number {
    const out = this.surfaceOut;
    return steepKickScale(out[1]!, out[2]!, this.surface!.steep);
  }

  /**
   * Whether a cell's AABB could meet the frustum: a cheap superset of the
   * exact per-cell test in `rootQuad`. It puts the box on the grid lattice
   * (widened by `jitterPad` instead of jittering the corners) and ignores
   * RenderRange and the bounding box, so a cell it rejects is certainly outside
   * the view. Used only to reserve one leaf per cell in the budget.
   */
  candidateCell(col: number, row: number): boolean {
    const data = this.grid.data;
    const scale = this.verticalScale;
    const top = row * this.stride + col;
    const bottom = top + this.stride;
    const z0 = (data[top]! ?? 0) * scale;
    const z1 = (data[top + 1]! ?? 0) * scale;
    const z2 = (data[bottom]! ?? 0) * scale;
    const z3 = (data[bottom + 1]! ?? 0) * scale;
    const pad = this.padding;
    const jitterPad = this.jitterPad;
    let zMin = Math.min(z0, z1, z2, z3);
    let zMax = Math.max(z0, z1, z2, z3);
    if (this.surface && this.horizontalDeformation) {
      // A jittered corner re-samples the surface inside a neighbouring cell,
      // which stays within that cell's corners: bound by the 4×4 block.
      const surface = this.surface;
      for (let r = row - 1; r <= row + 2; r += 1) {
        for (let c = col - 1; c <= col + 2; c += 1) {
          const z = surface.heightAt(c, r);
          if (z < zMin) zMin = z;
          if (z > zMax) zMax = z;
        }
      }
    }
    return boxInFrustum(
      this.planes,
      col * this.dx - pad - jitterPad,
      row * this.dy - pad - jitterPad,
      zMin - 8,
      (col + 1) * this.dx + pad + jitterPad,
      (row + 1) * this.dy + pad + jitterPad,
      zMax + 8,
    );
  }

  /**
   * The corner-arena stack pointer. Take it before `rootQuad`/`midpoint`/
   * `centre` allocate, and `releaseCorners(mark)` once the subtree built on
   * those corners is done (see `CornerArena`'s LIFO discipline).
   */
  markCorners(): number {
    return this.corners.mark();
  }

  /** Release every corner allocated since `mark` (LIFO). */
  releaseCorners(mark: number): void {
    this.corners.release(mark);
  }

  /**
   * A cell's root quad `[tl, tr, bl, br]` as corner handles, or null when the
   * exact per-cell culls (terrain.md rule 4: the frustum on the
   * padded AABB, then RenderRange from the first corner) reject it. The four
   * handles are written into a reused scratch array: copy them before the next
   * call. Take a mark before calling and release it if this returns null — the
   * four grid corners are allocated before the cull.
   */
  rootQuad(col: number, row: number): Int32Array | null {
    const tl = this.gridCorner(col, row);
    const tr = this.gridCorner(col + 1, row);
    const bl = this.gridCorner(col, row + 1);
    const br = this.gridCorner(col + 1, row + 1);
    const d = this.corners.data;
    const to = tl * CORNER_STRIDE;
    const tro = tr * CORNER_STRIDE;
    const blo = bl * CORNER_STRIDE;
    const bro = br * CORNER_STRIDE;
    const padding = this.padding;
    if (
      !boxInFrustum(
        this.planes,
        Math.min(d[to + CORNER_X]!, d[blo + CORNER_X]!) - padding,
        Math.min(d[to + CORNER_Y]!, d[tro + CORNER_Y]!) - padding,
        Math.min(d[to + CORNER_Z]!, d[tro + CORNER_Z]!, d[blo + CORNER_Z]!, d[bro + CORNER_Z]!) - 8,
        Math.max(d[tro + CORNER_X]!, d[bro + CORNER_X]!) + padding,
        Math.max(d[blo + CORNER_Y]!, d[bro + CORNER_Y]!) + padding,
        Math.max(d[to + CORNER_Z]!, d[tro + CORNER_Z]!, d[blo + CORNER_Z]!, d[bro + CORNER_Z]!) + 8,
      )
    ) {
      return null;
    }
    const range = this.renderRange;
    if (range !== 0) {
      const distance = Math.hypot(
        d[to + CORNER_X]! - this.cx,
        d[to + CORNER_Y]! - this.cy,
        d[to + CORNER_Z]! - this.cz,
      );
      const near = range < 1 ? true : distance <= range;
      const far = range > -1 ? true : -range <= distance;
      if (!(near && far)) return null;
    }
    const out = this.rootHandles;
    out[0] = tl;
    out[1] = tr;
    out[2] = bl;
    out[3] = br;
    return out;
  }

  /**
   * True when a tile build may skip this sub-quad: its padded bounds lie
   * entirely outside the tile's sub-frustum. This has to happen inside the
   * recursion: the per-cell cull cannot help a near cell that the tile shows
   * only a sliver of, and building that cell whole spends the budget on
   * terrain the tile never draws. The pad covers every displacement a
   * descendant can still add — the horizontal jitter (roughly `edge/6` per
   * level, a geometric series below `edge`) and the z kick
   * (`rand·T/250000·edge`, bounded by the gain table) — so the test never
   * drops a leaf the tile would draw.
   */
  clipped(tl: number, tr: number, bl: number, br: number, depth: number): boolean {
    const clip = this.clipPlanes;
    if (!clip) return false;
    const d = this.corners.data;
    const tlo = tl * CORNER_STRIDE;
    const tro = tr * CORNER_STRIDE;
    const blo = bl * CORNER_STRIDE;
    const bro = br * CORNER_STRIDE;
    const edge = this.cellEdge / (1 << depth);
    const padXY = edge * this.maxRoughness;
    const padZ = edge * this.maxRoughness * (1 + 0.001024 * this.maxGain) + 8;
    return !boxInFrustum(
      clip,
      Math.min(d[tlo + CORNER_X]!, d[tro + CORNER_X]!, d[blo + CORNER_X]!, d[bro + CORNER_X]!) -
        padXY,
      Math.min(d[tlo + CORNER_Y]!, d[tro + CORNER_Y]!, d[blo + CORNER_Y]!, d[bro + CORNER_Y]!) -
        padXY,
      Math.min(d[tlo + CORNER_Z]!, d[tro + CORNER_Z]!, d[blo + CORNER_Z]!, d[bro + CORNER_Z]!) -
        padZ,
      Math.max(d[tlo + CORNER_X]!, d[tro + CORNER_X]!, d[blo + CORNER_X]!, d[bro + CORNER_X]!) +
        padXY,
      Math.max(d[tlo + CORNER_Y]!, d[tro + CORNER_Y]!, d[blo + CORNER_Y]!, d[bro + CORNER_Y]!) +
        padXY,
      Math.max(d[tlo + CORNER_Z]!, d[tro + CORNER_Z]!, d[blo + CORNER_Z]!, d[bro + CORNER_Z]!) +
        padZ,
    );
  }

  /**
   * The leaf test, plus the cell's share of the budget: an extreme setting
   * (FrTextureSize 3 at depth 6 wants 4.7 M leaves at 800×600) degrades to a
   * coarser leaf instead of dropping the rest of the frame, which would leave
   * holes. The renderer's test is `depth > FrTextureDepth` (inclusive): a quad
   * at `depth == cap` still splits and leaves can sit at `cap + 1`
   * (leaf-normal.md §3.5).
   */
  isLeaf(
    tl: number,
    tr: number,
    bl: number,
    br: number,
    depth: number,
    cellFacingSize: number,
    limit: number,
  ): boolean {
    return (
      depth > this.cap ||
      this.overBudget(limit) ||
      this.projectedSize(cellFacingSize, tl, tr, bl, br) < this.floor
    );
  }

  /** True when the limit stops this quad (the budget, not the leaf test). */
  private overBudget(limit: number): boolean {
    if (this.triangles + 8 <= limit) return false;
    this.truncated = true;
    return true;
  }

  private roughOf(slot: number): number {
    return this.slotRoughness ? (this.slotRoughness[slot] ?? 100) / 100 : 1;
  }

  private readonly scaledAt = (index: number): number =>
    Math.trunc((this.grid.data[index] ?? 0) * this.verticalScale);

  /**
   * : the self-shadow magnitude stored in a corner record's field
   * 0xa. The map holds a 1-bit flag per grid point; a flagged point contributes
   * `(rand&15)+16` = 16..31 from the point's own hash, which then interpolates
   * — the ramp is the renderer's penumbra
   * (docs/architecture.md rule 8).
   */
  private shadowMagnitudeAt(col: number, row: number): number {
    const map = this.shadeMap;
    if (!map) return 0;
    if (((map[row * this.stride + col] ?? 0) & 0x100) === 0) return 0;
    return ((randS8(cornerHash(col, row)) & 15) + 16) | 0;
  }

  /**
   * A grid point's corner: the base elevation, the material depth-bias code
   * and the horizontal jitter of the grid lattice itself.
   */
  private gridCorner(col: number, row: number): number {
    const index = row * this.stride + col;
    let elevation = (this.grid.data[index] ?? 0) * this.verticalScale;
    const slot = this.colorMap ? (this.colorMap[index] ?? 0) : 0;
    const hash = cornerHash(col, row);
    let x = col * this.dx;
    let y = row * this.dy;
    if (this.horizontalDeformation) {
      // `cornerJitter` inlined without its temporary object, same arithmetic.
      const rough = this.roughOf(slot);
      x += jitterDraw(hash / 1.029384756, this.dx) * rough || 0;
      y += jitterDraw(hash / 6.574839201, this.dy) * rough || 0;
      // Smooth terrain: the jitter is tangential, the corner stays on the
      // surface (an un-jittered corner is the grid sample exactly).
      if (this.surface && (x !== col * this.dx || y !== row * this.dy)) {
        elevation = this.surfaceAt(x, y);
      }
    }
    const corner = this.corners.alloc();
    const data = this.corners.data;
    const o = corner * CORNER_STRIDE;
    data[o + CORNER_GX] = col;
    data[o + CORNER_GY] = row;
    data[o + CORNER_X] = x;
    data[o + CORNER_Y] = y;
    data[o + CORNER_Z] = elevation;
    data[o + CORNER_CODE] = this.noWater ? 0 : depthBiasCode(slot, hash);
    // The zone lookup: a zone slot carries its band midpoint, everything else
    // the real height (the renderer adds a ±2 m jitter there, below the
    // eighth-of-a-range margin the picker works with).
    data[o + CORNER_ZONE] = this.zoneTable && isZoneSlot(slot) ? this.zoneTable[slot]! : elevation;
    data[o + CORNER_SLOT] = slot;
    data[o + CORNER_HASH] = hash;
    data[o + CORNER_NOISE] = this.smoothNoise ? this.pointNoise(col, row) : 0;
    data[o + CORNER_DETAIL] = 0;
    data[o + CORNER_DIST] = Math.hypot(x - this.cx, y - this.cy, elevation - this.cz);
    data[o + CORNER_SHADOW] = this.shadowMagnitudeAt(col, row);
    data[o + CORNER_VALLEY] = this.valley
      ? valleyTerm(
          this.grid,
          this.scaledAt,
          col,
          row,
          this.dx,
          this.dy,
          this.valleyRange,
          this.valley,
        )
      : 0;
    return corner;
  }

  /**
   * The midpoint of two corners, with the split's kick, jitter and dither
   * (, leaf-normal.md §2). `depth` is the **parent** quad's recursion
   * depth. Every input is a property of the edge's two corners — the seed is
   * `(int)(hash[a] + hash[b]) / 2` — so neighbouring quads at the same depth
   * compute the identical midpoint and the mesh does not crack.
   */
  midpoint(a: number, b: number, depth: number, edge: number): number {
    const data = this.corners.data;
    const ao = a * CORNER_STRIDE;
    const bo = b * CORNER_STRIDE;
    const ax = data[ao + CORNER_X]!;
    const ay = data[ao + CORNER_Y]!;
    const bx = data[bo + CORNER_X]!;
    const by = data[bo + CORNER_Y]!;
    const seed = averageHash2(data[ao + CORNER_HASH]!, data[bo + CORNER_HASH]!);
    const amp = this.slotRoughness
      ? (this.roughOf(data[ao + CORNER_SLOT]!) + this.roughOf(data[bo + CORNER_SLOT]!)) / 2
      : 1;
    const mx = (ax + bx) / 2;
    const my = (ay + by) / 2;
    let jitterX = 0;
    let jitterY = 0;
    if (this.horizontalDeformation) {
      // `midpointJitter` inlined without its temporary object: the crossed
      // draws are x by the y edge delta and y by the x edge delta (`detail.ts`).
      jitterX = jitterDraw(seed + mx + my, by - ay) * amp;
      jitterY = jitterDraw(seed + mx - my, bx - ax) * amp;
    }
    const kick = splitKick(depth, edge, amp, seed, this.roughness);
    const dither = midpointDither(seed, this.dither);
    // The depth-bias code is the truncating int average plus a quarter of the
    // split's draw, and a midpoint whose code is below −30000 (water, and most
    // beach) takes **half** the terrain kick (leaf-normal.md item 15). The
    // water keeps the
    // surface-detail noise — that, not the wave, is the renderer's fine ripple;
    // the wave is added per leaf corner at emit time.
    // With no water in the map every code is land: store 0 (still land to the
    // leaf test) and skip the truncating averages and the shore branch.
    const code = this.noWater
      ? 0
      : truncDiv(data[ao + CORNER_CODE]! + data[bo + CORNER_CODE]!, 2) + truncDiv(dither, 4);
    const x = mx + jitterX;
    const y = my + jitterY;
    let z: number;
    let detail = 0;
    if (this.surface) {
      // Smooth terrain: the surface at the (jittered) position, plus the
      // parents' mean displacement and this split's kick, damped on steep faces.
      const base = this.surfaceAt(x, y);
      detail =
        (data[ao + CORNER_DETAIL]! + data[bo + CORNER_DETAIL]!) / 2 +
        (code < SHORE_CODE ? kick / 2 : kick) * this.steepScale();
      z = base + detail;
    } else {
      z = (data[ao + CORNER_Z]! + data[bo + CORNER_Z]!) / 2 + (code < SHORE_CODE ? kick / 2 : kick);
    }
    const corner = this.corners.alloc();
    const out = this.corners.data;
    const o = corner * CORNER_STRIDE;
    out[o + CORNER_GX] = (data[ao + CORNER_GX]! + data[bo + CORNER_GX]!) / 2;
    out[o + CORNER_GY] = (data[ao + CORNER_GY]! + data[bo + CORNER_GY]!) / 2;
    out[o + CORNER_X] = x;
    out[o + CORNER_Y] = y;
    out[o + CORNER_Z] = z;
    out[o + CORNER_CODE] = code;
    // The renderer averages the two int fields with a truncating
    // integer division (`(int)a + (int)b) / 2`) before the dither.
    out[o + CORNER_ZONE] =
      Math.trunc((data[ao + CORNER_ZONE]! + data[bo + CORNER_ZONE]!) / 2) + dither;
    // The per-grid-point irregularity is a smooth field: a midpoint carries the
    // mean of its two corners, so a split never introduces a new noise step.
    out[o + CORNER_NOISE] = (data[ao + CORNER_NOISE]! + data[bo + CORNER_NOISE]!) / 2;
    out[o + CORNER_DETAIL] = detail;
    // The slot is read only to average a roughness attribute, so it may keep a
    // stale value when the build has no per-slot table (amp is 1 then).
    if (this.slotRoughness) out[o + CORNER_SLOT] = data[ao + CORNER_SLOT]!;
    out[o + CORNER_HASH] = seed;
    out[o + CORNER_DIST] = Math.hypot(x - this.cx, y - this.cy, z - this.cz);
    // `[0xe]`: a plain truncating integer average, no noise (0 when off).
    out[o + CORNER_VALLEY] = this.valley
      ? truncDiv(data[ao + CORNER_VALLEY]! + data[bo + CORNER_VALLEY]!, 2)
      : 0;
    // The self-shadow magnitude is averaged with the same truncating integer
    // division as the valley term, which is what makes the penumbra a
    // piecewise-linear ramp across the cell.
    out[o + CORNER_SHADOW] = truncDiv(data[ao + CORNER_SHADOW]! + data[bo + CORNER_SHADOW]!, 2);
    return corner;
  }

  /**
   * The quad's centre: the four corners' average, the same split kick (seed
   * `(Σ hash) / 4`) but **no** horizontal jitter (leaf-normal.md §2.2, item 7b).
   */
  centre(tl: number, tr: number, bl: number, br: number, depth: number, edge: number): number {
    const data = this.corners.data;
    const tlo = tl * CORNER_STRIDE;
    const tro = tr * CORNER_STRIDE;
    const blo = bl * CORNER_STRIDE;
    const bro = br * CORNER_STRIDE;
    const seed = averageHash4(
      data[tlo + CORNER_HASH]!,
      data[tro + CORNER_HASH]!,
      data[blo + CORNER_HASH]!,
      data[bro + CORNER_HASH]!,
    );
    const amp = this.slotRoughness
      ? (this.roughOf(data[tlo + CORNER_SLOT]!) +
          this.roughOf(data[tro + CORNER_SLOT]!) +
          this.roughOf(data[blo + CORNER_SLOT]!) +
          this.roughOf(data[bro + CORNER_SLOT]!)) /
        4
      : 1;
    const kick = splitKick(depth, edge, amp, seed, this.roughness);
    const dither = midpointDither(seed, this.dither);
    const code = this.noWater
      ? 0
      : truncDiv(
          data[tlo + CORNER_CODE]! +
            data[tro + CORNER_CODE]! +
            data[blo + CORNER_CODE]! +
            data[bro + CORNER_CODE]!,
          4,
        ) + truncDiv(dither, 4);
    const gx =
      (data[tlo + CORNER_GX]! +
        data[tro + CORNER_GX]! +
        data[blo + CORNER_GX]! +
        data[bro + CORNER_GX]!) /
      4;
    const gy =
      (data[tlo + CORNER_GY]! +
        data[tro + CORNER_GY]! +
        data[blo + CORNER_GY]! +
        data[bro + CORNER_GY]!) /
      4;
    const x =
      (data[tlo + CORNER_X]! +
        data[tro + CORNER_X]! +
        data[blo + CORNER_X]! +
        data[bro + CORNER_X]!) /
      4;
    const y =
      (data[tlo + CORNER_Y]! +
        data[tro + CORNER_Y]! +
        data[blo + CORNER_Y]! +
        data[bro + CORNER_Y]!) /
      4;
    let z: number;
    let detail = 0;
    if (this.surface) {
      const base = this.surfaceAt(x, y);
      detail =
        (data[tlo + CORNER_DETAIL]! +
          data[tro + CORNER_DETAIL]! +
          data[blo + CORNER_DETAIL]! +
          data[bro + CORNER_DETAIL]!) /
          4 +
        (code < SHORE_CODE ? kick / 2 : kick) * this.steepScale();
      z = base + detail;
    } else {
      z =
        (data[tlo + CORNER_Z]! +
          data[tro + CORNER_Z]! +
          data[blo + CORNER_Z]! +
          data[bro + CORNER_Z]!) /
          4 +
        (code < SHORE_CODE ? kick / 2 : kick);
    }
    const corner = this.corners.alloc();
    const out = this.corners.data;
    const o = corner * CORNER_STRIDE;
    out[o + CORNER_GX] = gx;
    out[o + CORNER_GY] = gy;
    out[o + CORNER_X] = x;
    out[o + CORNER_Y] = y;
    out[o + CORNER_Z] = z;
    out[o + CORNER_CODE] = code;
    out[o + CORNER_ZONE] =
      Math.trunc(
        (data[tlo + CORNER_ZONE]! +
          data[tro + CORNER_ZONE]! +
          data[blo + CORNER_ZONE]! +
          data[bro + CORNER_ZONE]!) /
          4,
      ) + dither;
    // The smooth irregularity field's centre: the four corners' mean.
    out[o + CORNER_NOISE] =
      (data[tlo + CORNER_NOISE]! +
        data[tro + CORNER_NOISE]! +
        data[blo + CORNER_NOISE]! +
        data[bro + CORNER_NOISE]!) /
      4;
    out[o + CORNER_DETAIL] = detail;
    // See `midpoint`: no per-slot table means the slot is never read again.
    if (this.slotRoughness) out[o + CORNER_SLOT] = data[tlo + CORNER_SLOT]!;
    out[o + CORNER_HASH] = seed;
    out[o + CORNER_DIST] = Math.hypot(x - this.cx, y - this.cy, z - this.cz);
    out[o + CORNER_VALLEY] = this.valley
      ? truncDiv(
          data[tlo + CORNER_VALLEY]! +
            data[tro + CORNER_VALLEY]! +
            data[blo + CORNER_VALLEY]! +
            data[bro + CORNER_VALLEY]!,
          4,
        )
      : 0;
    // The shadow magnitude's centre value: the same four-corner truncating
    // average.
    out[o + CORNER_SHADOW] = truncDiv(
      data[tlo + CORNER_SHADOW]! +
        data[tro + CORNER_SHADOW]! +
        data[blo + CORNER_SHADOW]! +
        data[bro + CORNER_SHADOW]!,
      4,
    );
    return corner;
  }

  /**
   * `rec[0x50]` at a recursion depth: `step · (dx + dy) / 2 / 2^depth`, the
   * z-kick edge and the base of the projected-size criterion.
   */
  cellEdgeAt(depth: number): number {
    return this.cellEdge / (1 << depth);
  }

  /**
   * The per-cell facing size `rec[0x51]` the leaf test scales (terrain.md
   * rule 5):
   *
   * ```
   * size = rec[0x51] · 10.0 · maxdim · focal / Σ corner distances
   * leaf when size < FrTextureSize or depth > FrTextureDepth
   * ```
   *
   * The multiplier is **10.0**, and `rec[0x51]` is **not** the bare cell
   * diagonal: it is the diagonal
   * `rec[0x50] = step·(dx+dy)/2` times a **facing/steepness factor**
   * `(cos + 0.5 + (1−|nz|)²)` where `n` is the quad's facet normal
   * ('s `(c3−c0)×(c2−c1)`, normalised) and `cos = n·(camera−mid)`
   * ( tail, leaf-normal.md §3.2). The factor is 1.4–2.0 on a steep
   * camera-facing face, so the renderer subdivides 0.5–1.0 levels finer there.
   * It is computed **once per grid cell** and **halved on every level** with
   * `rec[0x50]` (b6-shading's corner-record tail). The result is the leaf's
   * projected width in pixels × 5 — a *linear* criterion, so the facet size is
   * constant on screen (≈ 3 px at FrTextureSize 15) and the depth cap stops the
   * near field. Reading it as an area instead makes it over-subdivide at range
   * and under-subdivide up close.
   */
  facingSize(tl: number, tr: number, bl: number, br: number): number {
    const data = this.corners.data;
    const tlo = tl * CORNER_STRIDE;
    const tro = tr * CORNER_STRIDE;
    const blo = bl * CORNER_STRIDE;
    const bro = br * CORNER_STRIDE;
    const diag = this.cellEdge;
    // quad normal = normalise((c3−c0)×(c2−c1)) = (br−tl)×(bl−tr)
    const e1x = data[bro + CORNER_X]! - data[tlo + CORNER_X]!;
    const e1y = data[bro + CORNER_Y]! - data[tlo + CORNER_Y]!;
    const e1z = data[bro + CORNER_Z]! - data[tlo + CORNER_Z]!;
    const e2x = data[blo + CORNER_X]! - data[tro + CORNER_X]!;
    const e2y = data[blo + CORNER_Y]! - data[tro + CORNER_Y]!;
    const e2z = data[blo + CORNER_Z]! - data[tro + CORNER_Z]!;
    let nx = e1y * e2z - e1z * e2y;
    let ny = e1z * e2x - e1x * e2z;
    let nz = e1x * e2y - e1y * e2x;
    const len = Math.hypot(nx, ny, nz);
    if (len === 0) return diag;
    nx /= len;
    ny /= len;
    nz /= len;
    // cos = dot(normal, normalise(camera − quad midpoint))
    const vx =
      this.cx -
      (data[tlo + CORNER_X]! +
        data[tro + CORNER_X]! +
        data[blo + CORNER_X]! +
        data[bro + CORNER_X]!) /
        4;
    const vy =
      this.cy -
      (data[tlo + CORNER_Y]! +
        data[tro + CORNER_Y]! +
        data[blo + CORNER_Y]! +
        data[bro + CORNER_Y]!) /
        4;
    const vz =
      this.cz -
      (data[tlo + CORNER_Z]! +
        data[tro + CORNER_Z]! +
        data[blo + CORNER_Z]! +
        data[bro + CORNER_Z]!) /
        4;
    const vlen = Math.hypot(vx, vy, vz);
    const cos = vlen === 0 ? 0 : (nx * vx + ny * vy + nz * vz) / vlen;
    const t = (1 - Math.abs(nz)) ** 2;
    return diag * (cos + 0.5 + t);
  }

  private projectedSize(
    cellFacingSize: number,
    tl: number,
    tr: number,
    bl: number,
    br: number,
  ): number {
    const data = this.corners.data;
    const tlo = tl * CORNER_STRIDE;
    const tro = tr * CORNER_STRIDE;
    const blo = bl * CORNER_STRIDE;
    const bro = br * CORNER_STRIDE;
    const diag = cellFacingSize;
    const sum =
      data[tlo + CORNER_DIST]! +
      data[tro + CORNER_DIST]! +
      data[blo + CORNER_DIST]! +
      data[bro + CORNER_DIST]!;
    return (diag * 10 * this.maxdim * this.factor) / Math.max(sum, 1);
  }

  /** A per-leaf seed from the leaf's first corner on the fine lattice. */
  private leafSeed(corner: number, salt: number): number {
    const data = this.corners.data;
    const o = corner * CORNER_STRIDE;
    return (
      (Math.imul(Math.round(data[o + CORNER_GX]! * this.finePerCell) | 0, 73856093) ^
        Math.imul(Math.round(data[o + CORNER_GY]! * this.finePerCell) | 0, 19349663) ^
        Math.imul(salt, 83492791)) >>>
      0
    );
  }

  /** The Classic per-leaf irregularity noise (docs/architecture.md rule 4), flat across the leaf. */
  private leafNoise(tl: number, depth: number): number {
    const seed = this.leafSeed(tl, depth + 1);
    const r2 = rnd(seed);
    const r3 = rnd((seed + 0x85ebca6b) >>> 0);
    // ((((r2·r3)>>6) + 32) · irregularity) >> 6, both shifts flooring.
    return Math.floor(((Math.floor((r2 * r3) / 64) + 32) * this.irregularity) / 64);
  }

  /**
   * The Enhanced irregularity noise at one grid point (docs/architecture.md rule 4).
   *
   * The legacy shade map draws one noise value per grid point and the renderer
   * interpolates it across the cell. Storing a value **per leaf** instead made
   * every 1–5 px facet of the adaptive mesh draw its own number, which read as
   * regular sawtooth/comb teeth on open slopes. A per-point field, linearly
   * interpolated by the mesh (midpoints average their edge's corners and the
   * centre its four corners), keeps the legacy's 30 m grain and stays smooth
   * across every subdivision level.
   */
  private pointNoise(col: number, row: number): number {
    const seed = (Math.imul(col | 0, 73856093) ^ Math.imul(row | 0, 19349663)) >>> 0;
    const r2 = rnd(seed);
    const r3 = rnd((seed + 0x85ebca6b) >>> 0);
    // ((((r2·r3)>>6) + 32) · irregularity) >> 6, both shifts flooring.
    return Math.floor(((Math.floor((r2 * r3) / 64) + 32) * this.irregularity) / 64);
  }

  /**
   * The wave a leaf corner gets: only when its own depth-bias code
   * is water (< −0x7562), evaluated at its own (jittered) position. Without the
   * evaluator the per-sample field still serves the grid corners.
   */
  private cornerWave(corner: number): number {
    const data = this.corners.data;
    const o = corner * CORNER_STRIDE;
    if (data[o + CORNER_CODE]! >= WATER_CODE) return 0;
    if (this.waveOf) return this.waveOf(data[o + CORNER_X]!, data[o + CORNER_Y]!);
    if (
      !this.wavesOn ||
      !this.wave ||
      data[o + CORNER_GX]! % 1 !== 0 ||
      data[o + CORNER_GY]! % 1 !== 0
    ) {
      return 0;
    }
    return this.wave[data[o + CORNER_GY]! * this.stride + data[o + CORNER_GX]!] ?? 0;
  }

  /** : a triangle's tilt in whole degrees, from edges (b−a) and (c−b). */
  private tiltDegrees(a: number, b: number, c: number): number {
    const data = this.corners.data;
    const ao = a * CORNER_STRIDE;
    const bo = b * CORNER_STRIDE;
    const co = c * CORNER_STRIDE;
    const ux = data[bo + CORNER_X]! - data[ao + CORNER_X]!;
    const uy = data[bo + CORNER_Y]! - data[ao + CORNER_Y]!;
    const uz = data[bo + CORNER_Z]! - data[ao + CORNER_Z]!;
    const vx = data[co + CORNER_X]! - data[bo + CORNER_X]!;
    const vy = data[co + CORNER_Y]! - data[bo + CORNER_Y]!;
    const vz = data[co + CORNER_Z]! - data[bo + CORNER_Z]!;
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    const length = Math.hypot(nx, ny, nz);
    if (length === 0) return 0;
    return Math.trunc((Math.acos(Math.min(1, Math.abs(nz) / length)) * 180) / Math.PI);
  }

  /**
   * A leaf triangle's water class: the corners' depth-bias codes
   * averaged with C's truncating `/3`; below −0x7562 it is water and the slot
   * comes from the *undisplaced* triangle's tilt; below −30000
   * (and not water) it is a beach candidate, which the shader keeps unless the
   * cliff test claims the triangle first. 0 is land.
   */
  private waterClass(a: number, b: number, c: number, salt: number): number {
    if (this.noWater) return 0;
    const data = this.corners.data;
    const code = truncDiv(
      data[a * CORNER_STRIDE + CORNER_CODE]! +
        data[b * CORNER_STRIDE + CORNER_CODE]! +
        data[c * CORNER_STRIDE + CORNER_CODE]!,
      3,
    );
    if (code < WATER_CODE) {
      return waterSlotByAngle(this.tiltDegrees(a, b, c), rnd(this.leafSeed(a, salt)));
    }
    return code < SHORE_CODE ? 0x32 : 0;
  }

  /**
   * Emit one leaf: two triangles on the c0–c3 diagonal (terrain.md rule 6).
   *
   * This is the build's hottest loop (a close camera emits ~850 k vertices), so
   * the fixed vertex layout and the two facet normals are written out inline
   * instead of through per-vertex / per-triangle helper calls: the call and
   * typed-array scratch overhead costs more than the arithmetic it wraps. The
   * arithmetic is unchanged ('s cross product, `Math.hypot`,
   * normalised; a folded triangle keeps its true normal).
   */
  emit(tl: number, tr: number, bl: number, br: number, depth: number): void {
    this.triangles += 2;
    const data = this.corners.data;
    const noise = this.smoothNoise ? 0 : this.leafNoise(tl, depth);
    const subdiv = 1 << depth;
    // (c0,c1,c3) = (tl,tr,br) and (c3,c2,c0) = (br,bl,tl). The water slots are
    // picked before the waves move the corners; the shading normals come from
    // the displaced ones.
    const firstClass = this.waterClass(tl, tr, br, 2 * depth + 1);
    const secondClass = this.waterClass(br, bl, tl, 2 * depth + 2);
    const tlo = tl * CORNER_STRIDE;
    const tro = tr * CORNER_STRIDE;
    const blo = bl * CORNER_STRIDE;
    const bro = br * CORNER_STRIDE;
    const xtl = data[tlo + CORNER_X]!;
    const ytl = data[tlo + CORNER_Y]!;
    const xtr = data[tro + CORNER_X]!;
    const ytr = data[tro + CORNER_Y]!;
    const xbl = data[blo + CORNER_X]!;
    const ybl = data[blo + CORNER_Y]!;
    const xbr = data[bro + CORNER_X]!;
    const ybr = data[bro + CORNER_Y]!;
    const ztl = data[tlo + CORNER_Z]! + (this.wavesInPlay ? this.cornerWave(tl) : 0);
    const ztr = data[tro + CORNER_Z]! + (this.wavesInPlay ? this.cornerWave(tr) : 0);
    const zbl = data[blo + CORNER_Z]! + (this.wavesInPlay ? this.cornerWave(bl) : 0);
    const zbr = data[bro + CORNER_Z]! + (this.wavesInPlay ? this.cornerWave(br) : 0);
    // Both triangles band with the quad's first corner's valley term
    // (the leaf step reads the edge's z from its record).
    const valley = this.valley ? data[tlo + CORNER_VALLEY]! : 0;
    const sink = this.sink;
    sink.reserve(6);
    const out = sink.data;
    let at = sink.length * DETAIL_VERTEX_FLOATS;
    // Triangle 1: (tl,tr,br)'s facet normal.
    let ux = xtr - xtl;
    let uy = ytr - ytl;
    let uz = ztr - ztl;
    let vx = xbr - xtl;
    let vy = ybr - ytl;
    let vz = zbr - ztl;
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    let length = Math.hypot(nx, ny, nz);
    if (length === 0) {
      nx = 0;
      ny = 0;
      nz = 1;
    } else {
      nx /= length;
      ny /= length;
      nz /= length;
    }
    // The quad's self-shadow magnitude: triangle 1's three (already
    // interpolated) corner magnitudes, C `/3`. The penumbra chain is applied
    // once per quad from these corners and
    // both triangles reuse the result, so a whole-cell facet is shaded from one
    // value instead of the bilinear field at each fragment (docs/architecture.md
    // rule 8). The object-shadow branch stays in the shader (it keeps the raw
    // cell flags, which the tree-shadow gate was measured against).
    const selfShadow = truncDiv(
      data[tlo + CORNER_SHADOW]! + data[tro + CORNER_SHADOW]! + data[bro + CORNER_SHADOW]!,
      3,
    );
    // Both packed fields are per quad / per triangle constants: the water class
    // carries the shadow in its low 5 bits, the specular terms share one float
    // (see `packLeafWater` / `packSpecular`).
    const water1 = packLeafWater(firstClass, selfShadow);
    const water2 = packLeafWater(secondClass, selfShadow);
    // The triangle's specular terms, from its own facet normal and the view
    // from the quad's corner 1 ( normalises camera − c1 once per
    // leaf; / are evaluated in each triangle's block):
    //   V = normalise(camera − c1)
    //   R·V, R = 2(n·sun)n − sun, clamped [0.001, 1]   (the Phong dot)
    //   f = 1 − max((2n(n·V) − V).z, 0), clamped       (the water glint facing)
    // Flat over the triangle: a 200 px facet gets the one highlight the
    // original gives it, not a per-fragment one.
    let vix = this.cx - xtr;
    let viy = this.cy - ytr;
    let viz = this.cz - ztr;
    const viewLength = Math.hypot(vix, viy, viz);
    if (viewLength === 0) {
      vix = 0;
      viy = 0;
      viz = 1;
    } else {
      vix /= viewLength;
      viy /= viewLength;
      viz /= viewLength;
    }
    let [specDot, glint] = specularTerms(
      nx,
      ny,
      nz,
      vix,
      viy,
      viz,
      this.sunX,
      this.sunY,
      this.sunZ,
    );
    let packedSpec = packSpecular(specDot, glint);
    out[at] = xtl;
    out[at + 1] = ytl;
    out[at + 2] = ztl;
    out[at + 3] = data[tlo + CORNER_ZONE]!;
    out[at + 4] = this.smoothNoise ? data[tlo + CORNER_NOISE]! : noise;
    out[at + 5] = subdiv;
    out[at + 6] = nx;
    out[at + 7] = ny;
    out[at + 8] = nz;
    out[at + 9] = water1;
    out[at + 10] = valley;
    out[at + 11] = packedSpec;
    at += DETAIL_VERTEX_FLOATS;
    out[at] = xtr;
    out[at + 1] = ytr;
    out[at + 2] = ztr;
    out[at + 3] = data[tro + CORNER_ZONE]!;
    out[at + 4] = this.smoothNoise ? data[tro + CORNER_NOISE]! : noise;
    out[at + 5] = subdiv;
    out[at + 6] = nx;
    out[at + 7] = ny;
    out[at + 8] = nz;
    out[at + 9] = water1;
    out[at + 10] = valley;
    out[at + 11] = packedSpec;
    at += DETAIL_VERTEX_FLOATS;
    out[at] = xbr;
    out[at + 1] = ybr;
    out[at + 2] = zbr;
    out[at + 3] = data[bro + CORNER_ZONE]!;
    out[at + 4] = this.smoothNoise ? data[bro + CORNER_NOISE]! : noise;
    out[at + 5] = subdiv;
    out[at + 6] = nx;
    out[at + 7] = ny;
    out[at + 8] = nz;
    out[at + 9] = water1;
    out[at + 10] = valley;
    out[at + 11] = packedSpec;
    at += DETAIL_VERTEX_FLOATS;
    // Triangle 2: (br,bl,tl)'s facet normal.
    ux = xbl - xbr;
    uy = ybl - ybr;
    uz = zbl - zbr;
    vx = xtl - xbr;
    vy = ytl - ybr;
    vz = ztl - zbr;
    nx = uy * vz - uz * vy;
    ny = uz * vx - ux * vz;
    nz = ux * vy - uy * vx;
    length = Math.hypot(nx, ny, nz);
    if (length === 0) {
      nx = 0;
      ny = 0;
      nz = 1;
    } else {
      nx /= length;
      ny /= length;
      nz /= length;
    }
    // Triangle 2's own specular (its own facet normal, the quad's corner-1
    // view). The shade byte and the penumbra stay per quad; the specular
    // follows the visible triangle — a quad folded across the diagonal can have
    // one back-lit triangle (n·sun < 0, culled) and one lit one, and the lit
    // triangle's highlight is the one the frame shows (measured on the AN1
    // ground camera: a cliff facet whose tri-1 is back-facing carries the
    // +49 highlight, which tri-1's normal cannot produce).
    [specDot, glint] = specularTerms(nx, ny, nz, vix, viy, viz, this.sunX, this.sunY, this.sunZ);
    packedSpec = packSpecular(specDot, glint);
    out[at] = xbr;
    out[at + 1] = ybr;
    out[at + 2] = zbr;
    out[at + 3] = data[bro + CORNER_ZONE]!;
    out[at + 4] = this.smoothNoise ? data[bro + CORNER_NOISE]! : noise;
    out[at + 5] = subdiv;
    out[at + 6] = nx;
    out[at + 7] = ny;
    out[at + 8] = nz;
    out[at + 9] = water2;
    out[at + 10] = valley;
    out[at + 11] = packedSpec;
    at += DETAIL_VERTEX_FLOATS;
    out[at] = xbl;
    out[at + 1] = ybl;
    out[at + 2] = zbl;
    out[at + 3] = data[blo + CORNER_ZONE]!;
    out[at + 4] = this.smoothNoise ? data[blo + CORNER_NOISE]! : noise;
    out[at + 5] = subdiv;
    out[at + 6] = nx;
    out[at + 7] = ny;
    out[at + 8] = nz;
    out[at + 9] = water2;
    out[at + 10] = valley;
    out[at + 11] = packedSpec;
    at += DETAIL_VERTEX_FLOATS;
    out[at] = xtl;
    out[at + 1] = ytl;
    out[at + 2] = ztl;
    out[at + 3] = data[tlo + CORNER_ZONE]!;
    out[at + 4] = this.smoothNoise ? data[tlo + CORNER_NOISE]! : noise;
    out[at + 5] = subdiv;
    out[at + 6] = nx;
    out[at + 7] = ny;
    out[at + 8] = nz;
    out[at + 9] = water2;
    out[at + 10] = valley;
    out[at + 11] = packedSpec;
    sink.length += 6;
  }
}

/**
 * /: one triangle's specular inputs, from its normal `n`,
 * the unit view `V` and the unit sun `L`.
 *
 *   R·V with R = 2(n·L)n − L, clamped [0.001, 1]   (the Phong dot)
 *   f = 1 − max((2n(n·V) − V).z, 0), clamped       (the water sky-reflection
 *                                                  facing)
 *
 * Both are flat over a leaf triangle in the renderer: the specular is evaluated
 * once per triangle's block, not per fragment. A per-fragment view puts a full
 * highlight on a 25 m facet whose reflected sun is merely near the view
 * (measured ~8× too strong on the AN1 ground camera).
 */
function specularTerms(
  nx: number,
  ny: number,
  nz: number,
  vx: number,
  vy: number,
  vz: number,
  sunX: number,
  sunY: number,
  sunZ: number,
): [number, number] {
  const nSun = nx * sunX + ny * sunY + nz * sunZ;
  const rx = 2 * nSun * nx - sunX;
  const ry = 2 * nSun * ny - sunY;
  const rz = 2 * nSun * nz - sunZ;
  const specDot = Math.min(1, Math.max(0.001, rx * vx + ry * vy + rz * vz));
  const nView = nx * vx + ny * vy + nz * vz;
  const faceZ = 2 * nz * nView - vz;
  const glint = Math.min(1, Math.max(0.001, 1 - Math.max(faceZ, 0)));
  return [specDot, glint];
}

/**
 * The quadtree recursion, shared by the single-buffer builder and the
 * streaming one. `limit` is the triangle count at which the budget stops a
 * cell (`isLeaf`); `cellFacingSize` is the quad's projected facing size, halved
 * per level (exact in binary floating point, so `leafSize` is bit-identical to
 * `facingSize / 2**depth`).
 */
function subdivide(
  tree: DetailQuadtree,
  tl: number,
  tr: number,
  bl: number,
  br: number,
  depth: number,
  cellFacingSize: number,
  limit: number,
): void {
  if (tree.clipped(tl, tr, bl, br, depth)) return;
  if (tree.isLeaf(tl, tr, bl, br, depth, cellFacingSize, limit)) {
    tree.emit(tl, tr, bl, br, depth);
    return;
  }
  // The split's five corners are only needed while its four children are
  // built: mark before allocating and release after the last child returns,
  // which keeps the arena's live set at O(depth·5) (see `CornerArena`).
  const mark = tree.markCorners();
  const edge = tree.cellEdgeAt(depth);
  const mt = tree.midpoint(tl, tr, depth, edge);
  const mr = tree.midpoint(tr, br, depth, edge);
  const mb = tree.midpoint(bl, br, depth, edge);
  const ml = tree.midpoint(tl, bl, depth, edge);
  const c = tree.centre(tl, tr, bl, br, depth, edge);
  const leafSize = cellFacingSize / 2;
  subdivide(tree, tl, mt, ml, c, depth + 1, leafSize, limit);
  subdivide(tree, mt, tr, c, mr, depth + 1, leafSize, limit);
  subdivide(tree, ml, c, bl, mb, depth + 1, leafSize, limit);
  subdivide(tree, c, mr, mb, br, depth + 1, leafSize, limit);
  tree.releaseCorners(mark);
}

/**
 * Pass 1 of a build: the cells that get at least one leaf. The cheap
 * `candidateCell` test only reserves cells that could meet the frustum; the
 * exact per-cell cull happens in `rootQuad` when each cell is built.
 */
function collectCells(tree: DetailQuadtree, chunks: readonly DetailChunkRect[]): CellList {
  const cells = new CellList();
  for (const chunk of chunks) {
    const colStart = Math.max(chunk.col0, tree.minCol);
    const colEnd = Math.min(chunk.col1, tree.maxCol);
    const rowEnd = Math.min(chunk.row1, tree.maxRow);
    for (let row = Math.max(chunk.row0, tree.minRow); row < rowEnd; row += 1) {
      for (let col = colStart; col < colEnd; col += 1) {
        if (tree.candidateCell(col, row)) cells.push(col, row);
      }
    }
  }
  return cells;
}

/** Build a cell's quadtree, returning false when the cell's root was culled. */
function buildCell(tree: DetailQuadtree, col: number, row: number, limit: number): boolean {
  const mark = tree.markCorners();
  const root = tree.rootQuad(col, row);
  if (!root) {
    tree.releaseCorners(mark);
    return false;
  }
  subdivide(
    tree,
    root[0]!,
    root[1]!,
    root[2]!,
    root[3]!,
    0,
    tree.facingSize(root[0]!, root[1]!, root[2]!, root[3]!),
    limit,
  );
  tree.releaseCorners(mark);
  return true;
}

/**
 * Build the adaptive terrain mesh for one camera into **one** buffer.
 *
 * `chunks` are the cell rectangles of the chunks that survived the renderer's
 * chunk-level cull; the per-cell frustum, RenderRange and bounding-box tests
 * here are the renderer's per-cell culls (terrain.md rule 4).
 *
 * This is the bounded single-buffer form: once the budget is spent a cell is
 * emitted coarser than `FrTextureSize` asks (`truncated`) so the mesh has no
 * holes. The final render uses `buildDetailMeshes` instead, which streams the
 * same quadtree in batches and therefore never coarsens.
 */
export function buildDetailMesh(inputs: DetailMeshInputs): DetailMesh {
  const maxTriangles = inputs.maxTriangles ?? DEFAULT_DETAIL_TRIANGLE_BUDGET;
  // Reserve one final-render tile's usual vertex count up front (capped by the
  // budget: three vertices per triangle), so a close camera does not pay for
  // four doubling growths of a multi-hundred-MB buffer. `VertexSink.finish`
  // drops the unused tail, so a small mesh does not keep the reservation.
  const initialVertices = Math.min(1 << 20, Math.max(1 << 16, maxTriangles * 3));
  const tree = new DetailQuadtree(inputs, initialVertices);
  const cells = collectCells(tree, inputs.chunks);
  const floorTriangles = 2 * cells.count;

  // The hard limit is the budget, raised when the unavoidable floor (one leaf
  // per visible cell) is already above it: a large tile of a huge landscape
  // culls in over a million cells, and capping below the floor would either
  // leave holes or reject the whole mesh — unless the caller asked for exactly
  // that (`rejectOverBudget`).
  if (inputs.rejectOverBudget && floorTriangles > maxTriangles) {
    return {
      vertices: new Float32Array(0),
      count: 0,
      maxBytes: maxTriangles * 3 * DETAIL_VERTEX_BYTES,
      overBudget: true,
      floorTriangles,
    };
  }
  const budget = Math.max(maxTriangles, floorTriangles);
  for (let index = 0; index < cells.count; index += 1) {
    // Each cell's limit is the budget minus two triangles for every cell still
    // to come: the floor is unavoidable, so only the splits are capped.
    const limit = budget - 2 * (cells.count - 1 - index) - tree.stopSlack;
    buildCell(tree, cells.col(index), cells.row(index), limit);
  }

  const vertices = tree.sink.finish();
  return {
    vertices,
    count: tree.sink.length,
    maxBytes: budget * 3 * DETAIL_VERTEX_BYTES,
    floorTriangles,
    truncated: tree.truncated,
    ...(tree.smoothShading
      ? { smoothNormals: tree.smoothNormals(vertices, tree.sink.length) }
      : {}),
  };
}

/**
 * Build the adaptive terrain mesh for one camera as a sequence of **batches**,
 * each within the triangle budget. This is the final render's path.
 *
 * The renderer has no cap: the quadtree of one 2× AA 1920×1080 frame at
 * `FrTextureSize 7` (`mountain7.v4s`) needs far more than the 5 M
 * triangles a single buffer may hold. Capping one build per tile coarsened
 * everything after the budget ran out — whole distant mountains came out as
 * unsubdivided 30 m quads (`buildDetailMesh`'s `truncated`). Splitting the tile
 * into smaller *builds* is not enough either: a build's demand is very uneven
 * (near cells at the depth cap dominate), so a chunk batch can still starve.
 *
 * Streaming instead flushes the vertex sink **between cells**: each cell gets
 * the whole budget for its own quadtree (so it is never coarsened — one cell's
 * leaf set is at most `2·4^(cap+1)`, 0.5 M at the maximum depth cap). A cell
 * that would push the batch over the budget is dropped from it and rebuilt as
 * the first cell of the next batch, so every batch fits the budget and a build
 * that fits stays a single batch. The union is byte-identical to an uncapped
 * build, and only one vertex buffer is live at a time.
 *
 * `onMesh` must consume each mesh synchronously: its vertices are a view of the
 * reused sink and are overwritten when the next batch starts. An empty build
 * emits nothing. `rejectOverBudget` is ignored (the floor is spread over
 * batches instead of rejected).
 */
export function buildDetailMeshes(
  inputs: DetailMeshInputs,
  onMesh: (mesh: DetailMesh) => void,
): void {
  const maxTriangles = inputs.maxTriangles ?? DEFAULT_DETAIL_TRIANGLE_BUDGET;
  const initialVertices = Math.min(1 << 20, Math.max(1 << 16, maxTriangles * 3));
  const tree = new DetailQuadtree(inputs, initialVertices);
  const cells = collectCells(tree, inputs.chunks);
  const floorTriangles = 2 * cells.count;
  const budget = Math.max(maxTriangles, 2);
  // The largest leaf set one cell can emit: leaves reach `cap + 1`. A batch is
  // at most the budget, or one cell when a caller's budget is below its maximum.
  const maxCellTriangles = 2 * 4 ** (tree.cap + 1);
  const maxBytes = Math.max(budget, maxCellTriangles) * 3 * DETAIL_VERTEX_BYTES;
  const flush = (): void => {
    if (tree.triangles === 0) return;
    const vertices = tree.sink.view();
    onMesh({
      vertices,
      count: tree.sink.length,
      maxBytes,
      floorTriangles,
      ...(tree.smoothShading
        ? { smoothNormals: tree.smoothNormals(vertices, tree.sink.length) }
        : {}),
    });
    tree.sink.reset();
    tree.triangles = 0;
  };
  for (let index = 0; index < cells.count; index += 1) {
    const col = cells.col(index);
    const row = cells.row(index);
    const verticesBefore = tree.sink.length;
    const trianglesBefore = tree.triangles;
    // `isLeaf` compares against the *cumulative* count, so a cell's limit is
    // the batch's start plus the whole budget: every cell may spend the budget
    // on its own quadtree, however much the batch has already emitted.
    buildCell(tree, col, row, trianglesBefore + budget);
    // A cell that overflows the batch starts the next one: drop the vertices it
    // just appended and rebuild it there (the build is deterministic). A cell
    // that alone exceeds the budget has to stay, or the batch would never make
    // progress; `maxBytes` covers that one.
    if (tree.triangles > budget && trianglesBefore > 0) {
      tree.sink.length = verticesBefore;
      tree.triangles = trianglesBefore;
      flush();
      buildCell(tree, col, row, budget);
    }
  }
  flush();
}
