/**
 * The tree pass (docs/architecture.md rules 5–8).
 *
 * One instanced draw per (species, kind, depth, variant) template: the vertex
 * shader places the template at the instance's cell (scale, tilt and the
 * per-tree colour jitter are per-instance attributes; a 2D tree also picks its
 * blade plane from the camera), and the fragment shader evaluates the renderer's
 * material. The 2D blades and the textured billboard use the cell's shade byte
 * (the renderer passes the tree's shade word through to the 2D drawers); the 3D
 * branches and leaf quads use the decoded per-face formulas of  and
 *  (rules 8), which is what makes a 3D crown read as lit geometry.
 *
 * The colour slots are the tree's own (`0x22 + species` foliage, `0x40 +
 * species` bark), so the ColorSlot editor drives them; the per-tree jitter is
 * `(rA, rB, rC) & 7 − 4` per channel (rule 5 step 4).
 *
 * Rule 6's textured billboard replaces the blades when `tree_texture` is on and
 * that species' 2D texture is loaded: a quad `s'` wide and tall, yawed to the
 * camera heading, sampled from the species' slot (`0x22 + species`) of the
 * texture table at the renderer's own distance-based mip level and alpha-tested.
 */
import { PER_FRAME_GLSL } from '../gpu/uniforms';
import { AERIAL_GLSL } from './aerial';
import { BILLBOARD_MIP_GLSL, TEXTURE_CLASS_SAMPLE_GLSL } from './billboard';
import { SHADOW_SAMPLE_GLSL } from './shadow';
import { OUTPUT_ENCODING_GLSL } from './outputEncoding';
import { TONE_MAP_GLSL } from './toneMap';
import { TREE_WIND_GLSL } from '../treeWind';

