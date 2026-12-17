/**
 * Terrain shaders.
 *
 * The vertex shader is the whole geometry model: it reads the int16 height
 * from the tile array, applies the non-destructive vertical scale
 * (terrain.md rule 2, port improvement), builds the heightfield normal from
 * central differences and projects with the renderer's pinhole matrix
 * (`camera.ts`). No vertex data is uploaded per landscape — only the chunk's
 * local 65×65 grid, shared by every chunk.
 *
 * Waves displace the water: a water corner (colour-map slot 0x33–0x37)
 * gets the precomputed wave height added to its z before projection
 * (docs/architecture.md rules 1–3, 8). The height field is precomputed per
 * grid sample by the kernel because the ring function's float32 truncation at
 * `d ≈ 1e7` cannot be reproduced in GLSL.
 *
 * The fragment shader is a per-pixel combine, not a placeholder: the kernel's
 * colour map gives the base slot colour, the shade map the leaf shade, the
 * ground texture multiplies it, and the atmosphere adds haze/exposure.
 * The colour bands, the strata and the cliff re-pick all live in the kernel
 * (`coloring.rs`), so the shader only samples and blends.
 *
 * Ground texture uv: the vertex stage builds the renderer's planar
 * world-space uv with the slot's Deformation jitter (docs/architecture.md rule 4) and
 * the colour fragment samples the slot's size-class array at the cell's mip
 * level, multiplying the shaded colour by the texel.
 *
 * The **subdivision** (docs/architecture.md rules 5 and 7): the fine mesh
 * draws `uSubdiv` sub-quads per grid cell, the height is sampled bilinearly at
 * the fractional grid point, a subdivision midpoint gets the surface-detail z
 * kick and (HorizontalDeformation) an x/y jitter, and the normal becomes a
 * finite difference over one sub-cell. `uSubdiv = 1` (the coarse mesh) takes
 * the integer fast path.
 *
 * The fine mesh also re-picks the colour slot per leaf (docs/architecture.md rule 4):
 * the cliff pass tests the rasterized facet's own slope instead of the cell
 * corners', and the snow/under-tree/bare zone picker runs at the leaf's
 * displaced elevation, so the surface-detail geometry shows through the colour
 * as well as the shading. The coarse mesh keeps the cell's slot.
 */
import { PER_FRAME_GLSL } from '../gpu/uniforms';
import { AMBIENT_GLSL, AMBIENT_TERM_GLSL } from './ambient';
import { AERIAL_GLSL } from './aerial';
import { CLOUD_SHADOW_GLSL } from './clouds3d';
import { HORIZON_SHADOW_GLSL, SHADOW_SAMPLE_GLSL } from './shadow';
import { MATERIAL_SPLAT_GLSL } from './materialSplat';
import { SURFACE_GLSL } from './surface';
import { TEXEL_BLEND_GLSL } from './texelBlend';
import { WATER_FRAGMENT_GLSL, WATER_UNIFORMS_GLSL, WATER_VERTEX_GLSL } from './water';
import { OUTPUT_ENCODING_GLSL } from './outputEncoding';
import { TONE_MAP_GLSL } from './toneMap';

/**
 * The coarse chunk mesh's per-cell RenderRange and bounding-box gate
 * (terrain.md rule 4).
 *
 * The renderer culls cells in its sweep; the adaptive detail mesh does the same
 * while it builds, but the coarse 65×65 chunk mesh draws whole 64×64 chunks
 * (it shares one index buffer per chunk), so it cannot cull a chunk that
 * straddles the range or the box boundary per cell. The cell a
 * fragment belongs to is already derived here for the colour picks, so the gate
 * runs in the fragment stage: `cellKept` reproduces `renderRange.ts`'s
 * `inRenderRange`/`cellRenderDistance` and the box's half-open cell interval,
 * and the fragment discards the cell when it is outside. The renderer's
 * `visibleChunks` stays a cheap pre-pass that only removes chunks which cannot
 * hold a kept cell.
 *
 * Compiles to nothing on the adaptive mesh (`MESH`), whose builder already
 * culled per cell — re-testing a leaf's rounded cell there could drop a leaf
 * that straddles the boundary and leave a hole.
 */
export const RENDER_RANGE_GLSL = `#if !MESH
// RenderRange (0 = off, ≥ 1 a far limit, ≤ −1 a near cull) and the bounding
// box (cell corners, sorted; x0/y0 inclusive, x1/y1 exclusive).
uniform float uRenderRange;
uniform ivec4 uBBox;
uniform float uBBoxOn;

// Keep the cell (col, row)? The distance is camera → the cell's (col,row)
// corner at its scaled height — the renderer's near corner, the same metric
// the detail builder's per-cell cull uses (renderRange.ts \`cellRenderDistance\`).
bool cellKept(ivec2 cell) {
  if (uBBoxOn > 0.5) {
    if (cell.x < uBBox.x || cell.x >= uBBox.z || cell.y < uBBox.y || cell.y >= uBBox.w) {
      return false;
    }
  }
  if (uRenderRange != 0.0) {
    vec3 corner = vec3(
      float(cell.x) * uGridParams.x,
      float(cell.y) * uGridParams.y,
      float(heightAt(cell)) * uTerrainLines.w
    );
#if WATER_REFLECTION
    // The reflection pass draws from the mirrored eye; the range belongs to the
    // real camera (uReflectCamera.w is 0 outside that pass).
    vec3 rangeCamera = uReflectCamera.w > 0.5 ? uReflectCamera.xyz : uCameraPos.xyz;
#else
    vec3 rangeCamera = uCameraPos.xyz;
#endif
    float d = distance(rangeCamera, corner);
    if (uRenderRange >= 1.0 && d > uRenderRange) return false;
    if (uRenderRange <= -1.0 && d < -uRenderRange) return false;
  }
  return true;
}
#endif`;

/** Re-exported: the smooth surface lives in `surface.ts` (the depth pass embeds it too). */
export { SURFACE_GLSL };

