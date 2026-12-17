/**
 * Octahedral tree impostors (Enhanced `treeImpostors`, define
 * `TREE_IMPOSTORS`; plan section 6).
 *
 * The preview draws a 3D tree smaller than a few pixels as something cheaper
 * than its branch mesh. Classic uses the 2D blade fan; with this feature the
 * far trees draw as one camera-facing quad that samples a **runtime-baked
 * atlas** of the tree's own 3D template seen from a hemi-octahedral grid of
 * view directions. No art is shipped: the atlas is rendered from the kernel's
 * templates (`kernel/src/trees/geometry.rs`) when they arrive.
 *
 * ## Atlas
 *
 * One atlas per (species, 3D variant) present in the layer, as one layer of two
 * `TEXTURE_2D_ARRAY`s, each layer an `N × N` grid of `px × px` views:
 *
 * - **material** RGBA8: R = the colour slot / 255 (the shared material path
 *   reads the colour table and the per-tree jitter, so a colour-slot edit
 *   needs no rebake), G = 1 for a leaf ribbon (0 for a branch prism), A =
 *   coverage;
 * - **normal + depth** RGBA8: RGB = the shading normal · ½ + ½, A = the depth
 *   toward the viewer in bounding-sphere radii · ½ + ½.
 *
 * View `(i, j)` looks from `hemiOctDecode(−1 + 2i/(N−1), −1 + 2j/(N−1))` (the
 * grid includes the horizon and the corners). The tiers: 8×8 views at 128 px
 * (high), 8×8 at 64 px (mid), 4×4 at 64 px (low) ({@link impostorLayout}).
 *
 * ## Drawing
 *
 * The quad is centred on the template's bounding sphere and faces the camera
 * (`impostorBasis` of the view direction). The fragment blends the **three
 * nearest views** ({@link nearestViews}, barycentric in the view grid). For
 * each, the camera ray through the fragment is intersected with that view's
 * plane, then moved once along the ray to the depth stored there (one-step
 * depth-aware parallax), so the three views agree on where the crown is. The
 * coverage and the normal are blended; the slot and the leaf flag come from
 * the strongest view. The result feeds the lit tree fragment unchanged
 * (`treeFragmentSource`), so the impostor is shaded like the mesh: the same
 * slot colour and jitter, prism/ribbon formulas, shadow map, crown
 * self-shadow, haze and HDR path.
 *
 * ## Memory and lifetime
 *
 * Only the (species, variant) pairs the layer uses are baked; when more pairs
 * are present than the tier's {@link impostorLayout} capacity, each species
 * bakes its first variant only and every variant draws from it. A new
 * template set or layer rebakes. The atlas lives with the other GPU resources,
 * so a context restore rebuilds it on the next preview frame. Final renders
 * never use impostors.
 */
import type { ProgramCache } from './gpu/program';
import type { QualityTier } from './gpu/device';
import { TREE_IMPOSTOR_BAKE_FRAGMENT, TREE_IMPOSTOR_BAKE_VERTEX } from './shaders/treeImpostors';
import type { TreeCrown } from './trees';

export type ImpostorVec3 = [number, number, number];

/** The view grid and the per-view resolution of a tier, and the atlas capacity. */
export interface ImpostorLayout {
  /** Views per side (N). */
  grid: number;
  /** Pixels per view side. */
  viewPx: number;
  /** Atlas layers (baked impostors) at most. */
  capacity: number;
}

/** The tier table (plan section 6). */
export function impostorLayout(tier: QualityTier): ImpostorLayout {
  switch (tier) {
    case 'low':
      return { grid: 4, viewPx: 64, capacity: 16 };
    case 'mid':
      return { grid: 8, viewPx: 64, capacity: 16 };
    default:
      return { grid: 8, viewPx: 128, capacity: 8 };
  }
}

/**
 * Preview trees below this projected height draw as impostors while the
 * feature is on (the blade fans' {@link PREVIEW_IMPOSTOR_PX} is 8): an atlas
 * view still resolves a 16 px tree.
 */
