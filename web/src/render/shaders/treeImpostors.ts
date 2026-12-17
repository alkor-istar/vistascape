/**
 * The octahedral tree impostor shaders (Enhanced `treeImpostors`;
 * `render/treeImpostors.ts` documents the atlas and the blend).
 *
 * - `TREE_IMPOSTOR_BAKE_*` render one 3D template orthographically into one
 *   view of the atlas: material (slot, leaf flag, coverage) and normal + depth.
 * - `TREE_IMPOSTOR_VERTEX` places the camera-facing quad and picks the three
 *   nearest views; `TREE_IMPOSTOR_FRAGMENT` is the lit tree fragment
 *   (`treeFragmentSource`) with an `impostorResolve()` prologue that rebuilds
 *   the mesh's varyings from the atlas.
 */
import { PER_FRAME_GLSL } from '../gpu/uniforms';
import { TREE_WIND_GLSL } from '../treeWind';
import { treeFragmentSource } from './trees';

/** Hemi-octahedral encode/decode and the view basis (mirrors `render/treeImpostors.ts`). */
export const IMPOSTOR_OCT_GLSL = `
vec2 hemiOctEncode(vec3 d) {
  d.z = max(d.z, 0.0);
  float sum = abs(d.x) + abs(d.y) + d.z;
  if (sum <= 0.0) return vec2(0.0);
  vec2 p = d.xy / sum;
  return vec2(p.x + p.y, p.x - p.y);
}

vec3 hemiOctDecode(vec2 e) {
  vec2 p = vec2(e.x + e.y, e.x - e.y) * 0.5;
  float z = max(1.0 - abs(p.x) - abs(p.y), 0.0);
  return normalize(vec3(p, z));
}

void impostorBasis(vec3 d, out vec3 right, out vec3 up) {
  vec2 r = vec2(-d.y, d.x);
  float len = length(r);
  r = len < 1e-6 ? vec2(1.0, 0.0) : r / len;
  right = vec3(r, 0.0);
  up = cross(d, right);
}
`;

export const TREE_IMPOSTOR_BAKE_VERTEX = `
precision highp float;

in vec3 aLocal;
in float aSlot;
in vec2 aUv;
in vec3 aNormal;
in float aMode;

// The view: the direction toward the viewer and the image axes.
uniform vec3 uFrameDir;
uniform vec3 uFrameRight;
uniform vec3 uFrameUp;
// The template's bounding sphere (template-local metres).
uniform vec3 uCentre;
uniform float uRadius;

out vec2 vUv;
out vec3 vNormal;
flat out float vSlot;
flat out float vMode;
out float vDepth;

void main() {
  vec3 p = (aLocal - uCentre) / uRadius;
  float depth = dot(p, uFrameDir);
  vUv = aUv;
  vNormal = aNormal;
  vSlot = aSlot;
  vMode = aMode;
  vDepth = depth;
  // Orthographic: the nearest surface (largest depth) wins the depth test.
  gl_Position = vec4(dot(p, uFrameRight), dot(p, uFrameUp), -depth, 1.0);
}
`;

export const TREE_IMPOSTOR_BAKE_FRAGMENT = `
precision highp float;

in vec2 vUv;
in vec3 vNormal;
flat in float vSlot;
flat in float vMode;
in float vDepth;

uniform vec3 uFrameDir;

layout(location = 0) out vec4 outMaterial;
layout(location = 1) out vec4 outNormal;

vec3 octDecode(vec2 e) {
  vec3 v = vec3(e, 1.0 - abs(e.x) - abs(e.y));
  if (v.z < 0.0) {
    vec2 s = vec2(e.x < 0.0 ? -1.0 : 1.0, e.y < 0.0 ? -1.0 : 1.0);
    v.xy = (1.0 - abs(v.yx)) * s;
  }
  return normalize(v);
}

void main() {
  bool ribbon = vMode > 1.5;
  vec3 n;
  if (ribbon) {
    // The leaf ribbon's branch direction (the lit pass's ribbon formula).
    n = dot(vNormal, vNormal) > 1e-12 ? normalize(vNormal) : vec3(0.0, 0.0, 1.0);
  } else {
    // The branch prism's normal turned toward this view (trees.ts treeNormal).
    n = octDecode(vUv);
    if (dot(n, uFrameDir) < 0.0) n = -n;
    float s2 = min(dot(vNormal, vNormal), 1.0);
    n = normalize(vNormal + sqrt(1.0 - s2) * n);
  }
  outMaterial = vec4(vSlot / 255.0, ribbon ? 1.0 : 0.0, 0.0, 1.0);
  outNormal = vec4(n * 0.5 + 0.5, clamp(vDepth, -1.0, 1.0) * 0.5 + 0.5);
}
`;

