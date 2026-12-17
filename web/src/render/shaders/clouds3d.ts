/**
 * Volumetric clouds (Enhanced `volumetricClouds`): the GLSL twin of
 * `render/volumetricClouds.ts` (the CPU mirror the tests pin), and the
 * terrain's cloud-shadow lookup.
 *
 * - {@link CLOUD_MARCH_FRAGMENT} ray-marches the slab per cloud-buffer
 *   texel, against a copy of the frame's depth, and writes premultiplied
 *   linear radiance plus the view transmittance in alpha. At full resolution
 *   (a final render) it blends straight onto the frame (`ONE, SRC_ALPHA`).
 * - {@link CLOUD_COMPOSITE_FRAGMENT} upsamples a reduced cloud buffer onto
 *   the frame with a depth-aware (bilateral) 4-tap filter, so cloud edges
 *   stay on the terrain silhouettes.
 * - {@link CLOUD_SHADOW_GLSL} is included by the terrain fragment: it reads
 *   the shadow map from its region of the water surface texture on `uWave`
 *   (no new sampler: the terrain fragment is at its 16-unit limit).
 *
 * The programs run only on HDR frames (they write linear radiance into the
 * `RGBA16F` target before the resolve), so a final render's float readback,
 * the bloom and the export see the clouds like any other light.
 */
import {
  CLOUD_AMBIENT,
  CLOUD_CONE,
  CLOUD_CONE_SPREAD,
  CLOUD_DETAIL_EROSION,
  CLOUD_DETAIL_SCALE,
  CLOUD_FRACTAL_FINE,
  CLOUD_FRACTAL_MIDPOINT,
  CLOUD_FRACTAL_SCALE,
  CLOUD_FRACTAL_STRENGTH,
  CLOUD_LIGHT_REACH,
  CLOUD_MIN_SUN_Z,
  CLOUD_MIN_TRANSMITTANCE,
  CLOUD_MULTI_SCATTER,
  CLOUD_OCTAVES,
  CLOUD_PHASE,
  CLOUD_POWDER_METRES,
  CLOUD_POWDER_STRENGTH,
} from '../volumetricClouds';
import { PER_FRAME_GLSL } from '../gpu/uniforms';
import { AERIAL_GLSL } from './aerial';
import { OUTPUT_ENCODING_GLSL } from './outputEncoding';

const f = (x: number): string => {
  const s = String(x);
  return s.includes('.') || s.includes('e') ? s : `${s}.0`;
};

/** One oversized triangle covering the viewport (no vertex buffer). */
export const CLOUD_VERTEX = `
precision highp float;

void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}
`;

/** The frame-geometry inputs both passes share (depth copy, inverse matrix). */
const CLOUD_SCENE_GLSL = `
// A copy of the frame's depth (DEPTH_COMPONENT24), full resolution.
uniform highp sampler2D uCloudDepth;
// The frame's inverse view-projection (the uploaded, cropped/tiled matrix).
uniform mat4 uCloudInvViewProj;
// The frame viewport (x, y, w, h) that matrix maps NDC onto.
uniform vec4 uCloudViewport;
// (target width, height, scale = pixels per cloud texel, unused).
uniform ivec4 uCloudTarget;

const float CLOUD_FAR = 1.0e7;

vec2 cloudNdc(ivec2 pixel) {
  return ((vec2(pixel) + 0.5) - uCloudViewport.xy) / uCloudViewport.zw * 2.0 - 1.0;
}

vec3 cloudUnproject(vec2 ndc, float depth) {
  vec4 w = uCloudInvViewProj * vec4(ndc, depth * 2.0 - 1.0, 1.0);
  return w.xyz / w.w;
}

// Distance from the camera to the scene at a full-resolution pixel
// (CLOUD_FAR where nothing was drawn: the sky).
float cloudSceneDistance(ivec2 pixel) {
  pixel = clamp(pixel, ivec2(0), uCloudTarget.xy - 1);
  float depth = texelFetch(uCloudDepth, pixel, 0).r;
  if (depth >= 1.0) return CLOUD_FAR;
  return min(distance(cloudUnproject(cloudNdc(pixel), depth), uCameraPos.xyz), CLOUD_FAR);
}

// The cloud texel's full-resolution representative pixel (block centre).
ivec2 cloudRepresentative(ivec2 texel) {
  int s = uCloudTarget.z;
  return min(texel * s + s / 2, uCloudTarget.xy - 1);
}
`;