export const IMPOSTOR_PREVIEW_PX = 16;

/** Hemi-octahedral encoding of a direction (z clamped to the upper hemisphere) to `[−1, 1]²`. */
export function hemiOctEncode(direction: readonly number[]): [number, number] {
  const x = direction[0]!;
  const y = direction[1]!;
  const z = Math.max(direction[2]!, 0);
  const sum = Math.abs(x) + Math.abs(y) + z;
  if (!(sum > 0)) return [0, 0];
  const px = x / sum;
  const py = y / sum;
  return [px + py, px - py];
}

/** The inverse of {@link hemiOctEncode}: a unit direction with z ≥ 0. */
export function hemiOctDecode(u: number, v: number): ImpostorVec3 {
  const px = (u + v) / 2;
  const py = (u - v) / 2;
  const z = Math.max(1 - Math.abs(px) - Math.abs(py), 0);
  const length = Math.hypot(px, py, z) || 1;
  return [px / length, py / length, z / length];
}

/** The direction view `(i, j)` of an `n × n` grid looks from. */
export function viewDirection(i: number, j: number, n: number): ImpostorVec3 {
  const scale = 2 / Math.max(n - 1, 1);
  return hemiOctDecode(-1 + i * scale, -1 + j * scale);
}

/** The three views a direction blends, with barycentric weights summing to 1. */
export interface ImpostorViews {
  views: [[number, number], [number, number], [number, number]];
  weights: [number, number, number];
}

/** The three nearest views of an `n × n` grid for a direction (the shader mirrors it). */
export function nearestViews(direction: readonly number[], n: number): ImpostorViews {
  const [u, v] = hemiOctEncode(direction);
  const span = n - 1;
  const gx = ((u + 1) / 2) * span;
  const gy = ((v + 1) / 2) * span;
  const cx = Math.min(Math.max(Math.floor(gx), 0), n - 2);
  const cy = Math.min(Math.max(Math.floor(gy), 0), n - 2);
  const fx = Math.min(Math.max(gx - cx, 0), 1);
  const fy = Math.min(Math.max(gy - cy, 0), 1);
  if (fx >= fy) {
    return {
      views: [
        [cx, cy],
        [cx + 1, cy],
        [cx + 1, cy + 1],
      ],
      weights: [1 - fx, fx - fy, fy],
    };
  }
  return {
    views: [
      [cx, cy],
      [cx, cy + 1],
      [cx + 1, cy + 1],
    ],
    weights: [1 - fy, fy - fx, fx],
  };
}

/**
 * A view's image axes: `right` is horizontal, `up` completes the frame with
 * `up · z ≥ 0`. Straight down falls back to `right = +x`.
 */
export function impostorBasis(direction: readonly number[]): {
  right: ImpostorVec3;
  up: ImpostorVec3;
} {
  const [dx, dy, dz] = [direction[0]!, direction[1]!, direction[2]!];
  let rx = -dy;
  let ry = dx;
  const length = Math.hypot(rx, ry);
  if (length < 1e-6) {
    rx = 1;
    ry = 0;
  } else {
    rx /= length;
    ry /= length;
  }
  // up = direction × right (right has no z).
  const up: ImpostorVec3 = [-dz * ry, dz * rx, dx * ry - dy * rx];
  return { right: [rx, ry, 0], up };
}

/* The shader forms of the helpers above: `IMPOSTOR_OCT_GLSL` (shaders/treeImpostors.ts). */

/** The bounding sphere of a template, in template-local metres. */
export interface ImpostorBounds {
  centre: ImpostorVec3;
  radius: number;
}

