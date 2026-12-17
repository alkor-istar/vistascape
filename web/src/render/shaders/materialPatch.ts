/**
 * The Materials panel's swatch program: one small dome (or a flat patch for
 * water) lit with the frame's own sun, ambient, haze and exposure numbers.
 *
 * It is a separate program, not a pass of the terrain fragment: that fragment
 * already uses all 16 texture units. This one declares five samplers (the four
 * size-class arrays and the slot index, the same ones the terrain binds), so
 * `render-sampler-budget.test.ts` covers it. The lighting is the terrain
 * evaluator's integer model (`m * shade / 256 * sun / 256 + m * ambient / 256`,
 * haze at a fixed distance, then the exposure gain) with the shade taken from
 * the facet normal against the sun.
 *
 * `TONE_MAPPING` and `ENHANCED` are the only variants: Classic clamps and
 * samples one planar projection, Enhanced rolls highlights off, blends the
 * three projections by slope (so a cliff face shows the texture un-smeared)
 * and adds the water's sky reflection.
 */
import { TONE_MAP_GLSL } from './toneMap';

export const MATERIAL_PATCH_VERTEX = `
layout(location = 0) in vec3 aPosition;
layout(location = 1) in vec3 aNormal;
uniform mat4 uMvp;
out vec3 vPosition;
out vec3 vNormal;
void main() {
  vPosition = aPosition;
  vNormal = aNormal;
  gl_Position = uMvp * vec4(aPosition, 1.0);
}
`;

export const MATERIAL_PATCH_FRAGMENT = `
precision highp float;
precision highp int;
// Integer samplers and sampler arrays have no default precision in GLSL ES 3.00.
precision highp usampler2D;
precision highp sampler2DArray;
precision highp sampler2D;

in vec3 vPosition;
in vec3 vNormal;
out vec4 fragColour;

uniform usampler2D uTexIndex;
uniform sampler2DArray uTex0;
uniform sampler2DArray uTex1;
uniform sampler2DArray uTex2;
uniform sampler2DArray uTex3;
uniform int uTexClassCount;

// (sun x, y, z, exposure gain), the 0..255 sun and ambient coefficients,
// the lit haze colour with its blend weight in w, the reference shade.
uniform vec4 uSunDir;
uniform vec4 uSun;
uniform vec4 uAmbient;
uniform vec4 uHaze;
// Slot colour 0..255 (rgb), slot index (w).
uniform vec4 uMaterial;
// (textured, is water, reference shade, unused).
uniform vec4 uParams;
uniform vec4 uSkyHorizon;
uniform vec4 uToneParams;

${TONE_MAP_GLSL}

vec4 sampleClass(int index, vec3 uv, float lod) {
  if (index == 0) return textureLod(uTex0, uv, lod);
  if (index == 1) return textureLod(uTex1, uv, lod);
  if (index == 2) return textureLod(uTex2, uv, lod);
  return textureLod(uTex3, uv, lod);
}

void main() {
  vec3 n = normalize(vNormal);
  vec3 material = uMaterial.rgb;
  if (uParams.x > 0.5) {
    uvec4 entry = texelFetch(uTexIndex, ivec2(int(uMaterial.w), 0), 0);
    if (entry.a != 0u && int(entry.g) < uTexClassCount) {
      float layer = float(entry.r);
      int cls = int(entry.g);
      vec2 uv = vPosition.xy * 0.5 + 0.5;
#if ENHANCED
      vec3 w = pow(abs(n), vec3(4.0));
      w /= max(w.x + w.y + w.z, 1e-4);
      vec4 texel = sampleClass(cls, vec3(uv, layer), 1.0) * w.z
        + sampleClass(cls, vec3(vPosition.x * 0.5 + 0.5, vPosition.z, layer), 1.0) * w.y
        + sampleClass(cls, vec3(vPosition.y * 0.5 + 0.5, vPosition.z, layer), 1.0) * w.x;
#else
      vec4 texel = sampleClass(cls, vec3(uv, layer), 1.0);
#endif
      material = mix(material, texel.rgb * 255.0, texel.a);
    }
  }

  vec3 sunDir = normalize(uSunDir.xyz);
  // The reference shade is a flat plane's: scale so the dome's top reads as
  // the terrain's flat ground and its slopes fall off with the facet normal.
  float flatLit = max(sunDir.z, 0.2);
  float shade = uParams.z * max(dot(n, sunDir), 0.0) / flatLit;
  vec3 ambient = floor(material * uAmbient.rgb / 256.0);
  vec3 diffuse = floor(material * shade / 256.0) * uSun.rgb / 256.0;
  vec3 v = ambient + diffuse;
#if ENHANCED
  if (uParams.y > 0.5) {
    // Water: Schlick's Fresnel at the patch's 45-degree view, with the sky
    // horizon colour as the reflection.
    float f = 0.02 + 0.98 * pow(1.0 - 0.7, 5.0);
    float share = mix(0.35, 1.0, f);
    v = mix(v, uSkyHorizon.rgb * 255.0, share * 0.5);
  }
#endif
  float hazeWeight = uHaze.w;
  v = (v * 256.0 + uHaze.rgb * hazeWeight) / (hazeWeight + 256.0);
  v = floor(v * uSunDir.w / 128.0);
#if TONE_MAPPING
  vec3 display = clamp(toneMap(v / 255.0), 0.0, 1.0);
#else
  vec3 display = clamp(v / 255.0, 0.0, 1.0);
#endif
  fragColour = vec4(display, 1.0);
}
`;