/** The density model (`volumetricClouds.ts` cloudDensity and friends). */
export const CLOUD_DENSITY_GLSL = `
// 256² coverage bytes (the cloud table's alpha per pattern cell), R8.
uniform highp sampler2D uCloudCoverage;
// The 64³ Perlin–Worley volume, RGBA8, LINEAR + REPEAT.
uniform highp sampler3D uCloudNoise;
// (slab base, slab top, sigma 1/m, 1 / noise metres).
uniform vec4 uCloudSlab;
// (fade start, fade end, pattern cell metres x, y).
uniform vec4 uCloudFade;

const float CLOUD_DETAIL_SCALE = ${f(CLOUD_DETAIL_SCALE)};
const float CLOUD_DETAIL_EROSION = ${f(CLOUD_DETAIL_EROSION)};
const float CLOUD_FRACTAL_SCALE = ${f(CLOUD_FRACTAL_SCALE)};
const float CLOUD_FRACTAL_FINE = ${f(CLOUD_FRACTAL_FINE)};
const float CLOUD_FRACTAL_STRENGTH = ${f(CLOUD_FRACTAL_STRENGTH)};
const float CLOUD_FRACTAL_MIDPOINT = ${f(CLOUD_FRACTAL_MIDPOINT)};
// Fractal detail amount, 0..1.
uniform float uCloudFractal;

int cloudMirror(float cell) {
  float r = mod(cell, 510.0);
  return int(r < 256.0 ? r : 510.0 - r);
}

float cloudCoverageTexel(float i, float j) {
  return texelFetch(uCloudCoverage, ivec2(cloudMirror(i), cloudMirror(j)), 0).r;
}

float cloudCoverage(vec2 xy) {
  vec2 u = xy / uCloudFade.zw + 120.0;
  vec2 i = floor(u);
  vec2 t = u - i;
  float a = mix(cloudCoverageTexel(i.x, i.y), cloudCoverageTexel(i.x + 1.0, i.y), t.x);
  float b = mix(cloudCoverageTexel(i.x, i.y + 1.0), cloudCoverageTexel(i.x + 1.0, i.y + 1.0), t.x);
  return mix(a, b, t.y);
}

float cloudFade(vec2 xy) {
  return 1.0 - smoothstep(uCloudFade.x, uCloudFade.y, distance(xy, uCameraPos.xy));
}

float cloudHeightShape(float h, float alpha) {
  if (h <= 0.0 || h >= 1.0) return 0.0;
  float top = 0.4 + 0.6 * clamp(alpha, 0.0, 1.0);
  return smoothstep(0.0, 0.08, h) * (1.0 - smoothstep(top * 0.55, top, h));
}

float cloudDensity(vec3 p) {
  float h = (p.z - uCloudSlab.x) / (uCloudSlab.y - uCloudSlab.x);
  if (!(h > 0.0 && h < 1.0)) return 0.0;
  float alpha = cloudCoverage(p.xy) * cloudFade(p.xy);
  if (alpha <= 0.0) return 0.0;
  float shape = cloudHeightShape(h, alpha);
  if (shape <= 0.0) return 0.0;
  vec3 q = p * uCloudSlab.w;
  float base = textureLod(uCloudNoise, q, 0.0).r;
  float strength = uCloudFractal * CLOUD_FRACTAL_STRENGTH;
  if ((base + strength * (1.0 - CLOUD_FRACTAL_MIDPOINT)) * shape <= 1.0 - alpha) return 0.0;
  if (strength > 0.0) {
    float coarse = textureLod(uCloudNoise, q * CLOUD_FRACTAL_SCALE, 0.0).g;
    float fine = textureLod(uCloudNoise, q * CLOUD_DETAIL_SCALE, 0.0).b;
    base += strength * (mix(coarse, fine, CLOUD_FRACTAL_FINE) - CLOUD_FRACTAL_MIDPOINT);
    if (base * shape <= 1.0 - alpha) return 0.0;
  }
  float d = clamp((base * shape - (1.0 - alpha)) / max(alpha, 1e-3), 0.0, 1.0);
  float detail = textureLod(uCloudNoise, q * CLOUD_DETAIL_SCALE, 0.0).g;
  float erode = CLOUD_DETAIL_EROSION * detail * (1.0 - d);
  return clamp((d - erode) / (1.0 - erode), 0.0, 1.0) * uCloudSlab.z;
}
`;

