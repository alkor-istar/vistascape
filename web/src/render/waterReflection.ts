/**
 * Planar water reflections — the pure half.
 *
 * The Enhanced `waterReflection` feature renders the scene a second time into
 * a half-resolution colour target from a camera mirrored across the water
 * plane, then blends that image into the water surface with a Fresnel term.
 * This module owns the parts that can be reasoned about (and tested) without a
 * GL context: the mirrored camera, the mirrored world→clip matrix, the
 * half-resolution viewport, the Fresnel curve, the water-plane band and the
 * water-slot scan. The GL target is the one stateful piece and is recreated
 * with the rest of `GpuResources` after a context restore.
 *
 * Conventions match `camera.ts`: X east, Y north, Z up, camera space +z
 * forward. The water plane is horizontal at `WATER_PLANE_Z`.
 *
 * ## Why z = 0 is the water surface
 *
 * The kernel's sea-level pass (`water::apply_sea_level`) clamps every cell at
 * or below the level up to it, marks the water/beach slots and then subtracts
 * the level from every height — so a sea cell's derived height is exactly 0 and
 * the shader's world z for it is `0 · verticalScale + wave(x, y)`. The wave
 * field is the only displacement, hence the plane is z = 0 and the shader
 * gates the reflection to fragments within `waterPlaneBand` of it (a lake or
 * river the tools carved at some other elevation keeps the Classic glint
 * instead of reflecting across a plane it does not lie on).
 *
 * ## Mirrored camera
 *
 * Reflecting the camera basis and position across z = h is a *world-space*
 * reflection: `M = diag(1, 1, −1)` with a translation of `2h` on z. The
 * mirrored view matrix is `V · M`, so the mirrored clip matrix is simply the
 * original `viewProj` post-multiplied by `M` (see `mirrorViewProjection`).
 * Mirroring the matrix rather than rebuilding it from a near/far pair keeps
 * whatever the scene already folded in (the integer-frame correction, a
 * tile's sub-viewport) consistent.
 *
 * `det(M) = −1`, so the transform flips triangle winding; at the same time the
 * reflected camera looks at every above-plane surface from its *back* side,
 * which flips the winding again. The two cancels, so the pass keeps the
 * frame's `CCW` front faces and normal back-face culling: the terrain we see
 * in the reflection is the same set of facets the mirrored rays hit.
 *
 * Pixels line up with the main frame: for a reflected world point
 * `P' = M·P`, `(P' − M·C)·(M·r) = (P − C)·r` and the forward depth is
 * unchanged, so `P'` projects to exactly the pixel `P` does in the main view.
 * Sampling the reflection at the fragment's own screen position is therefore
 * exact (before the wave normal's perturbation).
 */
import { type CameraFrame, type Mat4, type Vec3 } from './camera';

/**
 * The world height of the flat sea surface (see the module comment). The wave
 * displacement is added on top of it by the terrain shader.
 */
export const WATER_PLANE_Z = 0;

/** How far the camera must be above the plane before the pass is worth it. */
export const WATER_PLANE_EPSILON = 0.5;

/** Water's Fresnel reflectance at normal incidence (IOR 1.33, Schlick). */
export const WATER_FRESNEL_F0 = 0.02;

/** The water colour slots (docs/architecture.md rule 1). */
export const WATER_SLOT_FIRST = 0x33;
export const WATER_SLOT_LAST = 0x37;

/** A camera reflected across the water plane. */
export interface MirrorCamera {
  /** The mirrored eye (`z' = 2h − z`). */
  position: Vec3;
  /** The reflected basis: every axis has its z negated. */
  frame: CameraFrame;
}

/** A GL viewport box (bottom-left origin, like `gl.viewport`). */
export interface ViewportRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** True when `camera` is above the plane by more than the epsilon. */
export function isAboveWaterPlane(camera: Vec3, planeZ: number = WATER_PLANE_Z): boolean {
  return (
    Number.isFinite(camera[0]) &&
    Number.isFinite(camera[1]) &&
    Number.isFinite(camera[2]) &&
    Number.isFinite(planeZ) &&
    camera[2] > planeZ + WATER_PLANE_EPSILON
  );
}

