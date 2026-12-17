/**
 * Atmosphere shaders: the sky dome, horizon plane, stars, sun/moon discs
 * and cloud layer.
 *
 * The dome, horizon, cloud layer and an **untextured** disc still go through
 * the Gouraud path — the renderer computes the colour per vertex with its
 * integer evaluator and interpolates it across the span — so those shaders
 * only project a position and pass a vertex colour through. The colours
 * themselves are computed on the CPU in `render/atmosphere.ts` /
 * `render/clouds.ts`.
 *
 * The sun/moon discs instead sample their slot's texture (rule 6): a
 * `DISC_*` shader reads the map at the decoded sphere UV, feeds the **texel**
 * to the evaluator with the disc's shade, and alpha-blends it over the slot
 * colour for partly transparent texels. With no map the texture is the
 * expected 1×1 `0xff000000 + slot RGB` texel, so the same shader reproduces
 * the untextured look exactly.
 *
 * Attribute locations are fixed (`aPosition` 0, `aColour` 1, `aAlpha` 2,
 * `aUv` 3) so one vertex-array object serves every pass.
 */
import { MOON_SHADE_SCALE } from '../atmosphere';
import { PER_FRAME_GLSL } from '../gpu/uniforms';
import { AERIAL_GLSL } from './aerial';
import { OUTPUT_ENCODING_GLSL } from './outputEncoding';
import { SKY_GLSL } from './sky';
import { TONE_MAP_GLSL } from './toneMap';

/**
 * A sun/moon disc (rule 6, / →  → ).
 *
 *  gives each vertex the sphere UV (`u = w·lon/360`,
 * `v = h/2 ∓ (h/2)·lat/90`) and a shade — 255 for the sun, the phase field
 *  for the moon. The textured front end ( → )
 * fetches the texel with nearest/repeat, then computes
 * `evaluate(texel.RGB, shade, 0, 0)` — the texel is the material, so the same
 * haze and exposure apply — and, for 0 < alpha < 255, mixes it with the
 * vertex's evaluated slot colour by alpha (`alpha = 0` keeps the slot colour).
 *
 * The renderer evaluates the moon phase at every **vertex** and Gourauds the
 * result across each 4–18-segment facet; the reference's terminator is a
 * visible staircase of up to 6 px per row
 * ([moon-phase](../../../../the test notes)). VistaScape
 * keeps the decoded shade but evaluates it per **fragment** — the disc is 200+
 * px across at `moon_size 60`, so a per-fragment dot gives the same field as a
 * smooth sphere instead of 18 flat facets:
 *
 *   shade = floor(sqrt(max(dot(sun, n̂), 0)) · 255.9)  
 *   n̂     = normalize(fragmentWorld − discCentre)          the near surface
 *   sun   = uSunDir
 *
 * The colour uses the same integer arithmetic as `evaluate()` in
 * `render/atmosphere.ts` (ambient, then the shade-scaled diffuse, then the
 * sky-haze mix at the world origin, then the
 * exposure gain), so the phase changes brightness only through the sun term —
 * the moon's dark limb keeps the ambient/haze floor the reference shows.
 *
 * `uDiscEmissive` = 1 for the sun (shade 255, no normal needed), 0 for the
 * moon.
 */
export const DISC_VERTEX = `
precision highp float;

layout(location = 0) in vec3 aPosition;
layout(location = 3) in vec2 aUv;

out vec3 vWorld;
out vec2 vUv;

${PER_FRAME_GLSL}

void main() {
  vWorld = aPosition;
  vUv = aUv;
  gl_Position = uViewProj * vec4(aPosition, 1.0);
}
`;

