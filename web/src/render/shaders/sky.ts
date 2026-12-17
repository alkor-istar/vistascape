/**
 * The physical sky GLSL (Enhanced `PHYSICAL_SKY`, plan section 3): the LUT
 * lookups, the march, `skyRadiance()` and `aerialPhysical()`, plus the two
 * GPU table passes (sky-view, aerial-perspective volume).
 *
 * `SKY_GLSL` is included by `AERIAL_GLSL` (so every lit pass that has aerial
 * perspective gets it) and by the atmosphere fragment. Everything sits under
 * `#if PHYSICAL_SKY`, so a flag-off program contains none of it and
 * declares no extra sampler. All tables live in one RGBA16F atlas,
 * `uSkyAtlas`, on {@link SKY_ATLAS_UNIT} (the sampler budget's one sky unit).
 *
 * Each function mirrors the CPU function of the same name in
 * `render/skyModel.ts`; the constants are interpolated from there.
 *
 * Output scale (coordinating with the HDR pipeline): radiance is relative to
 * a solar irradiance of 1 and `skyToScene` multiplies it by
 * `uSkyParams.x` (`SKY_RADIANCE_SCALE`) into the renderer's pre-gain 0..255
 * domain, where the exposure gain (`uLight.w`) then applies like on every
 * lit colour. With `uSkyParams.y` = 1 (a linear HDR target with a resolve
 * pass) that is the whole transform; with 0 (the 8-bit path) a display
 * encode (`pow(x, 1/2.2)`) is applied so the sky reads correctly without a
 * resolve.
 */
import { PER_FRAME_GLSL } from '../gpu/uniforms';
import {
  AERIAL_VOLUME_STEPS,
  ATLAS_AERIAL_ORIGIN,
  ATLAS_MULTI_SCATTER_ORIGIN,
  ATLAS_SKY_VIEW_ORIGIN,
  ATLAS_TRANSMITTANCE_ORIGIN,
  MIE_ABSORPTION,
  MIE_SCALE_HEIGHT,
  MIE_SCATTERING,
  MULTI_SCATTER_SIZE,
  OZONE_ABSORPTION,
  OZONE_CENTRE,
  OZONE_HALF_WIDTH,
  RAYLEIGH_SCALE_HEIGHT,
  RAYLEIGH_SCATTERING,
  SKY_BOTTOM_RADIUS,
  SKY_DISPLAY_GAMMA,
  SKY_FALLBACK_STEPS,
  SKY_TOP_RADIUS,
  SKY_VIEW_STEPS,
  TRANSMITTANCE_HEIGHT,
  TRANSMITTANCE_WIDTH,
} from '../skyModel';

/** The texture unit the sky atlas is bound to in every pass (14: the lit passes use 0–13). */
export const SKY_ATLAS_UNIT = 14;

const f = (value: number): string => {
  const text = String(value);
  return /[.e]/.test(text) ? text : `${text}.0`;
};
const v3 = (values: readonly number[]): string => `vec3(${values.map(f).join(', ')})`;
const v2 = (values: readonly number[]): string => `vec2(${values.map(f).join(', ')})`;

