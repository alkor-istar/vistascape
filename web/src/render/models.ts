/**
 * The bundled-model pass (`scene/models.ts`): one VAO and base-colour texture
 * per glTF primitive, one draw per primitive per placed instance. Models are
 * few and heavy, so there is no instancing — each placement sets `uOrigin`,
 * `uRot` and `uScale` and replays the primitives.
 *
 * GPU data is built lazily from the loaded model the first frame a placement
 * needs it and kept until `dispose` (a lost context drops the whole renderer).
 */
import type { LoadedModel } from '@/scene/models';
import type { Program } from './gpu/program';
import type { Vec3 } from './camera';

/** One placed model, already resolved to world space. */
export interface ModelInstance {
  model: LoadedModel;
  origin: Vec3;
  /** Degrees anticlockwise about +z. */
  rotation: number;
  /** World metres per local unit (the model is normalised to `MODEL_BASE_SIZE`). */
  scale: number;
}

interface GpuPrimitive {
  vao: WebGLVertexArrayObject;
  vertexBuffer: WebGLBuffer;
  indexBuffer: WebGLBuffer;
  indexCount: number;
  texture: WebGLTexture;
  color: [number, number, number, number];
  alphaCutoff: number;
  doubleSided: boolean;
}

interface GpuModel {
  primitives: GpuPrimitive[];
  radius: number;
}

export class ModelRenderer {
  private readonly gl: WebGL2RenderingContext;
  private readonly models = new Map<string, GpuModel>();
  private white: WebGLTexture | null = null;

  constructor(gl: WebGL2RenderingContext) {
    this.gl = gl;
  }

  /** The base-colour texture unit the lit pass binds. */
  static readonly TEXTURE_UNIT = 4;

  private whiteTexture(): WebGLTexture {
    if (this.white) return this.white;
    const gl = this.gl;
    const texture = gl.createTexture();
    if (!texture) throw new Error('cannot create a texture');
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA8,
      1,
      1,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      new Uint8Array([255, 255, 255, 255]),
    );
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    this.white = texture;
    return texture;
  }

  private upload(model: LoadedModel): GpuModel {
    const gl = this.gl;
    const primitives: GpuPrimitive[] = [];
    model.parsed.primitives.forEach((primitive, index) => {
      const vao = gl.createVertexArray();
      const vertexBuffer = gl.createBuffer();
      const indexBuffer = gl.createBuffer();
      if (!vao || !vertexBuffer || !indexBuffer) return;
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, vertexBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, primitive.vertices, gl.STATIC_DRAW);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, primitive.indices, gl.STATIC_DRAW);
      const stride = 8 * 4;
      for (const [location, size, offset] of [
        [0, 3, 0],
        [1, 3, 12],
        [2, 2, 24],
      ] as const) {
        gl.enableVertexAttribArray(location);
        gl.vertexAttribPointer(location, size, gl.FLOAT, false, stride, offset);
      }
      gl.bindVertexArray(null);

      let texture = this.whiteTexture();
      const image = model.images[index];
      if (image) {
        const created = gl.createTexture();
        if (created) {
          gl.bindTexture(gl.TEXTURE_2D, created);
          gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, image);
          gl.generateMipmap(gl.TEXTURE_2D);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
          texture = created;
        }
      }
      primitives.push({
        vao,
        vertexBuffer,
        indexBuffer,
        indexCount: primitive.indices.length,
        texture,
        color: primitive.color,
        alphaCutoff: primitive.alphaMask ? primitive.alphaCutoff : 0,
        doubleSided: primitive.doubleSided,
      });
    });
    const gpu: GpuModel = { primitives, radius: model.parsed.radius };
    this.models.set(model.id, gpu);
    return gpu;
  }

  /**
   * Draw `instances` under `program`. `lit` binds colour/alpha uniforms and
   * textures (the shadow depth pass only needs geometry). `planes` (6
   * normalised frustum planes) culls by bounding sphere when given.
   * Returns the triangle count.
   */
  draw(
    program: Program,
    instances: readonly ModelInstance[],
    options: { lit: boolean; planes?: Float32Array },
  ): number {
    const gl = this.gl;
    let triangles = 0;
    if (options.lit) gl.uniform1i(program.uniform('uBaseColor'), ModelRenderer.TEXTURE_UNIT);
    for (const instance of instances) {
      const gpu = this.models.get(instance.model.id) ?? this.upload(instance.model);
      const [x, y, z] = instance.origin;
      const radius = gpu.radius * instance.scale;
      const planes = options.planes;
      if (planes) {
        let inside = true;
        for (let p = 0; p < 24; p += 4) {
          if (
            planes[p]! * x +
              planes[p + 1]! * y +
              planes[p + 2]! * (z + radius / 2) +
              planes[p + 3]! <
            -radius
          ) {
            inside = false;
            break;
          }
        }
        if (!inside) continue;
      }
      const radians = (instance.rotation * Math.PI) / 180;
      gl.uniform3f(program.uniform('uOrigin'), x, y, z);
      gl.uniform2f(program.uniform('uRot'), Math.cos(radians), Math.sin(radians));
      gl.uniform1f(program.uniform('uScale'), instance.scale);
      for (const primitive of gpu.primitives) {
        if (options.lit) {
          gl.activeTexture(gl.TEXTURE0 + ModelRenderer.TEXTURE_UNIT);
          gl.bindTexture(gl.TEXTURE_2D, primitive.texture);
          gl.uniform4fv(program.uniform('uColorFactor'), primitive.color);
          gl.uniform2f(program.uniform('uAlphaMode'), primitive.alphaCutoff, 0);
        }
        gl.bindVertexArray(primitive.vao);
        gl.drawElements(gl.TRIANGLES, primitive.indexCount, gl.UNSIGNED_INT, 0);
        triangles += primitive.indexCount / 3;
      }
    }
    gl.bindVertexArray(null);
    return triangles;
  }

  dispose(): void {
    const gl = this.gl;
    for (const model of this.models.values()) {
      for (const primitive of model.primitives) {
        gl.deleteVertexArray(primitive.vao);
        gl.deleteBuffer(primitive.vertexBuffer);
        gl.deleteBuffer(primitive.indexBuffer);
        if (primitive.texture !== this.white) gl.deleteTexture(primitive.texture);
      }
    }
    this.models.clear();
    if (this.white) gl.deleteTexture(this.white);
    this.white = null;
  }
}
