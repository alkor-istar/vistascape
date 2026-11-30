/**
 * Dynamic vertex-coloured meshes for the atmosphere passes.
 *
 * The sky dome, horizon plane, star field, sun/moon discs and cloud layer are
 * all rebuilt on the CPU when the camera or a scene parameter changes, so the
 * buffers are `DYNAMIC_DRAW` and the vertex-array object is shared: the
 * shaders fix `aPosition`/`aColour`/`aAlpha`/`aUv` at locations 0/1/2/3.
 */
import type { Program } from './gpu/program';

/** Attribute locations shared by every atmosphere shader. */
export const ATTRIB_POSITION = 0;
export const ATTRIB_COLOUR = 1;
export const ATTRIB_ALPHA = 2;
/** The disc's sphere UV in texels (R8); enabled only when a mesh uploads one. */
export const ATTRIB_UV = 3;
/** The catalogue star's point-size multiplier; enabled only for stars. */
export const ATTRIB_SIZE = 4;

/** A mesh with an optional per-vertex alpha (clouds). */
export interface AlphaMesh {
  positions: Float32Array;
  colours: Float32Array;
  alphas: Float32Array;
  triangles: number;
}

export class DynamicColourMesh {
  private readonly gl: WebGL2RenderingContext;
  private readonly vao: WebGLVertexArrayObject;
  private readonly positionBuffer: WebGLBuffer;
  private readonly colourBuffer: WebGLBuffer;
  private readonly alphaBuffer: WebGLBuffer | null;
  private readonly uvBuffer: WebGLBuffer;
  private readonly sizeBuffer: WebGLBuffer;
  private readonly indexBuffer: WebGLBuffer;
  private vertices = 0;
  private triangles = 0;
  private indexCount = 0;

  constructor(gl: WebGL2RenderingContext, withAlpha = false) {
    this.gl = gl;
    const vao = gl.createVertexArray();
    const position = gl.createBuffer();
    const colour = gl.createBuffer();
    const alpha = withAlpha ? gl.createBuffer() : null;
    const uv = gl.createBuffer();
    const size = gl.createBuffer();
    const index = gl.createBuffer();
    if (!vao || !position || !colour || !uv || !size || !index || (withAlpha && !alpha)) {
      throw new Error('cannot create an atmosphere mesh');
    }
    this.vao = vao;
    this.positionBuffer = position;
    this.colourBuffer = colour;
    this.alphaBuffer = alpha;
    this.uvBuffer = uv;
    this.sizeBuffer = size;
    this.indexBuffer = index;
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, position);
    gl.enableVertexAttribArray(ATTRIB_POSITION);
    gl.vertexAttribPointer(ATTRIB_POSITION, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, colour);
    gl.enableVertexAttribArray(ATTRIB_COLOUR);
    gl.vertexAttribPointer(ATTRIB_COLOUR, 3, gl.FLOAT, false, 0, 0);
    if (alpha) {
      gl.bindBuffer(gl.ARRAY_BUFFER, alpha);
      gl.enableVertexAttribArray(ATTRIB_ALPHA);
      gl.vertexAttribPointer(ATTRIB_ALPHA, 1, gl.FLOAT, false, 0, 0);
    }
    // Location 3 stays disabled until a disc uploads UVs: an enabled array
    // with an empty buffer would be read by no shader, but keeping it off
    // makes the non-disc passes independent of the extra buffer.
    gl.bindBuffer(gl.ARRAY_BUFFER, uv);
    gl.vertexAttribPointer(ATTRIB_UV, 2, gl.FLOAT, false, 0, 0);
    // Location 4 is the catalogue stars' size multiplier; like location 3 it
    // stays disabled until an upload supplies data (a disabled attribute reads
    // the default (0, 0, 0, 1), which only the gated shader would use).
    gl.bindBuffer(gl.ARRAY_BUFFER, size);
    gl.vertexAttribPointer(ATTRIB_SIZE, 1, gl.FLOAT, false, 0, 0);
    // The element buffer binding is part of the VAO state.
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, index);
    gl.bindVertexArray(null);
  }

  /** Replace the contents. Empty input clears the mesh. */
  upload(mesh: {
    positions: Float32Array;
    colours: Float32Array;
    uvs?: Float32Array;
    sizes?: Float32Array;
    indices?: Uint32Array;
    triangles?: number;
  }): void {
    const gl = this.gl;
    this.vertices = mesh.positions.length / 3;
    this.triangles = mesh.triangles ?? 0;
    const indices = mesh.indices;
    this.indexCount = indices ? indices.length : 0;
    if (indices) {
      gl.bindVertexArray(this.vao);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.indexBuffer);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.DYNAMIC_DRAW);
      gl.bindVertexArray(null);
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, this.positionBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, mesh.positions, gl.DYNAMIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.colourBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, mesh.colours, gl.DYNAMIC_DRAW);
    const alphas = (mesh as AlphaMesh).alphas;
    if (this.alphaBuffer && alphas) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.alphaBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, alphas, gl.DYNAMIC_DRAW);
    }
    const uvs = mesh.uvs;
    const sizes = mesh.sizes;
    gl.bindVertexArray(this.vao);
    if (uvs && uvs.length > 0) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.uvBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, uvs, gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(ATTRIB_UV);
    } else {
      gl.disableVertexAttribArray(ATTRIB_UV);
    }
    if (sizes && sizes.length > 0) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.sizeBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, sizes, gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(ATTRIB_SIZE);
    } else {
      gl.disableVertexAttribArray(ATTRIB_SIZE);
    }
    gl.bindVertexArray(null);
  }

  /**
   * True when the mesh has nothing to draw. Only the vertex count matters: the
   * star field is drawn as points and has no triangles at all.
   */
  get empty(): boolean {
    return this.vertices === 0;
  }

  /** Draw as triangles (`gl.TRIANGLES`), or as points when `points` is true. */
  draw(_program: Program, points = false): number {
    if (this.empty) return 0;
    const gl = this.gl;
    gl.bindVertexArray(this.vao);
    if (points) {
      gl.drawArrays(gl.POINTS, 0, this.vertices);
      gl.bindVertexArray(null);
      return 0;
    }
    if (this.indexCount > 0) {
      gl.drawElements(gl.TRIANGLES, this.indexCount, gl.UNSIGNED_INT, 0);
    } else {
      gl.drawArrays(gl.TRIANGLES, 0, this.vertices);
    }
    gl.bindVertexArray(null);
    return this.triangles;
  }

  dispose(): void {
    const gl = this.gl;
    gl.deleteBuffer(this.positionBuffer);
    gl.deleteBuffer(this.colourBuffer);
    gl.deleteBuffer(this.uvBuffer);
    gl.deleteBuffer(this.sizeBuffer);
    if (this.alphaBuffer) gl.deleteBuffer(this.alphaBuffer);
    gl.deleteBuffer(this.indexBuffer);
    gl.deleteVertexArray(this.vao);
  }
}