export const SKY_GLSL = `#if PHYSICAL_SKY
// Enhanced physical sky (render/skyModel.ts mirrors every function here).
uniform sampler2D uSkyAtlas;

const float SKY_PI = 3.14159265358979;
const float SKY_BOTTOM = ${f(SKY_BOTTOM_RADIUS)};
const float SKY_TOP = ${f(SKY_TOP_RADIUS)};
const vec3 SKY_RAYLEIGH = ${v3(RAYLEIGH_SCATTERING)};
const float SKY_RAYLEIGH_H = ${f(RAYLEIGH_SCALE_HEIGHT)};
const float SKY_MIE = ${f(MIE_SCATTERING)};
const float SKY_MIE_ABSORPTION = ${f(MIE_ABSORPTION)};
const float SKY_MIE_H = ${f(MIE_SCALE_HEIGHT)};
const vec3 SKY_OZONE = ${v3(OZONE_ABSORPTION)};
const float SKY_OZONE_CENTRE = ${f(OZONE_CENTRE)};
const float SKY_OZONE_HALF_WIDTH = ${f(OZONE_HALF_WIDTH)};
const vec2 SKY_TRANSMITTANCE_ORIGIN = ${v2(ATLAS_TRANSMITTANCE_ORIGIN)};
const vec2 SKY_TRANSMITTANCE_SIZE = ${v2([TRANSMITTANCE_WIDTH, TRANSMITTANCE_HEIGHT])};
const vec2 SKY_MULTI_ORIGIN = ${v2(ATLAS_MULTI_SCATTER_ORIGIN)};
const vec2 SKY_MULTI_SIZE = ${v2([MULTI_SCATTER_SIZE, MULTI_SCATTER_SIZE])};
const vec2 SKY_VIEW_ORIGIN = ${v2(ATLAS_SKY_VIEW_ORIGIN)};
const vec2 SKY_AERIAL_ORIGIN = ${v2(ATLAS_AERIAL_ORIGIN)};
const int SKY_VIEW_STEPS = ${SKY_VIEW_STEPS};
const int SKY_AERIAL_STEPS = ${AERIAL_VOLUME_STEPS};
const int SKY_FALLBACK_STEPS = ${SKY_FALLBACK_STEPS};
const float SKY_DISPLAY_GAMMA = ${f(SKY_DISPLAY_GAMMA)};

// A table's unit coordinate (texel centres on i / (n - 1)) → atlas uv.
vec2 skyAtlasUv(vec2 origin, vec2 size, vec2 unit) {
  vec2 texel = origin + 0.5 + clamp(unit, 0.0, 1.0) * (size - 1.0);
  return texel / vec2(textureSize(uSkyAtlas, 0));
}

bool skyHitsGround(float r, float mu) {
  return mu < 0.0 && r * r * (mu * mu - 1.0) + SKY_BOTTOM * SKY_BOTTOM >= 0.0;
}

float skyDistanceToTop(float r, float mu) {
  float discriminant = r * r * (mu * mu - 1.0) + SKY_TOP * SKY_TOP;
  return max(0.0, -r * mu + sqrt(max(discriminant, 0.0)));
}

float skyDistanceToGround(float r, float mu) {
  float discriminant = r * r * (mu * mu - 1.0) + SKY_BOTTOM * SKY_BOTTOM;
  return max(0.0, -r * mu - sqrt(max(discriminant, 0.0)));
}

vec3 skyTransmittance(float r, float mu) {
  if (skyHitsGround(r, mu)) return vec3(0.0);
  float h = sqrt(SKY_TOP * SKY_TOP - SKY_BOTTOM * SKY_BOTTOM);
  float radius = clamp(r, SKY_BOTTOM, SKY_TOP);
  float rho = sqrt(max(radius * radius - SKY_BOTTOM * SKY_BOTTOM, 0.0));
  float d = skyDistanceToTop(radius, mu);
  float dMin = SKY_TOP - radius;
  float dMax = rho + h;
  float xMu = dMax > dMin ? (d - dMin) / (dMax - dMin) : 0.0;
  vec2 unit = vec2(xMu, rho / h);
  return texture(uSkyAtlas, skyAtlasUv(SKY_TRANSMITTANCE_ORIGIN, SKY_TRANSMITTANCE_SIZE, unit)).rgb;
}

vec3 skyMultiScatter(float r, float muSun) {
  vec2 unit = vec2(muSun * 0.5 + 0.5, (r - SKY_BOTTOM) / (SKY_TOP - SKY_BOTTOM));
  return texture(uSkyAtlas, skyAtlasUv(SKY_MULTI_ORIGIN, SKY_MULTI_SIZE, unit)).rgb;
}

// Rayleigh scattering (rgb), Mie scattering (scalar) and extinction at h km.
void skyMedium(float h, out vec3 rayleigh, out float mie, out vec3 extinction) {
  float altitude = max(h, 0.0);
  float rayleighDensity = exp(-altitude / SKY_RAYLEIGH_H) * uSkyAtmos.x;
  float mieDensity = exp(-altitude / SKY_MIE_H) * uSkyAtmos.y;
  float ozone = max(0.0, 1.0 - abs(altitude - SKY_OZONE_CENTRE) / SKY_OZONE_HALF_WIDTH) * uSkyAtmos.w;
  rayleigh = SKY_RAYLEIGH * rayleighDensity;
  mie = SKY_MIE * mieDensity;
  extinction = rayleigh + (SKY_MIE + SKY_MIE_ABSORPTION) * mieDensity + SKY_OZONE * ozone;
}

float skyRayleighPhase(float cosine) {
  return 3.0 / (16.0 * SKY_PI) * (1.0 + cosine * cosine);
}

float skyMiePhase(float cosine, float g) {
  float g2 = g * g;
  float denominator = max(1.0 + g2 - 2.0 * g * cosine, 1e-6);
  return 3.0 / (8.0 * SKY_PI) * (1.0 - g2) * (1.0 + cosine * cosine)
       / ((2.0 + g2) * denominator * sqrt(denominator));
}

// In-scattered radiance (rgb) and mean transmittance (a) along dir from the
// camera, at most maxDistance km, in quadratic segments.
vec4 skyMarch(vec3 dir, float maxDistance, int steps) {
  float r = SKY_BOTTOM + uSkySun.w;
  float mu = dir.z;
  float end = skyHitsGround(r, mu) ? skyDistanceToGround(r, mu) : skyDistanceToTop(r, mu);
  float len = min(end, maxDistance);
  vec3 sun = uSkySun.xyz;
  float cosine = dot(dir, sun);
  float phaseR = skyRayleighPhase(cosine);
  float phaseM = skyMiePhase(cosine, uSkyAtmos.z);
  vec3 radiance = vec3(0.0);
  vec3 throughput = vec3(1.0);
  float previous = 0.0;
  for (int i = 0; i < 64; i += 1) {
    if (i >= steps) break;
    float s = float(i + 1) / float(steps);
    float next = len * s * s;
    float dt = next - previous;
    float t = (previous + next) * 0.5;
    previous = next;
    vec3 p = vec3(dir.xy * t, r + dir.z * t);
    float radius = length(p);
    float muSun = dot(p, sun) / radius;
    vec3 sunT = skyTransmittance(radius, muSun);
    vec3 ms = skyMultiScatter(radius, muSun);
    vec3 rayleigh;
    float mieScalar;
    vec3 extinction;
    skyMedium(radius - SKY_BOTTOM, rayleigh, mieScalar, extinction);
    vec3 mie = mieScalar * uSkyTint.rgb;
    vec3 source = sunT * (rayleigh * phaseR + mie * phaseM) + ms * (rayleigh + mie);
    extinction = max(extinction, vec3(1e-9));
    vec3 stepT = exp(-extinction * dt);
    radiance += throughput * (source - source * stepT) / extinction;
    throughput *= stepT;
  }
  return vec4(radiance, (throughput.r + throughput.g + throughput.b) / 3.0);
}

// The sky-view parametrisation (u: azimuth from the sun, v: zenith angle with
// the horizon at 0.5).
vec2 skyViewUnit(float altitude, float viewZenithCos, float lightViewCos) {
  float r = SKY_BOTTOM + max(altitude, 0.0);
  float horizonDistance = sqrt(max(r * r - SKY_BOTTOM * SKY_BOTTOM, 0.0));
  float beta = acos(min(1.0, horizonDistance / r));
  float zenithHorizonAngle = SKY_PI - beta;
  float viewZenithAngle = acos(clamp(viewZenithCos, -1.0, 1.0));
  float v;
  if (viewZenithAngle < zenithHorizonAngle) {
    v = (1.0 - sqrt(max(1.0 - viewZenithAngle / zenithHorizonAngle, 0.0))) * 0.5;
  } else {
    v = sqrt(max((viewZenithAngle - zenithHorizonAngle) / beta, 0.0)) * 0.5 + 0.5;
  }
  float u = sqrt(clamp(-lightViewCos * 0.5 + 0.5, 0.0, 1.0));
  return vec2(u, min(v, 1.0));
}

vec2 skyViewDirection(float altitude, vec2 unit) {
  float r = SKY_BOTTOM + max(altitude, 0.0);
  float horizonDistance = sqrt(max(r * r - SKY_BOTTOM * SKY_BOTTOM, 0.0));
  float beta = acos(min(1.0, horizonDistance / r));
  float zenithHorizonAngle = SKY_PI - beta;
  float viewZenithAngle;
  if (unit.y < 0.5) {
    float coord = 1.0 - 2.0 * unit.y;
    viewZenithAngle = zenithHorizonAngle * (1.0 - coord * coord);
  } else {
    float coord = unit.y * 2.0 - 1.0;
    viewZenithAngle = zenithHorizonAngle + beta * coord * coord;
  }
  return vec2(cos(viewZenithAngle), -(unit.x * unit.x * 2.0 - 1.0));
}

// The world direction for a sky-view (cos zenith, cos azimuth-from-sun) pair.
vec3 skyWorldDirection(vec2 cosines) {
  vec2 sunH = uSkySun.xy;
  float sunLength = length(sunH);
  sunH = sunLength > 1e-6 ? sunH / sunLength : vec2(0.0, 1.0);
  vec2 side = vec2(-sunH.y, sunH.x);
  float sinAzimuth = sqrt(max(1.0 - cosines.y * cosines.y, 0.0));
  vec2 horizontal = sunH * cosines.y + side * sinAzimuth;
  float sinZenith = sqrt(max(1.0 - cosines.x * cosines.x, 0.0));
  return vec3(horizontal * sinZenith, cosines.x);
}

vec2 skyDirectionUnit(vec3 dir) {
  vec2 sunH = uSkySun.xy;
  float sunLength = length(sunH);
  sunH = sunLength > 1e-6 ? sunH / sunLength : vec2(0.0, 1.0);
  float horizontalLength = length(dir.xy);
  float lightViewCos = horizontalLength > 1e-6 ? dot(dir.xy / horizontalLength, sunH) : 1.0;
  return skyViewUnit(uSkySun.w, dir.z, lightViewCos);
}

// Sky radiance toward dir (solar irradiance 1): the sky-view table, or the
// low-tier march.
vec3 skyRadiance(vec3 dir) {
  if (uSkyParams.z > 0.5) {
    vec2 unit = skyDirectionUnit(dir);
    return texture(uSkyAtlas, skyAtlasUv(SKY_VIEW_ORIGIN, uSkyLayout.xy, unit)).rgb;
  }
  return skyMarch(dir, 1e9, SKY_FALLBACK_STEPS).rgb;
}

// Radiance → the pre-gain 0..255 domain (display-encoded on the 8-bit path).
vec3 skyToScene(vec3 radiance) {
  vec3 scene = max(radiance, 0.0) * uSkyParams.x;
  if (uSkyParams.y > 0.5) return scene;
  return 255.0 * pow(scene / 255.0, vec3(1.0 / SKY_DISPLAY_GAMMA));
}

// In-scatter (rgb) and transmittance (a) between the camera and a point
// \`distanceKm\` away along dir: the volume (two slices, lerped), or the march.
vec4 skyAerial(vec3 dir, float distanceKm) {
  if (uSkyParams.z > 0.5) {
    float slices = uSkyLayout.z;
    float sliceSize = uSkyLayout.w;
    vec2 unit = skyDirectionUnit(dir);
    float s = sqrt(clamp(distanceKm / uSkyParams.w, 0.0, 1.0)) * slices - 1.0;
    float s0 = floor(s);
    float blend = s - s0;
    vec2 local = 0.5 + unit * (sliceSize - 1.0);
    vec2 atlas = vec2(textureSize(uSkyAtlas, 0));
    vec4 a = vec4(0.0, 0.0, 0.0, 1.0);
    if (s0 >= 0.0) {
      a = texture(uSkyAtlas, (SKY_AERIAL_ORIGIN + vec2(s0 * sliceSize, 0.0) + local) / atlas);
    }
    float s1 = min(s0 + 1.0, slices - 1.0);
    vec4 b = texture(uSkyAtlas, (SKY_AERIAL_ORIGIN + vec2(s1 * sliceSize, 0.0) + local) / atlas);
    return mix(a, b, s0 + 1.0 > slices - 1.0 ? 0.0 : blend);
  }
  return skyMarch(dir, distanceKm, SKY_FALLBACK_STEPS);
}

// The physical aerial perspective: a lit colour (pre-gain 0..255) at world
// \`world\` seen from the camera. Scene metres; the camera is subtracted
// before converting to km (precision).
vec3 aerialPhysical(vec3 lit, vec3 world) {
  vec3 origin = uCameraPos.xyz;
  float pathMetres = length(world - uCameraPos.xyz);
  // The water reflection pass draws from the mirrored eye: look from the
  // real camera, over the folded path length (uReflectCamera.w is 0 otherwise).
  if (uReflectCamera.w > 0.5) origin = uReflectCamera.xyz;
  vec3 delta = world - origin;
  float len = length(delta);
  if (len <= 1e-3) return lit;
  vec4 aerial = skyAerial(delta / len, pathMetres / 1000.0);
  return lit * aerial.a + skyToScene(aerial.rgb);
}
#endif`;

