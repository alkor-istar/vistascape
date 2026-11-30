/**
 * Shadow-map shaders (`SHADOW_MAPS`).
 *
 * `SHADOW_SAMPLE_GLSL` is the sampling half every lit fragment shader embeds:
 * it projects the fragment into the light camera, rejects the light frustum's
 * outside, and averages nine hardware depth comparisons (a 3×3 PCF). The depth
 * bias is *slope-scaled from the fragment's normal*: a surface seen at a
 * glancing angle by the sun changes depth much faster across one shadow texel,
 * so a fixed bias only clears flat ground under a high sun. The `#else` branch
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

/**
 * The lit shaders' shadow lookup, embedded once per fragment shader.
 *
 * GLSL ES 3.00 has no `sampler2DShadow` precision default, and the depth map
 * is a comparison sampler: `texture` returns the comparison's 0/1 result, not
 * the stored depth. `uShadowBias` is in normalised depth units and is set per
 * frame from the fit (`renderer.ts`), scaled by the map's world texel size.
 */
export const SHADOW_SAMPLE_GLSL = `
#if SHADOW_MAPS
precision highp sampler2DShadow;

uniform sampler2DShadow uShadowMap;
uniform mat4 uLightViewProj;
// One shadow texel in uv units: (1/size, 1/size).
uniform vec2 uShadowTexel;
// Normalised-depth base bias: about 1.5 shadow texels of the light's own depth
// range. The lookup scales it by the surface slope (below).
uniform float uShadowBias;

/**
 * The normal-scaled depth bias, in normalised light depth.
 *
 * One shadow texel of map space covers a slab of surface whose depth span is
 * tan(theta) texels, where theta is the angle between the surface normal and
 * the direction toward the sun: a surface the light sees edge-on sweeps through
 * depth quickly. The 3×3 PCF's corner taps sit sqrt2 texels from the centre, so
 * the flat-ground gradient is about 1.4·tan(theta) texels — a fixed 1.5-texel
 * bias is only clear while tan(theta) < ~1.06 (a sun above ~43°). At the common
 * 45° it sits within a few percent of the gradient and leaves diagonal acne
 * bands across open ground; a lower sun is much worse.
 *
 * Scaling the base by (1 + tan(theta)) gives a flat plain 2× at 45° and ~2.7×
 * at a 60° sun. A face already turned away from the light gets no direct term
 * anyway, so the slope caps at 8 instead of growing without bound at grazing.
 */
float shadowBias(vec3 normal) {
  float n2 = dot(normal, normal);
  float s2 = dot(uSunDir.xyz, uSunDir.xyz);
  if (!(n2 > 1e-12) || !(s2 > 1e-12)) return uShadowBias;
  float ndl = clamp(
    dot(normal * inversesqrt(n2), uSunDir.xyz * inversesqrt(s2)),
    0.0,
    1.0
  );
  float slope = min(sqrt(max(1.0 - ndl * ndl, 0.0)) / max(ndl, 1e-3), 8.0);
  return uShadowBias * (1.0 + slope);
}

/**
 * 1.0 where the direct sun reaches the world position, 0.0 fully shadowed
 * (the average of a 3×3 PCF). The normal argument is the surface's geometric
 * normal; it only selects the slope-scaled bias.
 *
 * The light camera is orthographic, so the projected w is 1 and the depth is
 * a linear [0, 1] value. Fragments outside the light frustum — beyond the
 * fitted square or past either depth plane — stay lit: the pass covers the
 * camera's neighbourhood, not the whole world, and an unshadowed far field is
 * less wrong than a hard edge at the map's border.
 */
float shadowVisibility(vec3 world, vec3 normal) {
  vec4 light = uLightViewProj * vec4(world, 1.0);
  vec2 uv = light.xy * 0.5 + 0.5;
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) return 1.0;
  float depth = light.z * 0.5 + 0.5 - shadowBias(normal);
  if (depth <= 0.0 || depth >= 1.0) return 1.0;
  float sum = 0.0;
  for (int y = -1; y <= 1; y += 1) {
    for (int x = -1; x <= 1; x += 1) {
      sum += texture(uShadowMap, vec3(uv + vec2(float(x), float(y)) * uShadowTexel, depth));
    }
  }
  return sum * (1.0 / 9.0);
}
#else
// Classic, or the flag off: the direct term is unattenuated and this variant
// has no shadow sampler.
float shadowVisibility(vec3 world, vec3 normal) {
  return 1.0;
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

void main() {
  vec2 g = min(aGrid.xy + uChunkOrigin, uGridMax);
  vec3 world = vec3(
    g.x * uGridParams.x,
    g.y * uGridParams.y,
    heightSample(g) * uHeightScale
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
uniform mat4 uLightViewProj;

${PER_FRAME_GLSL}

void main() {
  vec3 local = aLocal;
  if (uBillboard > 0.5) {
    local = vec3(uBillboardRight * aLocal.x, aLocal.z);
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
  gl_Position = uLightViewProj * vec4(world, 1.0);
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
