/**
 * The renderer's translucent-texel blend (docs/architecture.md Open 1, R16).
 *
 * The textured span writer  (the test notes
 * static/trees-textures-path.md §7) decides per pixel:
 *
 * ```
 * if   texel.A == 0xff:   pixel = lit(texel)                     # coverage 0xff
 * elif vertex_flag == 0:  pixel = lit(texel), coverage = texel.A  # cut-out
 * else:                   pixel = (lit(texel)·A + under·(255−A))/255
 * ```
 *
 * `under` is the polygon's interpolated, evaluated vertex colour, so `A = 0`
 * shows the plain (untextured) colour. The evaluator, the haze
 * mix and the exposure gain are all affine in the material, so VistaScape blends
 * the *untextured material* first and lights the result once — equal to the
 * original up to its integer floors.
 *
 * `alpha` is the texel's A/255 component; the byte is recovered with
 * `floor(alpha·255 + 0.5)` because an RGBA8 texture's alpha is an exact
 * multiple of 1/255. `blend` is the polygon's vertex-flag test: terrain leaves
 * set the flag word 0xff unconditionally, a house face sets it
 * 0xff iff its *raw* colour-table slot is not black ().
 * With `blend` false the texel is used as-is (its alpha is then the coverage
 * byte, which this port draws opaque — the cut-out case, as for tree
 * billboards). An opaque texel is returned untouched, so A = 255 keeps every
 * existing pixel bit-exact.
 */
export const TEXEL_BLEND_GLSL = `
vec3 blendTranslucentTexel(vec3 texel, float alpha, vec3 untextured, bool blend) {
  float a = floor(alpha * 255.0 + 0.5);
  return (blend && a < 255.0)
    ? (texel * a + untextured * (255.0 - a)) / 255.0
    : texel;
}
`;
