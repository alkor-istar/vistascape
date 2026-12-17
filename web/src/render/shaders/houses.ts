/**
 * The house pass (docs/architecture.md rules 4–6).
 *
 * One instanced draw per house code: the kernel's unit template (rule 4) is
 * scaled by the instance's `(a, b, h)` — the scale is not uniform, so the
 * template normals go through the inverse transpose `(nx/a, ny/b, nz/h)` — and
 * placed at the cell centre the emitter prologue computed (rule 3).
 *
 * The colour is the renderer's per-face evaluation (rule 5): the cell's shade
 * map word, with the self-shadow bit (`0x100`) zeroing the diffuse term and the
 * light term `N` as the face's own Lambert term — the geometric `n·sun` for the
 * walls, gable ends and a box top, and the emitter's literal `(0,∓20,30)`
 * normal for a **gabled roof quad** (O10).
 * The `|n × a| · 256` term saturates to 255 for every
 * face, but that constant leaves the walls 2.4–4× too bright, so it is a
 * transcription error, not the render (objects.md Open 1). Material,
 * ambient + diffuse, specular, haze and gain are the terrain's
 * evaluator (docs/architecture.md rule 2). The specular is the emitter's own chain
 * (O13): the flare is `ftol(256·pow(R·V, sharpness))` — the same 0..256
 * quantity the terrain leaf uses — with a **separate** normal (a fixed 45°
 * plane on a gabled roof's two quads, every other face geometric) and **one
 * view vector per house** (objects.md rule 5, from the house centre lifted by
 * `h/2`).
 *
 * Textures (rule 6) come from the same per-slot table as the ground: the ±y
 * walls sample `code`, the ±x walls / gable ends `code + 0xc` and the top / roof
 * quads `code + 0x10`, at the face's own mip level. The texture is **not**
 * gated by the global TextureOn/Off switch (rule 6): presence is the table
 * entry's flag byte alone. The face's `v` is mirrored — the renderer samples
 * the texture's rows bottom-up (the templates' uv carries it, objects.md rule
 * 6).
 *
 * The Enhanced-only rotation (objects.md rule 10) is one extra instance
 * attribute, `(cos, sin)` of the angle about +z: the template's scaled local
 * offset and its normal are turned about the house's footprint centre. `(1, 0)`
 * skips that branch (every Classic scene). The footprint centre, the cell-shade lookup and the shadow
 * stamp stay at the cell: only the drawn box turns.
 */
import { PER_FRAME_GLSL } from '../gpu/uniforms';
import { AERIAL_GLSL } from './aerial';
import { SHADOW_SAMPLE_GLSL } from './shadow';
import { TEXEL_BLEND_GLSL } from './texelBlend';
import { OUTPUT_ENCODING_GLSL } from './outputEncoding';
import { TONE_MAP_GLSL } from './toneMap';

/**
 * The gabled roof quad's **shading** normal (row O10, objects.md rule 5).
 *
 * The per-face light-term call is handed the literal
 * argument pair `(30,0,0)·(0,30,±20)` for the two roof quads; their cross
 * product is `(0,∓600,900)`, i.e. the unit normal `(0,∓20,30)` (33.7° from
 * vertical). It is **fixed in template space** — not the drawn slope's
 * normal, and not the unit template's `(0,∓1/2,1)` through the instance's
 * inverse transpose (which tilts with `h/b`). The probe
 * measures the roof light term at 148 on the shipped 45°/az −90 sun, where this
 * constant predicts 150, VistaScape's inverse-transpose term 169 (h=3, b=4) and
 * the drawn slope (ridge 1.5h) 120; a second gabled house with b=5, h=2 reads
 * the same 148 although its drawn slope tilts 11.3° in VistaScape. The walls,
 * the gable ends and a box's top keep their own normals, which the emitter's
 * pairs give as (±1,0,0), (0,±1,0) and (0,0,1) — the geometric ones.
 */
export const ROOF_SHADE_NORMAL: readonly [number, number, number] = [0, 20, 30];
const ROOF_SHADE_Y = ROOF_SHADE_NORMAL[1].toFixed(1);
const ROOF_SHADE_Z = ROOF_SHADE_NORMAL[2].toFixed(1);