/**
 * Mirror a camera across `z = planeZ`. Returns null for a non-finite camera,
 * frame or plane: a reflection of a broken matrix would draw garbage, and the
 * caller skips the pass instead.
 *
 * The reflected basis is not orthonormal in the right-handed sense (its
 * determinant is −1); that is the point — see the module comment.
 */
export function mirrorCamera(
  camera: Vec3,
  frame: CameraFrame,
  planeZ: number = WATER_PLANE_Z,
): MirrorCamera | null {
  const values = [
    camera[0],
    camera[1],
    camera[2],
    planeZ,
    ...frame.forward,
    ...frame.right,
    ...frame.up,
  ];
  if (values.some((value) => !Number.isFinite(value))) return null;
  return {
    position: [camera[0], camera[1], 2 * planeZ - camera[2]],
    frame: {
      forward: [frame.forward[0], frame.forward[1], -frame.forward[2]],
      right: [frame.right[0], frame.right[1], -frame.right[2]],
      up: [frame.up[0], frame.up[1], -frame.up[2]],
    },
  };
}

/**
 * `viewProj · M`, where `M` reflects world space across `z = planeZ`.
 *
 * Column-major: the mirrored matrix's z column is the original's negated and
 * its translation gains `2h` times the original z column, so a point on the
 * plane is untouched (`M·p = p`) and a point above it maps to its mirror.
 * Applying this twice is the identity.
 */
export function mirrorViewProjection(viewProj: Mat4, planeZ: number = WATER_PLANE_Z): Mat4 {
  const out = new Float32Array(viewProj);
  const shift = 2 * planeZ;
  for (let row = 0; row < 4; row += 1) {
    const z = viewProj[8 + row]!;
    out[8 + row] = -z;
    out[12 + row] = viewProj[12 + row]! + shift * z;
  }
  return out;
}

/**
 * The half-resolution reflection target's size (at least 1×1). This is the
 * *drawn target* size (a tile's width/height, or the canvas), not the frame's:
 * the reflection has to cover the same pixels the main pass writes.
 */
export function reflectionTargetSize(
  width: number,
  height: number,
): { width: number; height: number } {
  const half = (value: number): number =>
    Math.max(1, Math.ceil((Number.isFinite(value) ? value : 1) / 2));
  return { width: half(width), height: half(height) };
}

/**
 * The reflection pass's viewport: the frame's own viewport scaled by half in
 * both axes. Keeping `x`/`y` at the halved origin and the edges at the halved
 * size makes the same projection matrix produce the same NDC image at half
 * resolution (the M×M square may have a negative y — the integer-frame crop).
 */
export function reflectionViewport(viewport: ViewportRect): ViewportRect {
  return {
    x: Math.floor(viewport.x / 2),
    y: Math.floor(viewport.y / 2),
    width: Math.max(1, Math.ceil(viewport.width / 2)),
    height: Math.max(1, Math.ceil(viewport.height / 2)),
  };
}

/**
 * The uv scale the water fragment multiplies `gl_FragCoord` by to read the
 * reflection: half the drawn frame's pixel offset, normalised by the target's
 * own size.
 */
export function reflectionUvScale(width: number, height: number): [number, number] {
  return [0.5 / Math.max(1, width), 0.5 / Math.max(1, height)];
}

/**
 * Schlick's Fresnel term for water: `F0 + (1 − F0)·(1 − cosθ)^5`.
 *
 * `cosTheta` is `N·V` clamped to [0, 1]. A non-finite input is treated as 0
 * (fully grazing, so the reflection wins) rather than producing NaN in the
 * shader. The shader's `waterFresnel` is the same curve.
 */
export function waterFresnel(cosTheta: number, f0: number = WATER_FRESNEL_F0): number {
  const base = Number.isFinite(f0) ? Math.min(1, Math.max(0, f0)) : WATER_FRESNEL_F0;
  const c = 1 - Math.min(1, Math.max(0, Number.isFinite(cosTheta) ? cosTheta : 0));
  const c2 = c * c;
  return base + (1 - base) * c2 * c2 * c;
}

/**
 * The z band around the plane the shader accepts as "this water is the sea".
 *
 * Water cells of the sea sit at exactly the plane; the waves move them by up
 * to `4·|amplitude|·|length| / 800` (the renderer's wave scale). The band is
 * that displacement plus a metre of slack, clamped: a lake the water tools
 * carved at a different elevation falls outside and keeps the Classic glint
 * rather than reflecting across a plane it is not on.
 */
