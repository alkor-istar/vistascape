/**
 * The Image screen's overlay pass: one full-viewport quad that
 * samples a background or foreground image at its native size from the
 * frame's top-left (docs/architecture.md rule 10).
 *
 * The UV is built from `gl_FragCoord` — the framebuffer pixel — rather than
 * from an interpolated vertex UV, so the same shader is exact for the
 * single-pass M×M viewport and for a tile: `uImageOrigin` adds the tile's
 * origin in full-frame pixels and `uImageFrame` flips the bottom-up
 * framebuffer row into the top-down row the image is indexed by.
 *
 * `uImageScale` is the supersampling factor. The background is painted at
 * output resolution before the sweep, then replicated 2×2 into the
 * supersampled buffer: dividing the drawing pixel by the scale
 * (floor) makes one image texel fill the whole block, which is why the
 * overlay is not resampled or softened by the AA pass. The foreground is
 * composited after the reduce (`compositeForeground`) instead, so it never
 * sees a scale above 1.
 *
 * Sampling is NEAREST (the renderer copies pixels 1:1, no scaling), and the
 * UV is built from the **texel centre**: `outputPixel` is a 0-based texel
 * index, so its centre is `outputPixel + 0.5` in image pixels (a texel edge
 * would make NEAREST depend on how the driver rounds an exact integer
 * coordinate, and was measured one texel up-left of the renderer's copy).
 * A pixel outside the image is discarded: the image covers exactly its own
 * `width × height` pixels, the rest of the frame keeps what was drawn before
 * it. `uImageKey` is the transparency key — pure black for a black-keyed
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
// Pixels whose largest channel is at or below this are transparent (0 = black).
uniform float uImageKey;
// 1 when the alpha channel — not the black key — is the transparency gate.
uniform float uImageUseAlpha;
// Alpha to write: 0 tags a final render's background as "background only"
// (no pixel dither there); 1 everywhere else, so the frame stays opaque.
uniform float uImageAlpha;

${PER_FRAME_GLSL}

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
  // A texel index's *centre* in image pixels: the renderer's copy is 1:1, so
  // output pixel x reads image texel x.
  vec2 uv = (topDown + 0.5) / uImageSize;
  if (uv.x < 0.0 || uv.y < 0.0 || uv.x >= 1.0 || uv.y >= 1.0) discard;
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
  // The background overlay is index 0 (no material); the foreground is drawn
  // after the flare pass, on the reduced image.
  fragSlot = vec4(0.0, 0.0, 0.0, 1.0);
}
`;