export const TERRAIN_VERTEX = `
precision highp float;
precision highp int;
// Integer sampler types have no default precision in GLSL ES 3.00.
precision highp isampler2DArray;
precision highp usampler2DArray;
precision highp usampler2D;
// uWave is shared with the fragment stage, which declares sampler2D highp;
// a uniform's precision must match across stages, and strict drivers
// (AMD/ANGLE) refuse to link the vertex default (lowp) against it.
precision highp sampler2D;

// xy: local (col, row) inside the chunk; z: 1 on a LOD skirt vertex.
in vec3 aGrid;
// The adaptive detail mesh (MESH): world position, zone-picker elevation, the
// vertex's interpolated irregularity value and the leaf's subdivision factor
// (detailMesh.ts).
in vec3 aPos;
in float aZone;
in float aNoise;
in float aSubdiv;
// The leaf triangle's own facet normal (docs/architecture.md rule 4). Flat: each leaf
// is shaded from its triangle's normal.
in vec3 aLeafNormal;
#if SMOOTH_SHADING
// The per-vertex smooth normal of the **displaced** detail mesh
// (detailMesh.ts smoothVertexNormals): the average of the incident leaf
// facets, kicks and jitter included. Smooth-shading builds only — the buffer
// is uploaded beside the mesh and bound only in the MESH draws.
in vec3 aSmoothNormal;
#endif
// The leaf triangle's water class (detailMesh.ts \`waterClass\`): 0 land, 0x32 a
// beach candidate, 0x33–0x37 the water slot picked from its tilt —
// packed with the leaf quad's **self-shadow magnitude** (tri-1's
// three-corner average, 0..31) in its low 5 bits: \`class·32 + shadow\`
// (\`packLeafWater\`; both are exact integers, so the decode is bit-exact).
in float aLeafWater;
// The leaf quad's valley term [0xe] (leafFields.ts), flat per leaf.
in float aValley;
// The triangle's two specular terms — R·V and the water
// sky-reflection facing — computed once per triangle in
// detailMesh.ts from its facet normal and the view from corner 1, packed into
// one float: \`spec·512 + facing\` with \`spec = round(32767·R·V)\` and
// \`facing = round(511·f)\` (\`packSpecular\`, < 2^24 so the packed integer is
// exact in an f32). Flat: the renderer shades the quad once and speculars each
// triangle once, so a whole-cell facet gets one value, not a per-pixel one.
in float aLeafSpec;

uniform vec2 uChunkOrigin;
// How far a skirt vertex hangs below its edge sample (preview LOD only).
uniform float uSkirtDepth;
#if CONTINUOUS_LOD
// Enhanced continuous LOD: world-space radii of the geomorph band. A degenerate band (y <= x) disables the morph, which is what Classic,
// the flag-off path and the final render's coarse backdrop supply.
uniform vec2 uLodMorph;
#endif
// Sub-quads per grid cell: 1 = the coarse mesh (no detail), 2 or 4 = the fine
// mesh. Shared with the fragment stage, which scales the cell diagonal.
uniform float uSubdiv;
uniform vec2 uGridMax;
uniform ivec2 uTiles;
uniform int uTileSize;
uniform isampler2DArray uHeights;
uniform usampler2DArray uColorMap;
// One wave height per grid sample, 0 where the waves are off.
uniform sampler2D uWave;
uniform float uWavesOn;
// 256 × 1 RGBA32UI: r = layer, g = size class, b = Deformation (u16), a = on.
uniform usampler2D uTexIndex;

${PER_FRAME_GLSL}
${WATER_UNIFORMS_GLSL}
${WATER_VERTEX_GLSL}

out vec3 vWorld;
out vec3 vNormal;
#if SMOOTH_SHADING
// The detail mesh's displaced smooth vertex normal (aSmoothNormal); the
// coarse paths never write it and the fragment shades them from vNormal.
out vec3 vSmoothNormal;
#endif
out float vElevation;
#if SMOOTH_TERRAIN
#if SHADOW_MAPS
// The shadow receiver: the smooth surface's height at this vertex's x/y,
// without waves, kicks or LOD morph (the depth pass's caster surface).
out float vShadowZ;
#endif
#endif
// Planar world-space texture uv (world units; the fragment divides by 2^L).
out vec2 vTexUv;
// MESH only: the interpolated zone-picker elevation and the leaf's flat values.
out float vZoneZ;
// Enhanced (CONTINUOUS_LOD) interpolates a per-grid-point value; Classic keeps
// the per-leaf value, flat across the leaf (detailMesh.ts smoothNoise).
#if CONTINUOUS_LOD
out float vNoise;
#else
flat out float vNoise;
#endif
flat out float vSubdiv;
flat out vec3 vLeafNormal;
flat out float vLeafWater;
flat out float vValley;
flat out float vLeafShadow;
flat out float vLeafSpec;
flat out float vLeafGlint;
#if BLINN_PHONG && MESH
// Enhanced only: the Blinn-Phong half vector needs the leaf triangle's view
// separately from the packed R·V. It is flat, taken from the triangle's
// provoking corner, so a 25 m facet keeps one view direction exactly like the
// Classic term (a per-fragment view would pick the highlight up pixel by
// pixel).
flat out vec3 vLeafView;
#endif

int heightAt(ivec2 c) {
  c = clamp(c, ivec2(0), ivec2(uGridMax));
  ivec2 tile = c / uTileSize;
  ivec2 local = c - tile * uTileSize;
  int layer = tile.y * uTiles.x + tile.x;
  return texelFetch(uHeights, ivec3(local, layer), 0).r;
}

uint slotAt(ivec2 c) {
  c = clamp(c, ivec2(0), ivec2(uGridMax));
  ivec2 tile = c / uTileSize;
  ivec2 local = c - tile * uTileSize;
  int layer = tile.y * uTiles.x + tile.x;
  return texelFetch(uColorMap, ivec3(local, layer), 0).r;
}

// The grid-point hash the value noise is built from. Zero maps to
// the constants 0x7b / 0xea (the same hash the fragment's warp uses).
uint positionHash(int a, int b) {
  uint ua = a == 0 ? 0x7bu : uint(a);
  uint ub = b == 0 ? 0xeau : uint(b);
  return ((0x499602D2u / ua) ^ (0xEDAEC6B1u / ub)) * 0xB7E7759u;
}

// The per-grid-point value noise in [-0.5, 0.5).
float valueNoise(int a, int b) {
  return (float(positionHash(a, b) & 0xffffu) - 32768.0) * 1.52587890625e-5;
}

// One LCG step, then the byte at bits 16..23 as -128..127.
float randS8(uint seed) {
  uint s = seed * 0x41C64E6Du + 0x3039u;
  return float(int((s >> 16) & 0xffu) - 0x80);
}

// The subdivision level of a fine sample along one axis: 0 at a grid corner,
// 1 at a cell midpoint, 2 at a quarter point — the recursion depth that
// created it (docs/architecture.md rule 5).
int fineLevel(int k) {
  return (k & 3) == 0 ? 0 : ((k & 1) == 0 ? 1 : 2);
}

// trunc(d / 4) toward zero (C integer division; 0 for 0..3, 25 at 100).
int deformK(int deform) {
  return deform >= 0 ? deform / 4 : -((-deform) / 4);
}

// Water corners are colour-map slots 0x33–0x37 (docs/architecture.md rule 1).
float waveAt(ivec2 c) {
  if (uWavesOn < 0.5) return 0.0;
  uint slot = slotAt(c);
  if (slot < 0x33u || slot > 0x37u) return 0.0;
  return texelFetch(uWave, clamp(c, ivec2(0), ivec2(uGridMax)), 0).r;
}

// The height at a fractional grid point, bilinearly interpolated. At an
// integer point the weights are exactly 1 and 0, so the coarse mesh keeps the
// integer heightAt result bit for bit.
float heightSample(vec2 g) {
  vec2 gc = clamp(g, vec2(0.0), uGridMax);
  ivec2 c0 = ivec2(floor(gc));
  ivec2 c1 = c0 + ivec2(1);
  vec2 f = gc - vec2(c0);
  float scale = uTerrainLines.w;
  float h00 = float(heightAt(c0)) * scale + waveAt(c0);
  float h10 = float(heightAt(ivec2(c1.x, c0.y))) * scale + waveAt(ivec2(c1.x, c0.y));
  float h01 = float(heightAt(ivec2(c0.x, c1.y))) * scale + waveAt(ivec2(c0.x, c1.y));
  float h11 = float(heightAt(c1)) * scale + waveAt(c1);
  return mix(mix(h00, h10, f.x), mix(h01, h11, f.x), f.y);
}

${SURFACE_GLSL}

#if CONTINUOUS_LOD
// One grid corner's height with the water displacement, the same value
// heightSample makes the coarse mesh use at that corner.
float gridHeightAt(ivec2 c) {
  return float(heightAt(c)) * uTerrainLines.w + waveAt(c);
}

// The step-4 coarse surface's height at a fractional grid point. This mirrors
// the coarse index buffer's two triangles (c0,c1,c3) / (c3,c2,c0) on the
// c0–c3 diagonal, not a bilinear patch. At morph = 1 every step-1 vertex lies
// on the coarse triangle, so the topology swap is geometrically seamless.
// The CPU reference is terrainLod.ts's coarseHeightAt; the unit tests pin the
// two together.
float coarseHeightSample(vec2 g) {
  vec2 gc = clamp(g, vec2(0.0), uGridMax);
  vec2 base = floor(gc * 0.25) * 4.0;
  // The chunk vertices clamp to uGridMax, so when a grid edge is not a
  // multiple of 4 the last coarse cell is narrower than 4: its far corner is
  // the clamped one and the fraction spans the shortened cell.
  vec2 far = min(base + vec2(4.0), uGridMax);
  vec2 f = (gc - base) / max(far - base, vec2(1e-6));
  ivec2 c0 = ivec2(base);
  ivec2 c1 = ivec2(far.x, base.y);
  ivec2 c2 = ivec2(base.x, far.y);
  ivec2 c3 = ivec2(far);
  float h00 = gridHeightAt(c0);
  float h10 = gridHeightAt(c1);
  float h01 = gridHeightAt(c2);
  float h11 = gridHeightAt(c3);
  if (f.x >= f.y) return h00 + f.x * (h10 - h00) + f.y * (h11 - h10);
  return h00 + f.y * (h01 - h00) + f.x * (h11 - h01);
}
#endif

void main() {
#if MESH
  // The adaptive detail mesh carries its own positions: the quadtree already
  // applied the vertical scale, the waves and every subdivision kick/jitter
  // (detailMesh.ts), so the vertex stage only rebuilds the frame's varying
  // values from them.
  vec3 world = aPos;
  vec2 g = world.xy / uGridParams.xy;
  float h = world.z;
  float sub = 1.0 / max(aSubdiv, 1.0);
  vZoneZ = aZone;
  vNoise = aNoise;
  vSubdiv = aSubdiv;
  vLeafNormal = aLeafNormal;
#if SMOOTH_SHADING
  vSmoothNormal = aSmoothNormal;
#endif
#if BLINN_PHONG
  vLeafView = normalize(uCameraPos.xyz - aPos);
#endif
  // Unpack the two packed NF1 slots (detailMesh.ts): the water/beach class
  // carries the quad's self-shadow in its low 5 bits, and the specular float
  // carries R·V (15 bits) and the sky facing (9 bits). Both decodes are exact —
  // the classes are small integers and the packed specular is < 2^24.
  float leafWaterClass = floor(aLeafWater * (1.0 / 32.0));
  vLeafWater = leafWaterClass;
  vLeafShadow = aLeafWater - leafWaterClass * 32.0;
  float specQ = floor(aLeafSpec * (1.0 / 512.0));
  vLeafSpec = specQ / 32767.0;
  vLeafGlint = (aLeafSpec - specQ * 512.0) / 511.0;
  vValley = aValley;
#else
  vec2 g = min(aGrid.xy + uChunkOrigin, uGridMax);
  // The derived grid already has the sea level applied, so only the
  // non-destructive vertical scale is left here. The finite difference spans
  // one sub-cell, so the fine facets shade (docs/architecture.md rule 7).
  float sub = 1.0 / uSubdiv;
#if SMOOTH_TERRAIN
  // The smooth sub-cell surface (terrainSurface.ts): value and analytic
  // gradient. The low tier keeps the bilinear heights (uSurface.w).
  vec3 surf = surfaceSample(g);
  float h = uSurface.w > 0.5 ? heightSample(g) : surf.x;
#else
  float h = heightSample(g);
#endif
  vec3 world = vec3(g.x * uGridParams.x, g.y * uGridParams.y, h);
#if CONTINUOUS_LOD
  // Enhanced continuous LOD. The factor must depend only on the world
  // position, never on the chunk: two chunks sharing an edge then compute the
  // same value and cannot split it. A degenerate band (uLodMorph.y <= x)
  // leaves the mesh untouched, which is the final render's coarse backdrop.
  if (uLodMorph.y > uLodMorph.x) {
    float lodMorph = smoothstep(
      uLodMorph.x,
      uLodMorph.y,
      distance(world, uCameraPos.xyz)
    );
    if (lodMorph > 0.0) {
      h = mix(h, coarseHeightSample(g), lodMorph);
      world.z = h;
    }
  }
#endif
#endif
  ivec2 c = ivec2(g + 0.5);

#if SMOOTH_TERRAIN
#if MESH
  vec3 surf = surfaceSample(g);
#endif
  // The analytic normal of the smooth surface (per grid unit → per metre).
  vec3 n = surfaceNormal(surf);
#else
  float hl = heightSample(g - vec2(sub, 0.0));
  float hr = heightSample(g + vec2(sub, 0.0));
  float hd = heightSample(g - vec2(0.0, sub));
  float hu = heightSample(g + vec2(0.0, sub));

  // Heightfield normal n = normalize(-dz/dx, -dz/dy, 1). NOTE: the difference
  // spans sub grid units but divides by the full cell spacing, so on
  // subdivided leaves/facets the slope is flattened by the subdivision factor
  // — harmless for its consumers (the triplanar weights, Gouraud, and the
  // coarse mesh's smooth shade, where sub is 1), and the displaced detail
  // mesh shades from aSmoothNormal instead under SMOOTH_SHADING.
  vec3 n = normalize(vec3(
    (hl - hr) / (2.0 * uGridParams.x),
    (hd - hu) / (2.0 * uGridParams.y),
    1.0
  ));
#endif

#if !MESH
  // Surface-detail noise (docs/architecture.md rule 5): a subdivision midpoint — a fine
  // sample that is not a grid corner — gets a z kick
  //   dz = rand_s8(hash) · T[parent] · edge · amp / 250000      (amp = 1)
  // and, with HorizontalDeformation on, an x/y jitter
  //   d = rand_s8(ftol(hash · 0.9864213579)) · edge / 750
  // The midpoint at level L was created by splitting a quad at recursion depth
  // parent = L − 1, so it takes that depth's gain and that quad's edge (the
  // first split of a 30 m cell kicks ±1.5 m and jitters ±5.1 m). The
  // per-corner roughness attribute (amp) is 100 in every reference scene, so
  // it stays 1.
  if (uSubdiv > 1.5 && uQuality.w > 0.5) {
    ivec2 fi = ivec2(aGrid.xy * 4.0 + 0.5);
    int level = max(fineLevel(fi.x), fineLevel(fi.y));
    if (level > 0) {
      // The seed is the split quad's corner position hash (rule 5), so every
      // midpoint of one quad moves together.
      int quadSize = 4 >> (level - 1);
      ivec2 quad = (fi / quadSize) * quadSize;
      uint seed = positionHash(quad.x, quad.y);
      int parent = level - 1;
      float edge = uGridParams.x / exp2(float(parent));
      // uDetail is T[0..2]; T[3] would need S = 8, and .w is std140 padding.
      float gain = uDetail[parent];
      float kick = randS8(seed) * gain * edge / 250000.0;
#if SMOOTH_TERRAIN
      // Slope-damped kick (the steep-face mask of terrainSurface.ts).
      kick *= surfaceKickScale(surf);
#endif
      world.z += kick;
      if (uQuality.z > 0.5) {
        // A midpoint shifts x and y by the same scalar jitter.
        float j = randS8(uint(float(seed) * 0.9864213579)) * edge / 750.0;
        world.xy += vec2(j);
#if SMOOTH_TERRAIN
        // Tangential jitter: the moved vertex re-samples the surface.
        vec2 moved = g + vec2(j) / uGridParams.xy;
        world.z += (uSurface.w > 0.5 ? heightSample(moved) - heightSample(g)
                                     : surfaceSample(moved).x - surf.x);
#endif
      }
    }
  }

  // A skirt keeps the edge's shading and drops straight down.
  world.z -= aGrid.z * uSkirtDepth;
#endif

  // Texture uv (docs/architecture.md rule 4): the map is projected from above, one texel
  // per world unit at level 0, plus a per-grid-point noise jitter of
  // trunc(deform/4) world units so visible tiling breaks up. The fragment
  // divides by 2^L for the cell's mip level.
  if (uTextureParams.w < 0.5) {
    vTexUv = world.xy;
  } else {
    ivec2 tcell = ivec2(floor(world.xy / vec2(uGridParams.x, uGridParams.y)));
    uvec4 entry = texelFetch(uTexIndex, ivec2(int(slotAt(c)), 0), 0);
    // The index stores the i16 Deformation as u16; sign-extend it back.
    int deform = entry.a != 0u ? int(entry.b) : 0;
    if (deform >= 32768) deform -= 65536;
    float k = float(deformK(deform));
    vTexUv = k * vec2(valueNoise(tcell.x, tcell.y), valueNoise(tcell.y, tcell.x)) + world.xy;
  }

#if FFT_WAVES && MESH && CONTINUOUS_LOD
  // Enhanced FFT waves displace the detail mesh's deep-water vertices.
  world.z += oceanDisplacement(world.xy);
#endif
#if SMOOTH_TERRAIN
#if SHADOW_MAPS
  // R4b: the shadow receiver on the depth pass's caster surface at the
  // vertex's (jittered) x/y, the waves taken back out.
  vec2 gs = world.xy / uGridParams.xy;
#if MESH
  float zs = uSurface.w > 0.5 ? heightSample(gs) : surf.x;
#else
  float zs = uSurface.w > 0.5 ? heightSample(gs) : surfaceSample(gs).x;
#endif
  ivec2 w0 = ivec2(floor(gs));
  vec2 wf = gs - vec2(w0);
  vShadowZ = zs - mix(mix(waveAt(w0), waveAt(w0 + ivec2(1, 0)), wf.x),
                      mix(waveAt(w0 + ivec2(0, 1)), waveAt(w0 + ivec2(1, 1)), wf.x), wf.y);
#endif
#endif
  vWorld = world;
  vNormal = n;
  vElevation = h;
  gl_Position = uViewProj * vec4(world, 1.0);
}
`;

