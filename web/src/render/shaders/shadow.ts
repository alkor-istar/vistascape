/**
 * Shadow-map shaders (`SHADOW_MAPS`).
 *
 * `SHADOW_SAMPLE_GLSL` is the sampling half every lit fragment shader embeds:
 * it projects the fragment into the light camera, rejects the light frustum's
 * outside, and averages nine hardware depth comparisons (a 3×3 PCF of LINEAR-filtered
 * taps). Acne is cleared by a normal offset (~1.25 texels × (1 − N·L)), a
 * receiver-plane depth slope per tap and a small constant, never a
 * metres-scale bias. The `#else` branch
 * defines the same function as 1.0 and never declares a shadow sampler, so a
 * Classic program (or an Enhanced frame whose pass was skipped) has no shadow
 * state at all.
 *
 * The depth pass itself uses three minimal vertex shaders — terrain, trees and
 * houses — that write `uLightViewProj * world` and an empty fragment stage.
 * They read the *same* geometry the lit passes do (the chunk mesh's `aGrid`
 * heights, the tree instances' positions/yaw/billboard plane and the house
 * instances' base/scale/rotation), so the shadows are cast by the surfaces the
 * frame draws rather than by a separate proxy.
 */
import { PER_FRAME_GLSL } from '../gpu/uniforms';
import { BILLBOARD_MIP_GLSL, TEXTURE_CLASS_SAMPLE_GLSL } from './billboard';
import { TREE_WIND_GLSL } from '../treeWind';
import { SURFACE_GLSL } from './surface';

/**
 * Enhanced `cascadedShadows` (plan section 5c): the lookup over 2–4 cascades
 * stored as layers of ONE depth array on the single map's unit (`uShadowMap`
 * is a `sampler2DArray` here, read raw: no comparison mode, so the PCSS
 * blocker search sees depths). `render/shadow.ts` fits the cascades.
 *
 * - Selection: the first cascade whose light square holds the point; inside
 *   the last `uCascadeParams.w` of its uv edge it blends into the next one,
 *   or (no next cascade) fades out — `shadowCoverage` reports that fade, so
 *   the terrain hands over to its far-field (horizon-map) shadow there.
 * - PCSS: 8 blocker-search taps, then `uCascadeParams.z` filter taps (16 in
 *   the preview, 32 in a final render) on a Vogel disc whose radius is the
 *   penumbra `gap · tan(sun radius · softness)` in texels (≥ 1, ≤ 16). The
 *   disc turns per world position (stable across tiles and frames).
 * - Acne: the single map's normal offset and receiver-plane slope, per cascade.
 */
