/**
 * The volumetric clouds' GPU pass (Enhanced `volumetricClouds`): the coverage
 * and noise textures, the frame-depth copy, the reduced cloud buffer and the
 * two draws (`shaders/clouds3d.ts`).
 *
 * Runs after the opaque scene (terrain, trees, houses) and before the
 * foreground overlay and the resolve, on the frame's own `RGBA16F` target:
 *
 * 1. the target's depth renderbuffer is blitted into a depth *texture* of
 *    the same size (so the passes can read it without a framebuffer
 *    feedback loop, and the frame's `RenderTarget` stays as it is);
 * 2. at `scale` 1 (a final render) the march blends straight onto the
 *    target; otherwise it fills a `⌈w/scale⌉ × ⌈h/scale⌉` `RGBA16F` buffer
 *    and the composite upsamples it onto the target, depth-aware;
 * 3. both blends are `ONE, SRC_ALPHA` on colour (premultiplied radiance over
 *    the scene, attenuated by the cloud transmittance) and keep the target's
 *    alpha (the final render's background mask). Only draw buffer 0 is
 *    written: the slot attachment keeps the scene's slots.
 */
import type { Program, ProgramCache } from './gpu/program';
import type { RenderTarget } from './gpu/resources';
import type { Mat4 } from './camera';
import { CLOUD_COMPOSITE_FRAGMENT, CLOUD_MARCH_FRAGMENT, CLOUD_VERTEX } from './shaders/clouds3d';
import { CLOUD_PATCH } from './clouds';
import { cloudBufferSize, type CloudMarchPlan } from './volumetricClouds';

/** One draw's inputs. */
export interface CloudPassInputs {
  target: RenderTarget;
  /** The frame's uploaded view-projection and the viewport it maps onto. */
  viewProj: Mat4;
  viewport: { x: number; y: number; width: number; height: number };
  plan: CloudMarchPlan;
  /** Slab base, top (m), sigma (1/m). */
  slab: { base: number; top: number; sigma: number };
  noiseMetres: number;
  /** Fractal detail amount, 0..1. */
  fractal: number;
  fade: readonly [number, number];
  /** Pattern cell size, metres (16 · spacing). */
  cell: readonly [number, number];
  /** The cloud slot colour, linear 0..1. */
  albedo: readonly [number, number, number];
  jitter: boolean;
  /** The frame's feature defines (programs are compiled with them). */
  defines: Record<string, number | boolean | string>;
}

