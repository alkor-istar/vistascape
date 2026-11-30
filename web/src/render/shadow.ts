/**
 * Shadow maps — the CPU half.
 *
 * The Enhanced `shadowMaps` feature renders the terrain and the objects into a
 * depth texture from the sun's side, then attenuates the direct-light term of
 * every lit fragment by a 3×3 PCF lookup (`shaders/shadow.ts`). This module is
 * the pure, testable half: the orthographic light camera fitted around the
 * region the frame can see, the light basis, and the GL depth target (the one
 * stateful piece, recreated with the context).
 *
 * Conventions match the rest of the renderer (`camera.ts`): x east, y north,
 * z up, and a *camera space* whose z grows forward. Light space is the same,
 * with `forward` pointing from the sun into the scene, so a larger view-space
 * z is further from the sun and the orthographic depth range is `[near, far]`
 * along that axis.
 *
 * The fit is deliberately **stable**: the light-space centre is snapped to
 * whole shadow-map texels, so a camera that moves less than a texel leaves the
 * matrix bit-identical (no shadow shimmer while the preview drifts). The
 * covered region is the camera-centred square intersected with the terrain's
 * world bounds (or the whole landscape when the camera is far outside it).
 */
import {
  cross,
  multiplyMat4,
  normalize,
  viewMatrix,
  type CameraFrame,
  type Mat4,
  type Vec3,
} from './camera';

/** The preview's shadow-map edge, in texels. */
export const SHADOW_MAP_PREVIEW = 1024;
/** A final render's shadow-map edge, in texels. */
export const SHADOW_MAP_FINAL = 2048;
/**
 * How far around the camera, in metres, the shadow camera covers when the
 * scene sets no RenderRange. Beyond it the direct term is unshadowed, which is
 * the usual "shadow distance" trade: one texel of a 2048 map is 1.5 m here.
 */
export const DEFAULT_SHADOW_RADIUS = 1500;
/**
 * The largest RenderRange the shadow camera follows. A wider range would make
 * each texel coarser than the terrain it shadows; the far field falls back to
 * the renderer's own cell shadows.
 */
export const MAX_SHADOW_RADIUS = 4000;
/** Head-room above the terrain's highest sample for tree and house tops. */
export const SHADOW_OBJECT_HEIGHT = 80;
/** The slope of the sun that still lights the scene (a below-horizon sun casts nothing). */
const MIN_SUN_ELEVATION = 1e-3;

/** A world-space axis-aligned box (metres). */
export interface ShadowBounds {
  min: Vec3;
  max: Vec3;
}

/** The fitted orthographic light camera. */
export interface ShadowCamera {
  /** World → light clip (column-major). */
  viewProj: Mat4;
  /** The (texel-snapped) centre of the light camera in world space. */
  centre: Vec3;
  /** The orthonormal light basis (`forward` points from the sun into the scene). */
  forward: Vec3;
  right: Vec3;
  up: Vec3;
  /** Half the square's world-space side. */
  halfSize: number;
  /** One shadow texel in world metres. */
  texelSize: number;
  /** View-space depth range (along `forward`). */
  near: number;
  far: number;
}

/** What `fitShadowCamera` needs. */
export interface ShadowFitOptions {
  /** Unit vector toward the sun (`sunVector` / `AtmosphereInputs.sunDir`). */
  sunDir: Vec3;
  /** The world region the map must cover. */
  bounds: ShadowBounds;
  /** The shadow map's edge in texels (its aspect is always 1). */
  resolution: number;
  /** Extra world metres of margin on every side (defaults to 0). */
  padding?: number;
  /**
   * The whole terrain's box. Only the depth range uses it: the near plane is
   * pulled toward the sun far enough that a ridge outside `bounds` (the
   * clipped region) on the sun side still casts into it.
   */
  terrainBounds?: ShadowBounds;
}

/** Quarter-octave steps: the square's half-size only ever takes these values. */
const HALF_SIZE_STEPS_PER_OCTAVE = 4;

/**
 * Round `value` up to the next quarter-octave step, so the light square (and
 * with it the texel size) stays constant while edge clipping makes the fitted
 * region grow and shrink continuously.
 */