/** A full-screen triangle for the table passes (drawn into an atlas region). */
export const SKY_LUT_VERTEX = `
precision highp float;
void main() {
  vec2 corner = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(corner * 2.0 - 1.0, 0.0, 1.0);
}
`;

/**
 * The sky-view table: one texel per (azimuth-from-sun, zenith) pair, the
 * full march to the top or the ground. Drawn into the atlas region at
 * `SKY_VIEW_ORIGIN`; reads the kernel tables from the source texture, which
 * the renderer binds as `uSkyAtlas` for this pass (same layout).
 */
export const SKY_VIEW_FRAGMENT = `
precision highp float;
${PER_FRAME_GLSL}
${SKY_GLSL}
layout(location = 0) out vec4 fragColor;
void main() {
  vec2 unit = (gl_FragCoord.xy - SKY_VIEW_ORIGIN - 0.5) / max(uSkyLayout.xy - 1.0, vec2(1.0));
  vec3 dir = skyWorldDirection(skyViewDirection(uSkySun.w, unit));
  fragColor = vec4(skyMarch(dir, 1e9, SKY_VIEW_STEPS).rgb, 1.0);
}
`;

/**
 * The aerial-perspective volume, flattened: slice i (distance
 * `range · ((i+1)/slices)²`) at x = i · slice size. Each texel marches from
 * the camera to its slice's distance in the sky-view parametrisation of the
 * direction, so the volume does not depend on the camera orientation, the
 * tile or the reflection pass.
 */
export const AERIAL_VOLUME_FRAGMENT = `
precision highp float;
${PER_FRAME_GLSL}
${SKY_GLSL}
layout(location = 0) out vec4 fragColor;
void main() {
  vec2 local = gl_FragCoord.xy - SKY_AERIAL_ORIGIN;
  float sliceSize = uSkyLayout.w;
  float slice = floor(local.x / sliceSize);
  vec2 unit = (local - vec2(slice * sliceSize, 0.0) - 0.5) / (sliceSize - 1.0);
  vec3 dir = skyWorldDirection(skyViewDirection(uSkySun.w, unit));
  float s = (slice + 1.0) / uSkyLayout.z;
  fragColor = skyMarch(dir, uSkyParams.w * s * s, SKY_AERIAL_STEPS);
}
`;