export const TERRAIN_FRAGMENT = `
precision highp float;
precision highp int;
// The RenderRange gate fetches the cell's corner height (below).
precision highp isampler2DArray;

in vec3 vWorld;
in vec3 vNormal;
in float vElevation;

uniform vec3 uColorLow;
uniform vec3 uColorMid;
uniform vec3 uColorHigh;

#if !MESH
uniform vec2 uGridMax;
uniform ivec2 uTiles;
uniform int uTileSize;
uniform isampler2DArray uHeights;

int heightAt(ivec2 c) {
  c = clamp(c, ivec2(0), ivec2(uGridMax));
  ivec2 tile = c / uTileSize;
  ivec2 local = c - tile * uTileSize;
  int layer = tile.y * uTiles.x + tile.x;
  return texelFetch(uHeights, ivec3(local, layer), 0).r;
}
#endif

${PER_FRAME_GLSL}

${SHADOW_SAMPLE_GLSL}
${TONE_MAP_GLSL}
${OUTPUT_ENCODING_GLSL}
${AERIAL_GLSL}

${RENDER_RANGE_GLSL}

layout(location = 0) out vec4 fragColor;
// The material slot (COLOR_ATTACHMENT1): the renderer 24-bit framebuffer's
// index byte, read by the per-slot flare pass (render/flare.ts).
// This placeholder pass has no colour map, so there is no slot.
layout(location = 1) out vec4 fragSlot;

void main() {
#if !MESH
  // The renderer culls cells, not chunks: this white/colour-only pass has
  // no colour map yet, so it derives the cell from the world position and
  // tests it exactly like the terrain-color pass below.
  vec2 g = vWorld.xy / vec2(uGridParams.x, uGridParams.y);
  ivec2 cell = clamp(ivec2(floor(g)), ivec2(0), ivec2(uGridMax) - ivec2(1));
  if (!cellKept(cell)) discard;
#endif

  float treeLine = uTerrainLines.x;
  float snowLine = uTerrainLines.y;
  vec3 base = vElevation < treeLine
    ? uColorLow
    : (vElevation < snowLine ? uColorMid : uColorHigh);
#if HDR_PIPELINE
  base = decodeAlbedo(base);
#endif

  vec3 sun = normalize(uSunDir.xyz);
  float lambert = max(dot(normalize(vNormal), sun), 0.0);
  // Placeholder only: shown for the frame or two before the kernel maps
  // arrive. The real evaluator is TERRAIN_COLOR_FRAGMENT. A shadow map
  // attenuates the direct fraction (0.65) only; the 0.35 ambient stays.
  float light = 0.35 + 0.65 * lambert * shadowVisibility(vWorld, normalize(vNormal));
  vec3 colour = base * light;

#if AERIAL_PERSPECTIVE
  // Enhanced: the Classic placeholder has no haze term, so this only adds the
  // aerial-perspective blend (there is nothing to replace, and no double
  // haze). The evaluator works in 0..255; the placeholder is 0..1.
  colour = aerialPerspective(colour * 255.0, vWorld, uHazeColour.rgb) / 255.0;
#endif

#if HDR_PIPELINE
  // Linear radiance; the resolve pass (render/post.ts) applies the curve.
  fragColor = vec4(hdrRadiance(colour), 1.0);
#else
#if TONE_MAPPING
  // Enhanced: roll the highlight off before the display clamp.
  fragColor = vec4(clamp(toneMap(colour), 0.0, 1.0), 1.0);
#else
  fragColor = vec4(clamp(colour, 0.0, 1.0), 1.0);
#endif
#endif
  fragSlot = vec4(1.0 / 255.0, 0.0, 0.0, 1.0);
}
`;

/**
 * The colouring & lighting fragment shader (docs/architecture.md rule 4,
 * docs/architecture.md rules 2–9).
 *
 * Per fragment it recovers the leaf triangle from the interpolated world
 * position (the mesh's fixed c0–c3 diagonal), fetches the cell's four corner
 * slots and shadow flags, blends the corner colours the way the renderer
 * interpolates the slot field, re-picks the cliff slot at sub-cell resolution
 * (by slope or strata), and evaluates ambient + diffuse + Phong with the
 * self-shadow penumbra, haze and the exposure gain.
 *
 * Water (docs/architecture.md rules 1–5, 8): a leaf triangle whose
 * corners are water slots is coloured by the water slot the *undisplaced*
 * triangle's tilt picks (water1 flat … water5 waterfalls, ), and the
 * wave height is added to its four corners before the shading normals are
 * rebuilt, so waves change the water's shading as well as its geometry.
 *
 * Ground texture (docs/architecture.md rule 4): the cell's slot picks a
 * layer in one of four size-class arrays, the per-cell mip level comes from
 * the same expression as the renderer's (`7 − clamp(ftol(ratio^¼), 0, 7)`),
 * and the texel replaces the material before lighting, as on houses, textured
 * tree billboards and the Sun/Moon disc (measured on the under-tree probe).
 *
 * The two colour switches of the same sweep (rules 9–10):
 * **Blend** drops the land colour to the flat per-triangle slot colour, and
 * **Gouraud** shades with the interpolated sub-cell normal and the interpolated
 * corner colour (which makes Blend a no-op, as rule 9 requires).
 */