/** The bounding sphere (AABB centre, farthest vertex) of interleaved vertices. */
export function templateBounds(
  vertices: Float32Array,
  vertexCount: number,
  stride: number,
): ImpostorBounds {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let v = 0; v < vertexCount; v += 1) {
    for (let k = 0; k < 3; k += 1) {
      const value = vertices[v * stride + k]!;
      if (value < min[k]!) min[k] = value;
      if (value > max[k]!) max[k] = value;
    }
  }
  if (vertexCount === 0) return { centre: [0, 0, 0], radius: 1 };
  const centre: ImpostorVec3 = [
    (min[0]! + max[0]!) / 2,
    (min[1]! + max[1]!) / 2,
    (min[2]! + max[2]!) / 2,
  ];
  let radius2 = 0;
  for (let v = 0; v < vertexCount; v += 1) {
    const dx = vertices[v * stride]! - centre[0];
    const dy = vertices[v * stride + 1]! - centre[1];
    const dz = vertices[v * stride + 2]! - centre[2];
    radius2 = Math.max(radius2, dx * dx + dy * dy + dz * dz);
  }
  return { centre, radius: Math.max(Math.sqrt(radius2), 0.05) * 1.02 };
}

/** What a bake draws: one 3D template's buffers. */
export interface ImpostorBakeSource {
  vertexBuffer: WebGLBuffer;
  indexBuffer: WebGLBuffer;
  indexCount: number;
  /** Floats per vertex (`TEMPLATE_VERTEX_FLOATS`). */
  vertexFloats: number;
  bounds: ImpostorBounds;
  crown: TreeCrown | null;
}

/** A baked impostor: its atlas layer and the template's sphere and crown. */
export interface ImpostorSlot {
  layer: number;
  /** The species it was baked from (the wind reads its size). */
  species: number;
  bounds: ImpostorBounds;
  crown: TreeCrown | null;
}

/** The dense (species, variant) key the atlas maps: `species·4 + variant`. */
export function impostorKey(species: number, variant: number): number {
  return species * 4 + variant;
}

/** Keys per species and variant (4 × 4). */
export const IMPOSTOR_KEYS = 16;

/**
 * The keys to bake for the (species, variant) keys a layer uses: all of them
 * when they fit `capacity`, else one per species (its lowest variant). Returns
 * the baked keys and, per used key, the baked key it draws from.
 */
export function impostorPlan(
  used: readonly number[],
  capacity: number,
): { bake: number[]; drawFrom: Map<number, number> } {
  const unique = [...new Set(used)].sort((a, b) => a - b);
  const drawFrom = new Map<number, number>();
  if (unique.length <= capacity) {
    for (const key of unique) drawFrom.set(key, key);
    return { bake: unique, drawFrom };
  }
  const first = new Map<number, number>();
  for (const key of unique) {
    const species = Math.floor(key / 4);
    if (!first.has(species)) first.set(species, key);
    drawFrom.set(key, first.get(species)!);
  }
  return { bake: [...first.values()], drawFrom };
}

/** The bake attributes and their float offsets in a template vertex. */
const BAKE_ATTRIBUTES = [
  ['aLocal', 3, 0],
  ['aSlot', 1, 3],
  ['aUv', 2, 4],
  ['aNormal', 3, 6],
  ['aMode', 1, 9],
] as const;

/** The two atlas texture arrays, their bake, and the key → layer map. */
export class TreeImpostorAtlas {
  private readonly gl: WebGL2RenderingContext;
  private material: WebGLTexture | null = null;
  private normal: WebGLTexture | null = null;
  private framebuffer: WebGLFramebuffer | null = null;
  private depth: WebGLRenderbuffer | null = null;
  private allocated = { size: 0, layers: 0 };
  /** What the current atlas was baked for. */
  private bakedKey = '';
  /** Per used key: the slot it draws (null when none). */
  private slots: (ImpostorSlot | null)[] = new Array<ImpostorSlot | null>(IMPOSTOR_KEYS).fill(null);
  /** The layout the atlas holds. */
  layout: ImpostorLayout = impostorLayout('high');
  /** Bumped on every (re)bake: part of the tree pass's frame key. */
  generation = 0;

  constructor(gl: WebGL2RenderingContext) {
    this.gl = gl;
  }