const cone = CLOUD_CONE.map(([a, b]) => `vec2(${f(a)}, ${f(b)})`).join(',\n  ');

/** The lighting (`cloudPhase`, `cloudSunScatter`, `cloudLightDepth`). */
const CLOUD_LIGHT_GLSL = `
const float CLOUD_PI = 3.14159265358979;
const float CLOUD_LIGHT_REACH = ${f(CLOUD_LIGHT_REACH)};
const float CLOUD_CONE_SPREAD = ${f(CLOUD_CONE_SPREAD)};
const vec2 CLOUD_CONE[${CLOUD_CONE.length}] = vec2[](
  ${cone}
);

float cloudHG(float c, float g) {
  float g2 = g * g;
  return (1.0 - g2) / (4.0 * CLOUD_PI * pow(max(1.0 + g2 - 2.0 * g * c, 1e-6), 1.5));
}

float cloudPhase(float c, float scale) {
  return ${f(CLOUD_PHASE[2])} * cloudHG(c, ${f(CLOUD_PHASE[0])} * scale)
       + ${f(1 - CLOUD_PHASE[2])} * cloudHG(c, ${f(CLOUD_PHASE[1])} * scale);
}

float cloudPowder(float sigma) {
  float powder = 1.0 - exp(-2.0 * max(sigma, 0.0) * ${f(CLOUD_POWDER_METRES)});
  return 1.0 - ${f(CLOUD_POWDER_STRENGTH)} * (1.0 - powder);
}

// The multiple-scattering octaves: weight a^k, depth b^k, anisotropy c^k.
float cloudSunScatter(float tau, float c, float sigma) {
  tau = max(tau, 0.0);
  float sum = 0.0;
  float a = 1.0;
  float b = 1.0;
  float g = 1.0;
  for (int k = 0; k < ${CLOUD_OCTAVES}; k++) {
    sum += a * 4.0 * CLOUD_PI * cloudPhase(c, g) * exp(-tau * b);
    a *= ${f(CLOUD_MULTI_SCATTER[0])};
    b *= ${f(CLOUD_MULTI_SCATTER[1])};
    g *= ${f(CLOUD_MULTI_SCATTER[2])};
  }
  return sum * cloudPowder(sigma);
}

float cloudLightDepth(vec3 p, vec3 sun, vec3 t1, vec3 t2, int samples) {
  float reach = min(CLOUD_LIGHT_REACH, uCloudSlab.y - uCloudSlab.x);
  float step = reach / float(samples);
  float tau = 0.0;
  for (int k = 0; k < ${CLOUD_CONE.length}; k++) {
    if (k >= samples) break;
    float s = (float(k) + 0.5) * step;
    vec2 c = CLOUD_CONE[k] * (s * CLOUD_CONE_SPREAD);
    tau += cloudDensity(p + sun * s + t1 * c.x + t2 * c.y) * step;
  }
  return tau;
}
`;

/**
 * The march: one cloud-buffer texel (or, at scale 1, one frame pixel).
 * Output: premultiplied linear radiance (rgb), view transmittance (a).
 */