export const TREE_VERTEX = `
precision highp float;
precision highp int;
precision highp usampler2DArray;

// The template vertex (world metres, relative to the tree's base), the texture
// uv (only the billboard's is non-zero), and the 3D shade vector + mode.
in vec3 aLocal;
in float aSlot;
in vec2 aUv;
in vec3 aNormal;
in float aMode;
// Per-instance: position, uniform scale, colour jitter (RGB) and blade tilt
// (the prologue's ang - 90, degrees). Fetching these from a per-layer data
// texture by index instead (4 bytes a tree) was measured and rejected: the two
// extra vertex-shader texel fetches cost more than the upload they
// saved (docs/architecture.md *Per-frame cost*). The stride is 8 floats — the
// species and the variant stay CPU-side.
in vec3 aPos;
in float aScale;
in vec3 aJitter;
in float aYaw;

// 1 for a 2D blade template (tilted by ang and drawn in the XZ or YZ plane
// per tree), 0 for a 3D template (D4 sec. 2: the 3D builders ignore ang).
uniform float uFlat;
// 1 for the textured billboard (rule 6): a camera-facing quad, not a blade.
uniform float uBillboard;
// The view's horizontal right, the billboard's width axis (the renderer yaws
// the quad by the camera heading, the implementation).
uniform vec2 uBillboardRight;
// The template's built size in metres (the species' configured size) and the
// species texture's size in texels: the billboard's mip level reads both.
uniform float uTreeSize;
uniform vec2 uTexSize;
// The LOD's lens factor (focal_mm/16) and the Image size's larger dimension:
// the same the implementation/the implementation pair the house pass uses (2 x 800 at the refs).
uniform vec2 uTreeLod;

// The 3D crown's ellipsoid centre in template-local metres (trees.ts crownOf).
uniform vec3 uCrownCentre;

uniform ivec2 uTiles;
uniform int uTileSize;
uniform vec2 uGridMax;
uniform usampler2DArray uShadeMap;

${PER_FRAME_GLSL}

out vec3 vWorld;
flat out float vSlot;
flat out vec3 vJitter;
out float vShade;
out vec2 vUv;
flat out float vMip;
// The 3D shading (rules 5 and 8): the prism's edge vector / the ribbon's
// branch direction and the formula the renderer evaluates (SHADE_PRISM /
// SHADE_RIBBON), plus the cell's whole shade word: bit 0x100 is the
// self-shadow flag and bit 0x200 the tree stamp, which zeroes the cell-shade
// term. vNormal is interpolated: a prism quad's edge vector runs −w..+w
// across its width (trees::geometry::Mesh::quad_prism).
out vec3 vNormal;
flat out float vMode;
flat out float vShadeWord;
// The vertex relative to the crown centre, template-local metres.
out vec3 vCrown;

uint shadeAt(ivec2 c) {
  c = clamp(c, ivec2(0), ivec2(uGridMax));
  ivec2 tile = c / uTileSize;
  ivec2 local = c - tile * uTileSize;
  int layer = tile.y * uTiles.x + tile.x;
  return texelFetch(uShadeMap, ivec3(local, layer), 0).r;
}

${BILLBOARD_MIP_GLSL}
#if TREE_WIND
${TREE_WIND_GLSL}
#endif
void main() {
  vec3 local = aLocal;
  float mip = 0.0;
  if (uBillboard > 0.5) {
    // Rule 6: the template is the quad in the XZ plane; yaw its width onto the
    // view's horizontal right and keep its height vertical.
    local = vec3(uBillboardRight * aLocal.x, aLocal.z);
    mip = billboardMip(aPos, aScale * uTreeSize);
  } else if (uFlat > 0.5) {
    // The template is built at ang = 90 in the XZ plane; tilt it by the
    // tree's own ang - 90 within that plane.
    float c = cos(radians(aYaw));
    float s = sin(radians(aYaw));
    local = vec3(c * aLocal.x - s * aLocal.z, aLocal.y, s * aLocal.x + c * aLocal.z);
    // D4 sec. 2 step 6: the XZ drawer when adx < ady, else the YZ copy (X and Y
    // exchanged), with adx/ady = |ftol(cam - x)| against the un-jittered cell
    // centre ftol(col*dx + dx/2). The jitter stays inside half a cell, so
    // the cell is recoverable from the jittered position.
    vec2 cell = floor(aPos.xy / uGridParams.xy);
    vec2 centre = trunc(cell * uGridParams.xy + uGridParams.xy * 0.5);
    vec2 delta = abs(trunc(uCameraPos.xy - centre));
    if (!(delta.x < delta.y)) local = local.yxz;
  }
  vec3 world = aPos + local * aScale;
#if TREE_WIND
  // Enhanced: the wind sway (render/treeWind.ts), bending with height.
  world += treeWindOffset(aPos, local.z * aScale, aScale * uTreeSize);
#endif

  vWorld = world;
  vSlot = aSlot;
  vJitter = aJitter;
  vUv = aUv;
  vMip = mip;
  vNormal = aNormal;
  vMode = aMode;
  vCrown = aLocal - uCrownCentre;
  // The cell's shade word (the low 8 bits are the terrain shade, bit 0x100 the
  // self-shadow flag, bit 0x200 the tree stamp).
  ivec2 cell = ivec2(floor(aPos.xy / vec2(uGridParams.x, uGridParams.y)));
  vShadeWord = float(shadeAt(cell));
  vShade = mod(vShadeWord, 256.0);

  gl_Position = uViewProj * vec4(world, 1.0);
}
`;

/** The lit tree fragment's varyings (the impostor variant redeclares them). */
const TREE_FRAGMENT_INPUTS = `in vec3 vWorld;
flat in float vSlot;
flat in vec3 vJitter;
in float vShade;
in vec2 vUv;
flat in float vMip;
in vec3 vNormal;
flat in float vMode;
flat in float vShadeWord;
in vec3 vCrown;
`;

/**
 * The impostor pass's hooks into the lit tree fragment (render/treeImpostors.ts):
 * `inputs` replaces the varyings with its own plus plain globals of the same
 * names, `resolve` defines `impostorResolve()`, which fills those globals from
 * the atlas (or discards) before the shared material and lighting run.
 */
export interface TreeFragmentImpostor {
  inputs: string;
  resolve: string;
}

