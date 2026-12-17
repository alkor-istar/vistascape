/**
 * Material patches: small lit swatches of a colour slot for the Materials
 * panel, drawn on the renderer's own WebGL2 context.
 *
 * A patch is a 33x33 dome (flat top, steep sides, so slope-dependent paths
 * such as the triplanar blend show) seen from the south at 50 degrees; water
 * slots use a flat plane and sky slots a CPU gradient chip. The pass renders
 * into a private framebuffer and reads each patch back as RGBA, then restores
 * every piece of GL state it touched, so it can run between preview frames.
 */
import type { Vec3 } from './camera';
import type { Program } from './gpu/program';
import type { Rgb } from './lighting';
import { MATERIAL_PATCH_FRAGMENT, MATERIAL_PATCH_VERTEX } from './shaders/materialPatch';
import { toneMapParams } from './shaders/toneMap';

/** The dome's grid is 33 x 33 vertices. */
export const PATCH_GRID = 33;

/** The slots drawn as a sky gradient chip instead of a lit patch. */
export const SKY_PATCH_SLOTS: ReadonlySet<number> = new Set([
  0x19, 0x1a, 0x20, 0x21, 0x4c, 0x4d, 0x4e, 0x4f,
]);
/** The sky-role slots whose chip is the bare gradient (the others add a disc of their colour). */
const GRADIENT_ONLY_SLOTS: ReadonlySet<number> = new Set([0x19, 0x1a, 0x20, 0x21]);
export const WATER_PATCH_FIRST = 0x32;
export const WATER_PATCH_LAST = 0x37;

export type PatchKind = 'ground' | 'water' | 'sky';

export function patchKindOf(slot: number): PatchKind {
  if (SKY_PATCH_SLOTS.has(slot)) return 'sky';
  if (slot >= WATER_PATCH_FIRST && slot <= WATER_PATCH_LAST) return 'water';
  return 'ground';
}

/** The frame lighting a patch shares with the preview. */
export interface PatchLighting {
  sunDir: Vec3;
  sun: Rgb;
  ambient: Rgb;
  /** The lit haze colour (0..255) and the haze density. */
  hazeLit: Rgb;
  hazeDensity: number;
  gain: number;
  reference: number;
  /** Sky colours, 0..1. */
  horizon: Vec3;
  zenith: Vec3;
  /** Whether the slot colour texture arrays are live. */
  texturesOn: boolean;
  /** Enhanced: tone map, slope blend, water reflection. */
  enhanced: boolean;
}

export interface MaterialPatch {
  slot: number;
  size: number;
  /** Top row first, RGBA8, `size * size * 4` bytes. */
  rgba: Uint8Array;
}

/** A patch's mesh: interleaved position + normal, and triangle indices. */
export interface PatchMesh {
  vertices: Float32Array;
  indices: Uint16Array;
}

const DOME_HEIGHT = 0.9;
const DOME_FLAT = 0.4;
const DOME_EDGE = 0.95;

/** The dome height at (x, y) in [-1, 1]; 0 outside the rim. */
export function domeHeight(x: number, y: number): number {
  const r = Math.hypot(x, y);
  const t = Math.min(Math.max((r - DOME_FLAT) / (DOME_EDGE - DOME_FLAT), 0), 1);
  const smooth = t * t * (3 - 2 * t);
  return DOME_HEIGHT * (1 - smooth);
}

/** Build the 33 x 33 patch mesh (`flat` for water: every height 0). */
export function buildPatchMesh(flat: boolean): PatchMesh {
  const n = PATCH_GRID;
  const heights = new Float64Array(n * n);
  const coord = (i: number) => (i / (n - 1)) * 2 - 1;
  if (!flat) {
    for (let j = 0; j < n; j += 1) {
      for (let i = 0; i < n; i += 1) heights[j * n + i] = domeHeight(coord(i), coord(j));
    }
  }
  const at = (i: number, j: number) =>
    heights[Math.min(Math.max(j, 0), n - 1) * n + Math.min(Math.max(i, 0), n - 1)]!;
  const step = 2 / (n - 1);
  const vertices = new Float32Array(n * n * 6);
  for (let j = 0; j < n; j += 1) {
    for (let i = 0; i < n; i += 1) {
      const dzdx = (at(i + 1, j) - at(i - 1, j)) / (2 * step);
      const dzdy = (at(i, j + 1) - at(i, j - 1)) / (2 * step);
      const length = Math.hypot(dzdx, dzdy, 1);
      const o = (j * n + i) * 6;
      vertices[o] = coord(i);
      vertices[o + 1] = coord(j);
      vertices[o + 2] = heights[j * n + i]!;
      vertices[o + 3] = -dzdx / length;
      vertices[o + 4] = -dzdy / length;
      vertices[o + 5] = 1 / length;
    }
  }
  const indices = new Uint16Array((n - 1) * (n - 1) * 6);
  let k = 0;
  for (let j = 0; j < n - 1; j += 1) {
    for (let i = 0; i < n - 1; i += 1) {
      const a = j * n + i;
      indices.set([a, a + 1, a + n, a + 1, a + n + 1, a + n], k);
      k += 6;
    }
  }
  return { vertices, indices };
}

