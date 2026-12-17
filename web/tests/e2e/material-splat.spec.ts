/**
 * Enhanced material splatting (`MATERIAL_SPLAT`) on a real WebGL2 device
 * (SwiftShader here).
 *
 * 1. The weights mirror: the shader's `splatCoverage` → `splatWeights` →
 *    `splatCap` → `splatHeightBlend` chain, compiled from
 *    `MATERIAL_SPLAT_GLSL` and evaluated on the GPU, matches the CPU mirror
 *    (`render/materialSplat.ts`) on random inputs, with the default and the
 *    hard rules and both layer caps.
 * 2. The feature renders: a generated landscape with splatting differs from
 *    the flag-off frame, and turning the flag off again restores that frame
 *    exactly (the flags-off frame itself is pinned by `hdr.spec.ts`).
 */
import { expect, test, type Page } from '@playwright/test';

import type * as SplatModule from '../../src/render/materialSplat';
import type * as SplatGlslModule from '../../src/render/shaders/materialSplat';
import type * as SchemaModule from '../../src/scene/schema.gen';

type TestBridge = {
  ready: Promise<void>;
  reset(): void;
  setEnhanced(enabled: boolean): void;
  setFeatureOverrides(overrides: Record<string, boolean> | null): void;
  setSetting(id: string, value: unknown): void;
  runScript(
    text: string,
    options?: { job?: string },
  ): Promise<{ errors: number; frame: { width: number; height: number; dataUrl: string } | null }>;
};

async function openApp(page: Page): Promise<void> {
  await page.goto('/?test=1');
  await page.waitForFunction(
    () => Boolean((window as unknown as { __VISTASCAPE_TEST__?: TestBridge }).__VISTASCAPE_TEST__),
    null,
    { timeout: 30_000 },
  );
  await page.evaluate(
    () => (window as unknown as { __VISTASCAPE_TEST__: TestBridge }).__VISTASCAPE_TEST__.ready,
  );
}