  /** The baked slot a (species, variant) draws from, or null. */
  slotFor(species: number, variant: number): ImpostorSlot | null {
    return this.slots[impostorKey(species, variant)] ?? null;
  }

  /**
   * Make the atlas hold `used` for the template set `templateKey`; a no-op
   * when it already does. `source` returns the 3D template a key bakes from.
   */
  ensure(
    programs: ProgramCache,
    layout: ImpostorLayout,
    used: readonly number[],
    templateKey: string,
    source: (species: number, variant: number) => ImpostorBakeSource | null,
  ): void {
    const plan = impostorPlan(used, layout.capacity);
    const key = JSON.stringify([templateKey, layout, plan.bake]);
    if (key === this.bakedKey) return;
    this.bakedKey = key;
    this.layout = layout;
    this.generation += 1;
    this.slots.fill(null);
    const sources = plan.bake.map((k) => ({ key: k, source: source(Math.floor(k / 4), k % 4) }));
    const baked = sources.filter((entry) => entry.source !== null);
    if (baked.length === 0) return;
    const size = layout.grid * layout.viewPx;
    if (!this.allocate(size, baked.length)) return;
    const layers = new Map<number, ImpostorSlot>();
    baked.forEach((entry, layer) => {
      const src = entry.source!;
      this.bake(programs, layout, layer, src);
      layers.set(entry.key, {
        layer,
        species: Math.floor(entry.key / 4),
        bounds: src.bounds,
        crown: src.crown,
      });
    });
    for (const [usedKey, from] of plan.drawFrom) this.slots[usedKey] = layers.get(from) ?? null;
  }

