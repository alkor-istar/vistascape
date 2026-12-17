/**
 * The Image screen's overlay pass: one full-viewport quad that
 * samples a background or foreground image placed by the overlay's
 * placement settings (`background_placement` / `foreground_placement`,
 * docs/architecture.md rule 10).
 *
 * The UV is built from `gl_FragCoord` — the framebuffer pixel — rather than
 * from an interpolated vertex UV, so the same shader is exact for the
 * single-pass M×M viewport and for a tile: `uImageOrigin` adds the tile's
 * origin in full-frame pixels and `uImageFrame` flips the bottom-up
 * framebuffer row into the top-down row the image is indexed by.
 *
 * `uImageScale` is the drawing→output factor (`imagePassScale`): the
 * supersampling factor for a final render, the dynamic-resolution scale for
 * the preview. The background is painted at output resolution before the
 * sweep, then replicated 2×2 into the supersampled buffer: dividing the
 * drawing pixel by the scale (floor) makes one output pixel fill the whole
 * block, which is why the overlay is not resampled or softened by the AA
 * pass. The preview frames the overlay against the image-size frame (the
 * letterboxed canvas has the same aspect), so placement lands exactly where
 * the final render puts it at any window size or resolution scale. The
 * foreground of a final render is composited after the reduce
 * (`compositeForeground`) instead, so it never sees a scale above 1.
 *
 * `uImageOffset`/`uImageZoom` are the placement: the image is drawn at
 * `(x, y)` output pixels from the frame's top-left with size
 * `frame × zoom`, so output pixel `p` (top-down) samples image position
 * `(p − offset) × imageSize / (frame × zoom)`. Sampling is NEAREST — the
 * renderer copies pixels, it never interpolates — rounded down to a whole
 * texel, and the UV is built from the **texel centre**: texel `t` is sampled
 * at `(t + 0.5) / imageSize` (a texel edge would make NEAREST depend on how
 * the driver rounds an exact integer coordinate, and was measured one texel
 * up-left of the renderer's copy, R14). A pixel the placed image does not
 * cover is discarded: the image is never tiled. At the default placement
 * `(0, 0, 1, 1)` the image is scaled to fit the entire output frame.
 * `uImageKey` is the transparency key — pure black for a black-keyed
 * foreground (`FOREGROUND_BLACK_KEY`), and negative for the background,
 * which is opaque. `uImageUseAlpha` switches a foreground to its **alpha
 * channel** instead: PNG/WebP art that carries real transparency (e.g.
 * `vignette.webp`, black in every RGB texel) is keyed and blended by
 * `texel.a`, never by the black key; the pass already runs with SRC_ALPHA
 * blending, so semi-transparent texels blend over the frame.
 *
 * `uImageAlpha` is the alpha the pass writes. A final render's background
 * writes **0**, which is the renderer's coverage mask for the pixel dither:
 * the renderer composites the background into `vidmem` *before* the sweep, so
 * its pixels never reach the span writer's dither, and the reduce must not
 * invent noise there (docs/architecture.md rule 6b; AA/dither note §6). Every scene
 * pass writes alpha 1, so a pixel the scene touched keeps the mask clear. The
 * preview writes 1 too — its canvas is composited over the page.
 */
import { PER_FRAME_GLSL } from '../gpu/uniforms';
import { OUTPUT_ENCODING_GLSL } from './outputEncoding';

export const IMAGE_VERTEX = `
precision highp float;

layout(location = 0) in vec2 aCorner;

void main() {
  gl_Position = vec4(aCorner * 2.0 - 1.0, 0.0, 1.0);
}
`;

export const IMAGE_FRAGMENT = `
precision highp float;

uniform sampler2D uImage;
// Tile origin in full-frame *drawing* pixels, bottom-up (0, 0 for one pass).
uniform vec2 uImageOrigin;
// The full output frame's size (W, H) — not the tile's.
uniform vec2 uImageFrame;
// The image's native size in pixels.
uniform vec2 uImageSize;
// Drawing pixels per output pixel (1, 2 or 4): the background is replicated.
uniform float uImageScale;
// Placement: the image's top-left corner in output pixels (0, 0 = the frame's
// top-left) and the zoom where 1.00 spans the full output width/height.
uniform vec2 uImageOffset;
uniform vec2 uImageZoom;
// Pixels whose largest channel is at or below this are transparent (0 = black).
uniform float uImageKey;
// 1 when the alpha channel — not the black key — is the transparency gate.
uniform float uImageUseAlpha;
// Alpha to write: 0 tags a final render's background as "background only"
// (no pixel dither there); 1 everywhere else, so the frame stays opaque.
uniform float uImageAlpha;

${PER_FRAME_GLSL}
${OUTPUT_ENCODING_GLSL}

layout(location = 0) out vec4 fragColor;
layout(location = 1) out vec4 fragSlot;

void main() {
  // The drawing pixel, then the output pixel it belongs to (the background was
  // copied at output resolution before the 2× buffer existed; floor() makes
  // the replication exact, even at a tile boundary that starts on an odd row).
  vec2 framePixel = gl_FragCoord.xy + uImageOrigin;
  vec2 outputPixel = floor(framePixel / uImageScale);
  // gl_FragCoord.y counts from the framebuffer's bottom row; the image is
  // indexed from the top-left, and outputPixel.y is the bottom-up pixel index
  // (0-based), so the top-down row is height - 1 - outputPixel.y.
  vec2 topDown = vec2(outputPixel.x, uImageFrame.y - 1.0 - outputPixel.y);
  // The placement: the image is drawn at uImageOffset with size
  // uImageFrame * uImageZoom, so this output pixel samples image position
  // (topDown - offset) * imageSize / (frame * zoom), rounded down to a whole
  // texel (NEAREST; the renderer copies pixels, it never interpolates).
  if (uImageZoom.x <= 0.0 || uImageZoom.y <= 0.0) discard;
  vec2 imagePixel = (topDown - uImageOffset) * uImageSize / (uImageFrame * uImageZoom);
  if (imagePixel.x < 0.0 || imagePixel.y < 0.0 || imagePixel.x >= uImageSize.x || imagePixel.y >= uImageSize.y) discard;
  // A texel index's *centre* in UV: texel t is sampled at (t + 0.5) / size.
  vec2 uv = (floor(imagePixel) + 0.5) / uImageSize;
  vec4 texel = texture(uImage, uv);
  if (uImageUseAlpha > 0.5) {
    // Alpha-keyed foreground: blend by texel.a (the pass runs with SRC_ALPHA,
    // ONE_MINUS_SRC_ALPHA); fully transparent texels leave the frame alone.
    if (texel.a <= 0.0) discard;
    // Overlays are display-referred bitmaps: never tone-mapped, so the preview
    // matches the final composite.
    fragColor = vec4(texel.rgb, texel.a);
  } else {
    if (max(max(texel.r, texel.g), texel.b) <= uImageKey) discard;
    // Overlays are display-referred bitmaps: never tone-mapped, so the preview
    // matches the final composite.
    fragColor = vec4(texel.rgb, uImageAlpha);
  }
#if HDR_PIPELINE
  // Drawn into the HDR frame (the background): decoded to linear, so the
  // resolve's OETF restores the bitmap before the curve. The HDR preview draws
  // the foreground after the resolve, with a flag-off program, so it is never
  // tone-mapped and still matches the final composite.
  fragColor.rgb = srgbToLinear(fragColor.rgb);
#endif
  // The background overlay is index 0 (no material); the foreground is drawn
  // after the flare pass, on the reduced image.
  fragSlot = vec4(0.0, 0.0, 0.0, 1.0);
}
`;