export const TREE_IMPOSTOR_VERTEX = `
precision highp float;
precision highp int;
precision highp usampler2DArray;

// The quad corner in [-1, 1]^2.
in vec2 aCorner;
// Per-instance, as the mesh pass: position, scale, colour jitter, tilt.
in vec3 aPos;
in float aScale;
in vec3 aJitter;
in float aYaw;

// The template's bounding sphere (template-local metres) and the view grid.
uniform vec3 uImpostorCentre;
uniform float uImpostorRadius;
uniform float uImpostorGrid;
uniform float uTreeSize;

uniform ivec2 uTiles;
uniform int uTileSize;
uniform vec2 uGridMax;
uniform usampler2DArray uShadeMap;

${PER_FRAME_GLSL}
${IMPOSTOR_OCT_GLSL}
#if TREE_WIND
${TREE_WIND_GLSL}
#endif

// The fragment's quad point relative to the centre, in sphere radii.
out vec3 iQuad;
flat out vec3 iCentre;
flat out float iRadius;
// The three views: grid (i, j) and weight.
flat out vec3 iView0;
flat out vec3 iView1;
flat out vec3 iView2;
flat out vec3 iJitter;
flat out float iShadeWord;

uint shadeAt(ivec2 c) {
  c = clamp(c, ivec2(0), ivec2(uGridMax));
  ivec2 tile = c / uTileSize;
  ivec2 local = c - tile * uTileSize;
  int layer = tile.y * uTiles.x + tile.x;
  return texelFetch(uShadeMap, ivec3(local, layer), 0).r;
}

void main() {
  vec3 centre = aPos + uImpostorCentre * aScale;
  float radius = uImpostorRadius * aScale;
  vec3 toCamera = uCameraPos.xyz - centre;
  // Seen from below the crown centre, the lowest (horizon) views are used.
  vec3 view = normalize(vec3(toCamera.xy, max(toCamera.z, 0.0)) + vec3(0.0, 0.0, 1e-4));
  vec3 right;
  vec3 up;
  impostorBasis(view, right, up);
  vec3 q = aCorner.x * right + aCorner.y * up;
  vec3 world = centre + q * radius;
#if TREE_WIND
  world += treeWindOffset(aPos, world.z - aPos.z, aScale * uTreeSize);
#endif

  float span = uImpostorGrid - 1.0;
  vec2 g = (hemiOctEncode(view) * 0.5 + 0.5) * span;
  vec2 cell = clamp(floor(g), vec2(0.0), vec2(span - 1.0));
  vec2 f = clamp(g - cell, 0.0, 1.0);
  if (f.x >= f.y) {
    iView0 = vec3(cell, 1.0 - f.x);
    iView1 = vec3(cell + vec2(1.0, 0.0), f.x - f.y);
    iView2 = vec3(cell + vec2(1.0, 1.0), f.y);
  } else {
    iView0 = vec3(cell, 1.0 - f.y);
    iView1 = vec3(cell + vec2(0.0, 1.0), f.y - f.x);
    iView2 = vec3(cell + vec2(1.0, 1.0), f.x);
  }
  iQuad = q;
  iCentre = centre;
  iRadius = radius;
  iJitter = aJitter;
  iShadeWord = float(shadeAt(ivec2(floor(aPos.xy / uGridParams.xy))));
  gl_Position = uViewProj * vec4(world, 1.0);
}
`;

/** The impostor varyings, plus plain globals named like the mesh varyings. */
const IMPOSTOR_INPUTS = `in vec3 iQuad;
flat in vec3 iCentre;
flat in float iRadius;
flat in vec3 iView0;
flat in vec3 iView1;
flat in vec3 iView2;
flat in vec3 iJitter;
flat in float iShadeWord;

uniform highp sampler2DArray uImpostorMaterial;
uniform highp sampler2DArray uImpostorNormal;
uniform float uImpostorGrid;
uniform float uImpostorView;
uniform float uImpostorLayer;
uniform vec3 uImpostorCentre;
uniform float uImpostorRadius;
uniform vec3 uCrownCentre;

// Filled by impostorResolve() before the shared material and lighting run.
vec3 vWorld;
float vSlot;
vec3 vJitter;
float vShade;
vec2 vUv;
float vMip;
vec3 vNormal;
float vMode;
float vShadeWord;
vec3 vCrown;
`;