/**
 * The gabled roof quad's **specular** normal (row O13, objects.md rule 5).
 *
 * A *second* emitter constant, not the light term's: the two roof quads pass
 * the literal `(0,∓0.7071068,0.7071068)` (√½ as a float32), a fixed **45°**
 * plane — not `(0,∓20,30)` (33.7°)
 * and not the drawn slope `atan(1.5h/b)` (48.4° on the probe house). Every
 * other face (walls, gable ends, a box's top) passes its geometric normal, so
 * it needs no constant here.
 */
export const ROOF_SPEC_NORMAL: readonly [number, number, number] = [0, Math.SQRT1_2, Math.SQRT1_2];
// `toFixed(1)` would round √½ to 0.7, and the exponent (20) turns that 1 %
// normal error into a ~20 % flare error; seven digits keep float precision.
const ROOF_SPEC_Y = ROOF_SPEC_NORMAL[1].toFixed(7);
const ROOF_SPEC_Z = ROOF_SPEC_NORMAL[2].toFixed(7);

export const HOUSE_VERTEX = `
precision highp float;
precision highp int;
precision highp usampler2DArray;

// The unit template (objects::templates): position, normal, face group (0 =
// ±y walls, 1 = ±x walls / gable ends, 2 = top / roof quads) and the face's own
// 0..1 uv.
in vec3 aLocal;
in vec3 aNormal;
in float aFace;
in vec2 aUv;
// Per instance: the base position, the (a, b, h) scale, the object code, the
// prologue's three colour-jitter draws and the Enhanced-only rotation as
// (cos, sin) about +z (objects.md rule 10). \`(1, 0)\` is the classic unrotated
// house, for which the \`if\` below is not taken.
in vec3 aBase;
in vec3 aScale;
in float aCode;
in vec3 aJitter;
in vec2 aRot;

// 1 for a gabled template (the roof slopes, the 3h/2 gable ends).
uniform float uGable;
// The LOD's lens factor (\`focal_mm/16\`) and the frame's larger dimension (the
// render target's maximum — the measured roof level turns over where
// \`d/(focal·maxdim)\` says it does, objects.md rule 6).
uniform vec2 uHouseLod;

uniform ivec2 uTiles;
uniform int uTileSize;
uniform vec2 uGridMax;
uniform usampler2DArray uShadeMap;

${PER_FRAME_GLSL}

out vec3 vWorld;
out vec2 vUv;
flat out vec2 vFaceExtent;
flat out float vMipT;
flat out float vShade;
flat out float vColourSlot;
flat out float vTexSlot;
flat out vec3 vJitter;
// O13: the specular's inputs. The renderer evaluates the highlight once per
// face from a normal of its own (a 45° constant on a gabled roof's quads) and
// **one view vector per house**, \`normalise(camera − (x, y, z + h/2))\`,
// shared by every face — not the fragment's position.
flat out vec3 vSpecNormal;
// The face's geometric normal (rotated with the house), for the shadow bias:
// a roof's fixed 45° specular normal would mis-scale it for other pitches.
flat out vec3 vGeomNormal;
flat out vec3 vViewDir;

uint shadeAt(ivec2 c) {
  c = clamp(c, ivec2(0), ivec2(uGridMax));
  ivec2 tile = c / uTileSize;
  ivec2 local = c - tile * uTileSize;
  int layer = tile.y * uTiles.x + tile.x;
  return texelFetch(uShadeMap, ivec3(local, layer), 0).r;
}

// Rule 6's texture-table slot offset: the ±y walls keep the colour slot, the
// ±x walls / gable ends add 0xc and the top / roof add 0x10 (the emitter's
// three lookups, objects::face_slot).
int faceOffset(int group) {
  if (group == 1) return 0x0c;
  if (group == 2) return 0x10;
  return 0;
}

// The face's extent in metres (objects::face_extents): the gable ends span the
// whole 3h/2, the roof quads half the footprint each. Integer truncation like
// the kernel's \`h * 3 / 2\`.
vec2 faceExtent(int group) {
  if (group == 1) {
    return uGable > 0.5
      ? vec2(2.0 * aScale.y, floor(aScale.z * 3.0 / 2.0))
      : vec2(2.0 * aScale.y, aScale.z);
  }
  if (group == 0) return vec2(2.0 * aScale.x, aScale.z);
  return uGable > 0.5 ? vec2(2.0 * aScale.x, aScale.y) : vec2(2.0 * aScale.x, 2.0 * aScale.y);
}

void main() {
  int group = int(aFace + 0.5);
  // The unit template scaled to the house's extents, placed at the cell centre
  // the emitter prologue computed. The inverse-transpose normals are the
  // diagonal scale's reciprocals.
  vec3 local = aLocal * aScale;
  vec3 nScaled = vec3(aNormal.x / aScale.x, aNormal.y / aScale.y, aNormal.z / aScale.z);
  vec3 world = aBase + local;
  vec3 normal = nScaled;
  // The Enhanced-only rotation: turn the house about its footprint centre
  // (the base point) and the normal with it. Not taken at (1, 0).
  if (aRot.x != 1.0 || aRot.y != 0.0) {
    world = aBase + vec3(
      local.x * aRot.x - local.y * aRot.y,
      local.x * aRot.y + local.y * aRot.x,
      local.z
    );
    normal = vec3(
      nScaled.x * aRot.x - nScaled.y * aRot.y,
      nScaled.x * aRot.y + nScaled.y * aRot.x,
      nScaled.z
    );
  }
  normal = normalize(normal);

  // Rule 6's mip ratio: the camera distance of the box centre less the mean
  // half-extent, over focal and the frame's larger dimension. The per-fragment
  // part of the level (the face's \`fit\`) needs the table entry, so the
  // fragment stage finishes it.
  vec3 centre = aBase + vec3(0.0, 0.0, aScale.z * 0.5);
  float dist = distance(uCameraPos.xyz, centre);
  float d = max(0.0, dist - (aScale.x + aScale.y + aScale.z) / 3.0);
  float t = (d / uHouseLod.x) / uHouseLod.y;

  // Rule 5: the face's shade, \`((shade & 0xff) + 3·N) / 4\`. The renderer's
  // frames show N as the face's own Lambert term, but the **gabled roof
  // quads' shading normal is the emitter's argument pair** (0,∓20,30) — fixed
  // in template space, not the inverse-transpose normal above (O10). The
  // walls, gable ends and a box top keep \`normal\`, whose emitter pairs cross
  // to the same directions. The cell's self-shadow bit drops the diffuse term
  // outright; a house is one cell, so the whole house reads the same word.
  ivec2 cell = ivec2(floor(aBase.xy / vec2(uGridParams.x, uGridParams.y)));
  uint word = shadeAt(cell);
  vec3 shadeNormal = normal;
  // O13: the specular's normal is a separate emitter constant for a gabled
  // house's two roof quads (0,∓√½,√½ = a fixed 45°); every other
  // face — walls, gable ends, a box's top — keeps its geometric normal.
  vec3 specNormal = normal;
  if (uGable > 0.5 && group == 2) {
    // \`aNormal.y < 0\` is the −y roof quad (the template's Top face); the
    // constants are turned with the Enhanced-only rotation like the geometry.
    float roofSign = aNormal.y < 0.0 ? -1.0 : 1.0;
    vec3 emitter = vec3(0.0, roofSign * ${ROOF_SHADE_Y}, ${ROOF_SHADE_Z});
    vec3 specular = vec3(0.0, roofSign * ${ROOF_SPEC_Y}, ${ROOF_SPEC_Z});
    if (aRot.x != 1.0 || aRot.y != 0.0) {
      emitter = vec3(
        emitter.x * aRot.x - emitter.y * aRot.y,
        emitter.x * aRot.y + emitter.y * aRot.x,
        emitter.z
      );
      specular = vec3(
        specular.x * aRot.x - specular.y * aRot.y,
        specular.x * aRot.y + specular.y * aRot.x,
        specular.z
      );
    }
    shadeNormal = normalize(emitter);
    specNormal = specular;
  }
  float lightTerm = clamp(floor(dot(shadeNormal, normalize(uSunDir.xyz)) * 256.0), 0.0, 255.0);
  float shade = (word & 0x100u) != 0u
    ? 0.0
    : floor((float(word & 0xffu) + 3.0 * lightTerm) / 4.0);
  // O13: one view vector per house from the cell point at half wall height
  // (the offset is the integer \`h/2\`). It is the same for every face, so the
  // fragment stage needs no per-pixel camera vector. A zero vector maps to
  // (0,0,1); GLSL's \`normalize(0)\` would be NaN.
  vec3 toCamera = uCameraPos.xyz - (aBase + vec3(0.0, 0.0, floor(aScale.z * 0.5)));
  float toCameraLength = length(toCamera);
  vViewDir = toCameraLength > 0.0 ? toCamera / toCameraLength : vec3(0.0, 0.0, 1.0);
  vSpecNormal = normalize(specNormal);
  vGeomNormal = normalize(normal);

  vWorld = world;
  vUv = aUv;
  vFaceExtent = faceExtent(group);
  vMipT = t;
  vShade = shade;
  vColourSlot = aCode - 4.0;
  vTexSlot = aCode - 4.0 + float(faceOffset(group));
  // Rule 3's per-channel jitter: the prologue's three draws masked to 0..15
  // and centred on 0 (±8 levels), not the raw bytes.
  vJitter = vec3(mod(aJitter.x, 16.0), mod(aJitter.y, 16.0), mod(aJitter.z, 16.0)) - 7.0;

  gl_Position = uViewProj * vec4(world, 1.0);
}
`;

