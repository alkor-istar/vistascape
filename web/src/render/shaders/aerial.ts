/**
 * The GLSL mirror of `render/aerial.ts` (the `AERIAL_PERSPECTIVE` feature).
 *
 * Included by the terrain (both fragment paths), tree, house and disc
 * fragments after `${PER_FRAME_GLSL}`. The model, constants and guards are the
 * CPU module's; the only difference is float precision. `uAerialParams` is
 * `(scale height, extinction scale, sun glow, sun power)` and the remaining
 * scene inputs are already in the per-frame block: `uAmbient.w` is the Haze
 * setting, `uHazeColour.rgb` the lit haze slot, `uHazeColour.w` the altitude
 * base, `uLight.rgb` the sun coefficient, `uAmbient.rgb` the ambient one and
 * `uSunDir` the sun direction.
 *
 * With \`PHYSICAL_SKY\` on, \`SKY_GLSL\` (prepended here) supplies the sky atlas
 * and \`aerialPerspective\` returns \`aerialPhysical\` instead, so the lit passes
 * need no change of their own.
 *
 * The Classic arm stays outside this file; the callers select it with
 * `#if AERIAL_PERSPECTIVE` / `#else`, so the flag-off source contains no
 * aerial-perspective code at all and Classic remains byte-for-byte the same
 * haze term.
 */
import {
  AERIAL_DENSITY_EXPONENT,
  AERIAL_DENSITY_REFERENCE,
  AERIAL_MAX_OPTICAL_DEPTH,
  AERIAL_MIN_DISTANCE,
} from '../aerial';

import { SKY_GLSL } from './sky';

export const AERIAL_GLSL = `${SKY_GLSL}
#if AERIAL_PERSPECTIVE
// Enhanced aerial perspective: the Classic haze term's replacement.
const float AERIAL_MAX_OPTICAL_DEPTH = ${AERIAL_MAX_OPTICAL_DEPTH.toFixed(1)};
const float AERIAL_MIN_DISTANCE = ${AERIAL_MIN_DISTANCE.toExponential(1)};
const float AERIAL_DENSITY_REFERENCE = ${AERIAL_DENSITY_REFERENCE.toFixed(1)};
const float AERIAL_DENSITY_EXPONENT = ${AERIAL_DENSITY_EXPONENT.toFixed(2)};

// g(x) = (1 - e^-x) / x, with the series 1 - x/2 + x^2/6 near zero, so a level
// ray (x = 0) does not divide by zero. Positive for every finite x, which makes
// the optical depth monotonic in distance.
float aerialDepthShape(float x) {
  float clamped = clamp(x, -60.0, 60.0);
  if (abs(clamped) > 1e-4) return (1.0 - exp(-clamped)) / clamped;
  return 1.0 - 0.5 * clamped + clamped * clamped / 6.0;
}

float aerialLuminance(vec3 rgb) {
  return clamp(dot(rgb, vec3(0.299, 0.587, 0.114)) / 255.0, 0.0, 1.0);
}

// The density-weighted path length of the straight segment from -> to (the
// closed form below, without the Haze/extinction scale): length times the
// relative density at \`from\` times the depth shape.
float aerialSegmentPath(vec3 from, vec3 to) {
  float scaleHeight = max(uAerialParams.x, 1.0);
  float fromDensity = exp(-clamp((from.z - uHazeColour.w) / scaleHeight, -60.0, 60.0));
  return distance(from, to) * fromDensity * aerialDepthShape((to.z - from.z) / scaleHeight);
}

// \`hazeColour\` is the lit haze slot in 0..255 (the scene's haze slot on the
// lit passes, the sky-haze slot on the disc), matching the CPU evaluator.
vec3 aerialPerspective(vec3 lit, vec3 world, vec3 hazeColour) {
#if PHYSICAL_SKY
  // Enhanced physical sky: the atmosphere model's aerial perspective
  // replaces this single-scatter term (shaders/sky.ts).
  return aerialPhysical(lit, world);
#endif
  float density = uAmbient.w;
  if (density <= 0.0) return lit;
  vec3 delta = world - uCameraPos.xyz;
  float rayLength = length(delta);
  if (rayLength <= AERIAL_MIN_DISTANCE) return lit;
  vec3 viewDir = delta / rayLength;

  float scaleHeight = max(uAerialParams.x, 1.0);
  float extinction = max(uAerialParams.y, 0.0);
  // The camera's relative density. Clamped before exp, so a camera far below
  // or above the layer stays finite.
  float cameraDensity = exp(-clamp((uCameraPos.z - uHazeColour.w) / scaleHeight,
                                   -60.0, 60.0));
  float shape = aerialDepthShape((world.z - uCameraPos.z) / scaleHeight);
  float path = rayLength * cameraDensity * shape;
#if WATER_REFLECTION
  // The water reflection pass draws from the mirrored eye (uCameraPos), which
  // sits below the haze base: integrating from there overestimates the density
  // several times over. The light actually travels the folded path real camera
  // -> water crossing W -> point, so integrate those two segments instead. The
  // folded length equals |mirrored eye -> point|, so \`rayLength\` and the view
  // direction above are already right.
  if (uReflectCamera.w > 0.5) {
    vec3 realCamera = uReflectCamera.xyz;
    // The plane is the frame's chosen water level (uReflectPlane.x).
    float planeZ = uReflectPlane.x;
    float down = max(realCamera.z - planeZ, 0.0);
    float up = max(world.z - planeZ, 0.0);
    float t = down / max(down + up, 1e-4);
    vec3 crossing = vec3(mix(realCamera.xy, world.xy, t), planeZ);
    path = aerialSegmentPath(realCamera, crossing) + aerialSegmentPath(crossing, world);
  }
#endif
  // Sub-linear in the Haze setting (aerialExtinction on the CPU).
  float sigma = extinction * AERIAL_DENSITY_REFERENCE
              * pow(density / AERIAL_DENSITY_REFERENCE, AERIAL_DENSITY_EXPONENT);
  float depth = clamp(sigma * path, 0.0, AERIAL_MAX_OPTICAL_DEPTH);
  float transmittance = exp(-depth);

  // Guard the sun direction: normalize(0) is NaN and would poison the whole
  // colour. A zero sun takes the neutral (0,0,1) direction, exactly like the
  // CPU model.
  vec3 sun = uSunDir.xyz;
  float sunLength = length(sun);
  sun = sunLength > 1e-6 ? sun / sunLength : vec3(0.0, 0.0, 1.0);
  float forward = max(dot(viewDir, sun), 0.0);
  float glow = uAerialParams.z * pow(forward, max(uAerialParams.w, 1.0))
             * aerialLuminance(uLight.rgb)
             * (0.5 + 0.5 * aerialLuminance(uAmbient.rgb));
  vec3 inscatter = clamp(hazeColour * (1.0 + glow), 0.0, 255.0);
  return lit * transmittance + inscatter * (1.0 - transmittance);
}
#endif`;