export const DISC_FRAGMENT = `
precision highp float;
precision highp int;

in vec3 vWorld;
in vec2 vUv;
layout(location = 0) out vec4 fragColor;

// The slot map (level 0), nearest + repeat as the renderer's texel fetch.
uniform sampler2D uDiscTexture;
uniform vec2 uDiscTextureSize;
uniform vec3 uDiscCentre;
// The slot colour as the material, for the alpha blend (the implementation).
uniform vec3 uDiscMaterial;
// xyz = the sky-haze slot (0x19) lit like a material, w = the haze weight of
// the world origin (the implementation(0,0,0)).
uniform vec4 uDiscHaze;
// 1 = sun (emissive shade 255), 0 = moon (the decoded phase field).
uniform float uDiscEmissive;
// The disc's material slot (0x4d sun, 0x4f moon) for the flare index byte.
uniform float uDiscSlot;

${PER_FRAME_GLSL}

${TONE_MAP_GLSL}
${OUTPUT_ENCODING_GLSL}
${AERIAL_GLSL}

layout(location = 1) out vec4 fragSlot;

ivec3 evaluate(ivec3 material, int shade) {
  ivec3 sun = ivec3(uLight.xyz + 0.5);
  ivec3 ambient = ivec3(uAmbient.xyz + 0.5);
  ivec3 hazeColour = ivec3(uDiscHaze.xyz + 0.5);
  int haze = int(uDiscHaze.w + 0.5);
  int gain = int(uLight.w + 0.5);
  ivec3 out3;
  for (int c = 0; c < 3; c += 1) {
    int lit = (material[c] * ambient[c]) >> 8;
    lit += (((material[c] * shade) >> 8) * sun[c]) / 256;
    if (haze != 0) lit = (lit * 256 + hazeColour[c] * haze) / (haze + 256);
    out3[c] = clamp((lit * gain) / 128, 0, 255);
  }
  return out3;
}

void main() {
  // The disc UV is in texels (the implementation); normalise it for the sampler, whose
  // REPEAT wrap and NEAREST filter are the renderer's.
  vec4 texel = texture(uDiscTexture, vUv / uDiscTextureSize);
  ivec3 sampled = ivec3(floor(texel.rgb * 255.0 + 0.5));
  ivec3 material = ivec3(uDiscMaterial + 0.5);

  int shade = 255;
  if (uDiscEmissive < 0.5) {
    vec3 normal = normalize(vWorld - uDiscCentre);
    float d = max(dot(normal, normalize(uSunDir.xyz)), 0.0);
    shade = int(floor(sqrt(d) * ${MOON_SHADE_SCALE.toFixed(1)}));
  }

  int alpha = int(floor(texel.a * 255.0 + 0.5));
  ivec3 litTexel = evaluate(sampled, shade);
  ivec3 out3 = litTexel;
  if (alpha < 255) {
    ivec3 litSlot = evaluate(material, shade);
    out3 = (litTexel * alpha + litSlot * (255 - alpha)) / 255;
  }
#if AERIAL_PERSPECTIVE && !PHYSICAL_SKY
  // Enhanced aerial perspective at the world origin — the same point Classic
  // hazes the disc with (uDiscHaze.w is its weight). The sky-haze slot is the
  // disc's in-scatter colour, and the world origin keeps a body at infinity
  // from being extinguished by its literal 1.5e11 m distance. The physical
  // sky instead dims and reddens the sun through its light colour (uLight).
  out3 = ivec3(clamp(aerialPerspective(vec3(out3), vec3(0.0), uDiscHaze.xyz),
                     0.0, 255.0));
#endif
#if HDR_PIPELINE
  // A display colour: decoded to linear, the resolve's OETF restores it.
  fragColor = vec4(srgbToLinear(vec3(out3) / 255.0), 1.0);
#else
#if TONE_MAPPING
  fragColor = vec4(clamp(toneMap(vec3(out3) / 255.0), 0.0, 1.0), 1.0);
#else
  fragColor = vec4(vec3(out3) / 255.0, 1.0);
#endif
#endif
  fragSlot = vec4(uDiscSlot / 255.0, 0.0, 0.0, 1.0);
}
`;

/** A vertex-coloured triangle mesh (dome, horizon, discs). */
export const ATMOSPHERE_VERTEX = `
precision highp float;

layout(location = 0) in vec3 aPosition;
layout(location = 1) in vec3 aColour;

out vec3 vColour;
#if PHYSICAL_SKY
out vec3 vWorld;
#endif

${PER_FRAME_GLSL}

void main() {
  vColour = aColour;
#if PHYSICAL_SKY
  vWorld = aPosition;
#endif
  gl_Position = uViewProj * vec4(aPosition, 1.0);
}
`;

/**
 * The dome and horizon fragment. With \`PHYSICAL_SKY\` the dome
 * (\`uSkyPass\` = 1) takes the atmosphere model's radiance toward the fragment
 * instead of the slot colour, and the horizon plane (\`uSkyPass\` = 2) gets the
 * model's aerial perspective over its haze-free evaluated colour; both then
 * take the exposure gain like a lit colour.
 */
