/**
 * The HDR resolve (`HDR_PIPELINE`): one full-screen pass from the frame's
 * `RGBA16F` radiance to the display.
 *
 * Order, per pixel:
 *
 * 1. **exposure**: radiance × 2^EV (`exposure_ev`, on top of the scene's
 *    Classic gain, which the lit passes already applied);
 * 2. **bloom** (`#if BLOOM`): the upsampled pyramid's top level (`uBloom`,
 *    already exposed) is mixed in, `mix(radiance, bloom, intensity)`, still in
 *    linear light, so it goes through the same curve as the frame;
 * 3. **tone curve** (`tone_curve`: knee, AgX, ACES; `TONE_CURVES_GLSL`);
 * 4. **sRGB OETF**;
 * 5. **dither**: a triangular ±1 LSB noise before the 8-bit store, so smooth
 *    gradients from the float target do not band.
 *
 * The alpha channel passes through untouched: a final render keeps its
 * "background only" mask (alpha 0) for the pixel dither and the reduce.
 */
import {
  BLOOM_KNEE,
  BLOOM_MAX_GPU_FACTOR,
  FLARE_EMISSIVE_GAIN,
  FLARE_EMISSIVE_MAX,
} from '../bloom';
import { SRGB_GLSL } from './outputEncoding';
import { TONE_CURVES_GLSL } from './toneMap';

/** Radiance made safe for the float passes: NaN and negatives → 0, top clamped. */
const SAFE_RADIANCE_GLSL = `
vec3 safeRadiance(vec3 c) {
  c = vec3(isnan(c.r) ? 0.0 : c.r, isnan(c.g) ? 0.0 : c.g, isnan(c.b) ? 0.0 : c.b);
  return clamp(c, 0.0, 65504.0);
}
`;

/** One oversized triangle that covers the viewport (no vertex buffer). */
export const RESOLVE_VERTEX = `
precision highp float;

void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}
`;

export const RESOLVE_FRAGMENT = `
precision highp float;
precision highp int;
precision highp sampler2D;

// The frame's linear radiance (RGBA16F), read texel for texel.
uniform sampler2D uHdr;
// (exposure scale 2^EV, tone curve id, dither amplitude in 8-bit levels, unused).
uniform vec4 uResolve;
// Added to gl_FragCoord for the dither and the bloom lookup: a tile's offset
// in the whole frame, so the noise and the halo are the same whether a frame
// is drawn in one pass or in tiles.
uniform vec2 uDitherOrigin;
#if BLOOM
// The bloom pyramid's top level (exposed linear light), on texture unit 1.
uniform sampler2D uBloom;
// (mix fraction, unused, base position scale x, y): a frame pixel p samples
// the bloom at p · zw (bloomSampleScale).
uniform vec4 uBloomParams;
#endif

layout(location = 0) out vec4 fragColor;
// A final render's display target keeps the frame targets' two draw buffers;
// WebGL refuses a draw with an enabled buffer the shader does not write. The
// slot attachment is never read back from it (flare reads the HDR target's).
layout(location = 1) out vec4 fragSlot;

${TONE_CURVES_GLSL}
${SRGB_GLSL}
${SAFE_RADIANCE_GLSL}

// A 32-bit integer hash of the pixel (deterministic on every GPU), as 0..1.
float ditherHash(uvec2 p, uint salt) {
  uint h = p.x * 0x8da6b343u ^ p.y * 0xd8163841u ^ salt * 0xcb1ab31fu;
  h ^= h >> 16;
  h *= 0x7feb352du;
  h ^= h >> 15;
  h *= 0x846ca68bu;
  h ^= h >> 16;
  return float(h >> 8) / 16777216.0;
}

void main() {
  vec4 hdr = texelFetch(uHdr, ivec2(gl_FragCoord.xy), 0);
  // 1. Exposure.
  vec3 radiance = safeRadiance(hdr.rgb) * uResolve.x;
  // 2. Bloom, before the curve.
#if BLOOM
  vec3 bloom = texture(uBloom, (gl_FragCoord.xy + uDitherOrigin) * uBloomParams.zw).rgb;
  radiance = mix(radiance, safeRadiance(bloom), uBloomParams.x);
#endif
  // 3. Tone curve, 4. the display encoding.
  vec3 display = linearToSrgb(toneCurve(radiance, int(uResolve.y + 0.5)));
  // 5. Triangular dither (two uniform hashes summed), ±uResolve.z levels.
  uvec2 pixel = uvec2(max(gl_FragCoord.xy + uDitherOrigin, vec2(0.0)));
  float noise = ditherHash(pixel, 1u) + ditherHash(pixel, 2u) - 1.0;
  display += noise * uResolve.z / 255.0;
  fragColor = vec4(clamp(display, 0.0, 1.0), hdr.a);
  fragSlot = vec4(0.0);
}
`;

/**
 * The bloom base (`D_0`) from the frame: a box average over `factor²`
 * frame pixels (blocks from the bottom-left corner, partial at the top and
 * right), exposed, soft-thresholded, plus the emissive flare of every pixel
 * whose colour slot has a flare intensity (`bloom.ts` mirrors it:
 * `BloomBaseBuilder`, `prefilterColour`, `flareEmissiveGain`).
 */
