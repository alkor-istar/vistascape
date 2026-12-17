/**
 * Shader programs with a `#define` feature-flag cache.
 *
 * A program can change shape with a handful of scene features (the adaptive
 * mesh, Classic vs Enhanced). Rather than branching in the shader, each feature
 * is a `#define` and the compiled variants are cached by `name + defines`, so a
 * scene switch costs nothing after the first frame.
 */

/** A compiled program plus its cached attribute/uniform locations. */
export class Program {
  readonly gl: WebGL2RenderingContext;
  readonly program: WebGLProgram;
  readonly key: string;
  private readonly uniforms = new Map<string, WebGLUniformLocation | null>();
  private readonly attributes = new Map<string, number>();

  constructor(gl: WebGL2RenderingContext, key: string, program: WebGLProgram) {
    this.gl = gl;
    this.key = key;
    this.program = program;
  }

  /** `gl.useProgram`. */
  use(): void {
    this.gl.useProgram(this.program);
  }

  uniform(name: string): WebGLUniformLocation | null {
    let location = this.uniforms.get(name);
    if (location === undefined) {
      location = this.gl.getUniformLocation(this.program, name);
      this.uniforms.set(name, location);
    }
    return location;
  }

  attribute(name: string): number {
    const cached = this.attributes.get(name);
    if (cached !== undefined) return cached;
    const location = this.gl.getAttribLocation(this.program, name);
    this.attributes.set(name, location);
    return location;
  }

  dispose(): void {
    this.gl.deleteProgram(this.program);
  }
}

const VERSION = '#version 300 es\n';

/**
 * The `#define` header for a program's feature flags.
 *
 * Every flag is emitted as a **number**, `1` or `0` — never omitted. GLSL ES
 * 3.00 differs from C here: an undefined identifier in a `#if` expression is an
 * error ("unexpected token after conditional expression"), not 0, so a false
 * flag still needs a define.
 *
 * The flip side is that shaders must test a flag with `#if NAME` / `#if !NAME`,
 * never `#ifdef NAME` / `#ifndef NAME`: a name defined as `0` is still *defined*,
 * so `#ifdef` is true either way (with `MESH 0`, `#ifdef MESH` builds the
 * adaptive-mesh path and the coarse chunk mesh draws degenerate triangles).
 * `tests/unit/render-shader-defines.test.ts` enforces the `#if` convention.
 */
export function defineHeader(defines: Record<string, string | number | boolean>): string {
  return Object.entries(defines)
    .map(([name, value]) => {
      if (typeof value === 'boolean') return `#define ${name} ${value ? 1 : 0}\n`;
      return `#define ${name} ${value}\n`;
    })
    .join('');
}

/**
 * Compiles a program, throwing with the shader's info log (which includes the
 * line number) when it fails — a silent black screen is much harder to debug.
 */
export function compileProgram(
  gl: WebGL2RenderingContext,
  key: string,
  vertexSource: string,
  fragmentSource: string,
  defines: Record<string, string | number | boolean> = {},
  blockBindings: Readonly<Record<string, number>> = {},
  samplerBindings: Readonly<Record<string, number>> = {},
): Program {
  const header = defineHeader(defines);
  const vertex = compileShader(gl, gl.VERTEX_SHADER, `${VERSION}${header}${vertexSource}`, key);
  let fragment: WebGLShader;
  try {
    fragment = compileShader(gl, gl.FRAGMENT_SHADER, `${VERSION}${header}${fragmentSource}`, key);
  } catch (error) {
    // The vertex shader compiled but is owned by nothing yet: free it.
    gl.deleteShader(vertex);
    throw error;
  }
  const program = gl.createProgram();
  if (!program) {
    gl.deleteShader(vertex);
    gl.deleteShader(fragment);
    throw new Error(`cannot create a WebGL program for ${key}`);
  }
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  // The shaders are reference-counted by the program; detach so they are freed
  // as soon as the program is deleted.
  gl.detachShader(program, vertex);
  gl.detachShader(program, fragment);
  gl.deleteShader(vertex);
  gl.deleteShader(fragment);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program);
    gl.deleteProgram(program);
    throw new Error(`cannot link ${key}: ${log ?? 'unknown error'}`);
  }
  // Bind each uniform block explicitly: the default binding is 0 for every
  // block, which only happens to match while there is a single block.
  for (const [name, binding] of Object.entries(blockBindings)) {
    const index = gl.getUniformBlockIndex(program, name);
    if (index !== gl.INVALID_INDEX) gl.uniformBlockBinding(program, index, binding);
  }
  // Fixed texture units for shared samplers (e.g. the sky atlas), set once:
  // a sampler uniform keeps its unit for the program's lifetime. Programs
  // that do not declare the sampler are left alone (and the current program
  // is not changed for them).
  const fixed = Object.entries(samplerBindings)
    .map(([name, unit]) => [gl.getUniformLocation(program, name), unit] as const)
    .filter(([location]) => location !== null);
  if (fixed.length > 0) {
    gl.useProgram(program);
    for (const [location, unit] of fixed) gl.uniform1i(location, unit);
  }
  return new Program(gl, key, program);
}

function compileShader(
  gl: WebGL2RenderingContext,
  type: number,
  source: string,
  key: string,
): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error(`cannot create a shader for ${key}`);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader) ?? 'unknown error';
    gl.deleteShader(shader);
    const kind = type === gl.VERTEX_SHADER ? 'vertex' : 'fragment';
    throw new Error(`${key}: ${kind} shader failed to compile:\n${log}`);
  }
  return shader;
}

/**
 * The program cache: `get(key, vertex, fragment, defines)` compiles once per
 * distinct define set. Cleared wholesale on context loss (the `Program`
 * objects are invalid then).
 */
export class ProgramCache {
  private readonly gl: WebGL2RenderingContext;
  private readonly programs = new Map<string, Program>();
  private readonly blockBindings: Readonly<Record<string, number>>;
  private readonly samplerBindings: Readonly<Record<string, number>>;

  /**
   * `blockBindings` maps uniform-block names to binding points for every
   * program; `samplerBindings` maps sampler names to fixed texture units.
   */
  constructor(
    gl: WebGL2RenderingContext,
    blockBindings: Readonly<Record<string, number>> = {},
    samplerBindings: Readonly<Record<string, number>> = {},
  ) {
    this.gl = gl;
    this.blockBindings = blockBindings;
    this.samplerBindings = samplerBindings;
  }

  get(
    key: string,
    vertexSource: string,
    fragmentSource: string,
    defines: Record<string, string | number | boolean> = {},
  ): Program {
    const names = Object.keys(defines);
    const cacheKey =
      names.length === 0
        ? `${key}|`
        : `${key}|${names
            .sort()
            .map((name) => `${name}=${String(defines[name])}`)
            .join(',')}`;
    const existing = this.programs.get(cacheKey);
    if (existing) return existing;
    const program = compileProgram(
      this.gl,
      cacheKey,
      vertexSource,
      fragmentSource,
      defines,
      this.blockBindings,
      this.samplerBindings,
    );
    this.programs.set(cacheKey, program);
    return program;
  }

  /** Drop every cached program (context loss, or a shader hot-reload in dev). */
  clear(): void {
    for (const program of this.programs.values()) program.dispose();
    this.programs.clear();
  }
}