export function waterPlaneBand(amplitude: number, length: number): number {
  const amp = Number.isFinite(amplitude) ? Math.abs(amplitude) : 0;
  const len = Number.isFinite(length) ? Math.abs(length) : 0;
  const displacement = (4 * amp * len) / 800;
  return Math.min(200, Math.max(2, displacement + 2));
}

/** True when a derived colour map contains at least one water slot. */
export function hasWaterSurface(colour: ArrayLike<number>): boolean {
  for (let index = 0; index < colour.length; index += 1) {
    const slot = colour[index]!;
    if (slot >= WATER_SLOT_FIRST && slot <= WATER_SLOT_LAST) return true;
  }
  return false;
}

/** Everything the renderer needs to draw (and then sample) one reflection. */
export interface WaterReflectionPass {
  target: WaterReflectionTarget;
  /** World → clip for the mirrored camera, with the tile/frame folding applied. */
  viewProj: Mat4;
  /** The mirrored frustum's planes, for chunk culling. */
  planes: Float32Array;
  /** The mirrored eye, for the shading vectors and the RenderRange gate. */
  camera: Vec3;
  planeZ: number;
  band: number;
  uvScale: [number, number];
  /** The half-resolution viewport inside `target`. */
  viewport: ViewportRect;
}

/**
 * The half-resolution colour+depth target the reflection pass draws into.
 *
 * It is deliberately leaner than `RenderTarget`: no material-slot attachment
 * (the reflection is never read back per slot) and no half-float path (the
 * image is blended at 8 bits and then sampled by the water shader). `ensure`
 * reallocates only when the size changes and returns false when the driver
 * refuses the format, so the caller can skip the pass instead of drawing into
 * an incomplete framebuffer.
 */
export class WaterReflectionTarget {
  readonly texture: WebGLTexture;
  width = 0;
  height = 0;
  private framebuffer: WebGLFramebuffer | null = null;
  private depth: WebGLRenderbuffer | null = null;
  private readonly gl: WebGL2RenderingContext;

  constructor(gl: WebGL2RenderingContext) {
    this.gl = gl;
    const texture = gl.createTexture();
    if (!texture) throw new Error('cannot create the water reflection texture');
    this.texture = texture;
  }

  /** Allocate (or resize) the colour texture, depth buffer and framebuffer. */
  ensure(width: number, height: number): boolean {
    const edgeWidth = Math.max(1, Math.round(width));
    const edgeHeight = Math.max(1, Math.round(height));
    if (this.framebuffer && this.width === edgeWidth && this.height === edgeHeight) return true;
    const gl = this.gl;
    try {
      gl.bindTexture(gl.TEXTURE_2D, this.texture);
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA8,
        edgeWidth,
        edgeHeight,
        0,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        null,
      );
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

      let depth = this.depth;
      if (!depth) {
        depth = gl.createRenderbuffer();
        if (!depth) return false;
        this.depth = depth;
      }
      gl.bindRenderbuffer(gl.RENDERBUFFER, depth);
      gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, edgeWidth, edgeHeight);

      const framebuffer = this.framebuffer ?? gl.createFramebuffer();
      if (!framebuffer) return false;
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.texture, 0);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depth);
      const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.bindRenderbuffer(gl.RENDERBUFFER, null);
      gl.bindTexture(gl.TEXTURE_2D, null);
      if (status !== gl.FRAMEBUFFER_COMPLETE) return false;
      this.framebuffer = framebuffer;
      this.width = edgeWidth;
      this.height = edgeHeight;
      return true;
    } catch {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.bindRenderbuffer(gl.RENDERBUFFER, null);
      gl.bindTexture(gl.TEXTURE_2D, null);
      return false;
    }
  }

  /** Bind the target and its (already scaled) viewport. */
  bind(): void {
    this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, this.framebuffer);
  }

  /** Return to the default framebuffer (the caller restores its own target). */
  end(): void {
    this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, null);
  }

  dispose(): void {
    const gl = this.gl;
    if (this.framebuffer) gl.deleteFramebuffer(this.framebuffer);
    if (this.depth) gl.deleteRenderbuffer(this.depth);
    gl.deleteTexture(this.texture);
    this.framebuffer = null;
    this.depth = null;
    this.width = 0;
    this.height = 0;
  }
}