const CASCADE_SAMPLE_GLSL = `
precision highp sampler2DArray;

uniform sampler2DArray uShadowMap;
// World → light clip, per cascade.
uniform mat4 uCascadeViewProj[4];
// x: half the square's side (m), y: half the depth range (m), z: one texel
// (m), w: the constant depth bias (normalised).
uniform vec4 uCascadeFit[4];
// x: cascade count, y: tan(sun radius × softness), z: filter taps,
// w: the blend band (uv).
uniform vec4 uCascadeParams;
// One shadow texel in uv units.
uniform vec2 uShadowTexel;

const float CASCADE_MAX_PENUMBRA = 16.0;
const float SHADOW_GOLDEN_ANGLE = 2.39996323;

// The point's uv distance to cascade i's square edge (<= 0 outside).
float cascadeEdge(int i, vec3 world) {
  vec4 light = uCascadeViewProj[i] * vec4(world, 1.0);
  vec2 e = 0.5 - abs(light.xy * 0.5);
  return min(e.x, e.y);
}

// A per-position disc rotation in [0, 1) (interleaved gradient noise on a
// 25 cm lattice), so a tiled render and the next frame see the same taps.
float shadowNoise(vec3 world) {
  vec2 c = mod(floor(world.xy * 4.0), 4096.0);
  return fract(52.9829189 * fract(dot(c, vec2(0.06711056, 0.00583715))));
}

float cascadeVisibility(int i, vec3 world, vec3 n, float ndl) {
  vec4 fit = uCascadeFit[i];
  mat4 m = uCascadeViewProj[i];
  vec3 p = world + n * (1.25 * fit.z * (1.0 - ndl));
  vec4 light = m * vec4(p, 1.0);
  vec2 uv = light.xy * 0.5 + 0.5;
  float depth = light.z * 0.5 + 0.5 - fit.w;
  if (depth <= 0.0 || depth >= 1.0) return 1.0;
  vec3 ln = (m * vec4(n, 0.0)).xyz;
  float nz = ln.z * fit.y;
  if (nz > -0.15) nz = -0.15;
  vec2 slope = clamp(-ln.xy * fit.x / nz, vec2(-6.0), vec2(6.0)) * (fit.z / (2.0 * fit.y));
  float layer = float(i);
  float metres = 2.0 * fit.y;
  float tanSun = uCascadeParams.y;
  float a = 6.2831853 * shadowNoise(world);
  vec2 start = vec2(cos(a), sin(a));
  mat2 turn = mat2(cos(SHADOW_GOLDEN_ANGLE), sin(SHADOW_GOLDEN_ANGLE),
                   -sin(SHADOW_GOLDEN_ANGLE), cos(SHADOW_GOLDEN_ANGLE));
  // Blocker search over the widest penumbra a caster at the light's near
  // plane could throw here.
  float search = clamp(tanSun * depth * metres / fit.z, 1.0, CASCADE_MAX_PENUMBRA);
  float blockers = 0.0;
  float blockerDepth = 0.0;
  vec2 d = start;
  for (int k = 0; k < 8; k += 1) {
    vec2 o = d * (search * sqrt((float(k) + 0.5) / 8.0));
    float z = textureLod(uShadowMap, vec3(uv + o * uShadowTexel, layer), 0.0).r;
    if (z < depth + dot(slope, o)) {
      blockers += 1.0;
      blockerDepth += z;
    }
    d = turn * d;
  }
  if (blockers == 0.0) return 1.0;
  float gap = max(depth - blockerDepth / blockers, 0.0) * metres;
  float radius = clamp(gap * tanSun / fit.z, 1.0, CASCADE_MAX_PENUMBRA);
  int taps = int(uCascadeParams.z);
  float lit = 0.0;
  d = start;
  for (int k = 0; k < 32; k += 1) {
    if (k >= taps) break;
    vec2 o = d * (radius * sqrt((float(k) + 0.5) / float(taps)));
    float z = textureLod(uShadowMap, vec3(uv + o * uShadowTexel, layer), 0.0).r;
    lit += step(depth + dot(slope, o), z);
    d = turn * d;
  }
  return lit / float(taps);
}

// How much of the point the cascades cover: 1 inside, falling to 0 across
// the blend band at the outermost edge (the far field takes over there).
float shadowCoverage(vec3 world) {
  float cover = 0.0;
  int count = int(uCascadeParams.x);
  for (int i = 0; i < 4; i += 1) {
    if (i >= count) break;
    cover = max(cover, smoothstep(0.0, uCascadeParams.w, cascadeEdge(i, world)));
  }
  return cover;
}

float shadowVisibility(vec3 world, vec3 normal) {
  float n2 = dot(normal, normal);
  float s2 = dot(uSunDir.xyz, uSunDir.xyz);
  vec3 n = vec3(0.0, 0.0, 1.0);
  float ndl = 1.0;
  if (n2 > 1e-12 && s2 > 1e-12) {
    n = normal * inversesqrt(n2);
    ndl = clamp(dot(n, uSunDir.xyz * inversesqrt(s2)), 0.0, 1.0);
  }
  int count = int(uCascadeParams.x);
  float band = uCascadeParams.w;
  for (int i = 0; i < 4; i += 1) {
    if (i >= count) break;
    float e = cascadeEdge(i, world);
    if (e <= 0.0) continue;
    float v = cascadeVisibility(i, world, n, ndl);
    if (e >= band) return v;
    if (i + 1 < count && cascadeEdge(i + 1, world) > 0.0) {
      return mix(cascadeVisibility(i + 1, world, n, ndl), v, e / band);
    }
    return mix(1.0, v, smoothstep(0.0, band, e));
  }
  return 1.0;
}
`;

/**
 * The terrain's far-field sun shadow (Enhanced `cascadedShadows` with the
 * `uTerrainAux` horizon bake): past the last cascade the sun is behind
 * terrain when its elevation sine is below the baked horizon sine towards
 * its azimuth (layers 2–3, eight directions CCW from east, interpolated).
 * `uHorizonSun` = (shadow-map sun, half-width of the soft edge in sine
 * units); w = 0 while no horizon layers are bound, which leaves the result 1.
 * Embedded after the `TERRAIN_AUX` helpers (needs `auxChannel`).
 */