test('the shader splat weights match the CPU mirror', async ({ page }) => {
  await openApp(page);
  const result = await page.evaluate(async () => {
    // Vite serves the sources by path; the types come from the same files.
    const paths = [
      '/src/render/materialSplat.ts',
      '/src/render/shaders/materialSplat.ts',
      '/src/scene/schema.gen.ts',
    ];
    const splat = (await import(/* @vite-ignore */ paths[0]!)) as typeof SplatModule;
    const { MATERIAL_SPLAT_GLSL } = (await import(
      /* @vite-ignore */ paths[1]!
    )) as typeof SplatGlslModule;
    const { SCENE_DEFAULTS } = (await import(/* @vite-ignore */ paths[2]!)) as typeof SchemaModule;

    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const gl = canvas.getContext('webgl2', { preserveDrawingBuffer: true })!;
    const vertex = `#version 300 es
void main() {
  vec2 p = vec2(float(gl_VertexID & 1), float(gl_VertexID >> 1)) * 4.0 - 1.0;
  gl_Position = vec4(p, 0.0, 1.0);
}`;
    // The snippet's terrain-shader dependencies, stubbed: only the weight
    // functions run.
    const fragment = `#version 300 es
precision highp float;
precision highp int;
precision highp usampler2D;
precision highp sampler2DArray;
#define MATERIAL_SPLAT 1
#define TERRAIN_AUX 0
#define TRIPLANAR 0
uniform usampler2D uTexIndex;
uniform int uTexClassCount;
uniform vec4 uTextureParams;
uniform vec4 uQuality;
uniform sampler2DArray uTex0;
vec4 sampleTextureClass(int index, vec3 uv, float lod) { return textureLod(uTex0, uv, lod); }
vec3 colourOf(uint slot) { return vec3(float(slot)); }
vec3 blendTranslucentTexel(vec3 t, float a, vec3 u, bool b) { return t; }
${MATERIAL_SPLAT_GLSL}
uniform vec4 uIn0;
uniform vec4 uIn1;
uniform vec3 uAuxIn;
uniform vec4 uHeightsIn;
out vec4 fragColor;
void main() {
  vec3 k = splatCoverage(uIn0.x, uIn0.y, uIn0.z > 0.5, uIn0.w, uIn1.x, uIn1.y > 0.5,
                         uIn1.z > 0.5, uAuxIn);
  vec4 w = splatHeightBlend(splatCap(splatWeights(k), uSplatParams.x), uHeightsIn, splatRule(10));
  fragColor = w;
}`;
    const compile = (type: number, source: string) => {
      const shader = gl.createShader(type)!;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        throw new Error(gl.getShaderInfoLog(shader) ?? 'compile failed');
      }
      return shader;
    };
    const program = gl.createProgram()!;
    gl.attachShader(program, compile(gl.VERTEX_SHADER, vertex));
    gl.attachShader(program, compile(gl.FRAGMENT_SHADER, fragment));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(gl.getProgramInfoLog(program) ?? 'link failed');
    }
    gl.useProgram(program);
    // Two unsigned/float samplers must not share unit 0.
    gl.uniform1i(gl.getUniformLocation(program, 'uTex0'), 1);
    gl.viewport(0, 0, 1, 1);

    let seed = 12345;
    const next = () => {
      seed = (seed * 1103515245 + 12345) >>> 0;
      return seed / 4294967296;
    };
    const f = Math.fround;
    const defaults = splat.materialRulesOf(SCENE_DEFAULTS.material_rules);
    const hard = { ...defaults, cliffBlendDeg: 0, snowBlend: 0, sedimentAmount: 0 };
    let worst = 0;
    let cases = 0;
    const pixel = new Uint8Array(4);
    for (const rules of [defaults, hard]) {
      for (const tier of ['high', 'low'] as const) {
        const uniforms = splat.splatUniforms(rules, tier, true);
        gl.uniform4fv(gl.getUniformLocation(program, 'uSplatRules'), uniforms.rules);
        gl.uniform4f(gl.getUniformLocation(program, 'uSplatParams'), ...uniforms.params);
        for (let i = 0; i < 150; i += 1) {
          const hasAux = next() < 0.7;
          // Values near a hard edge are avoided by a margin the float32
          // rounding cannot cross.
          const input = {
            slopeDeg: f(Math.floor(next() * 90) + 0.25 + next() * 0.5),
            cliffThreshold: f(Math.floor(next() * 60)),
            cliffOn: next() < 0.85,
            snowElevation: f(Math.floor(next() * 2000) + 0.5),
            snowLine: f(Math.floor(300 + next() * 1400)),
            snowOn: next() < 0.85,
            aux: hasAux
              ? {
                  curvature: f((next() - 0.5) * 0.02),
                  wetness: f(next() * 25),
                  deposition: f(next() * 2),
                }
              : null,
          };
          const heights = [next(), next(), next(), next()].map(f);
          gl.uniform4f(
            gl.getUniformLocation(program, 'uIn0'),
            input.slopeDeg,
            input.cliffThreshold,
            input.cliffOn ? 1 : 0,
            input.snowElevation,
          );
          gl.uniform4f(
            gl.getUniformLocation(program, 'uIn1'),
            input.snowLine,
            input.snowOn ? 1 : 0,
            hasAux ? 1 : 0,
            0,
          );
          gl.uniform3f(
            gl.getUniformLocation(program, 'uAuxIn'),
            input.aux?.curvature ?? 0,
            input.aux?.wetness ?? 0,
            input.aux?.deposition ?? 0,
          );
          gl.uniform4fv(gl.getUniformLocation(program, 'uHeightsIn'), heights);
          gl.drawArrays(gl.TRIANGLES, 0, 3);
          gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
          const cpu = splat.splatLayerWeights(
            input,
            rules,
            heights,
            splat.splatLayerCap(tier),
          ) as number[];
          for (let c = 0; c < 4; c += 1) {
            worst = Math.max(worst, Math.abs(pixel[c]! / 255 - cpu[c]!));
          }
          cases += 1;
        }
      }
    }
    return { worst, cases };
  });
  expect(result.cases).toBe(600);
  // RGBA8 readback: half a step of rounding plus float32 arithmetic.
  expect(result.worst).toBeLessThanOrEqual(1.5 / 255);
});

async function render(page: Page, splat: boolean): Promise<string> {
  return page.evaluate(async (splat) => {
    const bridge = (window as unknown as { __VISTASCAPE_TEST__: TestBridge }).__VISTASCAPE_TEST__;
    bridge.reset();
    bridge.setEnhanced(true);
    bridge.setFeatureOverrides({ materialSplat: splat });
    bridge.setSetting('image_size', [240, 180]);
    // Wide transitions, so the generated relief surely crosses one.
    bridge.setSetting('material_rules', [15, 200, 90, 1, 0.002, 6, 12, 0.2, 35, 0.3, 0.2, 1, 38]);
    const script = ['Vista Script File', '', 'GenerateFractal 123456', 'Render', 'Exit'];
    const result = await bridge.runScript(script.join('\n'), { job: '/tmp/vistascape-e2e-splat' });
    bridge.setFeatureOverrides(null);
    bridge.setEnhanced(false);
    if (result.errors !== 0 || !result.frame) throw new Error('render failed');
    return result.frame.dataUrl;
  }, splat);
}

test('splatting changes the Enhanced frame and turning it off restores it', async ({ page }) => {
  test.slow();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await openApp(page);
  const off = await render(page, false);
  const on = await render(page, true);
  const offAgain = await render(page, false);
  expect(on).not.toBe(off);
  expect(offAgain).toBe(off);
  expect(errors.filter((message) => /shader|program|GL_/i.test(message))).toEqual([]);
});