export const ATMOSPHERE_FRAGMENT = `
precision highp float;

in vec3 vColour;
#if PHYSICAL_SKY
in vec3 vWorld;
uniform float uSkyPass;
#endif
layout(location = 0) out vec4 fragColor;
layout(location = 1) out vec4 fragSlot;

${PER_FRAME_GLSL}

${SKY_GLSL}
${TONE_MAP_GLSL}
${OUTPUT_ENCODING_GLSL}

#if PHYSICAL_SKY
vec3 physicalAtmosphere(vec3 colour) {
#if HDR_PIPELINE
  // The vertex colour is display-encoded: lit in linear light like the
  // terrain. The sky's own radiance is already linear (uSkyParams.y = 1).
  colour = srgbToLinear(colour);
#endif
  float gain = uLight.w / 128.0;
  if (uSkyPass > 1.5) {
    // The evaluated colour is already gained: undo it for the in-scatter mix.
    vec3 lit = colour * 255.0 / max(gain, 1e-3);
    return aerialPhysical(lit, vWorld) * gain / 255.0;
  }
  if (uSkyPass > 0.5) {
    vec3 dir = normalize(vWorld - uCameraPos.xyz);
    return skyToScene(skyRadiance(dir)) * gain / 255.0;
  }
  return colour;
}
#endif

void main() {
#if PHYSICAL_SKY
  vec3 colour = physicalAtmosphere(vColour);
#if HDR_PIPELINE
  // physicalAtmosphere already works in linear light under HDR_PIPELINE.
  fragColor = vec4(hdrRadiance(colour), 1.0);
#else
#if TONE_MAPPING
  fragColor = vec4(toneMap(colour), 1.0);
#else
  fragColor = vec4(colour, 1.0);
#endif
#endif
#else
#if HDR_PIPELINE
  // A display colour: decoded to linear, the resolve's OETF restores it.
  fragColor = vec4(srgbToLinear(vColour), 1.0);
#else
#if TONE_MAPPING
  fragColor = vec4(toneMap(vColour), 1.0);
#else
  fragColor = vec4(vColour, 1.0);
#endif
#endif
#endif
  fragSlot = vec4(1.0 / 255.0, 0.0, 0.0, 1.0);
}
`;

/**
 * Enhanced-only cloud glint (A5): a Blinn-Phong highlight on the layer's
 * screen-space facet normal. The renderer's cloud specular is always zero, so
 * Classic never compiles this in (rule 7.4).
 *
 * Exponent 32 models rough cloud droplets (a broad sheen; the equivalent GGX
 * roughness is `sqrt(2 / (32 + 2)) ≈ 0.24`). The intensity is the fraction of
 * the exposure-scaled sun colour the mirror direction may add at full
 * alignment.
 */
export const CLOUD_SPECULAR_EXPONENT = 32;
export const CLOUD_SPECULAR_INTENSITY = 0.6;

/** The cloud layer: Gouraud colour plus an interpolated alpha (rule 7.4). */
export const CLOUD_VERTEX = `
precision highp float;

layout(location = 0) in vec3 aPosition;
layout(location = 1) in vec3 aColour;
layout(location = 2) in float aAlpha;

out vec3 vColour;
out float vAlpha;
#if !CLASSIC
out vec3 vWorld;
#endif

${PER_FRAME_GLSL}

void main() {
  vColour = aColour;
  vAlpha = aAlpha;
#if !CLASSIC
  vWorld = aPosition;
#endif
  gl_Position = uViewProj * vec4(aPosition, 1.0);
}
`;

/**
 * The cloud fragment (rule 7.4).
 *
 * Classic writes the per-vertex Gouraud colour verbatim — the renderer's
 * specular term is always zero, so no glint is added.
 *
 * Enhanced (A5) adds a Blinn-Phong glint on the layer's top face:
 *
 *   n     = screen-space facet normal, oriented +z (world up)
 *   v     = normalize(camera − fragment)           h = normalize(sun + v)
 *   glint = step(0, n·v) · I · (max(n·h, 0))^P · sunColour · gain/128
 *
 * with `I = CLOUD_SPECULAR_INTENSITY` and `P = CLOUD_SPECULAR_EXPONENT`. The
 * facing step keeps the underside of the layer (a camera below it) unlit by a
 * sky sun, which is what a top-face normal means. Every normalisation guards
 * its zero-length input (flat facet, camera on the fragment, sun exactly
 * opposite the view), so the term is finite at grazing angles and at the
 * half-vector singularity. Alpha (and so the composition) is unchanged: the
 * glint rides premultiplied by the same alpha blend.
 */