/** Invert a column-major 4×4 matrix (null when singular). */
export function invertMat4(m: ArrayLike<number>): Float32Array | null {
  const a = Array.from({ length: 16 }, (_, i) => Number(m[i]));
  const inv = new Array<number>(16);
  inv[0] =
    a[5]! * a[10]! * a[15]! -
    a[5]! * a[11]! * a[14]! -
    a[9]! * a[6]! * a[15]! +
    a[9]! * a[7]! * a[14]! +
    a[13]! * a[6]! * a[11]! -
    a[13]! * a[7]! * a[10]!;
  inv[4] =
    -a[4]! * a[10]! * a[15]! +
    a[4]! * a[11]! * a[14]! +
    a[8]! * a[6]! * a[15]! -
    a[8]! * a[7]! * a[14]! -
    a[12]! * a[6]! * a[11]! +
    a[12]! * a[7]! * a[10]!;
  inv[8] =
    a[4]! * a[9]! * a[15]! -
    a[4]! * a[11]! * a[13]! -
    a[8]! * a[5]! * a[15]! +
    a[8]! * a[7]! * a[13]! +
    a[12]! * a[5]! * a[11]! -
    a[12]! * a[7]! * a[9]!;
  inv[12] =
    -a[4]! * a[9]! * a[14]! +
    a[4]! * a[10]! * a[13]! +
    a[8]! * a[5]! * a[14]! -
    a[8]! * a[6]! * a[13]! -
    a[12]! * a[5]! * a[10]! +
    a[12]! * a[6]! * a[9]!;
  inv[1] =
    -a[1]! * a[10]! * a[15]! +
    a[1]! * a[11]! * a[14]! +
    a[9]! * a[2]! * a[15]! -
    a[9]! * a[3]! * a[14]! -
    a[13]! * a[2]! * a[11]! +
    a[13]! * a[3]! * a[10]!;
  inv[5] =
    a[0]! * a[10]! * a[15]! -
    a[0]! * a[11]! * a[14]! -
    a[8]! * a[2]! * a[15]! +
    a[8]! * a[3]! * a[14]! +
    a[12]! * a[2]! * a[11]! -
    a[12]! * a[3]! * a[10]!;
  inv[9] =
    -a[0]! * a[9]! * a[15]! +
    a[0]! * a[11]! * a[13]! +
    a[8]! * a[1]! * a[15]! -
    a[8]! * a[3]! * a[13]! -
    a[12]! * a[1]! * a[11]! +
    a[12]! * a[3]! * a[9]!;
  inv[13] =
    a[0]! * a[9]! * a[14]! -
    a[0]! * a[10]! * a[13]! -
    a[8]! * a[1]! * a[14]! +
    a[8]! * a[2]! * a[13]! +
    a[12]! * a[1]! * a[10]! -
    a[12]! * a[2]! * a[9]!;
  inv[2] =
    a[1]! * a[6]! * a[15]! -
    a[1]! * a[7]! * a[14]! -
    a[5]! * a[2]! * a[15]! +
    a[5]! * a[3]! * a[14]! +
    a[13]! * a[2]! * a[7]! -
    a[13]! * a[3]! * a[6]!;
  inv[6] =
    -a[0]! * a[6]! * a[15]! +
    a[0]! * a[7]! * a[14]! +
    a[4]! * a[2]! * a[15]! -
    a[4]! * a[3]! * a[14]! -
    a[12]! * a[2]! * a[7]! +
    a[12]! * a[3]! * a[6]!;
  inv[10] =
    a[0]! * a[5]! * a[15]! -
    a[0]! * a[7]! * a[13]! -
    a[4]! * a[1]! * a[15]! +
    a[4]! * a[3]! * a[13]! +
    a[12]! * a[1]! * a[7]! -
    a[12]! * a[3]! * a[5]!;
  inv[14] =
    -a[0]! * a[5]! * a[14]! +
    a[0]! * a[6]! * a[13]! +
    a[4]! * a[1]! * a[14]! -
    a[4]! * a[2]! * a[13]! -
    a[12]! * a[1]! * a[6]! +
    a[12]! * a[2]! * a[5]!;
  inv[3] =
    -a[1]! * a[6]! * a[11]! +
    a[1]! * a[7]! * a[10]! +
    a[5]! * a[2]! * a[11]! -
    a[5]! * a[3]! * a[10]! -
    a[9]! * a[2]! * a[7]! +
    a[9]! * a[3]! * a[6]!;
  inv[7] =
    a[0]! * a[6]! * a[11]! -
    a[0]! * a[7]! * a[10]! -
    a[4]! * a[2]! * a[11]! +
    a[4]! * a[3]! * a[10]! +
    a[8]! * a[2]! * a[7]! -
    a[8]! * a[3]! * a[6]!;
  inv[11] =
    -a[0]! * a[5]! * a[11]! +
    a[0]! * a[7]! * a[9]! +
    a[4]! * a[1]! * a[11]! -
    a[4]! * a[3]! * a[9]! -
    a[8]! * a[1]! * a[7]! +
    a[8]! * a[3]! * a[5]!;
  inv[15] =
    a[0]! * a[5]! * a[10]! -
    a[0]! * a[6]! * a[9]! -
    a[4]! * a[1]! * a[10]! +
    a[4]! * a[2]! * a[9]! +
    a[8]! * a[1]! * a[6]! -
    a[8]! * a[2]! * a[5]!;
  const det = a[0]! * inv[0]! + a[1]! * inv[4]! + a[2]! * inv[8]! + a[3]! * inv[12]!;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-30) return null;
  return Float32Array.from(inv, (v) => v / det);
}

export class CloudPass {
  private readonly gl: WebGL2RenderingContext;
  private readonly vao: WebGLVertexArrayObject;
  private coverage: WebGLTexture | null = null;
  private coverageKey: Uint8Array | null = null;
  private noise: WebGLTexture | null = null;
  private noiseKey: Uint8Array | null = null;
  private depth: {
    texture: WebGLTexture;
    framebuffer: WebGLFramebuffer;
    w: number;
    h: number;
  } | null = null;
  private buffer: {
    texture: WebGLTexture;
    framebuffer: WebGLFramebuffer;
    w: number;
    h: number;
  } | null = null;