const IMPOSTOR_RESOLVE = `
${IMPOSTOR_OCT_GLSL}

/** The full-sphere octahedral encoding octDecode() reads. */
vec2 impostorOctEncode(vec3 n) {
  n /= abs(n.x) + abs(n.y) + abs(n.z);
  vec2 e = n.xy;
  if (n.z < 0.0) {
    e = (1.0 - abs(n.yx)) * vec2(n.x < 0.0 ? -1.0 : 1.0, n.y < 0.0 ? -1.0 : 1.0);
  }
  return e;
}

/** One atlas texel of a view, at image coordinates uv in [-1, 1]^2. */
vec4 impostorTexel(highp sampler2DArray atlas, vec2 view, vec2 uv) {
  vec2 t = clamp(uv * 0.5 + 0.5, 0.0, 1.0) * uImpostorView;
  ivec2 texel = ivec2(view * uImpostorView + min(t, vec2(uImpostorView - 1.0)));
  return texelFetch(atlas, ivec3(texel, int(uImpostorLayer + 0.5)), 0);
}

/**
 * One view's sample along the camera ray r through quad point p (sphere
 * radii): intersect the view's plane, then step once to the stored depth.
 * Returns the material; nd the normal + depth; q the surface point.
 */
vec4 impostorView(vec2 view, vec3 p, vec3 r, out vec4 nd, out vec3 q) {
  vec3 d = hemiOctDecode(view / (uImpostorGrid - 1.0) * 2.0 - 1.0);
  vec3 right;
  vec3 up;
  impostorBasis(d, right, up);
  float rd = dot(r, d);
  rd = abs(rd) < 1e-3 ? (rd < 0.0 ? -1e-3 : 1e-3) : rd;
  q = p - dot(p, d) / rd * r;
  vec2 uv = vec2(dot(q, right), dot(q, up));
  vec4 material = impostorTexel(uImpostorMaterial, view, uv);
  float depth = material.a > 0.5
    ? impostorTexel(uImpostorNormal, view, uv).a * 2.0 - 1.0
    : 0.0;
  q = p + (depth - dot(p, d)) / rd * r;
  uv = vec2(dot(q, right), dot(q, up));
  nd = vec4(0.0);
  if (any(greaterThan(abs(uv), vec2(1.0)))) return vec4(0.0);
  nd = impostorTexel(uImpostorNormal, view, uv);
  return impostorTexel(uImpostorMaterial, view, uv);
}

void impostorResolve() {
  vec3 p = iQuad;
  vec3 r = normalize(iCentre + iQuad * iRadius - uCameraPos.xyz);
  vec3 views[3] = vec3[3](iView0, iView1, iView2);
  float coverage = 0.0;
  vec3 normalSum = vec3(0.0);
  float best = -1.0;
  vec4 bestMaterial = vec4(0.0);
  vec3 bestQ = p;
  for (int k = 0; k < 3; k++) {
    float w = views[k].z;
    if (w <= 0.0) continue;
    vec4 nd;
    vec3 q;
    vec4 material = impostorView(views[k].xy, p, r, nd, q);
    float a = w * material.a;
    coverage += a;
    normalSum += a * (nd.rgb * 2.0 - 1.0);
    if (a > best) {
      best = a;
      bestMaterial = material;
      bestQ = q;
    }
  }
  if (coverage < 0.5) discard;
  vec3 n = dot(normalSum, normalSum) > 1e-12 ? normalize(normalSum) : vec3(0.0, 0.0, 1.0);
  vSlot = floor(bestMaterial.r * 255.0 + 0.5);
  vMode = bestMaterial.g > 0.5 ? 2.0 : 1.0;
  vec3 local = uImpostorCentre + bestQ * uImpostorRadius;
  vWorld = iCentre + bestQ * iRadius;
  vCrown = local - uCrownCentre;
  vJitter = iJitter;
  vShadeWord = iShadeWord;
  vShade = mod(iShadeWord, 256.0);
  vMip = 0.0;
  if (vMode > 1.5) {
    vNormal = n;
    vUv = vec2(0.0);
  } else {
    vNormal = vec3(0.0);
    vUv = impostorOctEncode(n);
  }
}
`;

export const TREE_IMPOSTOR_FRAGMENT = treeFragmentSource({
  inputs: IMPOSTOR_INPUTS,
  resolve: IMPOSTOR_RESOLVE,
});
