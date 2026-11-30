/**
 * GLSL shared by the lit tree pass and the shadow depth pass for the textured
 * billboard (docs/architecture.md rule 6): the distance-based mip level and the
 * size-class sampler pick. Sharing the text guarantees the depth pass's alpha
 * test reads the same class, layer and mip as the lit pass's.
 *
 * Both snippets rely on the including shader declaring `uBillboardRight`,
 * `uTexSize`, `uTreeLod` (mip) and `uTex0..3` (sampler pick) first.
 */

/** `billboardMip(base, size)`: the renderer's billboard mip level. */
export const BILLBOARD_MIP_GLSL = `
/**
 * The renderer's billboard mip level (the implementation):
 *
 *   k = clamp(ftol(sqrt((d - ext)/focal/maxdim · min(w_tex/(2·sin·s'), h_tex/s'))), 0, 7)
 *
 * with \`d\` the camera distance of the quad's centre, \`ext = (cos·s'/2 + sin·s'/2
 * + s')/3\` and the two texture ratios the texels the quad's width and height
 * cover. A quad's four vertices share the instance, so the level is flat.
 */
float billboardMip(vec3 base, float size) {
  vec3 centre = base + vec3(0.0, 0.0, size * 0.5);
  float dist = distance(uCameraPos.xyz, centre);
  float ext = (size * 0.5 * (abs(uBillboardRight.x) + abs(uBillboardRight.y)) + size) / 3.0;
  float widthRatio = uTexSize.x / max(abs(2.0 * uBillboardRight.y) * size, 1e-6);
  float heightRatio = uTexSize.y / max(size, 1e-6);
  float ratio = min(widthRatio, heightRatio);
  float level = sqrt(max(dist - ext, 0.0) / uTreeLod.x / uTreeLod.y * ratio);
  return clamp(floor(level), 0.0, 7.0);
}
`;

/** `sampleTextureClass(index, uv, lod)`: GLSL ES has no arrays of samplers. */
export const TEXTURE_CLASS_SAMPLE_GLSL = `
// GLSL ES has no arrays of samplers, so the class is picked by a branch on a
// uniform value. textureLod takes an explicit level, so the non-uniform
// control flow has no derivative to lose.
vec4 sampleTextureClass(int index, vec3 uv, float lod) {
  if (index == 0) return textureLod(uTex0, uv, lod);
  if (index == 1) return textureLod(uTex1, uv, lod);
  if (index == 2) return textureLod(uTex2, uv, lod);
  return textureLod(uTex3, uv, lod);
}
`;
