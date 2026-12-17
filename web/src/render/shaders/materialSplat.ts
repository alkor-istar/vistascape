/**
 * GLSL of the Enhanced material splatting (`MATERIAL_SPLAT`); the model and
 * its CPU mirror are in `render/materialSplat.ts`.
 *
 * Included by `TERRAIN_COLOR_FRAGMENT` after its slot helpers (`colourOf`,
 * the zone bands, `cliffSlotBySlope`, `strataSlot`, the texture-class
 * samplers and `blendTranslucentTexel`). It declares **no sampler**: the
 * relief layers are extra layers of the ground texture arrays `uTex0..3`,
 * found through the slot index's alpha (`a ≥ 2` → relief layer `a − 2`,
 * `gpu/textures.ts`), and the analysis values come from `uTerrainAux`.
 */
export const MATERIAL_SPLAT_GLSL = `#if MATERIAL_SPLAT
// material_rules, in render/materialSplat.ts MATERIAL_RULE_FIELDS order.
uniform vec4 uSplatRules[4];
// (layer cap 2/4, analysis ready, low tier: top-down only on flat ground, -).
uniform vec4 uSplatParams;

float splatRule(int i) { return uSplatRules[i / 4][i % 4]; }

float splatSlopeFade(float slopeDeg, float maxDeg) {
  return maxDeg >= 90.0 ? 1.0 : 1.0 - smoothstep(maxDeg - 5.0, maxDeg + 5.0, slopeDeg);
}

// Coverages (c, s, d): cliff, snow, sediment. aux = (curvature 1/m, wetness
// index, deposition m), valid when hasAux.
vec3 splatCoverage(float slopeDeg, float cliffThreshold, bool cliffOn,
                   float snowElevation, float snowLine, bool snowOn,
                   bool hasAux, vec3 aux) {
  float c = 0.0;
  if (cliffOn) {
    float edge = floor(cliffThreshold) + 1.0;
    float hw = splatRule(0);
    c = hw > 0.0 ? smoothstep(edge - hw, edge + hw, slopeDeg)
                 : (floor(slopeDeg) > cliffThreshold ? 1.0 : 0.0);
  }
  float s = 0.0;
  if (snowOn) {
    float hw = splatRule(1);
    s = hw > 0.0 ? smoothstep(snowLine - hw, snowLine + hw, snowElevation)
                 : (snowElevation > snowLine ? 1.0 : 0.0);
    s *= splatSlopeFade(slopeDeg, splatRule(2));
  }
  float d = 0.0;
  if (hasAux && splatRule(3) > 0.0) {
    float concave = clamp(-aux.x / splatRule(4), 0.0, 1.0);
    float wet = clamp((aux.y - splatRule(5)) / (splatRule(6) - splatRule(5)), 0.0, 1.0);
    float dep = clamp(aux.z / splatRule(7), 0.0, 1.0);
    float signal = 1.0 - (1.0 - concave) * (1.0 - wet) * (1.0 - dep);
    d = splatRule(3) * signal * splatSlopeFade(slopeDeg, splatRule(8));
  }
  return vec3(c, s, d);
}

// Weights (zone, cliff, snow, sediment); they sum to 1.
vec4 splatWeights(vec3 k) {
  return vec4((1.0 - k.x) * (1.0 - k.y) * (1.0 - k.z), k.x,
              (1.0 - k.x) * k.y, (1.0 - k.x) * (1.0 - k.y) * k.z);
}

int splatDominant(vec4 w) {
  int best = 0;
  for (int i = 1; i < 4; i++) if (w[i] > w[best]) best = i;
  return best;
}

// Keep the cap heaviest layers (ties: the lower index), renormalised.
vec4 splatCap(vec4 w, float cap) {
  if (cap >= 4.0) return w;
  int first = splatDominant(w);
  int second = first == 0 ? 1 : 0;
  for (int i = 0; i < 4; i++) if (i != first && w[i] > w[second]) second = i;
  vec4 out4 = vec4(0.0);
  out4[first] = w[first];
  out4[second] = w[second];
  float sum = out4.x + out4.y + out4.z + out4.w;
  return sum > 0.0 ? out4 / sum : w;
}

// Height blending (HEIGHT_BLEND_RANGE = 0.5); a zero weight stays zero.
vec4 splatHeightBlend(vec4 w, vec4 h, float width) {
  if (width <= 0.0) return w;
  vec4 v = w + 0.5 * h;
  float top = -1e9;
  for (int i = 0; i < 4; i++) if (w[i] > 0.0) top = max(top, v[i]);
  vec4 b = vec4(0.0);
  for (int i = 0; i < 4; i++) b[i] = w[i] > 0.0 ? max(v[i] - (top - width), 0.0) : 0.0;
  float sum = b.x + b.y + b.z + b.w;
  return sum > 0.0 ? b / sum : w;
}

// The analysis values (curvature, wetness, deposition) at grid position g.
vec3 splatAux(vec2 g) {
  vec3 aux = vec3(0.0);
#if TERRAIN_AUX
  float cb = auxChannel(g, 0, 2) * 255.0;
  float y = (cb - 128.0) / 127.0;
  aux = vec3(0.01 * y / (1.0 - min(abs(y), 0.999999)),
             auxChannel(g, 0, 1) * 255.0 / 8.0 - 2.0,
             auxChannel(g, 1, 0) * 255.0 / 32.0);
#endif
  return aux;
}

// Where and how the ground maps are sampled: the triplanar world position and
// gradients (TRIPLANAR), the top-down uv, the Classic per-cell scale 2^-level
// and its lod, and the projection weights.
struct SplatUv {
  vec3 world;
  vec2 top;
  vec3 dx;
  vec3 dy;
  float scale;
  float lod;
  vec3 tw;
};

// One projection (0 X, 1 Y, 2 Z) of one array layer.
vec4 splatFetch(int index, float layer, int proj, SplatUv uv) {
#if TRIPLANAR
  if (proj == 0) return sampleTextureClassGrad(index, vec3(uv.world.zy * uv.scale, layer),
                                               uv.dx.zy * uv.scale, uv.dy.zy * uv.scale);
  if (proj == 1) return sampleTextureClassGrad(index, vec3(uv.world.xz * uv.scale, layer),
                                               uv.dx.xz * uv.scale, uv.dy.xz * uv.scale);
  return sampleTextureClassGrad(index, vec3(uv.top * uv.scale, layer),
                                uv.dx.xy * uv.scale, uv.dy.xy * uv.scale);
#else
  return sampleTextureClass(index, vec3(uv.top * uv.scale, layer), uv.lod);
#endif
}

// The blended layers: the material, the dominant slot and the weighted
// tangent normals per projection (flat (0,0,1) where nothing is textured).
struct Splat {
  vec3 material;
  uint slot;
  vec3 tnX;
  vec3 tnY;
  vec3 tnZ;
  bool relief;
};

Splat splatLayers(uvec4 slots, vec4 w, vec3 cornerMaterial, SplatUv uv, float wetness) {
  bool textures = uTextureParams.w > 0.5;
  vec4 albedo[4];
  vec4 rel[12];
  vec4 heights = vec4(0.5);
  bool textured[4];
  bool anyRelief = false;
  for (int i = 0; i < 4; i++) {
    textured[i] = false;
    albedo[i] = vec4(0.0);
    for (int p = 0; p < 3; p++) rel[i * 3 + p] = vec4(0.5, 0.5, 1.0, 0.5);
    if (w[i] <= 0.0 || !textures) continue;
    uvec4 entry = texelFetch(uTexIndex, ivec2(int(slots[i]), 0), 0);
    if (entry.a == 0u || int(entry.g) >= uTexClassCount) continue;
    textured[i] = true;
    int index = int(entry.g);
    float h = 0.0;
    for (int p = 0; p < 3; p++) {
      if (uv.tw[p] <= 0.0) continue;
      albedo[i] += uv.tw[p] * splatFetch(index, float(entry.r), p, uv);
      if (entry.a >= 2u) {
        rel[i * 3 + p] = splatFetch(index, float(entry.a - 2u), p, uv);
        anyRelief = true;
      }
      h += uv.tw[p] * rel[i * 3 + p].a;
    }
    heights[i] = h;
  }
  vec4 b = splatHeightBlend(w, heights, splatRule(10));
  Splat result;
  result.material = vec3(0.0);
  result.tnX = vec3(0.0);
  result.tnY = vec3(0.0);
  result.tnZ = vec3(0.0);
  result.relief = anyRelief;
  float strength = splatRule(11);
  for (int i = 0; i < 4; i++) {
    if (b[i] <= 0.0) continue;
    // The Classic colour rules per layer: Gouraud's corner colour, Blend's
    // average with the slot colour, or the slot colour; the texel replaces it.
    vec3 base = uQuality.x > 0.5 ? cornerMaterial
              : uQuality.y > 0.5 ? (cornerMaterial + colourOf(slots[i])) * 0.5
              : colourOf(slots[i]);
    vec3 colour = textured[i] ? blendTranslucentTexel(albedo[i].rgb, albedo[i].a, base, true) : base;
    result.material += b[i] * colour;
    vec3 sc = vec3(strength, strength, 1.0);
    result.tnX += b[i] * (rel[i * 3] .rgb * 2.0 - 1.0) * sc;
    result.tnY += b[i] * (rel[i * 3 + 1].rgb * 2.0 - 1.0) * sc;
    result.tnZ += b[i] * (rel[i * 3 + 2].rgb * 2.0 - 1.0) * sc;
  }
  // Wet ground is darker.
  result.material *= 1.0 - splatRule(9) * wetness;
  result.slot = slots[splatDominant(b)];
  return result;
}

// Whiteout blend of the projections' tangent normals onto the surface normal n.
vec3 splatPerturb(vec3 n, Splat sp, vec3 tw) {
  if (!sp.relief) return n;
  vec3 x = vec3(sp.tnX.xy + n.zy, abs(sp.tnX.z) * n.x);
  vec3 y = vec3(sp.tnY.xy + n.xz, abs(sp.tnY.z) * n.y);
  vec3 z = vec3(sp.tnZ.xy + n.xy, abs(sp.tnZ.z) * n.z);
  return normalize(x.zyx * tw.x + y.xzy * tw.y + z * tw.z);
}

// The triplanar projection weights of normal n (the TRIPLANAR recipe: |n|^4,
// taps under 1 % dropped); the low tier keeps flat ground top-down only.
vec3 splatProjection(vec3 n) {
#if TRIPLANAR
  if (uSplatParams.z > 0.5 && abs(n.z) > 0.8) return vec3(0.0, 0.0, 1.0);
  vec3 w = pow(abs(n), vec3(4.0));
  w *= vec3(greaterThanEqual(w / (w.x + w.y + w.z), vec3(0.01)));
  return w / (w.x + w.y + w.z);
#else
  return vec3(0.0, 0.0, 1.0);
#endif
}
#endif`;