export function quantiseHalfSize(value: number): number {
  if (!(value > 0)) return value;
  const step = Math.ceil(Math.log2(value) * HALF_SIZE_STEPS_PER_OCTAVE - 1e-9);
  return 2 ** (step / HALF_SIZE_STEPS_PER_OCTAVE);
}

/** The shadow map's edge for a render target (the preview draws a smaller map). */
export function shadowMapSize(target: 'preview' | 'final'): number {
  return target === 'final' ? SHADOW_MAP_FINAL : SHADOW_MAP_PREVIEW;
}

/**
 * The light camera's orthonormal basis, or null when the sun cannot cast a
 * shadow: a zero/non-finite direction or a sun at/below the horizon (there is
 * no direct light to occlude). A straight-down sun has no unique right vector;
 * the basis falls back to a horizontal reference (the same rule as
 * `cameraFrame`'s degenerate case) so the fit stays deterministic.
 */
export function lightBasis(sunDir: Vec3): CameraFrame | null {
  const length = Math.hypot(sunDir[0], sunDir[1], sunDir[2]);
  if (!(length > 1e-9) || !Number.isFinite(length)) return null;
  const toSun: Vec3 = [sunDir[0] / length, sunDir[1] / length, sunDir[2] / length];
  if (!(toSun[2] > MIN_SUN_ELEVATION)) return null;
  // The light travels from the sun into the scene: the camera looks *down* the
  // sun ray, so a fragment further from the sun has a larger view-space z.
  const forward: Vec3 = [-toSun[0], -toSun[1], -toSun[2]];
  const reference: Vec3 = Math.abs(forward[2]) > 0.9999 ? [1, 0, 0] : [0, 0, 1];
  const right = normalize(cross(forward, reference));
  const up = cross(right, forward);
  return { forward, right, up };
}

/** The eight corners of a box. */
function boundsCorners(bounds: ShadowBounds): Vec3[] {
  const out: Vec3[] = [];
  for (let i = 0; i < 8; i += 1) {
    out.push([
      i & 1 ? bounds.max[0] : bounds.min[0],
      i & 2 ? bounds.max[1] : bounds.min[1],
      i & 4 ? bounds.max[2] : bounds.min[2],
    ]);
  }
  return out;
}

/** An orthographic projection with the +z-forward view-space convention. */
export function orthographicMatrix(halfSize: number, near: number, far: number): Mat4 {
  const out = new Float32Array(16);
  const width = 1 / Math.max(halfSize, 1e-9);
  out[0] = width;
  out[5] = width;
  out[10] = 2 / (far - near);
  out[14] = -(far + near) / (far - near);
  out[15] = 1;
  return out;
}

/**
 * Fit an orthographic light camera to `bounds`.
 *
 * The box is measured in the light's own basis: the square side is the larger
 * of its two screen-space extents plus `padding`, and the depth range is the
 * box's extent along the light direction plus the same padding. The centre is
 * then snapped to a whole texel in light space, which is what keeps the matrix
 * (and therefore every shadow edge) still while the camera moves by less than
 * a texel.
 *
 * Returns null for a degenerate sun (`lightBasis`), an empty/non-finite box,
 * or a zero-sized square — callers then skip the pass and leave the direct
 * term unshadowed.
 */