  /** Bind the two arrays at `materialUnit` and `normalUnit`. */
  bind(materialUnit: number, normalUnit: number): void {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0 + materialUnit);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.material);
    gl.activeTexture(gl.TEXTURE0 + normalUnit);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.normal);
    gl.activeTexture(gl.TEXTURE0);
  }

  /** (Re)create the arrays for `layers` atlases of `size²`. */
  private allocate(size: number, layers: number): boolean {
    const gl = this.gl;
    if (this.allocated.size === size && this.allocated.layers === layers && this.material) {
      return true;
    }
    this.release();
    const material = gl.createTexture();
    const normal = gl.createTexture();
    const framebuffer = gl.createFramebuffer();
    const depth = gl.createRenderbuffer();
    if (!material || !normal || !framebuffer || !depth) {
      if (material) gl.deleteTexture(material);
      if (normal) gl.deleteTexture(normal);
      if (framebuffer) gl.deleteFramebuffer(framebuffer);
      if (depth) gl.deleteRenderbuffer(depth);
      return false;
    }
    // A unit nothing else keeps state on across passes (the tree pass rebinds
    // its own units every frame).
    gl.activeTexture(gl.TEXTURE0);
    for (const texture of [material, normal]) {
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, texture);
      gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.RGBA8, size, size, layers);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    }
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
    gl.bindRenderbuffer(gl.RENDERBUFFER, depth);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, size, size);
    gl.bindRenderbuffer(gl.RENDERBUFFER, null);
    this.material = material;
    this.normal = normal;
    this.framebuffer = framebuffer;
    this.depth = depth;
    this.allocated = { size, layers };
    return true;
  }

  /** Render one template from every view into atlas layer `layer`. */
  private bake(
    programs: ProgramCache,
    layout: ImpostorLayout,
    layer: number,
    source: ImpostorBakeSource,
  ): void {
    const gl = this.gl;
    const program = programs.get(
      'tree-impostor-bake',
      TREE_IMPOSTOR_BAKE_VERTEX,
      TREE_IMPOSTOR_BAKE_FRAGMENT,
    );
    // Save the state the frame relies on.
    const previousFramebuffer = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) as WebGLFramebuffer;
    const viewport = gl.getParameter(gl.VIEWPORT) as Int32Array;
    const clear = gl.getParameter(gl.COLOR_CLEAR_VALUE) as Float32Array;
    const blend = gl.isEnabled(gl.BLEND);
    const scissor = gl.isEnabled(gl.SCISSOR_TEST);
    const cull = gl.isEnabled(gl.CULL_FACE);
    const depthTest = gl.isEnabled(gl.DEPTH_TEST);
    const depthFunc = gl.getParameter(gl.DEPTH_FUNC) as number;
    const depthMask = gl.getParameter(gl.DEPTH_WRITEMASK) as boolean;

    const vao = gl.createVertexArray();
    try {
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.framebuffer);
      gl.framebufferTextureLayer(
        gl.DRAW_FRAMEBUFFER,
        gl.COLOR_ATTACHMENT0,
        this.material,
        0,
        layer,
      );
      gl.framebufferTextureLayer(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT1, this.normal, 0, layer);
      gl.framebufferRenderbuffer(
        gl.DRAW_FRAMEBUFFER,
        gl.DEPTH_ATTACHMENT,
        gl.RENDERBUFFER,
        this.depth,
      );
      gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
      gl.disable(gl.BLEND);
      gl.disable(gl.SCISSOR_TEST);
      gl.disable(gl.CULL_FACE);
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.LESS);
      gl.depthMask(true);
      const size = layout.grid * layout.viewPx;
      gl.viewport(0, 0, size, size);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

      program.use();
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, source.vertexBuffer);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, source.indexBuffer);
      const stride = source.vertexFloats * 4;
      for (const [name, components, offset] of BAKE_ATTRIBUTES) {
        const location = program.attribute(name);
        if (location < 0) continue;
        gl.enableVertexAttribArray(location);
        gl.vertexAttribPointer(location, components, gl.FLOAT, false, stride, offset * 4);
      }
      const { centre, radius } = source.bounds;
      gl.uniform3f(program.uniform('uCentre'), centre[0], centre[1], centre[2]);
      gl.uniform1f(program.uniform('uRadius'), radius);
      for (let j = 0; j < layout.grid; j += 1) {
        for (let i = 0; i < layout.grid; i += 1) {
          const direction = viewDirection(i, j, layout.grid);
          const { right, up } = impostorBasis(direction);
          gl.uniform3fv(program.uniform('uFrameDir'), direction);
          gl.uniform3fv(program.uniform('uFrameRight'), right);
          gl.uniform3fv(program.uniform('uFrameUp'), up);
          gl.viewport(i * layout.viewPx, j * layout.viewPx, layout.viewPx, layout.viewPx);
          gl.drawElements(gl.TRIANGLES, source.indexCount, gl.UNSIGNED_INT, 0);
        }
      }
    } finally {
      gl.bindVertexArray(null);
      if (vao) gl.deleteVertexArray(vao);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, previousFramebuffer);
      gl.viewport(viewport[0]!, viewport[1]!, viewport[2]!, viewport[3]!);
      gl.clearColor(clear[0]!, clear[1]!, clear[2]!, clear[3]!);
      if (blend) gl.enable(gl.BLEND);
      if (scissor) gl.enable(gl.SCISSOR_TEST);
      if (cull) gl.enable(gl.CULL_FACE);
      if (!depthTest) gl.disable(gl.DEPTH_TEST);
      gl.depthFunc(depthFunc);
      gl.depthMask(depthMask);
    }
  }

  private release(): void {
    const gl = this.gl;
    if (this.material) gl.deleteTexture(this.material);
    if (this.normal) gl.deleteTexture(this.normal);
    if (this.framebuffer) gl.deleteFramebuffer(this.framebuffer);
    if (this.depth) gl.deleteRenderbuffer(this.depth);
    this.material = null;
    this.normal = null;
    this.framebuffer = null;
    this.depth = null;
    this.allocated = { size: 0, layers: 0 };
  }

  dispose(): void {
    this.release();
    this.slots.fill(null);
    this.bakedKey = '';
  }
}