/**
 * The lit tree fragment. Without `impostor` this is exactly `TREE_FRAGMENT`;
 * with it, the far-tree impostor variant (`TREE_IMPOSTOR_FRAGMENT`).
 */
export function treeFragmentSource(impostor?: TreeFragmentImpostor): string {
  return `
precision highp float;
precision highp int;
precision highp sampler2D;
precision highp sampler2DArray;
precision highp usampler2D;

${impostor ? impostor.inputs : TREE_FRAGMENT_INPUTS}
uniform sampler2D uColorTable;
// The 3D crown's ellipsoid half-axes (template-local metres; zero = none).
uniform vec3 uCrownRadius;
// The colour-slot Phong attributes the Enhanced hilite reads.
uniform sampler2D uAttributes;
// The billboard's texture (rule 6): the slot index plus the four size-class
// arrays, bound exactly as the terrain pass binds them.
uniform usampler2D uTexIndex;
uniform sampler2DArray uTex0;
uniform sampler2DArray uTex1;
uniform sampler2DArray uTex2;
uniform sampler2DArray uTex3;
uniform int uTexClassCount;
uniform float uBillboard;
uniform float uFlat;

${PER_FRAME_GLSL}

${SHADOW_SAMPLE_GLSL}
${TONE_MAP_GLSL}
${OUTPUT_ENCODING_GLSL}
${AERIAL_GLSL}

layout(location = 0) out vec4 fragColor;
layout(location = 1) out vec4 fragSlot;

/**
 * The 3D tree's per-face shade (the implementation and the implementation, docs/architecture.md rule 8).
 *
 * A branch quad is the renderer's 12-sided prism: t = ftol(256·n·sun) clamped
 * to 0..255, divided by 8 when the cell's shade word carries the self-shadow
 * bit (0x100), then (3·t + cell shade)/4. The cell-shade term is the low byte
 * of the word the tree emitter was given — and the emitter substitutes
 * shade & 0xff00 when the tree stamp (0x200) is set, so it is zero for every
 * planted cell in a final render.
 *
 * A leaf quad is the renderer's ribbon: (2·branch·sun + view·sun)/3, both
 * terms ftol(256··), then /8 when shadowed, with **no** cell-shade term.
 */
/** The octahedral-encoded unit vector a prism quad carries in its uv. */
vec3 octDecode(vec2 e) {
  vec3 v = vec3(e, 1.0 - abs(e.x) - abs(e.y));
  if (v.z < 0.0) {
    vec2 s = vec2(e.x < 0.0 ? -1.0 : 1.0, e.y < 0.0 ? -1.0 : 1.0);
    v.xy = (1.0 - abs(v.yx)) * s;
  }
  return normalize(v);
}

/**
 * The 3D shading normal. A ribbon/leaf keeps its branch direction. A branch
 * quad is VistaScape's stand-in for the renderer's 12-sided prism, whose
 * visible half faces the camera (its back-face cull): the quad's face normal
 * (the uv) is turned toward the camera and bent across the width by the
 * interpolated edge vector s·w, giving the round prism's s·w + √(1 − s²)·n.
 * One flat normal across the whole quad made every trunk and limb a single
 * flat tone with no lit or shaded side.
 */
vec3 treeNormal() {
  if (vMode > 1.5) return normalize(vNormal);
  vec3 n = octDecode(vUv);
  if (dot(n, uCameraPos.xyz - vWorld) < 0.0) n = -n;
  vec3 edge = vNormal;
  float s2 = min(dot(edge, edge), 1.0);
  return normalize(edge + sqrt(1.0 - s2) * n);
}

float treeShade() {
  vec3 sun = normalize(uSunDir.xyz);
  uint word = uint(vShadeWord + 0.5);
  bool shadow = (word & 0x100u) != 0u;
  if (vMode > 1.5) {
    float a = floor(256.0 * max(dot(normalize(vNormal), sun), 0.0));
    float b = floor(256.0 * max(dot(normalize(uCameraPos.xyz - vWorld), sun), 0.0));
    float shade = floor((2.0 * a + b) / 3.0);
    if (shadow) shade = floor(shade / 8.0);
    return clamp(shade, 0.0, 255.0);
  }
  float t = floor(256.0 * max(dot(treeNormal(), sun), 0.0));
  if (shadow) t = floor(t / 8.0);
  t = clamp(t, 0.0, 255.0);
  float cell = (word & 0x200u) != 0u ? 0.0 : float(word & 0xffu);
  return floor((3.0 * t + cell) / 4.0);
}

#if SHADOW_MAPS
/**
 * Enhanced crown self-shadow. The shadow map's texels are metres wide, far
 * too coarse to darken one leaf behind another inside a crown, so every crown
 * read as one flat tone. The crown is treated as a uniform foliage volume (its
 * bounding ellipsoid): the direct light reaching a fragment falls off with the
 * foliage depth along the ray toward the sun (Beer–Lambert, exp(−k·L/R)), so
 * the sun-facing side stays lit and the far side and the trunk under the
 * canopy go dark. x: the direct-light transmittance, y: the ambient occlusion
 * (the crown's interior sees less sky).
 */
vec2 crownShadow() {
  if (uCrownRadius.x <= 0.0) return vec2(1.0);
  // Unit-sphere space: p + t·d hits the ellipsoid where |p + t·d| = 1, with t
  // in template-local metres.
  vec3 p = vCrown / uCrownRadius;
  vec3 d = normalize(uSunDir.xyz) / uCrownRadius;
  float a = dot(d, d);
  float b = dot(p, d);
  float c = dot(p, p) - 1.0;
  float disc = b * b - a * c;
  float inside = 0.0;
  if (disc > 0.0) {
    float root = sqrt(disc);
    float t0 = max((-b - root) / a, 0.0);
    float t1 = max((-b + root) / a, 0.0);
    inside = t1 - t0;
  }
  float meanRadius = (uCrownRadius.x + uCrownRadius.y + uCrownRadius.z) / 3.0;
  // Crossing the whole crown (two radii) leaves ~15 % of the sun.
  float transmittance = exp(-0.95 * inside / meanRadius);
  float occlusion = mix(0.6, 1.0, clamp(length(p), 0.0, 1.0));
  return vec2(transmittance, occlusion);
}
#endif

${TEXTURE_CLASS_SAMPLE_GLSL}${impostor ? impostor.resolve : ''}
void main() {
${impostor ? '  impostorResolve();\n' : ''}  vec3 m;
  if (uBillboard > 0.5) {
    // Rule 6: the species' own texture, at the renderer's explicit mip level.
    // The tree maps are alpha masks, so a texel under half coverage drops the
    // fragment; the material colour is the texture itself (the implementation passes no
    // bark/foliage colour to the textured quad writer).
    uvec4 entry = texelFetch(uTexIndex, ivec2(int(vSlot + 0.5), 0), 0);
    if (entry.a == 0u || int(entry.g) >= uTexClassCount) discard;
    vec4 texel = sampleTextureClass(int(entry.g), vec3(vUv, float(entry.r)), vMip);
    if (texel.a < 0.5) discard;
    m = texel.rgb * 255.0;
  } else {
    // Rule 5 step 4: the slot colour jittered per channel, clamped.
    vec3 base = texelFetch(uColorTable, ivec2(int(vSlot + 0.5), 0), 0).rgb * 255.0;
    m = clamp(base + vJitter, 0.0, 255.0);
  }
#if HDR_PIPELINE
  // Lit in linear light: the slot colour / texel is sRGB-encoded.
  m = decodeAlbedo(m / 255.0) * 255.0;
#endif

  // The standard evaluator (docs/architecture.md rule 2): ambient + diffuse with
  // the shade byte, plus the Enhanced-only Blinn-Phong hilite below. The 2D
  // blades and the billboard pass the cell's shade; the 3D branches and leaves
  // shade per face (rule 8).
  bool solid = uBillboard < 0.5 && uFlat < 0.5;
  float shade = solid ? treeShade() : vShade;
  // The 3D faces' shading normal (the slope bias of the shadow-map lookup and
  // the hilite); the 2D paths keep their (zero) vector.
  vec3 normal = solid ? treeNormal() : vNormal;
  vec3 ambient = LIT_FLOOR(m * uAmbient.rgb / 256.0);
  // The 3D crown's own self-shadow (direct) and interior occlusion (ambient),
  // Enhanced only (crownShadow).
  float crownLight = 1.0;
#if SHADOW_MAPS
  if (solid) {
    vec2 crown = crownShadow();
    crownLight = crown.x;
    ambient *= crown.y;
  }
#endif
  // The shadow map (SHADOW_MAPS) attenuates the direct term only.
  vec3 diffuse = LIT_FLOOR(m * shade / 256.0) * uLight.rgb / 256.0 * shadowVisibility(vWorld, normal) * crownLight;
  vec3 v = ambient + diffuse;

#if BLINN_PHONG
  // Enhanced: the per-slot Blinn-Phong hilite on 3D tree faces. The tree
  // colour slots carry the catalogue's own Phong attributes (0x22..0x25:
  // intensity 75, sharpness 10), and the sharpness byte is the pow exponent —
  // the same mapping Classic's terrain and house terms use. Classic evaluates
  // no tree specular at all, and the 2D blades and textured billboard have no
  // face normal (their "normal" is the camera's), so those paths stay as they
  // are.
  if (uShadeParams.z > 0.5 && uBillboard < 0.5 && uFlat < 0.5) {
    vec4 attributes = floor(texelFetch(uAttributes, ivec2(int(vSlot + 0.5), 0), 0) * 255.0
                            + 0.5);
    if (attributes.r > 0.0) {
      // The branch quad's prism normal (turned toward the camera) or the leaf
      // ribbon's own vector, exactly as treeShade uses.
      vec3 n = normal;
      vec3 sun = normalize(uSunDir.xyz);
      vec3 halfSum = sun + normalize(uCameraPos.xyz - vWorld);
      // sun and view are unit, so the sum vanishes only when the sun lies
      // exactly behind the view ray; normalise(0) is NaN and that direction
      // takes no highlight, so the guard drops the dot to zero.
      float halfLen2 = dot(halfSum, halfSum);
      vec3 halfDir = halfLen2 > 1e-8 ? halfSum * inversesqrt(halfLen2) : n;
      float specDot = halfLen2 > 1e-8 ? clamp(dot(n, halfDir), 0.0, 1.0) : 0.0;
      float spec = floor(256.0 * pow(specDot, attributes.g));
      // The 3D shade divides by 8 under the self-shadow bit, so the hilite
      // follows the same attenuation.
      if ((uint(vShadeWord + 0.5) & 0x100u) != 0u) spec = floor(spec / 8.0);
      // A face turned away from the sun takes no highlight, and the shadow
      // map attenuates it like the diffuse term (SHADOW_MAPS; 1.0 otherwise).
      float lit = step(0.0, dot(n, sun)) * shadowVisibility(vWorld, n) * crownLight;
      v += floor(uLight.rgb * attributes.r * spec * lit / 65536.0);
    }
  }
#endif

  // Haze (docs/architecture.md rule 6) — identical to the terrain's.
#if AERIAL_PERSPECTIVE
  // Enhanced: the exponential-atmosphere aerial perspective replaces the
  // Classic haze mix outright, so haze is never applied twice.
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
  // Linear radiance; the resolve pass (render/post.ts) applies the curve.
  fragColor = vec4(hdrRadiance(v / 255.0), 1.0);
#else
#if TONE_MAPPING
  fragColor = vec4(clamp(toneMap(v / 255.0), 0.0, 1.0), 1.0);
#else
  fragColor = vec4(clamp(v / 255.0, 0.0, 1.0), 1.0);
#endif
#endif
  // Trees have their own colour slots; the catalogue gives none of them flare
  // attributes, so the flare index is the neutral 1 (never 0, which is the
  // background-only mark the dither reads).
  fragSlot = vec4(1.0 / 255.0, 0.0, 0.0, 1.0);
}
`;
}

export const TREE_FRAGMENT = treeFragmentSource();