export const TERRAIN_COLOR_FRAGMENT = `
precision highp float;
precision highp int;
precision highp isampler2DArray;
precision highp usampler2DArray;
precision highp usampler2D;
precision highp sampler2D;
precision highp sampler2DArray;

in vec3 vWorld;
// The sub-cell normal from the vertex stage (Gouraud and the fine mesh).
in vec3 vNormal;
#if SMOOTH_SHADING
// The detail mesh's displaced smooth vertex normal (MESH only; the coarse
// paths' smooth shade comes from vNormal).
in vec3 vSmoothNormal;
#endif
#if SMOOTH_TERRAIN
#if SHADOW_MAPS
in float vShadowZ;
#endif
#endif
in vec2 vTexUv;
#if MESH
// The adaptive detail mesh: the interpolated zone-picker elevation (base +
// the per-leaf dither), the interpolated per-point irregularity and the leaf's
// subdivision factor.
in float vZoneZ;
#if CONTINUOUS_LOD
in float vNoise;
#else
flat in float vNoise;
#endif
flat in float vSubdiv;
flat in vec3 vLeafNormal;
flat in float vLeafWater;
// The valley term d: snow tests h - d, under-tree/bare h + d.
flat in float vValley;
// The quad's penumbra magnitude (tri-1's three corners, flat over the quad)
// and the triangle's specular terms (R·V and the sky facing), flat
// over the triangle.
flat in float vLeafShadow;
flat in float vLeafSpec;
flat in float vLeafGlint;
#if BLINN_PHONG
// Enhanced only: the leaf triangle's flat view, for the Blinn-Phong half vector.
flat in vec3 vLeafView;
#endif
#endif

// Sub-quads per grid cell (1 on the coarse mesh); scales the texture mip.
uniform float uSubdiv;

uniform isampler2DArray uHeights;
uniform usampler2DArray uColorMap;
uniform usampler2DArray uShadeMap;
uniform sampler2D uColorTable;
uniform sampler2D uAttributes;
uniform usampler2D uStrata;
uniform sampler2D uWave;
uniform float uWavesOn;
uniform vec2 uGridMax;
uniform ivec2 uTiles;
uniform int uTileSize;
// The slot index plus the four size-class arrays.
uniform usampler2D uTexIndex;
#if WATER_REFLECTION
// Planar water reflection (Enhanced): the half-resolution reflected image,
// its screen-space uv scale and (plane z, band, distortion, enabled).
// uReflectionPass is 1 while the reflection pass itself draws: the water
// surface is rebuilt from the same geometry there, so it is skipped.
uniform sampler2D uWaterReflection;
// (sx, sy, ox, oy): gl_FragCoord.xy * s + o is the reflection uv.
uniform vec4 uWaterReflectionScale;
uniform vec4 uWaterReflectionParams;
uniform float uReflectionPass;
// Metres above the water band over which a shoreline cell's reflection fades in.
const float REFLECTION_SHORE_RISE = 14.0;

// Schlick's Fresnel term, the GLSL twin of waterFresnel (waterReflection.ts).
float waterFresnel(float cosTheta) {
  float c = clamp(1.0 - clamp(cosTheta, 0.0, 1.0), 0.0, 1.0);
  float c2 = c * c;
  return 0.02 + 0.98 * c2 * c2 * c;
}

// Effective reflection share: a floor under Schlick so head-on water still
// shows a readable mirror (the water's own colour stays the body). The twin of
// waterReflectance / WATER_REFLECTION_FLOOR in waterReflection.ts.
const float REFLECTION_FLOOR = 0.35;
float waterReflectance(float cosTheta) {
  return mix(REFLECTION_FLOOR, 1.0, waterFresnel(cosTheta));
}
#endif
uniform sampler2DArray uTex0;
uniform sampler2DArray uTex1;
uniform sampler2DArray uTex2;
uniform sampler2DArray uTex3;
uniform int uTexClassCount;
#if TERRAIN_AUX
// Enhanced per-grid analysis layers (render/terrainAux.ts): RGBA8, tiled like
// uHeights, analysis layer l at array layer l·tiles + tile. Unit 15, the
// fragment's last; later features add layers, not samplers.
uniform sampler2DArray uTerrainAux;
// The preview's Analysis view: (mode, layer, channel); mode 0 off, 1 a
// sequential ramp, 2 a diverging ramp around 128.
uniform ivec3 uAuxView;

vec4 auxAt(ivec2 c, int layer) {
  c = clamp(c, ivec2(0), ivec2(uGridMax));
  ivec2 tile = c / uTileSize;
  ivec2 local = c - tile * uTileSize;
  int index = layer * uTiles.x * uTiles.y + tile.y * uTiles.x + tile.x;
  return texelFetch(uTerrainAux, ivec3(local, index), 0);
}

// One channel, bilinear over the cell (texelFetch cannot filter across tiles).
float auxChannel(vec2 g, int layer, int channel) {
  ivec2 c = ivec2(floor(g));
  vec2 f = g - vec2(c);
  vec4 a = auxAt(c, layer);
  vec4 b = auxAt(c + ivec2(1, 0), layer);
  vec4 d = auxAt(c + ivec2(0, 1), layer);
  vec4 e = auxAt(c + ivec2(1, 1), layer);
  vec4 v = mix(mix(a, b, f.x), mix(d, e, f.x), f.y);
  return v[channel];
}

// The Analysis view's false colour (an sRGB albedo the lighting then shades).
vec3 auxViewColour(vec2 g) {
  float v = auxChannel(g, uAuxView.y, uAuxView.z);
  if (uAuxView.x == 2) {
    // Diverging: blue (concave, < 128) – white – red (convex, > 128).
    float t = clamp((v * 255.0 - 128.0) / 127.0, -1.0, 1.0);
    return t < 0.0 ? mix(vec3(1.0), vec3(0.15, 0.3, 0.9), -t)
                   : mix(vec3(1.0), vec3(0.9, 0.2, 0.1), t);
  }
  // Sequential: dark blue – teal – yellow.
  vec3 low = vec3(0.12, 0.08, 0.35);
  vec3 mid = vec3(0.1, 0.6, 0.6);
  vec3 high = vec3(1.0, 0.92, 0.2);
  return v < 0.5 ? mix(low, mid, v * 2.0) : mix(mid, high, v * 2.0 - 1.0);
}
#endif
${AMBIENT_GLSL}
${HORIZON_SHADOW_GLSL}
${PER_FRAME_GLSL}

${SHADOW_SAMPLE_GLSL}
${TONE_MAP_GLSL}
${OUTPUT_ENCODING_GLSL}
${AERIAL_GLSL}
${WATER_UNIFORMS_GLSL}
${CLOUD_SHADOW_GLSL}

layout(location = 0) out vec4 fragColor;
// The fragment's dominant material slot (the renderer framebuffer's index
// byte) for the per-slot flare post-pass (render/flare.ts).
layout(location = 1) out vec4 fragSlot;

// GLSL ES has no arrays of samplers, so the class is picked by a branch on a
// uniform value. textureLod takes an explicit level, so the non-uniform
// control flow has no derivative to lose.
vec4 sampleTextureClass(int index, vec3 uv, float lod) {
  if (index == 0) return textureLod(uTex0, uv, lod);
  if (index == 1) return textureLod(uTex1, uv, lod);
  if (index == 2) return textureLod(uTex2, uv, lod);
  return textureLod(uTex3, uv, lod);
}
#if TRIPLANAR
// Enhanced triplanar / slope-aware ground sampling.
//
// The planar XZ projection stretches badly on a cliff: a near-vertical facet
// gets its texels smeared down the slope. Blending the three world-space
// projections by the surface normal fixes that: |n| is sharpened to a fourth
// power, so flat ground stays pure top-down and a cliff side takes over
// quickly. The Z projection keeps the cell's Deformation jitter (topUv, the
// vertex stage's vTexUv); the side projections use plain world coordinates.
//
// The texture block sits inside per-slot branches (non-uniform control flow),
// where dFdx/dFdy are undefined, so the gradients are taken once at the top of
// main and passed in.
//
// Texture scale: the array is sampled with normalised coordinates, and Classic
// divides the projected uv by 2^level (the per-cell distance law below), so a
// texture repeats every 2^level world units, 1 m at level 0, 128 m far away.
// The triplanar uv takes the same explicit scale (uvScale = 2^-level) and its
// gradients are scaled with it, so textureGrad picks the mip from the true
// footprint of the scaled uv. Near detail therefore repeats at the Classic
// period instead of every metre, and far terrain keeps its grain instead of
// averaging to a flat colour. Weights come from the smooth heightfield normal
// (vNormal), not the flat facet normal, so they do not jump at facet edges.
vec4 sampleTextureClassGrad(int index, vec3 uv, vec2 ddx, vec2 ddy) {
  if (index == 0) return textureGrad(uTex0, uv, ddx, ddy);
  if (index == 1) return textureGrad(uTex1, uv, ddx, ddy);
  if (index == 2) return textureGrad(uTex2, uv, ddx, ddy);
  return textureGrad(uTex3, uv, ddx, ddy);
}

vec4 sampleTerrainTexture(
  int index,
  vec3 world,
  vec2 topUv,
  float layer,
  vec3 normal,
  vec3 worldDx,
  vec3 worldDy,
  float uvScale
) {
  vec3 w = pow(abs(normalize(normal)), vec3(4.0));
  // A tap under 1 % of the blend is skipped, and the rest renormalised, so
  // flat ground pays one fetch instead of three.
  w *= vec3(greaterThanEqual(w / (w.x + w.y + w.z), vec3(0.01)));
  w /= (w.x + w.y + w.z);
  vec4 result = vec4(0.0);
  // X projection reads (z, y), Y reads (x, z), Z (top-down) reads (x, y).
  if (w.x > 0.0) {
    result += w.x * sampleTextureClassGrad(
      index, vec3(world.zy * uvScale, layer), worldDx.zy * uvScale, worldDy.zy * uvScale);
  }
  if (w.y > 0.0) {
    result += w.y * sampleTextureClassGrad(
      index, vec3(world.xz * uvScale, layer), worldDx.xz * uvScale, worldDy.xz * uvScale);
  }
  if (w.z > 0.0) {
    result += w.z * sampleTextureClassGrad(
      index, vec3(topUv * uvScale, layer), worldDx.xy * uvScale, worldDy.xy * uvScale);
  }
  return result;
}
#endif
${TEXEL_BLEND_GLSL}

int heightAt(ivec2 c) {
  c = clamp(c, ivec2(0), ivec2(uGridMax));
  ivec2 tile = c / uTileSize;
  ivec2 local = c - tile * uTileSize;
  int layer = tile.y * uTiles.x + tile.x;
  return texelFetch(uHeights, ivec3(local, layer), 0).r;
}

${RENDER_RANGE_GLSL}

uint slotAt(ivec2 c) {
  c = clamp(c, ivec2(0), ivec2(uGridMax));
  ivec2 tile = c / uTileSize;
  ivec2 local = c - tile * uTileSize;
  int layer = tile.y * uTiles.x + tile.x;
  return texelFetch(uColorMap, ivec3(local, layer), 0).r;
}

uint shadeAt(ivec2 c) {
  c = clamp(c, ivec2(0), ivec2(uGridMax));
  ivec2 tile = c / uTileSize;
  ivec2 local = c - tile * uTileSize;
  int layer = tile.y * uTiles.x + tile.x;
  return texelFetch(uShadeMap, ivec3(local, layer), 0).r;
}

vec3 colourOf(uint slot) {
  return texelFetch(uColorTable, ivec2(int(slot), 0), 0).rgb;
}

uint hashU(uint x) {
  x ^= x >> 16;
  x *= 0x7feb352du;
  x ^= x >> 15;
  x *= 0x846ca68bu;
  x ^= x >> 16;
  return x;
}

int rnd(uint seed) {
  return int(hashU(seed) & 0xffu) - 128;
}

// The per-point position hash: two LCG draws from
// ((0x499602d2/row ^ 0xedaec6b1/col) * 0xb7e7759), with 0x7b/0xea standing in
// for a zero index (the hash seeds the stream, which is then drawn twice).
uint vpPosHash(ivec2 p) {
  uint r = p.y == 0 ? 0x7bu : uint(p.y);
  uint c = p.x == 0 ? 0xeau : uint(p.x);
  uint s = (0x499602d2u / r ^ 0xedaec6b1u / c) * 0xb7e7759u;
  uint s0 = s * 0x41c64e6du + 0x3039u;
  uint s1 = s0 * 0x41c64e6du + 0x3039u;
  return ((s0 >> 16) - 0x8000u) * 0x10000u + ((s1 >> 16) - 0x8000u);
}

// The self-shadow magnitude at a grid point: seed the LCG with the point's
// hash, draw once and keep 4 bits -> 16..31. The
// value is a *magnitude*, not a flag; the quadtree interpolates it, which is
// what makes the penumbra (shadow-mechanism.md §3).
float shadowMagnitude(ivec2 p) {
  uint s = vpPosHash(p) * 0x41c64e6du + 0x3039u;
  int draw = int((s >> 16) & 0xffu) - 0x80;
  return float((draw & 15) + 16);
}

bool isWaterSlot(uint slot) {
  return slot >= 0x33u && slot <= 0x37u;
}

bool isBeachSlot(uint slot) {
  return slot == 0x32u;
}

// The four road colour slots (objects.md rule 2): a Road click paints the
// cell's whole colour-map word with 0x58..=0x5b.
bool isRoadSlot(uint slot) {
  return slot >= 0x58u && slot <= 0x5bu;
}

// The water slot a leaf triangle's tilt picks. The angle is whole
// degrees; below 11 one LCG draw (33/256 = 12.9 %, docs/architecture.md rule 10) may bump
// water1 to water2. The renderer draws from its global re-seeded stream; this
// path (the coarse/preview mesh, which has no per-leaf class) hashes the cell.
uint waterSlotByAngle(int angle, uint seed) {
  if (angle < 0xb) return (hashU(seed) & 0xffu) < 0x21u ? 0x34u : 0x33u;
  if (angle < 0x1a) return 0x35u;
  if (angle < 0x2e) return 0x36u;
  return 0x37u;
}

float waveAt(ivec2 c) {
  if (uWavesOn < 0.5) return 0.0;
  return texelFetch(uWave, clamp(c, ivec2(0), ivec2(uGridMax)), 0).r;
}

// One triangle's tilt in degrees, truncated.
float triangleAngle(vec3 v1, vec3 v2) {
  vec3 n = cross(v1, v2);
  float len = length(n);
  if (len == 0.0) return 0.0;
  return floor(degrees(acos(clamp(abs(n.z / len), 0.0, 1.0))));
}

// The quarter-band zone picker at a leaf's elevation. The branch order is
// load-bearing — snow wins over under-tree when
// the lines cross. A denominator is forced to 1 only when it is zero: a
// negative one is kept, as the renderer's is (a loaded landscape can carry a
// max elevation below its snow line, colorInputs.ts SCRIPT_START_RANGE, and
// then every snow leaf is snow1, not snow4).
float zoneDen(float den) {
  return den == 0.0 ? 1.0 : den;
}

uint snowBand(float h, float maxElev, float snowLine) {
  return 0x2au + uint(clamp(3.0 - trunc((maxElev - h) * 4.0 / zoneDen(maxElev - snowLine)), 0.0, 3.0));
}

uint underTreeBand(float h, float minElev, float treeLine) {
  return 0x38u + uint(clamp(trunc((h - minElev) * 4.0 / zoneDen(treeLine - minElev)), 0.0, 3.0));
}

uint bareBand(float h, float treeLine, float snowLine) {
  return 0x26u + uint(clamp(trunc((h - treeLine) * 4.0 / zoneDen(snowLine - treeLine)), 0.0, 3.0));
}

uint zoneSlot(float h, float minElev, float maxElev, float treeLine, float snowLine) {
  if (snowLine < h) return snowBand(h, maxElev, snowLine);
  if (h < treeLine) return underTreeBand(h, minElev, treeLine);
  return bareBand(h, treeLine, snowLine);
}

// The leaf zone test with the quad's valley term d. Snow tests and bands
// h - d; under-tree and bare test and band h + d, so a ridge (d > 0) loses
// snow and a valley keeps it.
uint zoneSlotValley(float h, float d, float minElev, float maxElev, float treeLine, float snowLine) {
  float hs = h - d;
  if (snowLine < hs) return snowBand(hs, maxElev, snowLine);
  float ht = h + d;
  if (ht < treeLine) return underTreeBand(ht, minElev, treeLine);
  return bareBand(ht, treeLine, snowLine);
}

// threshold + k*7 degrees picks cliff1..cliff4.
uint cliffSlotBySlope(float angle, float threshold) {
  if (angle > threshold + 21.0) return 0x31u;
  if (angle > threshold + 14.0) return 0x30u;
  if (angle > threshold + 7.0) return 0x2fu;
  return 0x2eu;
}

// The per-cell warp hash's low byte (the second draw's high byte).
uint warpNoise(int col, int row) {
  uint a = row == 0 ? 0x7bu : uint(row);
  uint b = col == 0 ? 0xeau : uint(col);
  uint q1 = 0x499602D2u / a;
  uint q2 = 0xEDAEC6B1u / b;
  uint s = (q1 ^ q2) * 0xB7E7759u;
  s = s * 0x41C64E6Du + 0x3039u;
  s = s * 0x41C64E6Du + 0x3039u;
  return (s >> 16) & 0xffu;
}

// Strata index from the world position, the cell warp and the
// 256-entry pattern table.
uint strataSlot(float wx, float wy, float z, int col, int row) {
  int warp = (int(warpNoise(col, row)) * int(uStrataDir.w)) >> 10;
  float thickness = max(uCliff.w, 1.0);
  float v = (wx * uStrataDir.x + wy * uStrataDir.y + z * uStrataDir.z
             + float(warp)) * 4.0 / thickness;
  int index = int(trunc(v)) & 0xff;
  return texelFetch(uStrata, ivec2(index, 0), 0).r;
}

${MATERIAL_SPLAT_GLSL}

${WATER_FRAGMENT_GLSL}

void main() {
  vec2 spacing = vec2(uGridParams.x, uGridParams.y);
  vec2 g = vWorld.xy / spacing;
  ivec2 cell = clamp(ivec2(floor(g)), ivec2(0), ivec2(uGridMax) - ivec2(1));
  vec2 f = g - vec2(cell);

#if TRIPLANAR
  // World-space screen derivatives for the triplanar gradients. They are taken
  // here, at the top of main (uniform control flow), not in the texture block
  // below: that block is reached through per-slot branches, where derivatives
  // are undefined.
  vec3 worldDx = dFdx(vWorld);
  vec3 worldDy = dFdy(vWorld);
#endif
#if FFT_WAVES
  // The pixel's world footprint (m), for the FFT tile's distance fade; taken
  // here in uniform control flow like the triplanar gradients.
  float waterFootprint = length(fwidth(vWorld.xy));
#endif

#if !MESH
  // RenderRange and the bounding box cull whole cells, not 64×64 chunks:
  // the coarse mesh cannot collapse a shared chunk vertex per cell, so the
  // fragment (which already knows its cell) discards it instead. With both
  // gates off this is a no-op; the MESH path culled per cell while it was built.
  if (!cellKept(cell)) discard;
#endif

  // The derived grid already has the sea level applied.
  float scale = uTerrainLines.w;
  float z00 = float(heightAt(cell)) * scale;
  float z10 = float(heightAt(cell + ivec2(1, 0))) * scale;
  float z01 = float(heightAt(cell + ivec2(0, 1))) * scale;
  float z11 = float(heightAt(cell + ivec2(1, 1))) * scale;
#if SHADOW_MAPS
  // The shadow-map receiver: the fragment's x/y on the *undisplaced* bilinear
  // heightfield, which is the surface the depth pass casts from
  // (TERRAIN_SHADOW_VERTEX: no detail kicks, no horizontal jitter, no waves).
  // The lit surface itself is displaced — HorizontalDeformation moves a cliff
  // vertex several metres sideways, i.e. metres *into* a steep slope — so
  // testing vWorld self-shadows those faces in dark blotches no texel-scale
  // bias can clear. On the caster's own surface only real occluders remain.
#if SMOOTH_TERRAIN
  // The smooth surface's caster (TERRAIN_SHADOW_VERTEX) and receiver (vShadowZ).
  vec3 shadowPos = vec3(vWorld.xy, vShadowZ);
#else
  vec3 shadowPos = vec3(vWorld.xy, mix(mix(z00, z10, f.x), mix(z01, z11, f.x), f.y));
#endif
#endif

  // The leaf diagonal is c0-c3: (c0,c1,c3) below it, (c3,c2,c0) above.
  bool lower = (f.x + f.y) <= 1.0;

  uint s00 = slotAt(cell);
  uint s10 = slotAt(cell + ivec2(1, 0));
  uint s01 = slotAt(cell + ivec2(0, 1));
  uint s11 = slotAt(cell + ivec2(1, 1));

  // Roads (objects.md rule 2, docs/architecture.md rule 4's *first* branch): a leaf
  // triangle with any road corner draws base slot 0x58, and the test runs
  // before the water, cliff and zone picks — otherwise the zone picker would
  // recolour the road away, because a road is an ordinary terrain slot to
  // every later test. The corner field the renderer averages tags a road
  // -30100 and land -29996, so "any road corner" is exactly its
  // \`avg < -30000\`. The four road slots' texture-table
  // Deformation is forced to 0 (rule 7), so a road is never UV-jittered.
  bool road = isRoadSlot(s00) || isRoadSlot(s10) || isRoadSlot(s01) || isRoadSlot(s11);

  // Water (rule 1): the renderer averages the leaf triangle's three depth-bias
  // codes and tests below -30050. Water codes are -30355..-30100, beach
  // -30035..-30020 and land -29900..-29389, so that average stays below the
  // threshold exactly when the triangle has a water corner and no land corner.
  uint cornerA = s00;
  uint cornerB = lower ? s10 : s01;
  uint cornerC = s11;
  bool anyWater = isWaterSlot(cornerA) || isWaterSlot(cornerB) || isWaterSlot(cornerC);
  bool anyLand = !isWaterSlot(cornerA) && !isBeachSlot(cornerA)
              || !isWaterSlot(cornerB) && !isBeachSlot(cornerB)
              || !isWaterSlot(cornerC) && !isBeachSlot(cornerC);
  bool water = anyWater && !anyLand;
  uint waterSlot = 0u;
  bool beach = false;
#if MESH
  // The adaptive mesh classifies every leaf triangle itself (detailMesh.ts
  // waterClass): the averaged depth-bias code decides water/beach per leaf and
  // the water slot comes from that leaf's own undisplaced tilt, with the
  // water2 bump drawn per leaf. The per-cell test above would paint whole
  // 30 m cells water1 or water2 (the square tiles) and lose the beach line.
  uint leafClass = uint(vLeafWater + 0.5);
  water = leafClass >= 0x33u;
  beach = leafClass == 0x32u;
  if (water) waterSlot = leafClass;
  // A leaf triangle is drawn only when its (displaced) facet normal faces the
  // camera: dot(N, camera - c1) >= 0, else the triangle is skipped
  // and whatever lies behind it shows. The triangle is planar, so the sign is
  // the same at every fragment. On water this matters: a ripple facet tilted
  // away would otherwise draw as a dark streak.
  if (water && dot(vLeafNormal, uCameraPos.xyz - vWorld) < 0.0) discard;
#else
  // The water slot is picked from the leaf triangle's tilt *before* the waves
  // displace it.
  if (water) {
    float waterAngle = lower
      ? triangleAngle(vec3(spacing.x, 0.0, z10 - z00), vec3(spacing.x, spacing.y, z11 - z00))
      : triangleAngle(vec3(spacing.x, spacing.y, z11 - z00), vec3(0.0, spacing.y, z01 - z00));
    waterSlot = waterSlotByAngle(int(waterAngle), uint(cell.x) * 73856093u ^ uint(cell.y) * 19349663u);
    // Waves (rules 2–3, 8): displace the corners, then shade the displaced
    // geometry.
    z00 += waveAt(cell);
    z10 += waveAt(cell + ivec2(1, 0));
    z01 += waveAt(cell + ivec2(0, 1));
    z11 += waveAt(cell + ivec2(1, 1));
  }
#endif

#if WATER_REFLECTION
  // The reflection pass re-draws this water surface from the mirrored camera;
  // its own image must contain the terrain behind the water, not the surface
  // again (a second water layer would occlude the reflected shore and cost a
  // half-res terrain draw for nothing). The plane test below is the clip that
  // keeps below-water geometry out of the reflection: a discard is the
  // equivalent of a clip plane without gl_ClipDistance, and a discarded
  // fragment writes no depth, so nothing underground can occlude a reflected
  // shore.
  if (uReflectionPass > 0.5) {
    // The sea surface itself (water within the wave band of the plane) and
    // everything below the plane never enter the reflection.
    if (vWorld.z < uWaterReflectionParams.x) discard;
    if (water && vWorld.z <= uWaterReflectionParams.x + uWaterReflectionParams.y) discard;
  }
  // Shoreline fragments — a water facet tilted above the plane (a waterfall or
  // foam cascade), a cell mixing water and land corners, a beach cell — are
  // slivers stretched along the cliff, and their mirror image is the bright
  // inverted-V streak. They still *occlude* (they write depth, so the sky does
  // not leak through the gap), but they write alpha 0, so the water keeps its
  // own colour there instead of reflecting them (see the composite below).
  bool shoreCell = water || anyWater || isBeachSlot(cornerA) || isBeachSlot(cornerB) || isBeachSlot(cornerC);
  // The shore colour fades in over the first metres above the plane: that
  // lowest strip is where a mixed cell's water/foam/sand corner colour
  // dominates. Higher up the same steep cell is cliff and reflects normally.
  float reflectionCover = (uReflectionPass > 0.5 && shoreCell)
    ? smoothstep(uWaterReflectionParams.x + uWaterReflectionParams.y,
                 uWaterReflectionParams.x + uWaterReflectionParams.y + REFLECTION_SHORE_RISE,
                 vWorld.z)
    : 1.0;
#endif

  float elevation = lower
    ? z00 + f.x * (z10 - z00) + f.y * (z11 - z00)
    : z11 + (1.0 - f.x) * (z01 - z11) + (1.0 - f.y) * (z10 - z11);
  // The cell's two leaf triangles (c0,c1,c3) and (c0,c2,c3). The renderer
  // subdivides them further and shades each leaf flat; without the
  // subdivision a per-triangle shade would checkerboard the cell, so the two
  // facets are averaged with the same region model.
  vec3 n1 = normalize(cross(vec3(spacing.x, 0.0, z10 - z00), vec3(spacing.x, spacing.y, z11 - z00)));
  // The cross product of (c2-c0) x (c3-c0) points down (its z is -dx*dy), so
  // the operands are swapped to keep the facet normal upward like n1's.
  vec3 n2 = normalize(cross(vec3(spacing.x, spacing.y, z11 - z00), vec3(0.0, spacing.y, z01 - z00)));

  // The cell's steeper triangle is what the cliff pass tests: the adjacent
  // edges' own z differences (a1's second vector is z01 - z00, a2's second
  // z11 - z10), not the row/column-transposed pairing.
  float angle = max(
    triangleAngle(vec3(spacing.x, 0.0, z11 - z01), vec3(0.0, spacing.y, z01 - z00)),
    triangleAngle(vec3(spacing.x, 0.0, z10 - z00), vec3(0.0, spacing.y, z11 - z10)));

  // The slot field is interpolated across the leaf triangles (docs/architecture.md
  // rule 4): blend the four corner colours, not the indices.
  vec3 cornerMaterial = mix(mix(colourOf(s00), colourOf(s10), f.x),
                            mix(colourOf(s01), colourOf(s11), f.x), f.y);

  // The fine mesh's own facet normal: the cross product of the screen-space
  // derivatives of the surface-detail displaced world position. It is the
  // normal the flat shade below uses, and the slope the leaf re-pick tests.
  // uSubdiv is a uniform, so the branch is uniform control flow (dFdx/dFdy
  // are undefined in non-uniform flow).
  bool fineLeaf = true;
#if !MESH
  fineLeaf = uSubdiv > 1.5;
#endif
  vec3 leafNormal = vec3(0.0, 0.0, 1.0);
  if (fineLeaf) {
#if MESH
    // The leaf triangle's own facet normal, built with the mesh. A screen-space
    // derivative would straddle the neighbouring 1–3 px facets and shade the
    // boundary pixels from a normal that belongs to neither (the bright
    // speckles on steep faces).
    leafNormal = normalize(vLeafNormal);
#else
    leafNormal = normalize(cross(dFdx(vWorld), dFdy(vWorld)));
    if (leafNormal.z < 0.0) leafNormal = -leafNormal;
#endif
  }
  // The normal the leaf cliff/snow re-picks test. Under SMOOTH_TERRAIN it is
  // the smooth surface's (the mesh's analytic-plus-detail vertex normal, the
  // chunk mesh's analytic one) instead of the facet's, so neighbouring facets
  // of one smooth face do not flip between rock and snow (speckle).
  vec3 pickNormal = leafNormal;
#if SMOOTH_TERRAIN
#if MESH && SMOOTH_SHADING
  if (fineLeaf) pickNormal = normalize(vSmoothNormal);
#elif !MESH
  if (fineLeaf) pickNormal = normalize(vNormal);
#endif
#endif

  // The slot the texture and the Phong attributes read. The coarse mesh keeps
  // the cell's slot and the cell-resolution cliff angle. The fine mesh re-picks
  // at the leaf (docs/architecture.md rule 4): the displaced facet's slope drives the
  // cliff pass, and otherwise the zone picker runs at the leaf's displaced
  // elevation — which is how the renderer's surface detail shows through the
  // colour as well as the geometry.
  uint slot = s00;
  if (road) {
    slot = 0x58u;
  } else if (water) {
    slot = waterSlot;
  } else if (fineLeaf) {
    float leafAngle = floor(degrees(acos(clamp(abs(pickNormal.z), 0.0, 1.0))));
    if (uCliff.y > 0.5 && leafAngle > uCliff.x) {
      slot = uCliff.z < 1.5
        ? cliffSlotBySlope(leafAngle, uCliff.x)
        : strataSlot(vWorld.x, vWorld.y, vWorld.z, cell.x, cell.y);
    } else if (beach) {
      // A leaf whose averaged code is below -30000 (and not water) is beach
      // once the cliff test has passed it by.
      slot = 0x32u;
    } else {
      // The picker bands the *scaled* grid (coloring.rs scaled_grid), so the
      // lines and the elevation range are the scaled domain's too; ftol
      // truncates, like the precompute's ftol(elev·k). The mesh carries the
      // elevation field the subdivision dithered, which is what breaks the zone
      // bands into the renderer's flecks.
      float minElev = trunc(uZoneParams.x * scale);
      float maxElev = trunc(uZoneParams.y * scale);
#if MESH
      slot = zoneSlotValley(trunc(vZoneZ), vValley, minElev, maxElev,
                            uTerrainLines.x, uTerrainLines.y);
#else
      slot = zoneSlot(trunc(vWorld.z), minElev, maxElev, uTerrainLines.x, uTerrainLines.y);
#endif
    }
  } else if (uCliff.y > 0.5 && angle > uCliff.x) {
    slot = uCliff.z < 1.5
      ? cliffSlotBySlope(angle, uCliff.x)
      : strataSlot(vWorld.x, vWorld.y, elevation, cell.x, cell.y);
  }
#if MATERIAL_SPLAT
  // Enhanced material splatting (render/materialSplat.ts): where Classic picks
  // one land slot, blend the zone, cliff, snow and sediment layers; \`slot\`
  // becomes the heaviest layer's (specular, flare). The coarse mesh splats only
  // over a zone/cliff cell slot and leaves snow to that slot.
  bool splatOn = !road && !water && !beach
    && (fineLeaf || (s00 >= 0x26u && s00 <= 0x31u) || (s00 >= 0x38u && s00 <= 0x3bu));
  Splat splat;
  vec3 splatTw = vec3(0.0, 0.0, 1.0);
  if (splatOn) {
    float slopeDeg = fineLeaf ? degrees(acos(clamp(abs(pickNormal.z), 0.0, 1.0))) : angle;
    float minElev = trunc(uZoneParams.x * scale);
    float maxElev = trunc(uZoneParams.y * scale);
#if MESH
    float zoneH = trunc(vZoneZ);
    float valley = vValley;
#else
    float zoneH = trunc(vWorld.z);
    float valley = 0.0;
#endif
    float ht = zoneH + valley;
    float hs = zoneH - valley;
    uint zoneLayer = !fineLeaf ? s00
      : ht < uTerrainLines.x ? underTreeBand(ht, minElev, uTerrainLines.x)
      : bareBand(ht, uTerrainLines.x, uTerrainLines.y);
    uint cliffLayer = uCliff.z < 1.5
      ? cliffSlotBySlope(floor(slopeDeg), uCliff.x)
      : strataSlot(vWorld.x, vWorld.y, fineLeaf ? vWorld.z : elevation, cell.x, cell.y);
    bool hasAux = uSplatParams.y > 0.5;
    vec3 aux = hasAux ? splatAux(g) : vec3(0.0);
    vec3 k = splatCoverage(slopeDeg, uCliff.x, uCliff.y > 0.5, hs, uTerrainLines.y, fineLeaf,
                           hasAux, aux);
    float wet = hasAux ? clamp((aux.y - splatRule(5)) / (splatRule(6) - splatRule(5)), 0.0, 1.0) : 0.0;
    // The Classic per-cell texture level (the texture block below).
    vec3 centre = vec3((float(cell.x) + 0.5) * spacing.x, (float(cell.y) + 0.5) * spacing.y,
                       (z00 + z10 + z01 + z11) * 0.25);
    float ratio = uTextureParams.x * uTextureParams.z * uTextureParams.y
                / (4.0 * max(distance(uCameraPos.xyz, centre), 1.0));
    int level = 7 - clamp(int(5.0 * sqrt(sqrt(max(ratio, 0.0)))), 0, 7);
    SplatUv uv;
    uv.world = vWorld;
    uv.top = vTexUv;
#if TRIPLANAR
    uv.dx = worldDx;
    uv.dy = worldDy;
#else
    uv.dx = vec3(0.0);
    uv.dy = vec3(0.0);
#endif
    uv.scale = exp2(-float(level));
    uv.lod = float(level);
    splatTw = splatProjection(normalize(vNormal));
    uv.tw = splatTw;
    uvec4 layers = uvec4(zoneLayer, cliffLayer, snowBand(hs, maxElev, uTerrainLines.y),
                         uint(splatRule(12)));
    splat = splatLayers(layers, splatCap(splatWeights(k), uSplatParams.x), cornerMaterial, uv, wet);
    slot = splat.slot;
  }
#endif

  // Colour (docs/architecture.md rules 9–10). Gouraud interpolates the vertex colours,
  // so the interpolated corner colour is the whole material and Blend has no
  // effect. Otherwise Blend on averages the corner colour with the (possibly
  // re-picked water/cliff) slot colour, and Blend off uses the slot colour.
  vec3 slotColour = colourOf(slot);
  vec3 material;
  if (uQuality.x > 0.5) {
    material = cornerMaterial;
  } else if (uQuality.y > 0.5) {
    material = (cornerMaterial + slotColour) * 0.5;
  } else {
    material = slotColour;
  }

  // Shade: the leaf triangle's facet normal, the exaggerated acos curve, and
  // the per-triangle irregularity noise. Each leaf triangle is shaded flat.
  // At one quad per cell that would
  // checkerboard a 30 m cell, so the coarse mesh keeps the average of its two
  // facets (the region model); the subdivided mesh has facets a pixel or two
  // across, which is exactly the grain the renderer's Detail levels show, so
  // it shades each sub-triangle flat from its own rasterized normal. Gouraud
  // (rule 10) interpolates the vertex colours instead.
  vec3 sun = normalize(uSunDir.xyz);
  vec3 normal;
  bool singleFacet;
  if (uQuality.x > 0.5) {
    normal = normalize(vNormal);
    singleFacet = true;
  } else if (fineLeaf) {
    normal = leafNormal;
    singleFacet = true;
  } else {
    normal = normalize(n1 + n2);
    singleFacet = false;
  }
  // Enhanced smooth shading (the scene's smooth_shading flag, ANDed into the
  // program's SMOOTH_SHADING define) is the one switch between the two shade
  // models. On the adaptive mesh the diffuse term shades from the mesh's own
  // per-vertex smooth normal — the average of the incident leaf facets of the
  // **displaced** surface — so the surface-detail relief keeps its shading and
  // only its hard facet edges go; the in-shader heightfield normal misses the
  // subdivision kicks entirely and would flatten the relief away. The coarse
  // chunk mesh has no subdivision displacement of its own, so it shades from
  // the heightfield normal vNormal. With the flag off the terrain shades
  // exactly as Classic does: the facet at every leaf size, and the two-facet
  // region model below. The facet normal still drives the leaf colour re-picks
  // above and the specular/glint below either way.
  vec3 shadeNormal = normal;
#if SMOOTH_SHADING
#if MESH
  shadeNormal = normalize(vSmoothNormal);
#else
  shadeNormal = normalize(vNormal);
#endif
  singleFacet = true;
#endif
#if MATERIAL_SPLAT
  // The blended layers' relief normals (whiteout over the projections).
  if (splatOn && singleFacet) shadeNormal = splatPerturb(shadeNormal, splat, splatTw);
#endif
#if FFT_WAVES
  // Enhanced FFT waves: the ocean tile's slopes tilt the water normal per
  // fragment (shade, specular, Fresnel and the reflection's ripple), and its
  // Jacobian marks the crests for the foam.
  float oceanCrest = 0.0;
  if (water) {
    vec3 ocean = oceanSurface(vWorld.xy, waterFootprint);
    vec3 tilt = vec3(-ocean.xy, 0.0);
    normal = normalize(normal + tilt * max(normal.z, 0.0));
    shadeNormal = normalize(shadeNormal + tilt * max(shadeNormal.z, 0.0));
    singleFacet = true;
    oceanCrest = ocean.z;
  }
#endif
  float shade;
  if (singleFacet) {
    float d = clamp(dot(shadeNormal, sun), 0.0, 1.0);
    shade = uShadeParams.y > 0.5
      ? floor((1.0 - acos(d) / 1.5708) * 256.0)
      : floor(d * 256.0);
  } else if (uShadeParams.y > 0.5) {
    float d1 = clamp(dot(n1, sun), 0.0, 1.0);
    float d2 = clamp(dot(n2, sun), 0.0, 1.0);
    shade = floor(((1.0 - acos(d1) / 1.5708) + (1.0 - acos(d2) / 1.5708)) * 128.0);
  } else {
    shade = floor(max(dot(n1, sun), 0.0) * 128.0 + max(dot(n2, sun), 0.0) * 128.0);
  }
  float irregularity = uShadeParams.x;
  if (irregularity != 0.0) {
#if MESH
    // The adaptive mesh carries the irregularity noise: Classic, the leaf's
    // own flat draw (the renderer's render RNG is sequential, so the builder
    // hashes the leaf); Enhanced (CONTINUOUS_LOD), a per-grid-point value the
    // rasteriser interpolates, because a per-leaf value makes every 1-5 px
    // facet draw its own number and reads as sawtooth teeth on open slopes.
    shade += floor(vNoise / 16.0);
#else
    uint seed = uint(cell.x) * 73856093u ^ uint(cell.y) * 19349663u ^ (lower ? 0x9e3779b9u : 0u);
    float noise = floor((floor(float(rnd(seed) * rnd(seed + 0x85ebca6bu)) / 64.0) + 32.0)
                        * irregularity / 64.0);
    shade += floor(noise / 16.0);
#endif
  }
  shade = clamp(shade, 0.0, 255.0);

  // Self-shadow penumbra (docs/architecture.md rule 8, shadow-mechanism.md §6): the map
  // stores a 1-bit flag per grid point, but the quadtree subdivider
  // interpolates the shadow *magnitude* — 0, or (rand&15)+16 =
  // 16..31 — at every midpoint, so the boundary is a linear ramp across one
  // polygon_size cell, not a mesh polygon edge. The quad then averages the
  // leaf quad's **triangle-1** three already-interpolated corners and applies
  // the threshold chain once per quad. The adaptive mesh carries that value
  // (\`vLeafShadow\`, built by the same recursive averages and packed into the
  // water-class attribute, detailMesh.ts): exact at every leaf depth, and the
  // only right model for a whole-cell facet whose corners mix 0 and 16..31 — a
  // bilinear field sampled per fragment would halve most of a 200 px facet
  // read from one value.
  // The coarse mesh keeps the fragment-bilinear field (its facets are 30 m
  // cells; the existing aerial references were graded against it).
  // Enhanced shadow maps replace the baked self-shadow and object-mark
  // darkening inside the map's region (otherwise a shadowed fragment would be
  // darkened twice); the lit shade is kept to restore them below.
  float shadeUnshadowed = shade;
  uint sh00 = shadeAt(cell);
  uint sh10 = shadeAt(cell + ivec2(1, 0));
  uint sh01 = shadeAt(cell + ivec2(0, 1));
  uint sh11 = shadeAt(cell + ivec2(1, 1));
  float s;
#if MESH
  s = floor(vLeafShadow);
#else
  // The four-corner field is continuous across cell edges (both sides share
  // the corner magnitudes), so the coarse mesh's cells cannot open a seam.
  float m00 = (sh00 & 0x100u) != 0u ? shadowMagnitude(cell) : 0.0;
  float m10 = (sh10 & 0x100u) != 0u ? shadowMagnitude(cell + ivec2(1, 0)) : 0.0;
  float m01 = (sh01 & 0x100u) != 0u ? shadowMagnitude(cell + ivec2(0, 1)) : 0.0;
  float m11 = (sh11 & 0x100u) != 0u ? shadowMagnitude(cell + ivec2(1, 1)) : 0.0;
  s = floor(mix(mix(m00, m10, f.x), mix(m01, m11, f.x), f.y));
#endif
  float shadowFactor = 1.0;
  if (s >= 8.0) {
    // Integer halving: (shade - (shade >> 31)) >> 1.
    shade = floor(shade * 0.5);
    shadowFactor = 0.5;
  } else if (s >= 1.0) {
    // ftol(shade * ((8-s)/16 + 0.5)).
    shadowFactor = (8.0 - s) / 16.0 + 0.5;
    shade = floor(shade * shadowFactor);
  }

  // Object shadows (docs/architecture.md rule 8, docs/architecture.md rule 10): a tree/house mark
  // (bit 0x200) contributes 96 per *leaf* corner; when nothing self-shadows
  // and the three-corner average clears 8, the shade drops by (o - 8) — 96
  // gives the full -88, one marked corner -24. The mark is not gated by
  // ShadowsOn, which is the renderer's behaviour. (The self-shadow field above
  // is interpolated per fragment; the object branch keeps the leaf-corner
  // average, which is what the tree-mask gate was measured against —
  // shadow-mechanism.md §7 says to keep this branch as it was.)
  uint wA = sh00;
  uint wB = lower ? sh10 : sh01;
  uint wC = sh11;
  float o0 = (wA & 0x200u) != 0u ? 96.0 : 0.0;
  float o1 = (wB & 0x200u) != 0u ? 96.0 : 0.0;
  float o2 = (wC & 0x200u) != 0u ? 96.0 : 0.0;
  float o = floor((o0 + o1 + o2) / 3.0);
  if (s < 1.0 && o > 8.0) shade = max(shade - (o - 8.0), 0.0);
#if SHADOW_MAPS
  float shadowCover = shadowCoverage(vWorld);
#if SHADOW_MAPS && CASCADED_SHADOWS && TERRAIN_AUX
  // R4b: with the horizon bake bound, the far field takes the horizon-map
  // shadow (below) instead of the baked self-shadow.
  float cascadeCover = shadowCover;
  if (uHorizonSun.w > 0.0) shadowCover = 1.0;
#endif
  shade = mix(shade, shadeUnshadowed, shadowCover);
  shadowFactor = mix(shadowFactor, 1.0, shadowCover);
#endif

  // Specular: Phong hilites only, per-slot intensity/sharpness.
  // The table is a normalised RGBA8 texture; docs/architecture.md rules 2 and 9 use the
  // raw attribute bytes (intensity 0..255 in sun·spec_i·s/65536, sharpness as
  // the pow exponent), so undo the normalisation exactly.
  vec4 attributes = floor(texelFetch(uAttributes, ivec2(int(slot), 0), 0) * 255.0 + 0.5);
  float intensity = attributes.r;
  float spec = 0.0;
  if (uShadeParams.z > 0.5 && intensity > 0.0) {
#if MESH
    // The specular is computed in each triangle's block, from that triangle's
    // facet normal and the view from the quad's corner 1. detailMesh.ts emits
    // both terms flat per triangle;
    // a per-fragment view would put a full highlight on a 25 m facet whose
    // reflected sun is near (but not at) the view — measured ~8× too strong on
    // the AN1 ground camera. A quad folded across the diagonal can have one
    // back-lit triangle (culled) and one lit one; the visible triangle's facet
    // is what the highlight follows.
    float specDot = clamp(vLeafSpec, 0.001, 1.0);
#else
    vec3 view = normalize(uCameraPos.xyz - vWorld);
    vec3 reflected = reflect(-sun, normal);
    float specDot = clamp(dot(reflected, view), 0.001, 1.0);
#endif
#if BLINN_PHONG
    // Enhanced: the Blinn-Phong half vector replaces the Phong reflect term
    // for every non-water material — H = normalise(sun + view), so the
    // highlight follows the facet's own normal directly. The sharpness byte
    // stays the pow exponent, exactly as Classic uses it (the half-vector form
    // is inherently a little broader than the reflect form at one exponent).
    // Water keeps the Classic R·V below: its glint is a sky reflection, not a
    // highlight, so the half-vector form would not describe it coherently.
    if (slot < 0x33u || slot > 0x37u) {
#if MESH
      // Flat per triangle, like the Classic term: the leaf's facet normal and
      // its own flat view, never a per-fragment camera vector — otherwise a
      // 25 m facet picks the highlight up one pixel at a time.
      vec3 facet = normalize(vLeafNormal);
      vec3 halfSum = sun + vLeafView;
#else
      vec3 facet = normal;
      vec3 halfSum = sun + view;
#endif
      // sun and view are unit, so the sum vanishes only when the sun lies
      // exactly behind the view ray. normalise(0) is NaN and that direction
      // takes no highlight, so the guard keeps the Classic floor (0.001).
      float halfLen2 = dot(halfSum, halfSum);
      vec3 halfDir = halfLen2 > 1e-8 ? halfSum * inversesqrt(halfLen2) : facet;
      specDot = halfLen2 > 1e-8 ? clamp(dot(facet, halfDir), 0.001, 1.0) : 0.001;
    }
#endif
    spec = floor(256.0 * pow(specDot, attributes.g));
    // The water glint (docs/architecture.md rule 9): for water slots a second, much
    // broader term 128*pow(g, sharp/20) replaces the specular when it is
    // larger, and the intensity is halved. g is *not* a plain dot: it reflects
    // the view vector about the normal, R = 2N(N.V) - V, and returns
    // 1 - max(R.z, 0). The term is a
    // sky reflection: brightest where the reflected ray grazes the horizon, so
    // flat water seen at a low angle (and every ripple tilted toward the
    // horizon) lights up, and water seen from above stays dark — a bright,
    // finely rippled sea.
#if WATER_SHADING
    // Enhanced water: the sky reflection is the Fresnel term below, so the
    // classic broad glint gives way to the sun's own mirror highlight, per
    // fragment from the (FFT) water normal.
    if (slot >= 0x33u && slot <= 0x37u) {
      vec3 eye = normalize(uCameraPos.xyz - vWorld);
      float sunDot = clamp(dot(reflect(-sun, normalize(normal)), eye), 0.001, 1.0);
      spec = floor(256.0 * pow(sunDot, max(attributes.g, 1.0)));
    }
#else
    if (slot >= 0x33u && slot <= 0x37u) {
#if MESH
      float facing = clamp(vLeafGlint, 0.001, 1.0);
#else
      float reflectedZ = 2.0 * normal.z * dot(normal, view) - view.z;
      float facing = clamp(1.0 - max(reflectedZ, 0.0), 0.001, 1.0);
#endif
      float glint = floor(pow(facing, attributes.g / 20.0) * 128.0);
      if (spec < glint) {
        spec = glint;
        intensity = floor(intensity * 0.5);
      }
    }
#endif
    spec = floor(spec * shadowFactor);
  }

  // Ground texture (docs/architecture.md rule 4): the cell's slot, the per-cell mip
  // level and the texel. The renderer sums the three corner distances; one
  // cell-centre distance is the per-cell approximation (4·dist ≈ that sum for
  // a cell small against its distance).
  //
  // The texel **replaces** the material, before the evaluator lights it — the
  // same rule as the house faces, the textured tree billboard and the Sun/Moon
  // disc. A multiply of the lit slot colour could only darken, and against the
  // dark-green under-tree slots it hid the map almost entirely; the renderer
  // draws Redsand on Under tree 4 as red-brown ground (135,62,55 against the
  // plain 103,108,60). A texel with A < 255 replaces it only in proportion
  // (the R16 blend below).
#if MATERIAL_SPLAT
  if (splatOn) material = splat.material;
  if (!splatOn && uTextureParams.w > 0.5) {
#else
  if (uTextureParams.w > 0.5) {
#endif
    uvec4 entry = texelFetch(uTexIndex, ivec2(int(slot), 0), 0);
    if (entry.a != 0u && int(entry.g) < uTexClassCount) {
      vec3 centre = vec3(
        (float(cell.x) + 0.5) * spacing.x,
        (float(cell.y) + 0.5) * spacing.y,
        (z00 + z10 + z01 + z11) * 0.25
      );
      float dist = max(distance(uCameraPos.xyz, centre), 1.0);
      // Per *cell* (the record is stored before the subdivider runs), so
      // the sub-cell count does not enter: a finer mesh must not pick a
      // coarser map. x carries maxdim, z the mean spacing ps·(dx+dy)/2 and y
      // the lens factor: the renderer's inner ratio, in f32.
      float ratio = uTextureParams.x * uTextureParams.z * uTextureParams.y / (4.0 * dist);
      // The literal 5.0 is applied after the two double sqrts and before the
      // truncation. It belongs outside the fourth root: 5⁴ = 625 is the same
      // law, so the multiplier stays outside.
      int level = 7 - clamp(int(5.0 * sqrt(sqrt(max(ratio, 0.0)))), 0, 7);
#if TRIPLANAR
      // Slope-aware: blend the XZ, XY and ZY projections by the smooth
      // heightfield normal. The uv carries the Classic per-cell level's scale
      // (2^-level); textureGrad then picks the mip per pixel with anisotropy.
      vec4 texel = sampleTerrainTexture(
        int(entry.g),
        vWorld,
        vTexUv,
        float(entry.r),
        normalize(vNormal),
        worldDx,
        worldDy,
        exp2(-float(level))
      );
#else
      vec3 uv = vec3(vTexUv / exp2(float(level)), float(entry.r));
      vec4 texel = sampleTextureClass(int(entry.g), uv, float(level));
#endif
      // docs/architecture.md Open 1 / R16: a texel with A < 255 is blended into the
      // untextured material (the vertex colour: slot, Blend average or the
      // interpolated Gouraud colour) before the evaluator lights it, so A = 0
      // is exactly the plain colour. Terrain leaves set the span vertex flag
      // 0xff unconditionally, so the blend is not gated here; an
      // opaque texel is returned untouched.
      material = blendTranslucentTexel(texel.rgb, texel.a, material, true);
    }
  }

#if TERRAIN_AUX
  // The preview's Analysis view drapes one analysis channel over the lit
  // relief in place of the ground colour (render/terrainAux.ts).
  if (uAuxView.x != 0) material = auxViewColour(g);
#endif
#if HDR_PIPELINE
  // Lit in linear light: the slot colour / texel is sRGB-encoded.
  material = decodeAlbedo(material);
#endif
#if WATER_SHADING
  // Enhanced water body: Beer–Lambert absorption over the water depth blends
  // the water slot colour (the light scattered back by the water) toward the
  // beach colour (the bottom), then shoreline foam whitens the shallows.
  float waterFoamCover = 0.0;
  if (water) {
    float depthHere = waterDepth(cell, f);
    vec3 bottom = colourOf(0x32u);
#if HDR_PIPELINE
    bottom = decodeAlbedo(bottom);
#endif
    vec3 toEye = normalize(uCameraPos.xyz - vWorld);
    material = mix(material, bottom, waterTransmittance(depthHere, toEye.z));
#if FFT_WAVES
    waterFoamCover = waterFoam(vWorld.xy, depthHere, oceanCrest);
#else
    waterFoamCover = waterFoam(vWorld.xy, depthHere, 0.0);
#endif
    material = mix(material, vec3(WATER_FOAM_ALBEDO), waterFoamCover);
  }
#endif
  vec3 m = material * 255.0;
  vec3 ambient = LIT_FLOOR(m * uAmbient.rgb / 256.0);
${AMBIENT_TERM_GLSL}  // Shadow maps (SHADOW_MAPS) attenuate the *direct* terms only: ambient
  // stays, so a shadowed slope keeps the sky's contribution; shadowVisibility
  // is 1.0 on the Classic/flag-off path (it compiles to a constant there).
  // Water keeps its sky-reflection glint unshadowed, and the steep waterfall
  // slots (0x36, 0x37) take no map shadow at all: their facet normals face
  // away from the sun and would go black.
#if SHADOW_MAPS
  float shadow = shadowVisibility(shadowPos, shadeNormal);
#if SHADOW_MAPS && CASCADED_SHADOWS && TERRAIN_AUX
  shadow = max(shadow - (1.0 - cascadeCover) * (1.0 - horizonSunVisibility(g)), 0.0);
#endif
#else
  float shadow = shadowVisibility(vWorld, shadeNormal);
#endif
  float specShadow = shadow;
  if (slot >= 0x33u && slot <= 0x37u) {
    specShadow = 1.0;
    if (slot >= 0x36u) shadow = 1.0;
  }
#if VOLUMETRIC_CLOUDS
  // Enhanced volumetric clouds: the sun's transmittance through the cloud
  // slab (shaders/clouds3d.ts) dims the direct terms, the sun glint included.
  float cloudSun = cloudShadow(vWorld);
  shadow *= cloudSun;
  specShadow *= cloudSun;
#endif
  vec3 diffuse = LIT_FLOOR(m * shade / 256.0) * uLight.rgb / 256.0 * shadow;
  vec3 specular = floor(uLight.rgb * intensity * spec / 65536.0) * specShadow;
  vec3 v = ambient + diffuse + specular;
#if WATER_SHADING
  // Enhanced water: Schlick's Fresnel (F0 0.02) mixes the body with the
  // reflected sky. Where the planar reflection covers the fragment it
  // supplies the reflection instead (composited below with the same F).
  float waterF = 0.0;
  if (water) {
    vec3 eye = normalize(uCameraPos.xyz - vWorld);
    vec3 wn = normalize(normal);
    waterF = waterSchlick(dot(wn, eye)) * (1.0 - waterFoamCover);
    bool planarHere = false;
#if WATER_REFLECTION
    planarHere = uWaterReflectionParams.w > 0.5
      && abs(vWorld.z - uWaterReflectionParams.x) <= uWaterReflectionParams.y;
#endif
    if (!planarHere) {
      vec3 dir = reflect(-eye, wn);
      dir.z = abs(dir.z);
      v = (ambient + diffuse) * (1.0 - waterF) + waterSkyReflection(dir) * waterF + specular;
    }
  }
#endif

  // Haze (docs/architecture.md rule 6), slot 0x1a lit at shade 256.
#if AERIAL_PERSPECTIVE
  // Enhanced: the exponential-atmosphere aerial perspective replaces the
  // Classic haze mix outright, so haze is never applied twice.
  v = aerialPerspective(v, vWorld, uHazeColour.rgb);
#else
#if WATER_REFLECTION
  float density = uAmbient.w;
  if (density != 0.0) {
    vec3 delta = uCameraPos.xyz - vWorld;
    float d2 = dot(delta, delta);
    // The altitude terms follow the real camera. The reflection pass draws
    // from the mirrored eye below the haze base, which would flip them; the
    // folded path length (d2) is already the mirrored eye's distance.
    float hazeCameraZ = uCameraPos.z;
    if (uReflectCamera.w > 0.5) hazeCameraZ = uReflectCamera.z;
    float altitude = clamp((hazeCameraZ + vWorld.z) * 0.5 - uHazeColour.w, 0.0, 1000.0);
    float h = ((1000.0 - altitude) / 1250.0 + 0.2) * d2 * 10.0
            / (abs(hazeCameraZ - vWorld.z) + 2500.0);
    h = min(h, 1e7);
    float w = floor(density * h / 131072.0);
    v = (v * 256.0 + uHazeColour.rgb * w) / (w + 256.0);
  }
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
#endif

  v = LIT_FLOOR(v * uLight.w / 128.0);
#if HDR_PIPELINE
  // Linear radiance; the resolve pass (render/post.ts) applies the curve. The
  // reflection below (an HDR target too) composites in linear light.
  vec3 display = hdrRadiance(v / 255.0);
#else
#if TONE_MAPPING
  vec3 display = clamp(toneMap(v / 255.0), 0.0, 1.0);
#else
  vec3 display = clamp(v / 255.0, 0.0, 1.0);
#endif
#endif
#if WATER_REFLECTION
  // Planar reflection (Enhanced): only for sea-level water, and only when the
  // pass actually ran this frame (the packed w). The reflected image was lit,
  // hazed and tone-mapped by its own pass, so it is composited *after* the
  // display curve; the water's own glint, shadow and haze stay in the display
  // colour and fade under the Fresnel mix (grazing water is a mirror, head-on
  // water keeps its material). The wave normal perturbs the sample, so a
  // ripple tilted toward the horizon pulls in reflected sky and the surface
  // reads as moving water.
  if (water && uWaterReflectionParams.w > 0.5
      && abs(vWorld.z - uWaterReflectionParams.x) <= uWaterReflectionParams.y) {
    vec3 view = normalize(uCameraPos.xyz - vWorld);
    float facing = clamp(dot(normalize(normal), view), 0.0, 1.0);
    // The ripple shifts the sample by a *world* offset (the wave normal's
    // horizontal part, in metres) projected through the real view-projection,
    // so it is the same physical ripple whatever the heading and shrinks with
    // distance instead of being a fixed fraction of the screen. The projection
    // yields NDC, and the reflection viewport spans NDC [-1, 1], so half the
    // NDC shift is the uv shift (exact on the uncropped axis of the frame).
    vec4 here = uViewProj * vec4(vWorld, 1.0);
    vec4 shifted = uViewProj * vec4(vWorld + vec3(normal.xy * uWaterReflectionParams.z, 0.0), 1.0);
    vec2 ndcShift = shifted.xy / shifted.w - here.xy / here.w;
    vec2 uvShift = clamp(ndcShift * 0.5, vec2(-0.03), vec2(0.03));
    vec2 uv = gl_FragCoord.xy * uWaterReflectionScale.xy + uWaterReflectionScale.zw + uvShift;
    // Premultiplied by coverage (alpha 0 where the pass drew no sky/terrain).
    vec4 reflected = texture(uWaterReflection, clamp(uv, vec2(0.0), vec2(1.0)));
    float reflectance = waterReflectance(facing);
#if WATER_SHADING
    // Physically based: pure Schlick, no floor (the body is already the
    // absorbed water colour, not the bright slot colour).
    reflectance = waterF;
#endif
    float weight = reflectance * reflected.a;
    // The sun's glint is a mirror image of the sun, not a share of the
    // diffuse colour: the reflectance mix would scale it by (1 - R), so the
    // reflected-sun term is added back on top (it already carries the shadow).
    vec3 glint = specular * (uLight.w / 128.0) / 255.0;
    display = display * (1.0 - weight) + reflected.rgb * reflectance
            + clamp(glint, 0.0, 1.0) * weight;
  }
#endif
#if WATER_REFLECTION
  // Premultiplied coverage: a shoreline fragment still occludes (it wrote
  // depth) but contributes little or nothing to the reflection.
  fragColor = vec4(display * reflectionCover, reflectionCover);
#else
  fragColor = vec4(display, 1.0);
#endif
  // The material slot the fragment was painted with: the water/cliff/zone
  // re-pick, i.e. the same slot the colour table, the texture entry and the
  // Phong/flare attributes read.
  fragSlot = vec4(float(slot) / 255.0, 0.0, 0.0, 1.0);
}
`;

