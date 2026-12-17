/**
 * Typed uniform blocks.
 *
 * The per-frame values (view-projection, camera, sun, sky colours, terrain
 * lines, grid spacing) are the same for every draw call, so they live in one
 * `std140` uniform buffer bound once per frame instead of being re-sent per
 * chunk. The layout is declared here as a list of fields, which gives the
 * TypeScript side named setters and the GLSL side a matching `layout(std140)`
 * block — the two are checked against each other in a unit test.
 */

/** A `std140` field: `mat4` occupies four vec4 slots, everything else one. */
export interface UniformField {
  name: string;
  /** Number of floats the field occupies in the block. */
  size: 4 | 16;
}

/** The per-frame block, in declaration order. */
export const PER_FRAME_FIELDS: readonly UniformField[] = [
  { name: 'uViewProj', size: 16 },
  { name: 'uCameraPos', size: 4 },
  { name: 'uSunDir', size: 4 },
  { name: 'uSkyHorizon', size: 4 },
  { name: 'uSkyZenith', size: 4 },
  { name: 'uTerrainLines', size: 4 },
  { name: 'uGridParams', size: 4 },
  { name: 'uShadeParams', size: 4 },
  { name: 'uLight', size: 4 },
  { name: 'uAmbient', size: 4 },
  { name: 'uHazeColour', size: 4 },
  { name: 'uCliff', size: 4 },
  { name: 'uStrataDir', size: 4 },
  { name: 'uTextureParams', size: 4 },
  { name: 'uQuality', size: 4 },
  { name: 'uDetail', size: 4 },
  { name: 'uZoneParams', size: 4 },
  { name: 'uSkySun', size: 4 },
  { name: 'uSkyAtmos', size: 4 },
  { name: 'uSkyParams', size: 4 },
  { name: 'uSkyTint', size: 4 },
  { name: 'uSkyLayout', size: 4 },
  { name: 'uToneParams', size: 4 },
  { name: 'uAerialParams', size: 4 },
  { name: 'uReflectCamera', size: 4 },
  { name: 'uReflectPlane', size: 4 },
];

/** The GLSL declaration that matches `PER_FRAME_FIELDS` exactly. */
export const PER_FRAME_GLSL = `layout(std140) uniform PerFrame {
  mat4 uViewProj;
  vec4 uCameraPos;
  vec4 uSunDir;
  vec4 uSkyHorizon;
  vec4 uSkyZenith;
  vec4 uTerrainLines;
  vec4 uGridParams;
  vec4 uShadeParams;
  // Sun/ambient coefficients (0..255), gain, haze, cliffs, strata.
  vec4 uLight;
  vec4 uAmbient;
  vec4 uHazeColour;
  vec4 uCliff;
  vec4 uStrataDir;
  // Max image dimension, lens factor, mean grid spacing, textures on.
  vec4 uTextureParams;
  // Gouraud, Blend, HorizontalDeformation, subdivision noise on.
  vec4 uQuality;
  // The surface-detail gain table's T[0..2] (docs/architecture.md rule 5).
  vec4 uDetail;
  // The working-area elevation range (min, max) the leaf zone picker bands by.
  vec4 uZoneParams;
  // Enhanced physical sky (PHYSICAL_SKY, render/sky.ts): the sky's sun
  // direction (xyz, may be below the horizon) and the camera altitude in km
  // (w); the atmosphere (Rayleigh scale, Mie density, Mie g, ozone scale);
  // (radiance scale, linear output, LUT mode, aerial-perspective range km);
  // the Mie tint (rgb); the atlas layout (sky-view w, h, AP slices, AP slice
  // size).
  vec4 uSkySun;
  vec4 uSkyAtmos;
  vec4 uSkyParams;
  vec4 uSkyTint;
  vec4 uSkyLayout;
  // Enhanced tone mapping: (exposure scale, knee, white point, reserved).
  vec4 uToneParams;
  // Enhanced aerial perspective: (scale height, extinction scale, sun glow,
  // forward-scattering power).
  vec4 uAerialParams;
  // Water reflection pass only: the *real* camera (xyz) for the haze, aerial
  // perspective and RenderRange terms, and 1 in w while the pass draws (0 and
  // an unused xyz otherwise). uCameraPos is the mirrored eye there.
  vec4 uReflectCamera;
  // Water reflection pass only: the chosen water plane's world z in x.
  vec4 uReflectPlane;
};`;

/** The binding point the per-frame block is bound to. */
export const PER_FRAME_BINDING = 0;

/** Float offsets of each field inside the block. */
export const PER_FRAME_OFFSETS: Readonly<Record<string, number>> = (() => {
  const offsets: Record<string, number> = {};
  let offset = 0;
  for (const field of PER_FRAME_FIELDS) {
    offsets[field.name] = offset;
    offset += field.size;
  }
  return offsets;
})();

/**
 * A `std140` uniform buffer with named setters. `bind()` re-uploads the whole
 * block once per frame: it is a few hundred bytes.
 */
export class UniformBlock {
  private readonly gl: WebGL2RenderingContext;
  private readonly buffer: WebGLBuffer;
  private readonly data: Float32Array;
  private readonly binding: number;

  constructor(gl: WebGL2RenderingContext, fields: readonly UniformField[], binding: number) {
    this.gl = gl;
    this.binding = binding;
    const floats = fields.reduce((sum, field) => sum + field.size, 0);
    this.data = new Float32Array(floats);
    const buffer = gl.createBuffer();
    if (!buffer) throw new Error('cannot create a uniform buffer');
    this.buffer = buffer;
    gl.bindBuffer(gl.UNIFORM_BUFFER, buffer);
    gl.bufferData(gl.UNIFORM_BUFFER, this.data.byteLength, gl.DYNAMIC_DRAW);
    gl.bindBuffer(gl.UNIFORM_BUFFER, null);
  }

  /** Float offset of a field (throws for an unknown name — a typo, not a state). */
  offset(name: string): number {
    const value = PER_FRAME_OFFSETS[name];
    if (value === undefined) throw new Error(`unknown uniform field ${name}`);
    return value;
  }

  setVec4(name: string, x: number, y: number, z: number, w: number): void {
    const o = this.offset(name);
    this.data[o] = x;
    this.data[o + 1] = y;
    this.data[o + 2] = z;
    this.data[o + 3] = w;
  }

  setVec3(name: string, x: number, y: number, z: number, w = 0): void {
    this.setVec4(name, x, y, z, w);
  }

  setMat4(name: string, matrix: Float32Array): void {
    const o = this.offset(name);
    this.data.set(matrix.subarray(0, 16), o);
  }

  /** Upload the block and bind it to its binding point. */
  bind(): void {
    const gl = this.gl;
    gl.bindBuffer(gl.UNIFORM_BUFFER, this.buffer);
    gl.bufferSubData(gl.UNIFORM_BUFFER, 0, this.data);
    gl.bindBufferBase(gl.UNIFORM_BUFFER, this.binding, this.buffer);
  }

  dispose(): void {
    this.gl.deleteBuffer(this.buffer);
  }
}
