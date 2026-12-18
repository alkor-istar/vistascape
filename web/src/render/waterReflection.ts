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
 * forward. The water plane is horizontal at a per-frame `planeZ`.
 *
 * ## Which plane
 *
 * The kernel's sea-level pass (`water::apply_sea_level`) clamps every cell at
 * or below the level up to it, marks the water/beach slots and then subtracts
 * the level from every height — so a sea cell's derived height is exactly 0
 * (`WATER_PLANE_Z`, the default) and the shader's world z for it is
 * `0 · verticalScale + wave(x, y)`. A lake or river the water tools carved is
 * flat at its own elevation instead: its cells hold a water slot at a height
 * of `h · verticalScale`.
 *
 * The renderer therefore picks the plane per frame from the water actually in
 * view. Each chunk's water level (`chunkWaterLevel`: the mean derived height
 * of its water-slot cells) is scanned once per map set. Among the flagged
 * chunks that pass the frustum and RenderRange tests, the one nearest the
 * camera whose level lies below the camera wins (`isBetterWaterPlane`,
 * `selectWaterPlane`); its level is the plane. The shader gates the reflection
 * to fragments within `waterPlaneBand` of that plane, so water at any other
 * level keeps the Classic glint instead of reflecting across a plane it does
 * not lie on. Sea at z = 0 selects exactly `WATER_PLANE_Z`, as before.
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
 * `det(M) = −1`: the mirror is a reflection, so it reverses the screen-space
 * winding of every triangle once. The mirrored eye still looks at the
 * heightfield's upward (air-side) facets, but those now rasterise clockwise,
 * so the pass draws with `frontFace(CW)` and back-face culling. Keeping the
 * frame's `CCW` would cull exactly the visible facets (measured: sky shows
 * through the reflected mountains), while `CW` matches a no-cull render.
 *
 * Pixels line up with the main frame: for a reflected world point
 * `P' = M·P`, `(P' − M·C)·(M·r) = (P − C)·r` and the forward depth is
 * unchanged, so `P'` projects to exactly the pixel `P` does in the main view.
 * Sampling the reflection at the fragment's own screen position is therefore
 * exact (before the wave normal's perturbation).
 */
import { type CameraFrame, type Mat4, type Vec3 } from './camera';
import type { QualityTier } from './gpu/device';
import { waterReflectionScale } from './gpu/tier';

/**
 * The world height of the flat sea surface (see the module comment): the
 * default plane. The wave displacement is added on top of it by the terrain
 * shader.
 */
export const WATER_PLANE_Z = 0;

/** How far the camera must be above the plane before the pass is worth it. */
export const WATER_PLANE_EPSILON = 0.5;

/** Water's Fresnel reflectance at normal incidence (IOR 1.33, Schlick). */
export const WATER_FRESNEL_F0 = 0.02;

/**
 * Minimum share of the reflection in a covered water pixel, however head-on
 * the view. True Schlick (F0 0.02) leaves a camera looking down at water with
 * a ~0.1-0.2 mirror weight, so the mirrored island barely tints the bright
 * water colour. The water's own lit colour stays the body (material, glint,
 * shadow, haze) and the reflection gets this floor, rising to 1 at grazing
 * angles: R = mix(WATER_REFLECTION_FLOOR, 1, schlick). A floor was chosen over
 * darkening the body by (1 - R) because it keeps the water's colour authored
 * by the scene rather than silently dimming it. Mirrored in the shader's
 * REFLECTION_FLOOR.
 */
export const WATER_REFLECTION_FLOOR = 0.35;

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

/** The reflection target's size relative to the drawn frame (half resolution). */
export const REFLECTION_BASE_SCALE = 0.5;

/** The reflection target's scale relative to the frame on `tier` (0.5 on mid/high, 0.25 on low). */
export function reflectionScaleForTier(tier: QualityTier): number {
  return REFLECTION_BASE_SCALE * waterReflectionScale(tier);
}

/**
 * The reflection target's size (at least 1×1). This is the
 * *drawn target* size (a tile's width/height, or the canvas), not the frame's:
 * the reflection has to cover the same pixels the main pass writes.
 */
export function reflectionTargetSize(
  width: number,
  height: number,
  scale: number = REFLECTION_BASE_SCALE,
): { width: number; height: number } {
  const scaled = (value: number): number =>
    Math.max(1, Math.ceil((Number.isFinite(value) ? value : 1) * scale));
  return { width: scaled(width), height: scaled(height) };
}

/**
 * The reflection pass's viewport: the frame's own viewport scaled by half in
 * both axes. Keeping `x`/`y` at the halved origin and the edges at the halved
 * size makes the same projection matrix produce the same NDC image at half
 * resolution (the M×M square may have a negative y — the integer-frame crop).
 */
export function reflectionViewport(
  viewport: ViewportRect,
  scale: number = REFLECTION_BASE_SCALE,
): ViewportRect {
  return {
    x: Math.floor(viewport.x * scale),
    y: Math.floor(viewport.y * scale),
    width: Math.max(1, Math.ceil(viewport.width * scale)),
    height: Math.max(1, Math.ceil(viewport.height * scale)),
  };
}

/**
 * The uv scale the water fragment multiplies `gl_FragCoord` by to read the
 * reflection: half the drawn frame's pixel offset, normalised by the target's
 * own size.
 */
export function reflectionUvScale(
  width: number,
  height: number,
  scale: number = REFLECTION_BASE_SCALE,
): [number, number] {
  return [scale / Math.max(1, width), scale / Math.max(1, height)];
}

/**
 * The exact fragment-position → reflection-uv map, `uv = fragCoord · s + o`
 * packed as `[sx, sy, ox, oy]`.
 *
 * `reflectionUvScale` halves the pixel position, which is only right for even
 * sizes: the reflection viewport is `ceil(size / 2)` wide, so an odd frame
 * stretches it by `(size + 1) / size` and the half-resolution image lands up
 * to half a texel off. Here the map follows the two viewports exactly: a frame
 * pixel centre `x + ½` sits at `(x + ½ − v.x) / v.width` of the frame
 * viewport `v`, which is the same fraction of the reflection viewport `r`, in
 * a target `targetWidth` texels wide.
 */
export function reflectionUvTransform(
  frame: ViewportRect,
  reflection: ViewportRect,
  targetWidth: number,
  targetHeight: number,
): [number, number, number, number] {
  const tw = Math.max(1, targetWidth);
  const th = Math.max(1, targetHeight);
  const fw = Math.max(1, frame.width);
  const fh = Math.max(1, frame.height);
  const sx = reflection.width / fw;
  const sy = reflection.height / fh;
  return [sx / tw, sy / th, (reflection.x - frame.x * sx) / tw, (reflection.y - frame.y * sy) / th];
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
 * The effective reflectance used by the composite:
 * `mix(floor, 1, waterFresnel(cosTheta))`. The shader's `waterReflectance` is
 * the same curve.
 */
export function waterReflectance(cosTheta: number, floor: number = WATER_REFLECTION_FLOOR): number {
  const lo = Number.isFinite(floor) ? Math.min(1, Math.max(0, floor)) : WATER_REFLECTION_FLOOR;
  return lo + (1 - lo) * waterFresnel(cosTheta);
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

/**
 * Whether the colour-map cells a chunk touches contain a water slot. `color`
 * has a stride of `width + 2` (one border sample each side, like the grid), and
 * a chunk covers the corner samples `col0..col0+quads` × `row0..row0+quads`
 * (clamped to the grid).
 */
export function chunkHasWater(
  color: ArrayLike<number>,
  width: number,
  height: number,
  col0: number,
  row0: number,
  quads: number,
): boolean {
  const stride = width + 2;
  const col1 = Math.min(width, col0 + quads);
  const row1 = Math.min(height, row0 + quads);
  for (let row = Math.max(0, row0); row <= row1; row += 1) {
    for (let col = Math.max(0, col0); col <= col1; col += 1) {
      const slot = color[row * stride + col]!;
      if (slot >= WATER_SLOT_FIRST && slot <= WATER_SLOT_LAST) return true;
    }
  }
  return false;
}

/**
 * Whether a chunk can show *sea* water: it holds a water slot and its height
 * range reaches the plane band (`band` already includes the wave
 * displacement). A lake the tools carved well above or below the plane keeps
 * the Classic glint, so its chunks do not count.
 */
export function chunkMayShowSea(
  hasWater: boolean,
  minZ: number,
  maxZ: number,
  planeZ: number,
  band: number,
): boolean {
  return hasWater && minZ <= planeZ + band && maxZ >= planeZ - band;
}

/** True when a derived colour map contains at least one water slot. */
export function hasWaterSurface(colour: ArrayLike<number>): boolean {
  for (let index = 0; index < colour.length; index += 1) {
    const slot = colour[index]!;
    if (slot >= WATER_SLOT_FIRST && slot <= WATER_SLOT_LAST) return true;
  }
  return false;
}

/**
 * The water surface level of the colour-map cells a chunk touches: the mean of
 * the `heights` samples whose colour slot is a water slot, or NaN when the
 * chunk has none. `color` and `heights` share the grid's `width + 2` stride;
 * the chunk covers the same corner samples as `chunkHasWater`. The result is
 * in grid height units — multiply by the vertical scale for world z.
 */
export function chunkWaterLevel(
  color: ArrayLike<number>,
  heights: ArrayLike<number>,
  width: number,
  height: number,
  col0: number,
  row0: number,
  quads: number,
): number {
  const stride = width + 2;
  const col1 = Math.min(width, col0 + quads);
  const row1 = Math.min(height, row0 + quads);
  let sum = 0;
  let count = 0;
  for (let row = Math.max(0, row0); row <= row1; row += 1) {
    for (let col = Math.max(0, col0); col <= col1; col += 1) {
      const index = row * stride + col;
      const slot = color[index]!;
      if (slot < WATER_SLOT_FIRST || slot > WATER_SLOT_LAST) continue;
      const value = heights[index]!;
      if (!Number.isFinite(value)) continue;
      sum += value;
      count += 1;
    }
  }
  return count > 0 ? sum / count : Number.NaN;
}

/**
 * Whether a water chunk at `level` (world z) and `distance` from the camera
 * beats the current best candidate: the level must be finite with the camera
 * above it, and the chunk strictly nearer than `bestDistance` (pass Infinity
 * for none yet).
 */
export function isBetterWaterPlane(
  cameraZ: number,
  level: number,
  distance: number,
  bestDistance: number,
): boolean {
  return (
    Number.isFinite(level) &&
    Number.isFinite(distance) &&
    isAboveWaterPlane([0, 0, cameraZ], level) &&
    distance < bestDistance
  );
}

/** A visible water chunk: its world-z level and distance from the camera. */
export interface WaterPlaneCandidate {
  level: number;
  distance: number;
}

/**
 * The reflection plane for a camera at `cameraZ`: the level of the nearest
 * candidate the camera is above (the first wins a tie), or null when there is
 * none. The renderer applies `isBetterWaterPlane` inline over its chunks; this
 * is the same rule over a list.
 */
export function selectWaterPlane(
  cameraZ: number,
  candidates: Iterable<WaterPlaneCandidate>,
): number | null {
  let best: number | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const candidate of candidates) {
    if (!isBetterWaterPlane(cameraZ, candidate.level, candidate.distance, bestDistance)) continue;
    best = candidate.level;
    bestDistance = candidate.distance;
  }
  return best;
}

/** Everything the renderer needs to draw (and then sample) one reflection. */
export interface WaterReflectionPass {
  target: WaterReflectionTarget;
  /** World → clip for the mirrored camera, with the tile/frame folding applied. */
  viewProj: Mat4;
  /** The mirrored frustum's planes, for chunk culling. */
  planes: Float32Array;
  /** The mirrored eye, for the shading vectors (specular, view, leaf facing). */
  camera: Vec3;
  /**
   * The real camera: haze, aerial perspective and the RenderRange gate follow
   * the folded path real eye → water → point, never the mirrored eye.
   */
  realCamera: Vec3;
  planeZ: number;
  band: number;
  uvScale: [number, number];
  /** `[sx, sy, ox, oy]`: the exact `fragCoord → uv` map (`reflectionUvTransform`). */
  uvTransform: [number, number, number, number];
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
  /** True when the colour texture is `RGBA16F` (an `HDR_PIPELINE` frame). */
  halfFloat = false;
  private framebuffer: WebGLFramebuffer | null = null;
  private depth: WebGLRenderbuffer | null = null;
  private readonly gl: WebGL2RenderingContext;

  constructor(gl: WebGL2RenderingContext) {
    this.gl = gl;
    const texture = gl.createTexture();
    if (!texture) throw new Error('cannot create the water reflection texture');
    this.texture = texture;
  }

  /**
   * Allocate (or resize) the colour texture, depth buffer and framebuffer.
   * `halfFloat` asks for an `RGBA16F` colour texture: an `HDR_PIPELINE` frame
   * reflects linear radiance, which `RGBA8` would clip at 1 and band.
   */
  ensure(width: number, height: number, halfFloat = false): boolean {
    const edgeWidth = Math.max(1, Math.round(width));
    const edgeHeight = Math.max(1, Math.round(height));
    if (
      this.width === edgeWidth &&
      this.height === edgeHeight &&
      this.halfFloat === halfFloat &&
      this.framebuffer
    ) {
      return true;
    }
    const gl = this.gl;
    try {
      gl.bindTexture(gl.TEXTURE_2D, this.texture);
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        halfFloat ? gl.RGBA16F : gl.RGBA8,
        edgeWidth,
        edgeHeight,
        0,
        gl.RGBA,
        halfFloat ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE,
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

      // Keep the framebuffer object the moment it exists: a refused format must
      // not leak a fresh one every frame, and `dispose` has to find it.
      let framebuffer = this.framebuffer;
      if (!framebuffer) {
        framebuffer = gl.createFramebuffer();
        if (!framebuffer) return this.fail();
        this.framebuffer = framebuffer;
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.texture, 0);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depth);
      const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.bindRenderbuffer(gl.RENDERBUFFER, null);
      gl.bindTexture(gl.TEXTURE_2D, null);
      if (status !== gl.FRAMEBUFFER_COMPLETE) return this.fail();
      this.width = edgeWidth;
      this.height = edgeHeight;
      this.halfFloat = halfFloat;
      return true;
    } catch {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.bindRenderbuffer(gl.RENDERBUFFER, null);
      gl.bindTexture(gl.TEXTURE_2D, null);
      return this.fail();
    }
  }

  /**
   * A failed allocation: the storage no longer matches the recorded size, so
   * forget it (the next `ensure` re-attempts instead of trusting a stale
   * size). The framebuffer and renderbuffer objects stay owned for reuse.
   */
  private fail(): false {
    this.width = 0;
    this.height = 0;
    return false;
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