const ELEVATION = (50 * Math.PI) / 180;

/** The column-major orthographic view of the patch: south-looking, 50 degrees up. */
export function patchMatrix(): Float32Array {
  const s = Math.sin(ELEVATION);
  const c = Math.cos(ELEVATION);
  const scale = 1 / 1.1;
  // screen x = x, screen y = y*s + z*c, depth (nearer = smaller) = (y*c - z*s) / 2.5.
  const m = new Float32Array(16);
  m[0] = scale;
  m[5] = s * scale;
  m[9] = c * scale;
  m[6] = c / 2.5;
  m[10] = -s / 2.5;
  m[15] = 1;
  return m;
}

const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

/**
 * A sky chip: horizon-to-zenith gradient, with a disc of the slot's own colour
 * for the slots that are objects in the sky (clouds, sun, ambient, moon).
 */
export function skyChip(
  size: number,
  horizon: Vec3,
  zenith: Vec3,
  slot: number,
  slotRgb: Rgb,
): Uint8Array {
  const out = new Uint8Array(size * size * 4);
  const disc = !GRADIENT_ONLY_SLOTS.has(slot);
  for (let y = 0; y < size; y += 1) {
    const t = size > 1 ? y / (size - 1) : 0;
    for (let x = 0; x < size; x += 1) {
      const o = (y * size + x) * 4;
      let rgb: readonly number[] = [
        lerp(zenith[0], horizon[0], t) * 255,
        lerp(zenith[1], horizon[1], t) * 255,
        lerp(zenith[2], horizon[2], t) * 255,
      ];
      if (disc && Math.hypot(x + 0.5 - size / 2, y + 0.5 - size / 2) < size * 0.28) rgb = slotRgb;
      out[o] = Math.round(Math.min(Math.max(rgb[0]!, 0), 255));
      out[o + 1] = Math.round(Math.min(Math.max(rgb[1]!, 0), 255));
      out[o + 2] = Math.round(Math.min(Math.max(rgb[2]!, 0), 255));
      out[o + 3] = 255;
    }
  }
  return out;
}

/** Haze blend weight for a patch seen from a fixed distance (the terrain's formula). */
export function patchHazeWeight(density: number): number {
  return Math.floor((density * 16000) / 131072);
}

/** Flip a bottom-up readback into top-down rows. */
export function flipRows(rgba: Uint8Array, size: number): Uint8Array {
  const out = new Uint8Array(rgba.length);
  const stride = size * 4;
  for (let y = 0; y < size; y += 1) {
    out.set(rgba.subarray((size - 1 - y) * stride, (size - y) * stride), y * stride);
  }
  return out;
}

/** The GL objects of the patch pass; lives as long as the renderer's GPU resources. */
export class MaterialPatchTarget {
  private readonly gl: WebGL2RenderingContext;
  private framebuffer: WebGLFramebuffer | null = null;
  private colour: WebGLTexture | null = null;
  private depth: WebGLRenderbuffer | null = null;
  private targetSize = 0;
  private readonly meshes = new Map<boolean, MeshBuffers>();

  constructor(gl: WebGL2RenderingContext) {
    this.gl = gl;
  }