  constructor(gl: WebGL2RenderingContext) {
    this.gl = gl;
    const vao = gl.createVertexArray();
    if (!vao) throw new Error('cannot create the cloud vertex array');
    this.vao = vao;
  }

  /** Upload the 256² coverage bytes (by identity). */
  setCoverage(bytes: Uint8Array): void {
    if (bytes === this.coverageKey) return;
    const gl = this.gl;
    this.coverage ??= gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.coverage);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.R8,
      CLOUD_PATCH,
      CLOUD_PATCH,
      0,
      gl.RED,
      gl.UNSIGNED_BYTE,
      bytes,
    );
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.bindTexture(gl.TEXTURE_2D, null);
    this.coverageKey = bytes;
  }

  /** Upload the `size³` RGBA8 noise volume (by identity). */
  setNoise(bytes: Uint8Array, size: number): void {
    if (bytes === this.noiseKey) return;
    const gl = this.gl;
    this.noise ??= gl.createTexture();
    gl.bindTexture(gl.TEXTURE_3D, this.noise);
    gl.texImage3D(
      gl.TEXTURE_3D,
      0,
      gl.RGBA8,
      size,
      size,
      size,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      bytes,
    );
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    for (const wrap of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R]) {
      gl.texParameteri(gl.TEXTURE_3D, wrap, gl.REPEAT);
    }
    gl.bindTexture(gl.TEXTURE_3D, null);
    this.noiseKey = bytes;
  }

  get ready(): boolean {
    return this.coverage !== null && this.noise !== null;
  }

  private ensureDepth(w: number, h: number): NonNullable<CloudPass['depth']> {
    const gl = this.gl;
    if (this.depth && this.depth.w === w && this.depth.h === h) return this.depth;
    this.releaseDepth();
    const texture = gl.createTexture();
    const framebuffer = gl.createFramebuffer();
    if (!texture || !framebuffer) throw new Error('cannot create the cloud depth copy');
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.DEPTH_COMPONENT24,
      w,
      h,
      0,
      gl.DEPTH_COMPONENT,
      gl.UNSIGNED_INT,
      null,
    );
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, texture, 0);
    gl.drawBuffers([gl.NONE]);
    gl.readBuffer(gl.NONE);
    gl.bindTexture(gl.TEXTURE_2D, null);
    this.depth = { texture, framebuffer, w, h };
    return this.depth;
  }

  private ensureBuffer(w: number, h: number): NonNullable<CloudPass['buffer']> {
    const gl = this.gl;
    if (this.buffer && this.buffer.w === w && this.buffer.h === h) return this.buffer;
    this.releaseBuffer();
    const texture = gl.createTexture();
    const framebuffer = gl.createFramebuffer();
    if (!texture || !framebuffer) throw new Error('cannot create the cloud buffer');
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
    gl.bindTexture(gl.TEXTURE_2D, null);
    this.buffer = { texture, framebuffer, w, h };
    return this.buffer;
  }

  private sceneUniforms(program: Program, inputs: CloudPassInputs, inverse: Float32Array): void {
    const gl = this.gl;
    const { target, viewport } = inputs;
    gl.uniformMatrix4fv(program.uniform('uCloudInvViewProj'), false, inverse);
    gl.uniform4f(
      program.uniform('uCloudViewport'),
      viewport.x,
      viewport.y,
      viewport.width,
      viewport.height,
    );
    gl.uniform4i(
      program.uniform('uCloudTarget'),
      target.width,
      target.height,
      Math.max(1, inputs.plan.scale),
      0,
    );
    gl.uniform1i(program.uniform('uCloudDepth'), 2);
  }

  /**
   * Draw the clouds onto `inputs.target`. Leaves the target bound with both
   * draw buffers, blending off, depth test on and depth writes on; the
   * caller restores its viewport. Returns false when it could not draw.
   */
  draw(programs: ProgramCache, inputs: CloudPassInputs): boolean {
    const gl = this.gl;
    if (!this.coverage || !this.noise) return false;
    const inverse = invertMat4(inputs.viewProj);
    if (!inverse) return false;
    const { target, plan } = inputs;
    // Allocate before any texture is bound for the draws (allocation binds
    // on the active unit).
    gl.activeTexture(gl.TEXTURE0);
    const depth = this.ensureDepth(target.width, target.height);
    const size = cloudBufferSize(target.width, target.height, plan.scale);
    const buffer = plan.scale > 1 ? this.ensureBuffer(size.width, size.height) : null;
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, target.framebuffer);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, depth.framebuffer);
    gl.blitFramebuffer(
      0,
      0,
      target.width,
      target.height,
      0,
      0,
      target.width,
      target.height,
      gl.DEPTH_BUFFER_BIT,
      gl.NEAREST,
    );
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);

    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.SCISSOR_TEST);
    gl.depthMask(false);
    gl.bindVertexArray(this.vao);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.coverage);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_3D, this.noise);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, depth.texture);

    const march = programs.get('cloud-march', CLOUD_VERTEX, CLOUD_MARCH_FRAGMENT, inputs.defines);
    march.use();
    this.sceneUniforms(march, inputs, inverse);
    gl.uniform1i(march.uniform('uCloudCoverage'), 0);
    gl.uniform1i(march.uniform('uCloudNoise'), 1);
    gl.uniform4f(
      march.uniform('uCloudSlab'),
      inputs.slab.base,
      inputs.slab.top,
      inputs.slab.sigma,
      1 / inputs.noiseMetres,
    );
    gl.uniform1f(march.uniform('uCloudFractal'), inputs.fractal);
    gl.uniform4f(
      march.uniform('uCloudFade'),
      inputs.fade[0],
      inputs.fade[1],
      inputs.cell[0],
      inputs.cell[1],
    );
    gl.uniform4i(
      march.uniform('uCloudPlan'),
      plan.steps,
      plan.lightSamples,
      inputs.jitter ? 1 : 0,
      0,
    );
    gl.uniform3f(march.uniform('uCloudAlbedo'), ...inputs.albedo);

    const blendOnto = (): void => {
      gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
      gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.NONE]);
      gl.viewport(0, 0, target.width, target.height);
      gl.enable(gl.BLEND);
      gl.blendEquation(gl.FUNC_ADD);
      gl.blendFuncSeparate(gl.ONE, gl.SRC_ALPHA, gl.ZERO, gl.ONE);
    };

    if (!buffer) {
      blendOnto();
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    } else {
      gl.bindFramebuffer(gl.FRAMEBUFFER, buffer.framebuffer);
      gl.viewport(0, 0, size.width, size.height);
      gl.disable(gl.BLEND);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      const composite = programs.get(
        'cloud-composite',
        CLOUD_VERTEX,
        CLOUD_COMPOSITE_FRAGMENT,
        inputs.defines,
      );
      composite.use();
      this.sceneUniforms(composite, inputs, inverse);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, buffer.texture);
      gl.uniform1i(composite.uniform('uCloudBuffer'), 0);
      blendOnto();
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    gl.disable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ZERO);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
    gl.bindVertexArray(null);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_3D, null);
    gl.activeTexture(gl.TEXTURE0);
    gl.depthMask(true);
    gl.enable(gl.DEPTH_TEST);
    return true;
  }

  /** GPU bytes held (the memory estimate). */
  get byteLength(): number {
    let bytes = 0;
    if (this.coverage) bytes += CLOUD_PATCH * CLOUD_PATCH;
    if (this.noiseKey) bytes += this.noiseKey.length;
    if (this.depth) bytes += this.depth.w * this.depth.h * 4;
    if (this.buffer) bytes += this.buffer.w * this.buffer.h * 8;
    return bytes;
  }

  private releaseDepth(): void {
    if (!this.depth) return;
    this.gl.deleteTexture(this.depth.texture);
    this.gl.deleteFramebuffer(this.depth.framebuffer);
    this.depth = null;
  }

  private releaseBuffer(): void {
    if (!this.buffer) return;
    this.gl.deleteTexture(this.buffer.texture);
    this.gl.deleteFramebuffer(this.buffer.framebuffer);
    this.buffer = null;
  }

  dispose(): void {
    this.releaseDepth();
    this.releaseBuffer();
    if (this.coverage) this.gl.deleteTexture(this.coverage);
    if (this.noise) this.gl.deleteTexture(this.noise);
    this.coverage = null;
    this.noise = null;
    this.coverageKey = null;
    this.noiseKey = null;
    this.gl.deleteVertexArray(this.vao);
  }
}