export const HORIZON_SHADOW_GLSL = `
#if SHADOW_MAPS && CASCADED_SHADOWS && TERRAIN_AUX
uniform vec4 uHorizonSun;
float horizonSunVisibility(vec2 g) {
  vec3 s = uHorizonSun.xyz;
  if (uHorizonSun.w <= 0.0 || dot(s.xy, s.xy) < 1e-10) return 1.0;
  float k = atan(s.y, s.x) * 1.27323954;
  if (k < 0.0) k += 8.0;
  int k0 = int(floor(k)) & 7;
  int k1 = (k0 + 1) & 7;
  float h = mix(auxChannel(g, 2 + (k0 >> 2), k0 & 3), auxChannel(g, 2 + (k1 >> 2), k1 & 3),
                fract(k));
  return smoothstep(h - uHorizonSun.w, h + uHorizonSun.w, s.z);
}
#endif
`;

/**
 * The lit shaders' shadow lookup, embedded once per fragment shader.
 *
 * GLSL ES 3.00 has no `sampler2DShadow` precision default, and the depth map
 * is a comparison sampler: `texture` returns the comparison's 0/1 result, not
 * the stored depth. `uShadowBias` is a small normalised-depth constant and
 * `uShadowFit` carries the fit's scales, both set per frame (`renderer.ts`).
 */
export const SHADOW_SAMPLE_GLSL = `
#if SHADOW_MAPS
#if CASCADED_SHADOWS
${CASCADE_SAMPLE_GLSL}
#else
precision highp sampler2DShadow;

uniform sampler2DShadow uShadowMap;
uniform mat4 uLightViewProj;
// One shadow texel in uv units: (1/size, 1/size).
uniform vec2 uShadowTexel;
// Small constant depth bias, normalised (a few tenths of a metre).
uniform float uShadowBias;
// x: half the light square's side (m), y: half the depth range (m),
// z: one shadow texel in metres, w: unused.
uniform vec4 uShadowFit;

/** Fraction of the map's region that fades back to fully lit at its edge. */
const float SHADOW_EDGE_FADE = 0.1;

/**
 * 1.0 well inside the light square, falling to 0.0 at its border, over the
 * last 10% of the region. Used to hand the shading back to the baked
 * (Classic) shadow and to fade the map out without a seam.
 */
float shadowCoverage(vec3 world) {
  vec4 light = uLightViewProj * vec4(world, 1.0);
  vec2 e = 0.5 - abs(light.xy * 0.5);
  return smoothstep(0.0, SHADOW_EDGE_FADE, min(e.x, e.y));
}

/**
 * 1.0 where the direct sun reaches the world position, 0.0 fully shadowed
 * (the average of a 3x3 hardware PCF, each tap itself a 2x2 linear compare).
 * The normal is the surface's geometric normal.
 *
 * Acne is handled three ways, none of them metres-scale: the receiver is
 * pushed along its normal by ~1.25 texels scaled by (1 - N.L); each tap's
 * reference depth follows the receiver plane (so a grazing slope's depth
 * gradient across the kernel is not mistaken for an occluder); and a small
 * constant remains. The light camera is orthographic, so the projected w is 1
 * and depth is linear in [0, 1]. Fragments outside the light frustum stay
 * lit, and the result fades to 1 over the last 10% of the region.
 */
float shadowVisibility(vec3 world, vec3 normal) {
  float n2 = dot(normal, normal);
  float s2 = dot(uSunDir.xyz, uSunDir.xyz);
  vec3 n = vec3(0.0, 0.0, 1.0);
  float ndl = 1.0;
  if (n2 > 1e-12 && s2 > 1e-12) {
    n = normal * inversesqrt(n2);
    ndl = clamp(dot(n, uSunDir.xyz * inversesqrt(s2)), 0.0, 1.0);
  }
  vec3 p = world + n * (1.25 * uShadowFit.z * (1.0 - ndl));
  vec4 light = uLightViewProj * vec4(p, 1.0);
  vec2 uv = light.xy * 0.5 + 0.5;
  vec2 edge = 0.5 - abs(light.xy * 0.5);
  float fade = smoothstep(0.0, SHADOW_EDGE_FADE, min(edge.x, edge.y));
  if (fade <= 0.0) return 1.0;
  float depth = light.z * 0.5 + 0.5 - uShadowBias;
  if (depth <= 0.0 || depth >= 1.0) return 1.0;
  // Receiver-plane depth slope, in normalised depth per shadow texel, from the
  // normal in light space (the camera is orthographic: a pure rotation plus
  // axis scales, undone with uShadowFit).
  vec3 ln = (uLightViewProj * vec4(n, 0.0)).xyz;
  float nx = ln.x * uShadowFit.x;
  float ny = ln.y * uShadowFit.x;
  float nz = ln.z * uShadowFit.y;
  if (nz > -0.15) nz = -0.15;
  vec2 slope = clamp(-vec2(nx, ny) / nz, vec2(-6.0), vec2(6.0))
             * (uShadowFit.z / (2.0 * uShadowFit.y));
  float sum = 0.0;
  for (int y = -1; y <= 1; y += 1) {
    for (int x = -1; x <= 1; x += 1) {
      vec2 o = vec2(float(x), float(y));
      sum += texture(uShadowMap, vec3(uv + o * uShadowTexel, depth + dot(slope, o)));
    }
  }
  return mix(1.0, sum * (1.0 / 9.0), fade);
}
#endif
#else
// Classic, or the flag off: the direct term is unattenuated and this variant
// has no shadow sampler.
float shadowVisibility(vec3 world, vec3 normal) {
  return 1.0;
}
float shadowCoverage(vec3 world) {
  return 0.0;
}
#endif
`;