export const BLOOM_PREFILTER_FRAGMENT = `
precision highp float;
precision highp int;
precision highp sampler2D;

// The frame's linear radiance (RGBA16F), its slot attachment and the slot
// attribute table (flare intensity in B, radius in A, raw bytes).
uniform sampler2D uHdr;
uniform sampler2D uSlots;
uniform sampler2D uAttributes;
// (box factor, frame width, frame height, emissive flare on).
uniform ivec4 uBox;
// (exposure scale, threshold, unused, unused).
uniform vec4 uPrefilter;

layout(location = 0) out vec4 fragColor;

${SAFE_RADIANCE_GLSL}

float flareGain(vec4 attributes) {
  if (attributes.z < 0.5) return 0.0;
  float intensity = min(attributes.z, 100.0);
  float radius = clamp(attributes.w, 1.0, 100.0);
  return min(${FLARE_EMISSIVE_MAX.toFixed(1)}, ${FLARE_EMISSIVE_GAIN.toFixed(1)} * (intensity / 100.0) * radius / 10.0);
}

vec3 softThreshold(vec3 c, float threshold) {
  float peak = max(c.r, max(c.g, c.b));
  if (peak <= 0.0) return vec3(0.0);
  if (threshold <= 0.0) return c;
  float knee = threshold * ${BLOOM_KNEE.toFixed(3)};
  float soft = clamp(peak - threshold + knee, 0.0, 2.0 * knee);
  soft = soft * soft / (4.0 * knee + 1e-5);
  return c * (max(soft, peak - threshold) / max(peak, 1e-5));
}

void main() {
  ivec2 origin = ivec2(gl_FragCoord.xy) * uBox.x;
  vec3 sum = vec3(0.0);
  vec3 emissive = vec3(0.0);
  float count = 0.0;
  for (int dy = 0; dy < ${BLOOM_MAX_GPU_FACTOR}; dy += 1) {
    if (dy >= uBox.x) break;
    for (int dx = 0; dx < ${BLOOM_MAX_GPU_FACTOR}; dx += 1) {
      if (dx >= uBox.x) break;
      ivec2 p = origin + ivec2(dx, dy);
      if (p.x >= uBox.y || p.y >= uBox.z) continue;
      vec3 c = safeRadiance(texelFetch(uHdr, p, 0).rgb);
      sum += c;
      count += 1.0;
      if (uBox.w != 0) {
        int slot = int(texelFetch(uSlots, p, 0).r * 255.0 + 0.5);
        vec4 attributes = floor(texelFetch(uAttributes, ivec2(slot, 0), 0) * 255.0 + 0.5);
        emissive += c * flareGain(attributes);
      }
    }
  }
  float scale = uPrefilter.x / max(count, 1.0);
  vec3 colour = safeRadiance(sum * scale);
  fragColor = vec4(safeRadiance(softThreshold(colour, uPrefilter.y) + safeRadiance(emissive * scale)), 1.0);
}
`;

/** One pyramid step down: the 13-tap filter (Jimenez 2014), `bloomDownsample`. */
export const BLOOM_DOWNSAMPLE_FRAGMENT = `
precision highp float;
precision highp sampler2D;

// The finer level (linear filtering, clamp to edge).
uniform sampler2D uSource;
// (1 / source width, 1 / source height, 1 / target width, 1 / target height).
uniform vec4 uTexel;

layout(location = 0) out vec4 fragColor;

vec3 tap(vec2 uv, float dx, float dy) {
  return texture(uSource, uv + vec2(dx, dy) * uTexel.xy).rgb;
}

void main() {
  vec2 uv = gl_FragCoord.xy * uTexel.zw;
  vec3 c = tap(uv, 0.0, 0.0) * 0.125;
  c += (tap(uv, -1.0, -1.0) + tap(uv, 1.0, -1.0) + tap(uv, -1.0, 1.0) + tap(uv, 1.0, 1.0)) * 0.125;
  c += (tap(uv, -2.0, -2.0) + tap(uv, 2.0, -2.0) + tap(uv, -2.0, 2.0) + tap(uv, 2.0, 2.0)) * 0.03125;
  c += (tap(uv, 0.0, -2.0) + tap(uv, -2.0, 0.0) + tap(uv, 2.0, 0.0) + tap(uv, 0.0, 2.0)) * 0.0625;
  fragColor = vec4(c, 1.0);
}
`;

/** One pyramid step up: `mix(D_k, tent(U_{k+1}), a)`, `bloomUpsample`. */
export const BLOOM_UPSAMPLE_FRAGMENT = `
precision highp float;
precision highp sampler2D;

// The coarser upsampled level (linear filtering) and this level's downsample.
uniform sampler2D uCoarse;
uniform sampler2D uFine;
// (1 / coarse width, 1 / coarse height, 1 / target width, 1 / target height).
uniform vec4 uTexel;
// The coarse level's weight a = radius / (1 + radius).
uniform float uMix;

layout(location = 0) out vec4 fragColor;

vec3 tap(vec2 uv, float dx, float dy) {
  return texture(uCoarse, uv + vec2(dx, dy) * uTexel.xy).rgb;
}

void main() {
  vec2 uv = gl_FragCoord.xy * uTexel.zw;
  vec3 tent = tap(uv, 0.0, 0.0) * 4.0;
  tent += (tap(uv, 0.0, -1.0) + tap(uv, -1.0, 0.0) + tap(uv, 1.0, 0.0) + tap(uv, 0.0, 1.0)) * 2.0;
  tent += tap(uv, -1.0, -1.0) + tap(uv, 1.0, -1.0) + tap(uv, -1.0, 1.0) + tap(uv, 1.0, 1.0);
  vec3 fine = texelFetch(uFine, ivec2(gl_FragCoord.xy), 0).rgb;
  fragColor = vec4(mix(fine, tent / 16.0, uMix), 1.0);
}
`;