export const CLOUD_MARCH_FRAGMENT = `
precision highp float;
precision highp int;
precision highp sampler2D;
precision highp sampler3D;

${PER_FRAME_GLSL}
${OUTPUT_ENCODING_GLSL}
${AERIAL_GLSL}
${CLOUD_SCENE_GLSL}
${CLOUD_DENSITY_GLSL}
${CLOUD_LIGHT_GLSL}

// (steps, light samples, jitter on, unused).
uniform ivec4 uCloudPlan;
// The cloud colour slot, linear albedo (rgb).
uniform vec3 uCloudAlbedo;

layout(location = 0) out vec4 fragColor;

// Interleaved gradient noise: a deterministic per-pixel jitter of the steps.
float cloudJitter(vec2 pixel) {
  return fract(52.9829189 * fract(dot(pixel, vec2(0.06711056, 0.00583715))));
}

void main() {
  ivec2 texel = ivec2(gl_FragCoord.xy);
  ivec2 pixel = cloudRepresentative(texel);
  float sceneT = cloudSceneDistance(pixel);
  vec3 eye = uCameraPos.xyz;
  vec3 dir = normalize(cloudUnproject(cloudNdc(pixel), 1.0) - eye);
  // The march ends at the scene, the slab and the radial fade's end.
  float horizontal = length(dir.xy);
  float maxT = min(sceneT, horizontal > 1e-4 ? uCloudFade.y / horizontal : CLOUD_FAR);
  float t0 = 0.0;
  float t1 = 0.0;
  if (abs(dir.z) < 1e-6) {
    if (eye.z > uCloudSlab.x && eye.z < uCloudSlab.y) t1 = maxT;
  } else {
    float a = (uCloudSlab.x - eye.z) / dir.z;
    float b = (uCloudSlab.y - eye.z) / dir.z;
    t0 = max(min(a, b), 0.0);
    t1 = min(max(a, b), maxT);
  }
  if (t1 <= t0) {
    fragColor = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }

  vec3 sun = normalize(uSunDir.xyz);
  vec3 helper = abs(sun.z) < 0.9 ? vec3(0.0, 0.0, 1.0) : vec3(1.0, 0.0, 0.0);
  vec3 t1v = normalize(cross(sun, helper));
  vec3 t2v = cross(sun, t1v);
  int steps = max(uCloudPlan.x, 1);
  float dt = (t1 - t0) / float(steps);
  float jitter = uCloudPlan.z != 0 ? cloudJitter(vec2(pixel)) : 0.5;
  float cosTheta = dot(dir, sun);
  float transmittance = 1.0;
  float sunEnergy = 0.0;
  float ambientEnergy = 0.0;
  float weightedDepth = 0.0;
  for (int i = 0; i < 256; i++) {
    if (i >= steps) break;
    float t = t0 + (float(i) + jitter) * dt;
    vec3 p = eye + dir * t;
    float sigma = cloudDensity(p);
    if (sigma <= 0.0) continue;
    float h = (p.z - uCloudSlab.x) / (uCloudSlab.y - uCloudSlab.x);
    float tau = cloudLightDepth(p, sun, t1v, t2v, uCloudPlan.y);
    float stepT = exp(-sigma * dt);
    float weight = transmittance * (1.0 - stepT);
    sunEnergy += weight * cloudSunScatter(tau, cosTheta, sigma);
    ambientEnergy += weight * (${f(CLOUD_AMBIENT[0])} + ${f(CLOUD_AMBIENT[1])} * h);
    weightedDepth += weight * t;
    transmittance *= stepT;
    if (transmittance < ${f(CLOUD_MIN_TRANSMITTANCE)}) break;
  }
  float opacity = 1.0 - transmittance;
  if (opacity <= 0.0) {
    fragColor = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }
  // The terrain's light model on the 0..255 scale: albedo × (sun + ambient)
  // coefficients / 256, unpremultiplied for the aerial perspective, which
  // treats the cloud as sitting at its mean scattering depth.
  vec3 albedo = uCloudAlbedo * 255.0;
  vec3 lit = albedo * (uLight.rgb * sunEnergy + uAmbient.rgb * ambientEnergy) / (256.0 * opacity);
  vec3 at = eye + dir * (weightedDepth / opacity);
#if AERIAL_PERSPECTIVE
  lit = aerialPerspective(lit, at, uHazeColour.rgb);
#else
  float density = uAmbient.w;
  if (density != 0.0) {
    vec3 delta = eye - at;
    float d2 = dot(delta, delta);
    float altitude = clamp((eye.z + at.z) * 0.5 - uHazeColour.w, 0.0, 1000.0);
    float hz = ((1000.0 - altitude) / 1250.0 + 0.2) * d2 * 10.0 / (abs(eye.z - at.z) + 2500.0);
    float w = density * min(hz, 1e7) / 131072.0;
    lit = (lit * 256.0 + uHazeColour.rgb * w) / (w + 256.0);
  }
#endif
  lit = lit * uLight.w / 128.0;
#if HDR_PIPELINE
  vec3 radiance = hdrRadiance(lit / 255.0);
#else
  vec3 radiance = clamp(lit / 255.0, 0.0, 1.0);
#endif
  fragColor = vec4(radiance * opacity, transmittance);
}
`;