export const HOUSE_FRAGMENT = `
precision highp float;
precision highp int;
precision highp sampler2D;
precision highp sampler2DArray;
precision highp usampler2D;

in vec3 vWorld;
in vec2 vUv;
flat in vec2 vFaceExtent;
flat in float vMipT;
flat in float vShade;
flat in float vColourSlot;
flat in float vTexSlot;
flat in vec3 vJitter;
// O13: the face's specular normal and the house's one view vector.
flat in vec3 vSpecNormal;
flat in vec3 vGeomNormal;
flat in vec3 vViewDir;

uniform sampler2D uColorTable;
uniform sampler2D uAttributes;
// The per-slot texture table, bound exactly as the terrain pass binds it.
uniform usampler2D uTexIndex;
uniform sampler2DArray uTex0;
uniform sampler2DArray uTex1;
uniform sampler2DArray uTex2;
uniform sampler2DArray uTex3;
uniform int uTexClassCount;
// Per size class: the array's own dimensions (rule 6's \`fit\` reads texels).
uniform vec2 uTexClassSize[4];

${PER_FRAME_GLSL}

${SHADOW_SAMPLE_GLSL}
${TONE_MAP_GLSL}
${OUTPUT_ENCODING_GLSL}
${AERIAL_GLSL}

layout(location = 0) out vec4 fragColor;
layout(location = 1) out vec4 fragSlot;

// GLSL ES has no arrays of samplers, so the class is picked by a branch on a
// uniform value (the terrain and tree passes do the same). textureLod takes an
// explicit level, so the non-uniform control flow has no derivative to lose.
vec4 sampleTextureClass(int index, vec3 uv, float lod) {
  if (index == 0) return textureLod(uTex0, uv, lod);
  if (index == 1) return textureLod(uTex1, uv, lod);
  if (index == 2) return textureLod(uTex2, uv, lod);
  return textureLod(uTex3, uv, lod);
}
${TEXEL_BLEND_GLSL}

vec2 classSize(int index) {
  if (index == 0) return uTexClassSize[0];
  if (index == 1) return uTexClassSize[1];
  if (index == 2) return uTexClassSize[2];
  return uTexClassSize[3];
}

void main() {
  // Rule 6: the face's texture at its own mip level. Texture presence is the
  // table entry's flag byte — the global Texture switch does not gate a house
  // (house1-near renders the same house pixels with TextureOff).
  uvec4 entry = texelFetch(uTexIndex, ivec2(int(vTexSlot + 0.5), 0), 0);
  bool textured = entry.a != 0u && int(entry.g) < uTexClassCount;
  // The material is the texel when the face is textured and the colour slot
  // otherwise. **Not** a multiply: the G1 house scenes carry black side/roof
  // slots (0x50..0x57 are \`0x000000\` in placed.v4s) and the scene still
  // draws a lit, textured house, which is only possible if the texel *is* the
  // material — the same rule the textured tree billboard follows (docs/architecture.md
  // rule 6). The slot jitter (rule 3) belongs to the slot colour: it is the
  // colour the emitter's vertex RGB is evaluated from, so a
  // translucent texel blends into it even on a textured face.
  vec3 base = texelFetch(uColorTable, ivec2(int(vColourSlot + 0.5), 0), 0).rgb * 255.0;
  // Rule 3: the colour slot jittered per channel, clamp(slot − ((r&15) − 7)).
  vec3 untextured = clamp(base - vJitter, 0.0, 255.0);
  vec3 m;
  if (textured) {
    vec2 size = classSize(int(entry.g));
    float fit = min(size.x / max(vFaceExtent.x, 1.0), size.y / max(vFaceExtent.y, 1.0));
    float level = clamp(floor(sqrt(max(vMipT, 0.0) * fit)), 0.0, 7.0);
    // The face maps its own extent to 0..1 (the template's per-face uv), so the
    // uv is not divided by 2^L — unlike the terrain's planar world-space uv.
    // The template's v is already mirrored (objects.md rule 6).
    vec4 texel = sampleTextureClass(int(entry.g), vec3(vUv, float(entry.r)), level);
    // docs/architecture.md Open 1 / R16: a texel with A < 255 blends into the untextured
    // (jittered) slot colour before the evaluator lights it, so A = 0 shows the
    // plain slot. The blend needs the span vertex flag: the emitter sets it 0xff
    // iff the *raw* colour-table entry of the wall colour slot (code,
    // 0x44..0x47) is not black. With flag 0 the texel
    // alpha is the pixel's coverage byte instead, so the texel stays opaque
    // there — which is what this pass draws (it has no coverage buffer). Note
    // the slot is the wall colour, not the face's texture slot (0x50..0x57).
    bool blend = any(greaterThan(base, vec3(0.0)));
    m = blendTranslucentTexel(texel.rgb * 255.0, texel.a, untextured, blend);
  } else {
    m = untextured;
  }

  // Rule 5's specular (O13): the colour slot's own Phong intensity /
  // sharpness (\`attributes[slot·5]\` / \`+1\`), the Scene screen's Phong hilites
  // switch, and the emitter's chain — the flare is the *terrain's* 0..256
  // quantity, because every house face multiplies the pow result by the
  // double 256.0 before \`ftol\`:
  // \`flare = ftol(256·pow(clamp(R·V,0,1), sharp))\`, then
  // \`sun·intensity·flare >> 16\`. Mistaking that constant for a *float* gives
  // 0.0, which would zero the term.
  //
  // \`vSpecNormal\` is the face's own geometric normal except a gabled roof
  // quad's, which is the fixed 45° constant; V is the house's one view vector.
  vec4 attributes = floor(texelFetch(uAttributes, ivec2(int(vColourSlot + 0.5), 0), 0) * 255.0
                          + 0.5);
  vec3 sun = normalize(uSunDir.xyz);
  float spec = 0.0;
  if (uShadeParams.z > 0.5 && attributes.r > 0.0) {
#if BLINN_PHONG
    // Enhanced: Blinn-Phong. H = normalise(sun + V) with the house's one view
    // vector and the face's specular normal (a gabled roof's fixed 45°
    // constant, every other face geometric). The sharpness byte is the pow
    // exponent, exactly as Classic uses it; the half-vector form is inherently
    // a little broader at one exponent.
    vec3 halfSum = sun + normalize(vViewDir);
    // sun and view are unit, so the sum vanishes only when the sun lies
    // exactly behind the house's view ray. normalise(0) is NaN and that
    // direction takes no highlight, so the guard drops the dot to zero.
    float halfLen2 = dot(halfSum, halfSum);
    vec3 halfDir = halfLen2 > 1e-8 ? halfSum * inversesqrt(halfLen2) : normalize(vSpecNormal);
    float specDot = halfLen2 > 1e-8
      ? clamp(dot(normalize(vSpecNormal), halfDir), 0.0, 1.0)
      : 0.0;
    float flare = floor(256.0 * pow(specDot, attributes.g));
    spec = floor(attributes.r * flare);
#else
    float flare = floor(
      256.0 * pow(clamp(dot(reflect(-sun, normalize(vSpecNormal)), normalize(vViewDir)), 0.0, 1.0),
                  attributes.g));
    spec = floor(attributes.r * flare);
#endif
  }

  // The terrain's evaluator (docs/architecture.md rule 2), with rule 5's per-face shade.
#if HDR_PIPELINE
  // Lit in linear light: the slot colour / texel is sRGB-encoded.
  m = decodeAlbedo(m / 255.0) * 255.0;
#endif
  vec3 ambient = LIT_FLOOR(m * uAmbient.rgb / 256.0);
  // The shadow map (SHADOW_MAPS) attenuates the direct terms only: ambient
  // stays, and the specular highlight is lost where the sun is blocked.
  float shadow = shadowVisibility(vWorld, vGeomNormal);
  vec3 diffuse = LIT_FLOOR(m * vShade / 256.0) * uLight.rgb / 256.0 * shadow;
  vec3 specular = floor(uLight.rgb * spec / 65536.0) * shadow;
  vec3 v = ambient + diffuse + specular;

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
  fragSlot = vec4(1.0 / 255.0, 0.0, 0.0, 1.0);
}
`;
