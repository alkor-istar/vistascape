/**
 * The Enhanced terrain ambient term (plan sections 5a and 5b), kept in one
 * place so the terrain fragment only gains two short insertions:
 *
 * - `SH_AMBIENT`: the flat `uAmbient.rgb` coefficient is replaced by the
 *   sky's L2 spherical-harmonic irradiance at the shading normal
 *   (`render/skyAmbient.ts` projects it on the CPU and pre-scales it to the
 *   ambient coefficient's 0..255 domain). Nine `vec3` uniforms, no sampler.
 * - `TERRAIN_AO` (with `TERRAIN_AUX`): the ambient term is multiplied by the
 *   baked terrain AO, `uTerrainAux` channel 0.A (`render/terrainAux.ts`).
 *   `uAoOn` is 0 while the bound layers carry no horizon bake (the analysis
 *   is still running, or the grid changed), which leaves the ambient as is.
 *
 * Both blocks compile to nothing with their flags off, so Classic and the
 * flag-off programs are unchanged.
 */

/** Helpers: after the `TERRAIN_AUX` helpers (needs `auxChannel`). */
export const AMBIENT_GLSL = `
#if SH_AMBIENT
// L2 SH irradiance (x east, y north, z up), basis order of skyAmbient.ts.
uniform vec3 uShAmbient[9];
vec3 shAmbient(vec3 n) {
  vec3 c = uShAmbient[0] * 0.28209479
    + uShAmbient[1] * (0.48860251 * n.y)
    + uShAmbient[2] * (0.48860251 * n.z)
    + uShAmbient[3] * (0.48860251 * n.x)
    + uShAmbient[4] * (1.09254843 * n.x * n.y)
    + uShAmbient[5] * (1.09254843 * n.y * n.z)
    + uShAmbient[6] * (0.31539157 * (3.0 * n.z * n.z - 1.0))
    + uShAmbient[7] * (1.09254843 * n.x * n.z)
    + uShAmbient[8] * (0.54627422 * (n.x * n.x - n.y * n.y));
  return max(c, 0.0);
}
#endif
#if TERRAIN_AUX && TERRAIN_AO
uniform float uAoOn;
float terrainAo(vec2 g) {
  return uAoOn > 0.5 ? auxChannel(g, 0, 3) : 1.0;
}
#endif
`;

/**
 * The ambient term, in \`main\` right after the Classic
 * \`vec3 ambient = LIT_FLOOR(m * uAmbient.rgb / 256.0);\` (reads \`m\`,
 * \`shadeNormal\` and \`g\`).
 */
export const AMBIENT_TERM_GLSL = `
#if SH_AMBIENT
  ambient = LIT_FLOOR(m * shAmbient(shadeNormal) / 256.0);
#endif
#if TERRAIN_AUX && TERRAIN_AO
  ambient = LIT_FLOOR(ambient * terrainAo(g));
#endif
`;