/** The depth-aware 4-tap upsample of a reduced cloud buffer onto the frame. */
export const CLOUD_COMPOSITE_FRAGMENT = `
precision highp float;
precision highp int;
precision highp sampler2D;

${PER_FRAME_GLSL}
${CLOUD_SCENE_GLSL}

// The reduced cloud buffer (premultiplied radiance, transmittance).
uniform sampler2D uCloudBuffer;

layout(location = 0) out vec4 fragColor;

void main() {
  ivec2 pixel = ivec2(gl_FragCoord.xy);
  if (pixel.x >= uCloudTarget.x || pixel.y >= uCloudTarget.y) discard;
  ivec2 size = textureSize(uCloudBuffer, 0);
  float here = cloudSceneDistance(pixel);
  vec2 c = (vec2(pixel) + 0.5) / float(uCloudTarget.z) - 0.5;
  vec2 base = floor(c);
  vec2 t = c - base;
  vec4 sum = vec4(0.0);
  float total = 0.0;
  for (int k = 0; k < 4; k++) {
    ivec2 o = ivec2(k & 1, k >> 1);
    ivec2 texel = clamp(ivec2(base) + o, ivec2(0), size - 1);
    float bilinear = (o.x == 1 ? t.x : 1.0 - t.x) * (o.y == 1 ? t.y : 1.0 - t.y);
    float there = cloudSceneDistance(cloudRepresentative(texel));
    float relative = abs(here - there) / max(min(here, there), 1.0);
    float w = (bilinear + 1e-3) / (1e-2 + relative);
    sum += texelFetch(uCloudBuffer, texel, 0) * w;
    total += w;
  }
  fragColor = sum / total;
}
`;

/**
 * The terrain's cloud-shadow lookup (`cloudShadowAt` in volumetricClouds.ts).
 * Needs `uWave` (the water surface texture) and the per-frame block.
 */
export const CLOUD_SHADOW_GLSL = `#if VOLUMETRIC_CLOUDS
// The cloud-shadow map's base-plane rectangle (origin x, y, 1/span x, y).
uniform vec4 uCloudShadow;
// Its texel region in the water surface texture (x, y, size; size 0 = no
// shadows) and the slab (base) — the top is in uCloudShadowTop.
uniform vec4 uCloudShadowMap;
uniform float uCloudShadowTop;

float cloudShadow(vec3 p) {
  float size = uCloudShadowMap.z;
  if (size <= 0.0) return 1.0;
  float base = uCloudShadowMap.w;
  vec3 sun = normalize(uSunDir.xyz);
  vec2 slope = sun.xy / max(sun.z, ${f(CLOUD_MIN_SUN_Z)});
  vec2 q = p.xy + slope * (base - p.z);
  vec2 uv = (q - uCloudShadow.xy) * uCloudShadow.zw;
  vec2 texel = uCloudShadowMap.xy + clamp(uv * size, vec2(0.5), vec2(size - 0.5));
  float t = textureLod(uWave, texel / vec2(textureSize(uWave, 0)), 0.0).r;
  float inside = clamp((p.z - base) / max(uCloudShadowTop - base, 1.0), 0.0, 1.0);
  return mix(clamp(t, 0.0, 1.0), 1.0, inside);
}
#endif
`;