/**
 * The depth pass's fragment stage: no outputs, no shading. It exists because a
 * program needs both stages even when only the depth buffer is written.
 */
export const SHADOW_DEPTH_FRAGMENT = `
precision highp float;

void main() {}
`;

/**
 * Terrain depth: the fine 4x-per-cell chunk mesh's `aGrid` (local col/row,
 * skirt flag), bilinearly sampled from the height tiles like the lit vertex
 * shader. The adaptive detail mesh's surface-detail jitter is not reproduced,
 * but the 7.5 m fine facets track the bilinear heightfield closely enough that
 * the small bias clears the acne without erasing the real shadows. A 30 m
 * coarse caster needed a bias as large as the shadows themselves.
 */
export const TERRAIN_SHADOW_VERTEX = `
precision highp float;
precision highp int;
precision highp isampler2DArray;

in vec3 aGrid;
uniform vec2 uChunkOrigin;
uniform vec2 uGridMax;
uniform ivec2 uTiles;
uniform int uTileSize;
uniform isampler2DArray uHeights;
// The non-destructive vertical scale (uTerrainLines.w in the lit pass).
uniform float uHeightScale;
uniform mat4 uLightViewProj;

${PER_FRAME_GLSL}

int heightAt(ivec2 c) {
  c = clamp(c, ivec2(0), ivec2(uGridMax));
  ivec2 tile = c / uTileSize;
  ivec2 local = c - tile * uTileSize;
  int layer = tile.y * uTiles.x + tile.x;
  return texelFetch(uHeights, ivec3(local, layer), 0).r;
}

// The height at a fractional grid point, bilinearly interpolated, exactly as
// the lit vertex shader does. The caster is the fine (4x per cell) chunk mesh:
// a 30 m caster differs from the subdivided receiver by enough to need a bias
// as large as the shadows themselves on gentle relief.
float heightSample(vec2 g) {
  vec2 gc = clamp(g, vec2(0.0), uGridMax);
  ivec2 c0 = ivec2(floor(gc));
  ivec2 c1 = min(c0 + ivec2(1), ivec2(uGridMax));
  vec2 f = gc - vec2(c0);
  float h00 = float(heightAt(c0));
  float h10 = float(heightAt(ivec2(c1.x, c0.y)));
  float h01 = float(heightAt(ivec2(c0.x, c1.y)));
  float h11 = float(heightAt(c1));
  return mix(mix(h00, h10, f.x), mix(h01, h11, f.x), f.y);
}

#if SMOOTH_TERRAIN
// The caster is the lit pass's smooth surface (surface.ts), without the
// waves: the receiver (the terrain fragment's vShadowZ) drops them too.
float waveAt(ivec2 c) {
  return 0.0;
}
${SURFACE_GLSL}
#endif

void main() {
  vec2 g = min(aGrid.xy + uChunkOrigin, uGridMax);
#if SMOOTH_TERRAIN
  // TERRAIN_VERTEX's height: the bicubic surface, bilinear on the low tier.
  float h = uSurface.w > 0.5 ? heightSample(g) * uHeightScale : surfaceSample(g).x;
#else
  float h = heightSample(g) * uHeightScale;
#endif
  vec3 world = vec3(
    g.x * uGridParams.x,
    g.y * uGridParams.y,
    h
  );
  gl_Position = uLightViewProj * vec4(world, 1.0);
}
`;