export function fitShadowCamera(options: ShadowFitOptions): ShadowCamera | null {
  const basis = lightBasis(options.sunDir);
  if (!basis) return null;
  const resolution = Math.max(1, Math.floor(options.resolution));
  const { right, up, forward } = basis;
  const min: Vec3 = [
    Math.min(options.bounds.min[0], options.bounds.max[0]),
    Math.min(options.bounds.min[1], options.bounds.max[1]),
    Math.min(options.bounds.min[2], options.bounds.max[2]),
  ];
  const max: Vec3 = [
    Math.max(options.bounds.min[0], options.bounds.max[0]),
    Math.max(options.bounds.min[1], options.bounds.max[1]),
    Math.max(options.bounds.min[2], options.bounds.max[2]),
  ];
  for (const value of [...min, ...max]) {
    if (!Number.isFinite(value)) return null;
  }
  const centre: Vec3 = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
  const padding = Math.max(0, options.padding ?? 0) + 1e-3;

  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;
  for (const corner of boundsCorners({ min, max })) {
    const dx = corner[0] - centre[0];
    const dy = corner[1] - centre[1];
    const dz = corner[2] - centre[2];
    const x = right[0] * dx + right[1] * dy + right[2] * dz;
    const y = up[0] * dx + up[1] * dy + up[2] * dz;
    const z = forward[0] * dx + forward[1] * dy + forward[2] * dz;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  const needed = Math.max(maxX - minX, maxY - minY) / 2 + padding;
  // One extra texel of room, because snapping the centre moves it by up to
  // half a texel on each axis.
  const halfSize = quantiseHalfSize(needed * (1 + 2 / resolution));
  let near = minZ - padding;
  if (options.terrainBounds) {
    const tmin = options.terrainBounds.min;
    const tmax = options.terrainBounds.max;
    for (const corner of boundsCorners({
      min: [Math.min(tmin[0], tmax[0]), Math.min(tmin[1], tmax[1]), Math.min(tmin[2], tmax[2])],
      max: [Math.max(tmin[0], tmax[0]), Math.max(tmin[1], tmax[1]), Math.max(tmin[2], tmax[2])],
    })) {
      const z =
        forward[0] * (corner[0] - centre[0]) +
        forward[1] * (corner[1] - centre[1]) +
        forward[2] * (corner[2] - centre[2]);
      if (Number.isFinite(z) && z - padding < near) near = z - padding;
    }
  }
  const far = maxZ + padding;
  // A box with no screen-space extent has no meaningful square (the padding
  // alone would make one, but every corner would share its edge).
  if (!(maxX - minX > 0) && !(maxY - minY > 0)) return null;
  if (!(halfSize > 0) || !(far > near) || !Number.isFinite(halfSize)) return null;

  const texelSize = (2 * halfSize) / resolution;
  // Snap in *absolute* light space: project the centre onto right/up, round
  // those coordinates to whole texels and rebuild the centre. (Snapping the
  // offset from the box's own midpoint is always ~0, since the corners are
  // symmetric about it.) `forward` is orthogonal to both axes, so the depth
  // range is unchanged by the shift.
  const absX = right[0] * centre[0] + right[1] * centre[1] + right[2] * centre[2];
  const absY = up[0] * centre[0] + up[1] * centre[1] + up[2] * centre[2];
  const snapX = Math.round(absX / texelSize) * texelSize - absX;
  const snapY = Math.round(absY / texelSize) * texelSize - absY;
  const snapped: Vec3 = [
    centre[0] + right[0] * snapX + up[0] * snapY,
    centre[1] + right[1] * snapX + up[1] * snapY,
    centre[2] + right[2] * snapX + up[2] * snapY,
  ];
  const view = viewMatrix(snapped, { forward, right, up });
  return {
    viewProj: multiplyMat4(orthographicMatrix(halfSize, near, far), view),
    centre: snapped,
    forward,
    right,
    up,
    halfSize,
    texelSize,
    near,
    far,
  };
}

/** What `terrainShadowBounds` needs of the grid and its scaled elevations. */
export interface ShadowSceneBoundsInput {
  /** Grid working size (the chunk mesh spans `width·dx × height·dy`). */
  width: number;
  height: number;
  dx: number;
  dy: number;
  /** The non-destructive vertical scale the vertex shader applies. */
  verticalScale: number;
  /** Raw grid elevations (the renderer's working-area range). */
  minElevation: number;
  maxElevation: number;
  /** Metres of head-room above the highest sample (tree/house tops). */
  objectHeight?: number;
}

/**
 * The world box the scene's terrain and objects occupy, or null when there is
 * no grid (zero/negative dimensions or spacing). The sea level is already in
 * the derived grid, so only the vertical scale is applied here.
 */
export function terrainShadowBounds(input: ShadowSceneBoundsInput): ShadowBounds | null {
  if (
    !(input.width > 0) ||
    !(input.height > 0) ||
    !(input.dx > 0) ||
    !(input.dy > 0) ||
    !Number.isFinite(input.minElevation) ||
    !Number.isFinite(input.maxElevation)
  ) {
    return null;
  }
  const z0 = Math.min(input.minElevation, input.maxElevation) * input.verticalScale;
  const z1 =
    Math.max(input.minElevation, input.maxElevation) * input.verticalScale +
    Math.max(0, input.objectHeight ?? 0);
  return {
    min: [0, 0, Math.min(z0, z1)],
    max: [input.width * input.dx, input.height * input.dy, Math.max(z0, z1)],
  };
}

/**
 * Clip `bounds` to a square of `radius` metres around the camera's ground
 * position. The centre is clamped into the box first, so a camera outside the
 * landscape still yields a non-empty region (the nearest strip) rather than an
 * empty one. The z range is inherited unchanged.
 */
export function clipShadowBounds(
  bounds: ShadowBounds,
  focus: readonly [number, number],
  radius: number,
): ShadowBounds {
  const x = Math.min(Math.max(focus[0], bounds.min[0]), bounds.max[0]);
  const y = Math.min(Math.max(focus[1], bounds.min[1]), bounds.max[1]);
  const r = Math.max(0, Number.isFinite(radius) ? radius : 0);
  return {
    min: [Math.max(bounds.min[0], x - r), Math.max(bounds.min[1], y - r), bounds.min[2]],
    max: [Math.min(bounds.max[0], x + r), Math.min(bounds.max[1], y + r), bounds.max[2]],
  };
}

/**
 * The depth-only shadow target: a `DEPTH_COMPONENT24` texture with a
 * comparison sampler (`sampler2DShadow`) and the framebuffer that renders into
 * it. It lives in the renderer's `GpuResources`, so a context restore builds a
 * fresh one; `ensure` (re)allocates the texture and is a no-op once the size
 * asks for is live.
 */
export class ShadowMap {
  readonly texture: WebGLTexture;
  size = 0;
  private framebuffer: WebGLFramebuffer | null = null;
  private readonly gl: WebGL2RenderingContext;

  constructor(gl: WebGL2RenderingContext) {
    this.gl = gl;
    const texture = gl.createTexture();
    if (!texture) throw new Error('cannot create the shadow texture');
    this.texture = texture;
  }

  /**
   * Allocate (or resize) the depth texture and its framebuffer. Returns false
   * when the driver refuses the format, so the caller can skip the pass rather
   * than draw with a broken target.
   */
  ensure(size: number): boolean {
    const edge = Math.max(1, Math.round(size));
    if (this.size === edge && this.framebuffer) return true;
    const gl = this.gl;
    try {
      gl.bindTexture(gl.TEXTURE_2D, this.texture);
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.DEPTH_COMPONENT24,
        edge,
        edge,
        0,
        gl.DEPTH_COMPONENT,
        gl.UNSIGNED_INT,
        null,
      );
      // LINEAR on a comparison sampler is hardware 2x2 PCF per tap.
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      // The comparison sampler: `texture(uShadowMap, vec3(uv, z))` returns 1
      // when `z` is inside the stored depth (`LEQUAL`), which is the shadow
      // test itself — the nine PCF taps only average that answer.
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_FUNC, gl.LEQUAL);
      const framebuffer = this.framebuffer ?? gl.createFramebuffer();
      if (!framebuffer) return false;
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, this.texture, 0);
      // A depth-only framebuffer: no colour attachment, so nothing may be
      // drawn into colour 0.
      gl.drawBuffers([gl.NONE]);
      gl.readBuffer(gl.NONE);
      const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.bindTexture(gl.TEXTURE_2D, null);
      if (status !== gl.FRAMEBUFFER_COMPLETE) return false;
      this.framebuffer = framebuffer;
      this.size = edge;
      return true;
    } catch {
      this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, null);
      return false;
    }
  }

  /** Bind the target and its square viewport for the depth pass. */
  begin(): void {
    this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, this.framebuffer);
    this.gl.viewport(0, 0, this.size, this.size);
  }

  /** Return to the default framebuffer (the caller restores its own viewport). */
  end(): void {
    this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, null);
  }

  dispose(): void {
    const gl = this.gl;
    if (this.framebuffer) gl.deleteFramebuffer(this.framebuffer);
    gl.deleteTexture(this.texture);
    this.framebuffer = null;
    this.size = 0;
  }
}
