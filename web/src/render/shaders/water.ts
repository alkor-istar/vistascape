/**
 * Enhanced water GLSL (`WATER_SHADING`, `FFT_WAVES`; plan section 7).
 *
 * Water is drawn by the terrain programs, whose fragment stage is at its
 * texture-unit budget, so nothing here declares a sampler. Everything reads
 * the existing `uWave` unit: under these flags the renderer binds the water
 * surface texture (`render/waterShading.ts` `WaterSurfaceTexture`) there
 * instead of the classic `R32F` wave field — an `RG16F` texture whose grid
 * region holds the classic wave height (R) and the water depth in metres (G),
 * with the FFT ocean tile's three RG planes packed beside or below it.
 *
 * Every constant and curve has a CPU mirror in `render/waterShading.ts`
 * (`waterSchlick`, `waterTransmittance`, `refractedCosine`), pinned by
 * `tests/unit/water-shading.test.ts`.
 *
 * `WATER_UNIFORMS_GLSL` is shared by both terrain stages (a uniform must be
 * declared identically in each); it needs `uWave` and `uGridMax` declared
 * first. `WATER_FRAGMENT_GLSL` additionally uses `colourOf`, `decodeAlbedo`,
 * `skyRadiance`/`skyToScene` and the per-frame block.
 */
import {
  OCEAN_SECOND_SCALE,
  OCEAN_SECOND_WEIGHT,
  WATER_DEEP_M,
  WATER_F0,
  WATER_FOAM_ALBEDO,
  WATER_FOAM_DEPTH_M,
  WATER_IOR,
  WATER_MIN_REFRACTED_COS,
} from '../waterShading';

const f = (value: number): string => {
  const text = String(value);
  return /[.e]/.test(text) ? text : `${text}.0`;
};

/** The colour-table slots of the slot sky (horizon, zenith). */
const SLOT_HORIZON = 32;
const SLOT_SKY = 33;

export const WATER_UNIFORMS_GLSL = `#if WATER_SHADING || FFT_WAVES
// x: the water surface texture is bound on uWave (else depth reads as deep and
// there is no FFT tile); y: shoreline foam amount; zw unused.
uniform vec4 uWaterSurface;
// rgb: Beer–Lambert extinction per metre (water_clarity and the water slot).
uniform vec4 uWaterExtinction;
// The FFT tile's packed region: xy its first texel, z one plane's padded
// stride (size + 2), w 1 when a tile is uploaded.
uniform vec4 uOcean;
// x: 1 / tile metres, y: 1 to displace mesh vertices (not on the low tier),
// z: the tile's largest |height| (m), w unused.
uniform vec4 uOceanParams;

const float WATER_DEEP = ${f(WATER_DEEP_M)};
const float OCEAN_SECOND_SCALE = ${f(OCEAN_SECOND_SCALE)};
const float OCEAN_SECOND_WEIGHT = ${f(OCEAN_SECOND_WEIGHT)};

// The water depth (m) at a grid corner: the surface texture's G channel.
float waterDepthAt(ivec2 c) {
  if (uWaterSurface.x < 0.5) return WATER_DEEP;
  return texelFetch(uWave, clamp(c, ivec2(0), ivec2(uGridMax)), 0).g;
}

// One RG plane of the FFT tile at world xy (m): 0 slopes, 1 (height,
// Jacobian), 2 horizontal displacement. Each plane carries a one-texel wrap
// border, so hardware bilinear filtering tiles seamlessly.
vec2 oceanPlane(vec2 xy, float plane) {
  float n = uOcean.z - 2.0;
  vec2 t = fract(xy * uOceanParams.x) * n + 1.0;
  vec2 texel = uOcean.xy + vec2(plane * uOcean.z, 0.0) + t;
  return textureLod(uWave, texel / vec2(textureSize(uWave, 0)), 0.0).rg;
}

// The second, larger and rotated copy of the tile that breaks up the
// repetition: x' = R·x / k, with its heights scaled by k·w (same slopes · w).
vec2 oceanSecondXy(vec2 xy) {
  const float c = 0.7986355;
  const float s = 0.6018150;
  return mat2(c, s, -s, c) * xy / OCEAN_SECOND_SCALE;
}

// The ocean height (m) at world xy, both scales.
float oceanHeight(vec2 xy) {
  if (uOcean.w < 0.5) return 0.0;
  return oceanPlane(xy, 1.0).x
       + oceanPlane(oceanSecondXy(xy), 1.0).x * OCEAN_SECOND_SCALE * OCEAN_SECOND_WEIGHT;
}
#endif
`;

export const WATER_VERTEX_GLSL = `#if FFT_WAVES && MESH && CONTINUOUS_LOD
// The FFT displacement of a detail-mesh vertex: vertical only, faded to zero
// where any corner of the vertex's cell is shallower than 0.5 m (the shore
// and land have depth 0, so shared vertices never open a crack) and with
// distance, where the mesh is too coarse for the tile.
float oceanDisplacement(vec2 xy) {
  if (uOcean.w < 0.5 || uOceanParams.y < 0.5) return 0.0;
  vec2 g = clamp(xy / uGridParams.xy, vec2(0.0), uGridMax);
  ivec2 c0 = min(ivec2(floor(g)), ivec2(uGridMax) - ivec2(1));
  float d = min(min(waterDepthAt(c0), waterDepthAt(c0 + ivec2(1, 0))),
                min(waterDepthAt(c0 + ivec2(0, 1)), waterDepthAt(c0 + ivec2(1, 1))));
  float weight = smoothstep(0.5, 3.0, d)
               * (1.0 - smoothstep(400.0, 1600.0, distance(vec3(xy, 0.0), vec3(uCameraPos.xy, 0.0))));
  return weight > 0.0 ? oceanHeight(xy) * weight : 0.0;
}
#endif
`;