/**
 * Tree depth: the lit tree vertex shader's placement, without the shading
 * attributes. The 2D blade plane (XZ or YZ) and the billboard's yaw are
 * recomputed from the same uniforms the lit pass sets, so a blade's shadow is
 * the blade's own silhouette.
 */
export const TREE_SHADOW_VERTEX = `
precision highp float;
precision highp int;

in vec3 aLocal;
in float aSlot;
in vec2 aUv;
in vec3 aNormal;
in float aMode;
in vec3 aPos;
in float aScale;
in vec3 aJitter;
in float aYaw;

uniform float uFlat;
uniform float uBillboard;
uniform vec2 uBillboardRight;
// The billboard's mip inputs, exactly as the lit vertex shader sets them.
uniform float uTreeSize;
uniform vec2 uTexSize;
uniform vec2 uTreeLod;
uniform mat4 uLightViewProj;

${PER_FRAME_GLSL}

out vec2 vUv;
flat out float vSlot;
flat out float vMip;

${BILLBOARD_MIP_GLSL}
#if TREE_WIND
${TREE_WIND_GLSL}
#endif

void main() {
  vec3 local = aLocal;
  vUv = aUv;
  vSlot = aSlot;
  vMip = 0.0;
  if (uBillboard > 0.5) {
    local = vec3(uBillboardRight * aLocal.x, aLocal.z);
    vMip = billboardMip(aPos, aScale * uTreeSize);
  } else if (uFlat > 0.5) {
    float c = cos(radians(aYaw));
    float s = sin(radians(aYaw));
    local = vec3(c * aLocal.x - s * aLocal.z, aLocal.y, s * aLocal.x + c * aLocal.z);
    vec2 cell = floor(aPos.xy / uGridParams.xy);
    vec2 centre = trunc(cell * uGridParams.xy + uGridParams.xy * 0.5);
    vec2 delta = abs(trunc(uCameraPos.xy - centre));
    if (!(delta.x < delta.y)) local = local.yxz;
  }
  vec3 world = aPos + local * aScale;
#if TREE_WIND
  // The lit pass's wind sway, so the shadow follows the crown.
  world += treeWindOffset(aPos, local.z * aScale, aScale * uTreeSize);
#endif
  gl_Position = uLightViewProj * vec4(world, 1.0);
}
`;

/**
 * Tree depth fragment stage. A textured billboard is a quad whose silhouette is
 * its texture's alpha, so the depth pass applies the lit pass's own alpha test
 * (same slot entry, size class, layer and mip, discard below 0.5); blades and
 * 3D crowns write depth unconditionally.
 */
export const TREE_SHADOW_FRAGMENT = `
precision highp float;
precision highp int;
precision highp sampler2DArray;
precision highp usampler2D;

in vec2 vUv;
flat in float vSlot;
flat in float vMip;

uniform float uBillboard;
uniform usampler2D uTexIndex;
uniform sampler2DArray uTex0;
uniform sampler2DArray uTex1;
uniform sampler2DArray uTex2;
uniform sampler2DArray uTex3;
uniform int uTexClassCount;

${TEXTURE_CLASS_SAMPLE_GLSL}

void main() {
  if (uBillboard > 0.5) {
    uvec4 entry = texelFetch(uTexIndex, ivec2(int(vSlot + 0.5), 0), 0);
    if (entry.a == 0u || int(entry.g) >= uTexClassCount) discard;
    vec4 texel = sampleTextureClass(int(entry.g), vec3(vUv, float(entry.r)), vMip);
    if (texel.a < 0.5) discard;
  }
}
`;

/**
 * House depth: the unit template scaled by the instance's `(a, b, h)`, placed
 * at its base and turned by the Enhanced-only rotation — the lit vertex
 * shader's world position with the shading dropped.
 */
export const HOUSE_SHADOW_VERTEX = `
precision highp float;

in vec3 aLocal;
in vec3 aNormal;
in float aFace;
in vec2 aUv;
in vec3 aBase;
in vec3 aScale;
in float aCode;
in vec3 aJitter;
in vec2 aRot;

uniform mat4 uLightViewProj;

${PER_FRAME_GLSL}

void main() {
  vec3 local = aLocal * aScale;
  vec3 world = aBase + local;
  if (aRot.x != 1.0 || aRot.y != 0.0) {
    world = aBase + vec3(
      local.x * aRot.x - local.y * aRot.y,
      local.x * aRot.y + local.y * aRot.x,
      local.z
    );
  }
  gl_Position = uLightViewProj * vec4(world, 1.0);
}
`;