export const CLOUD_FRAGMENT = `
precision highp float;

in vec3 vColour;
in float vAlpha;
#if !CLASSIC
in vec3 vWorld;
#endif
layout(location = 0) out vec4 fragColor;
layout(location = 1) out vec4 fragSlot;

#if !CLASSIC
${PER_FRAME_GLSL}

const float CLOUD_SPECULAR_EXPONENT = ${CLOUD_SPECULAR_EXPONENT.toFixed(1)};
const float CLOUD_SPECULAR_INTENSITY = ${CLOUD_SPECULAR_INTENSITY.toFixed(2)};

vec3 cloudSpecular(vec3 world) {
  vec3 n = cross(dFdx(world), dFdy(world));
  float nLength = length(n);
  n = nLength > 1e-12 ? n / nLength : vec3(0.0, 0.0, 1.0);
  if (n.z < 0.0) n = -n;

  vec3 toCamera = uCameraPos.xyz - world;
  float cameraDistance = length(toCamera);
  vec3 viewDir = cameraDistance > 1e-6 ? toCamera / cameraDistance : vec3(0.0, 0.0, 1.0);

  vec3 sunDir = normalize(uSunDir.xyz);
  vec3 halfSum = sunDir + viewDir;
  float halfLength = length(halfSum);
  float nDotH = halfLength > 1e-6 ? max(dot(n, halfSum / halfLength), 0.0) : 0.0;
  float facing = step(0.0, dot(n, viewDir));
  vec3 sunColour = (uLight.xyz / 255.0) * (uLight.w / 128.0);
  return sunColour * (CLOUD_SPECULAR_INTENSITY * pow(nDotH, CLOUD_SPECULAR_EXPONENT) * facing);
}

#if CLOUD_DETAIL
/** The radial edge fade of the tiled Enhanced layer, in world metres. */
uniform vec2 uCloudFade;

float cloudEdgeFade(vec3 world) {
  float fadeDistance = length(world.xy - uCameraPos.xy);
  return 1.0 - smoothstep(uCloudFade.x, uCloudFade.y, fadeDistance);
}
#endif

${TONE_MAP_GLSL}
#endif
${OUTPUT_ENCODING_GLSL}

void main() {
  if (vAlpha <= 0.0) discard;
#if CLASSIC
  // The renderer's cloud glint is always zero (rule 7.4): the classic colour
  // is exactly what the CPU evaluator put in the vertex.
  fragColor = vec4(vColour, vAlpha);
#else
  fragColor = vec4(vColour + cloudSpecular(vWorld), vAlpha);
#endif
#if !CLASSIC
#if CLOUD_DETAIL
  // The tiled layer fades out before the outermost tile edge, so the repeated
  // 3 × 3 patches never show a boundary. Coverage, not colour, is faded.
  fragColor.a *= cloudEdgeFade(vWorld);
  if (fragColor.a <= 0.0) discard;
#endif
#endif
#if HDR_PIPELINE
  // A display colour: decoded to linear (the coverage alpha is untouched).
  fragColor.rgb = srgbToLinear(fragColor.rgb);
#else
#if TONE_MAPPING
  // Tone-map the colour only: the layer's alpha is its coverage, and touching
  // it would change how it composites.
  fragColor.rgb = toneMap(fragColor.rgb);
#endif
#endif
  // Clouds carry the cloud slot; it has no flare attributes by default, but
  // the mark also says "a scene span wrote this pixel" (never index 0).
  fragSlot = vec4(76.0 / 255.0, 0.0, 0.0, 1.0);
}
`;

/**
 * The three coverage levels of the decoded star splat, as the shader emits
 * them: `colour` multiplies the star RGB and `alpha` blends it over the sky.
 *
 * They are the sources the 2×2 box reduce sees — `0.875c` opaque, `0.75c` at
 * 50 % and `0.5c` at 25 % — which reduce to `(3c+h)/4`, `(2k+c+h)/4` and
 * `(3k+h)/4` with `h = c>>1` ('s full/half writes; see
 * `starQuadrantLevel` in `render/atmosphere.ts`).
 */
export const STAR_SPLAT = [
  { colour: 0.875, alpha: 1 },
  { colour: 0.75, alpha: 0.5 },
  { colour: 0.5, alpha: 0.25 },
] as const;

/**
 * Stars: GL points, 1 px or a 3×3 dot when antialiasing is on (rule 5).
 *
 * The decoded 3×3 source block averages into a 2×2 output block at
 * `floor(p) .. floor(p)+1`, whose darkest corner is at `round(p)` per axis
 * (`starBlockLocal`). `vStarLocal` carries that phase to the fragment.
 */