  /** (Re)allocate the framebuffer for `size`; false when it cannot be completed. */
  ensure(size: number): boolean {
    const gl = this.gl;
    if (this.framebuffer && this.targetSize === size) return true;
    this.release();
    const framebuffer = gl.createFramebuffer();
    const colour = gl.createTexture();
    const depth = gl.createRenderbuffer();
    if (!framebuffer || !colour || !depth) return false;
    this.framebuffer = framebuffer;
    this.colour = colour;
    this.depth = depth;
    this.targetSize = size;
    gl.bindTexture(gl.TEXTURE_2D, colour);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, size, size, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.bindRenderbuffer(gl.RENDERBUFFER, depth);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT16, size, size);
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, colour, 0);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depth);
    return gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
  }

  /**
   * Draw one patch and read it back, top row first. The caller has bound the
   * program and set its uniforms; this only handles geometry and the target.
   */
  draw(flat: boolean, size: number): Uint8Array {
    const gl = this.gl;
    const mesh = this.mesh(flat);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.framebuffer);
    gl.viewport(0, 0, size, size);
    gl.clearColor(0, 0, 0, 0);
    gl.clearDepth(1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.bindVertexArray(mesh.vao);
    gl.drawElements(gl.TRIANGLES, mesh.count, gl.UNSIGNED_SHORT, 0);
    const pixels = new Uint8Array(size * size * 4);
    gl.readPixels(0, 0, size, size, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    return flipRows(pixels, size);
  }

  private mesh(flat: boolean): MeshBuffers {
    const cached = this.meshes.get(flat);
    if (cached) return cached;
    const gl = this.gl;
    const data = buildPatchMesh(flat);
    const vao = gl.createVertexArray();
    const vertexBuffer = gl.createBuffer();
    const indexBuffer = gl.createBuffer();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, vertexBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, data.vertices, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 24, 12);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, data.indices, gl.STATIC_DRAW);
    const buffers: MeshBuffers = {
      vao,
      vertexBuffer,
      indexBuffer,
      count: data.indices.length,
    };
    this.meshes.set(flat, buffers);
    return buffers;
  }

  private release(): void {
    const gl = this.gl;
    if (this.framebuffer) gl.deleteFramebuffer(this.framebuffer);
    if (this.colour) gl.deleteTexture(this.colour);
    if (this.depth) gl.deleteRenderbuffer(this.depth);
    this.framebuffer = null;
    this.colour = null;
    this.depth = null;
    this.targetSize = 0;
  }

  dispose(): void {
    const gl = this.gl;
    this.release();
    for (const mesh of this.meshes.values()) {
      gl.deleteVertexArray(mesh.vao);
      gl.deleteBuffer(mesh.vertexBuffer);
      gl.deleteBuffer(mesh.indexBuffer);
    }
    this.meshes.clear();
  }
}

interface MeshBuffers {
  vao: WebGLVertexArrayObject | null;
  vertexBuffer: WebGLBuffer | null;
  indexBuffer: WebGLBuffer | null;
  count: number;
}

/** The program variants of the patch pass (cache key + defines). */
export function patchProgramDefines(enhanced: boolean): Record<string, number> {
  return { ENHANCED: enhanced ? 1 : 0, TONE_MAPPING: enhanced ? 1 : 0 };
}

export { MATERIAL_PATCH_FRAGMENT, MATERIAL_PATCH_VERTEX };

/** Per-patch uniform values, set on a bound patch program. */
export function setPatchUniforms(
  gl: WebGL2RenderingContext,
  program: Program,
  lighting: PatchLighting,
  slot: number,
  rgb: Rgb,
  kind: PatchKind,
  textured: boolean,
): void {
  gl.uniformMatrix4fv(program.uniform('uMvp'), false, patchMatrix());
  gl.uniform4f(program.uniform('uSunDir'), ...lighting.sunDir, lighting.gain);
  gl.uniform4f(program.uniform('uSun'), ...lighting.sun, 0);
  gl.uniform4f(program.uniform('uAmbient'), ...lighting.ambient, 0);
  gl.uniform4f(
    program.uniform('uHaze'),
    ...lighting.hazeLit,
    patchHazeWeight(lighting.hazeDensity),
  );
  gl.uniform4f(program.uniform('uMaterial'), rgb[0], rgb[1], rgb[2], slot);
  gl.uniform4f(
    program.uniform('uParams'),
    textured && lighting.texturesOn ? 1 : 0,
    kind === 'water' ? 1 : 0,
    lighting.reference,
    0,
  );
  gl.uniform4f(program.uniform('uSkyHorizon'), ...lighting.horizon, 0);
  gl.uniform4f(program.uniform('uToneParams'), ...toneMapParams());
}