export const SKY_VERTEX = `
precision highp float;

out vec2 vNdc;

void main() {
  // One oversized triangle covering the whole M×M viewport.
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  vNdc = p * 2.0 - 1.0;
  gl_Position = vec4(vNdc, 1.0, 1.0);
}
`;

/**
 * The placeholder sky (unused by the renderer, which draws the sky dome): a
 * two-colour gradient in *view elevation*
 * rather than screen space, so the horizon stays put when the camera pitches.
 * The catalog's `horizon` slot is the low end and `sky` the high end; the
 * blend is capped at 35 % so the sky keeps the horizon's hue.
 */
export const SKY_FRAGMENT = `
precision highp float;

in vec2 vNdc;

uniform vec3 uForward;
uniform vec3 uRight;
uniform vec3 uUp;
uniform float uFactor;

${PER_FRAME_GLSL}

layout(location = 0) out vec4 fragColor;
layout(location = 1) out vec4 fragSlot;

void main() {
  vec3 dir = normalize(uForward + (vNdc.x / uFactor) * uRight + (vNdc.y / uFactor) * uUp);
  float elevation = degrees(asin(clamp(dir.z, -1.0, 1.0)));
  float t = clamp(elevation / 90.0, 0.0, 1.0);
  vec3 colour = mix(uSkyHorizon.rgb, uSkyZenith.rgb, 0.35 * sqrt(t));
  fragColor = vec4(colour, 1.0);
  fragSlot = vec4(1.0 / 255.0, 0.0, 0.0, 1.0);
}
`;