export const WATER_FRAGMENT_GLSL = `#if WATER_SHADING || FFT_WAVES
const float WATER_F0 = ${f(WATER_F0)};
const float WATER_IOR = ${f(WATER_IOR)};
const float WATER_MIN_REFRACTED_COS = ${f(WATER_MIN_REFRACTED_COS)};
const float WATER_FOAM_DEPTH = ${f(WATER_FOAM_DEPTH_M)};
const float WATER_FOAM_ALBEDO = ${f(WATER_FOAM_ALBEDO)};

// Schlick's Fresnel for water (IOR 1.33, F0 0.02); the twin of waterSchlick.
float waterSchlick(float cosTheta) {
  float c = 1.0 - clamp(cosTheta, 0.0, 1.0);
  float c2 = c * c;
  return WATER_F0 + (1.0 - WATER_F0) * c2 * c2 * c;
}

// The cosine of the refracted ray (Snell, air to water); refractedCosine.
float refractedCosine(float cosView) {
  float c = clamp(cosView, 0.0, 1.0);
  float sinT = sqrt(max(1.0 - c * c, 0.0)) / WATER_IOR;
  return sqrt(max(1.0 - sinT * sinT, 0.0));
}

// Beer–Lambert transmittance down to the bottom and back up to the surface
// (straight down, then along the refracted view ray); waterTransmittance.
vec3 waterTransmittance(float depth, float cosView) {
  float path = max(depth, 0.0) * (1.0 + 1.0 / max(refractedCosine(cosView), WATER_MIN_REFRACTED_COS));
  return exp(-uWaterExtinction.rgb * path);
}

// The water depth at the fragment: the four corner depths, bilinear.
float waterDepth(ivec2 cell, vec2 f) {
  return mix(mix(waterDepthAt(cell), waterDepthAt(cell + ivec2(1, 0)), f.x),
             mix(waterDepthAt(cell + ivec2(0, 1)), waterDepthAt(cell + ivec2(1, 1)), f.x), f.y);
}

float waterHash(vec2 p) {
  uvec2 q = uvec2(ivec2(floor(p)) + ivec2(32768));
  uint h = q.x * 1597334677u ^ q.y * 3812015801u;
  h = (h ^ (h >> 16)) * 2246822519u;
  return float(h >> 8) / 16777216.0;
}

float waterNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 u = fract(p);
  u = u * u * (3.0 - 2.0 * u);
  return mix(mix(waterHash(i), waterHash(i + vec2(1.0, 0.0)), u.x),
             mix(waterHash(i + vec2(0.0, 1.0)), waterHash(i + vec2(1.0, 1.0)), u.x), u.y);
}

// Shoreline foam (plan: (1 - smoothstep(depth)) x a noise threshold x the
// wave crest): the share of the fragment covered, 0..1.
float waterFoam(vec2 xy, float depth, float crest) {
  if (uWaterSurface.y <= 0.0) return 0.0;
  float shore = 1.0 - smoothstep(0.0, WATER_FOAM_DEPTH, depth);
  if (shore <= 0.0) return 0.0;
  float n = waterNoise(xy * 0.45) * 0.6 + waterNoise(xy * 1.7 + 17.0) * 0.4;
  float cover = shore * (0.45 + 0.55 * crest) * uWaterSurface.y;
  return smoothstep(1.0 - cover, 1.0 - cover + 0.18, n) * clamp(cover * 2.0, 0.0, 1.0);
}

// The FFT slopes (xy) and the crest factor (z, from the Jacobian) at world
// xy. Each scale fades out once a pixel covers several of its texels (the
// tile has no mip chain), leaving the smooth geometric surface far away.
vec3 oceanSurface(vec2 xy, float footprint) {
  if (uOcean.w < 0.5) return vec3(0.0);
  float texel = 1.0 / (uOceanParams.x * (uOcean.z - 2.0));
  float w1 = 1.0 - smoothstep(texel, 6.0 * texel, footprint);
  float w2 = 1.0 - smoothstep(texel * OCEAN_SECOND_SCALE, 6.0 * texel * OCEAN_SECOND_SCALE, footprint);
  vec2 slope = vec2(0.0);
  float crest = 0.0;
  if (w1 > 0.0) {
    slope += oceanPlane(xy, 0.0) * w1;
    crest = (1.0 - smoothstep(0.2, 1.0, oceanPlane(xy, 1.0).y)) * w1;
  }
  if (w2 > 0.0) {
    // The rotated copy's gradient rotates back: grad = R^T grad'.
    const float c = 0.7986355;
    const float s = 0.6018150;
    vec2 g = oceanPlane(oceanSecondXy(xy), 0.0);
    slope += mat2(c, -s, s, c) * g * (OCEAN_SECOND_WEIGHT * w2);
  }
  return vec3(slope, crest);
}

// Sky radiance reflected along dir, in the lit pre-gain 0..255 domain: the
// physical sky when it is on, else the slot sky's horizon-to-zenith blend
// (a display colour, so the exposure gain the lit colour gets is undone).
vec3 waterSkyReflection(vec3 dir) {
#if PHYSICAL_SKY
  return skyToScene(skyRadiance(dir));
#else
  vec3 sky = mix(colourOf(${SLOT_HORIZON}u), colourOf(${SLOT_SKY}u), sqrt(clamp(dir.z, 0.0, 1.0)));
#if HDR_PIPELINE
  sky = decodeAlbedo(sky);
#endif
  return sky * 255.0 * 128.0 / max(uLight.w, 1.0);
#endif
}
#endif
`;