export const STAR_VERTEX = `
precision highp float;

layout(location = 0) in vec3 aPosition;
layout(location = 1) in vec3 aColour;
#if STAR_CATALOGUE
// Per-star magnitude size multiplier (render/starCatalogue.ts). Only the
// catalogue path supplies it; the procedural table keeps the uniform size.
layout(location = 4) in float aPointScale;
// The same antialias switch the fragment reads: the 2×2 splat path must keep
// its fixed point size, so the catalogue's per-star size applies only at 1×.
uniform float uAntialias;
#endif

uniform float uPointSize;
// Supersampled final renders: snap the dot's 2×2 output block to the output
// pixel grid. The frame/tile size and origin are the *drawing* viewport's; the
// output size is the reduced frame's (uStarOutput = drawing / uStarScale).
uniform vec2 uStarFrame;
uniform vec2 uStarOrigin;
uniform vec2 uStarOutput;
uniform float uStarScale;
uniform float uStarAnchor;

out vec3 vColour;
out vec2 vStarLocal;

${PER_FRAME_GLSL}

void main() {
  vColour = aColour;
  vec4 clip = uViewProj * vec4(aPosition, 1.0);
  // Output-space position (pixels, edge-based): x from the left, y top-down.
  vec2 drawing = (clip.xy / clip.w * 0.5 + 0.5) * uStarFrame + uStarOrigin;
  float outX = drawing.x / uStarScale;
  float outYTop = uStarOutput.y - drawing.y / uStarScale;
  // The block phase: which half of the 2×2 output block is nearest the star
  // (round half up, the renderer's trunc(2p) + even-grid reduce).
  vStarLocal = step(vec2(0.5), fract(vec2(outX, outYTop)));
  if (uStarAnchor > 0.5) {
    // Centre the 2×2 output block on the star: the point is 2·scale drawing
    // pixels wide, so each quadrant is exactly one output pixel.
    vec2 centreTop = vec2(floor(outX), floor(outYTop)) + 1.0;
    vec2 centreDrawing = vec2(centreTop.x, uStarOutput.y - centreTop.y) * uStarScale;
    vec2 centreLocal = centreDrawing - uStarOrigin;
    gl_Position = vec4((centreLocal / uStarFrame * 2.0 - 1.0) * clip.w, clip.z, clip.w);
    gl_PointSize = 2.0 * uStarScale;
  } else {
    gl_Position = clip;
#if STAR_CATALOGUE
    // Magnitude-driven size. The antialiased 2×2 splat above stays fixed, and
    // the AA-on 1× point keeps its 2 px block, so the decoded coverage rules
    // are unchanged; the catalogue size only changes the AA-off point.
    gl_PointSize = uAntialias > 0.5 ? uPointSize : uPointSize * aPointScale;
#else
    gl_PointSize = uPointSize;
#endif
  }
}
`;

/**
 * The star dot. With antialiasing the renderer writes a **2×2 block** whose
 * pixels take three levels (measured on the render fixtures):
 *
 *   nearest corner   (3c + h)/4   h = c>>1
 *   the two adjacent (2k + c + h)/4   k = the sky behind
 *   the diagonal     (3k + h)/4
 *
 * The nearest corner is the quadrant `vStarLocal` picks, not always the
 * sprite's top-left: the 2×2 output block spans `floor(p)..floor(p)+1` and its
 * darkest corner sits at `round(p)` per axis.
 */
export const STAR_FRAGMENT = `
precision highp float;

in vec3 vColour;
in vec2 vStarLocal;
uniform float uAntialias;

${PER_FRAME_GLSL}

${TONE_MAP_GLSL}
${OUTPUT_ENCODING_GLSL}

layout(location = 0) out vec4 fragColor;
layout(location = 1) out vec4 fragSlot;

void main() {
  vec3 colour = vColour;
  float alpha = 1.0;
  if (uAntialias > 0.5) {
    vec2 q = floor(gl_PointCoord * 2.0);
    float d = abs(q.x - vStarLocal.x) + abs(q.y - vStarLocal.y);
    if (d < 0.5) {
      colour = vColour * ${STAR_SPLAT[0].colour.toFixed(3)};
    } else if (d < 1.5) {
      colour = vColour * ${STAR_SPLAT[1].colour.toFixed(3)};
      alpha = ${STAR_SPLAT[1].alpha.toFixed(3)};
    } else {
      colour = vColour * ${STAR_SPLAT[2].colour.toFixed(3)};
      alpha = ${STAR_SPLAT[2].alpha.toFixed(3)};
    }
  }
#if HDR_PIPELINE
  // A display colour: decoded to linear (the coverage alpha is untouched).
  fragColor = vec4(srgbToLinear(colour), alpha);
#else
#if TONE_MAPPING
  // The star colour is tone-mapped; its coverage alpha is not.
  fragColor = vec4(toneMap(colour), alpha);
#else
  fragColor = vec4(colour, alpha);
#endif
#endif
  fragSlot = vec4(1.0 / 255.0, 0.0, 0.0, 1.0);
}
`;
