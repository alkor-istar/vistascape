/**
 * The bundled-model pass: static glTF meshes with a base-colour texture, lit
 * like the other objects (ambient + the sun's Lambert term attenuated by the
 * shadow map, then the same haze / gain / output encoding as the houses).
 *
 * The vertex layout is fixed by `layout(location)` so the lit and depth
 * programs share one VAO per primitive.
 */
import { PER_FRAME_GLSL } from '../gpu/uniforms';
import { AERIAL_GLSL } from './aerial';
import { SHADOW_SAMPLE_GLSL } from './shadow';
import { OUTPUT_ENCODING_GLSL } from './outputEncoding';
import { TONE_MAP_GLSL } from './toneMap';

/** Per-instance placement: `uOrigin` (world), `uRot` = (cos, sin) about +z, `uScale`. */
const PLACE_GLSL = `
uniform vec3 uOrigin;
uniform vec2 uRot;
uniform float uScale;

vec3 placeModel(vec3 p) {
  vec3 s = p * uScale;
  return uOrigin + vec3(s.x * uRot.x - s.y * uRot.y, s.x * uRot.y + s.y * uRot.x, s.z);
}
vec3 rotateModel(vec3 n) {
  return vec3(n.x * uRot.x - n.y * uRot.y, n.x * uRot.y + n.y * uRot.x, n.z);
}
`;

export const MODEL_VERTEX = `
precision highp float;

layout(location = 0) in vec3 aPos;
layout(location = 1) in vec3 aNormal;
layout(location = 2) in vec2 aUv;

${PLACE_GLSL}
${PER_FRAME_GLSL}

out vec3 vWorld;
out vec3 vNormal;
out vec2 vUv;

void main() {
  vec3 world = placeModel(aPos);
  vWorld = world;
  vNormal = rotateModel(aNormal);
  vUv = aUv;
  gl_Position = uViewProj * vec4(world, 1.0);
}
`;

export const MODEL_FRAGMENT = `
precision highp float;
precision highp int;
precision highp sampler2D;

in vec3 vWorld;
in vec3 vNormal;
in vec2 vUv;

uniform sampler2D uBaseColor;
uniform vec4 uColorFactor;
// x = alpha cutoff (0 = opaque material).
uniform vec2 uAlphaMode;

${PER_FRAME_GLSL}

${SHADOW_SAMPLE_GLSL}
${TONE_MAP_GLSL}
${OUTPUT_ENCODING_GLSL}
${AERIAL_GLSL}

layout(location = 0) out vec4 fragColor;
layout(location = 1) out vec4 fragSlot;

void main() {
  vec4 texel = texture(uBaseColor, vUv) * uColorFactor;
  if (uAlphaMode.x > 0.0 && texel.a < uAlphaMode.x) discard;
  vec3 normal = normalize(vNormal);
  // Double-sided meshes light their back faces from the other side.
  if (!gl_FrontFacing) normal = -normal;

  vec3 m = texel.rgb * 255.0;
#if HDR_PIPELINE
  m = decodeAlbedo(m / 255.0) * 255.0;
#endif
  vec3 sun = normalize(uSunDir.xyz);
  float lambert = clamp(floor(dot(normal, sun) * 256.0), 0.0, 255.0);
  vec3 ambient = LIT_FLOOR(m * uAmbient.rgb / 256.0);
  float shadow = shadowVisibility(vWorld, normal);
  vec3 diffuse = LIT_FLOOR(m * lambert / 256.0) * uLight.rgb / 256.0 * shadow;
  vec3 v = ambient + diffuse;

#if AERIAL_PERSPECTIVE
  v = aerialPerspective(v, vWorld, uHazeColour.rgb);
#else
  float density = uAmbient.w;
  if (density != 0.0) {
    vec3 delta = uCameraPos.xyz - vWorld;
    float d2 = dot(delta, delta);
    float altitude = clamp((uCameraPos.z + vWorld.z) * 0.5 - uHazeColour.w, 0.0, 1000.0);
    float h = ((1000.0 - altitude) / 1250.0 + 0.2) * d2 * 10.0
            / (abs(uCameraPos.z - vWorld.z) + 2500.0);
    h = min(h, 1e7);
    float w = floor(density * h / 131072.0);
    v = (v * 256.0 + uHazeColour.rgb * w) / (w + 256.0);
  }
#endif

  v = LIT_FLOOR(v * uLight.w / 128.0);
#if HDR_PIPELINE
  fragColor = vec4(hdrRadiance(v / 255.0), 1.0);
#else
#if TONE_MAPPING
  fragColor = vec4(clamp(toneMap(v / 255.0), 0.0, 1.0), 1.0);
#else
  fragColor = vec4(clamp(v / 255.0, 0.0, 1.0), 1.0);
#endif
#endif
  fragSlot = vec4(1.0 / 255.0, 0.0, 0.0, 1.0);
}
`;

/** Depth-only twin for the shadow map (same vertex layout, light matrix). */
export const MODEL_SHADOW_VERTEX = `
precision highp float;

layout(location = 0) in vec3 aPos;
layout(location = 1) in vec3 aNormal;
layout(location = 2) in vec2 aUv;

${PLACE_GLSL}
uniform mat4 uLightViewProj;

void main() {
  gl_Position = uLightViewProj * vec4(placeModel(aPos), 1.0);
}
`;
