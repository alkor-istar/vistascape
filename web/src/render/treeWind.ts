/**
 * Enhanced tree wind (`treeWind`, define `TREE_WIND`; plan section 6).
 *
 * Every tree vertex is displaced downwind by
 *
 * ```text
 * offset = dir · A · r² · (0.7 + 0.3·sin(ω·t + φ))
 *        + perp · A · r² · 0.15 · sin(1.7·ω·t + 2φ)
 * A      = min(WIND_LEAN · speed · H · gust, WIND_MAX_LEAN · H)
 * gust   = 1 + g · sin(0.35·t − 0.004·(base · dir))
 * ```
 *
 * with `r = h / H` the vertex height over the tree height (clamped to 1.5),
 * `φ` a per-tree phase hashed from the tree's cell, `ω = 1.2 + 0.08·speed`
 * rad/s and `t` the wind time. The vertex also drops by `|offset|²/(2h)` so a
 * stem bends rather than stretches. `TREE_WIND_GLSL` is the shader form and
 * {@link treeWindOffset} its CPU mirror (the tests use it).
 *
 * Time: a still render (and the preview) uses `t = 0`, so a still is
 * deterministic — the trees lean downwind at their per-tree phase. An
 * animation export advances `t` by one frame interval per frame
 * (`animationLoop.ts`).
 */

/** Crown-top displacement per (m/s of wind × m of tree height). */
export const WIND_LEAN = 0.004;
/** The largest crown-top displacement, as a fraction of the tree height. */
export const WIND_MAX_LEAN = 0.25;

/** The `wind` setting as the shader's `uWind`: `[dirX, dirY, speed, gust]`. */
export function windUniform(wind: readonly number[] | undefined): [number, number, number, number] {
  const speedRaw = wind?.[0];
  const directionRaw = wind?.[1];
  const gustRaw = wind?.[2];
  const speed =
    typeof speedRaw === 'number' && Number.isFinite(speedRaw)
      ? Math.min(Math.max(speedRaw, 0), 40)
      : 0;
  const direction =
    typeof directionRaw === 'number' && Number.isFinite(directionRaw) ? directionRaw : 0;
  const gust =
    typeof gustRaw === 'number' && Number.isFinite(gustRaw) ? Math.min(Math.max(gustRaw, 0), 1) : 0;
  // The sun azimuth's convention (render/lighting.ts sunVector): counter-
  // clockwise from north (+y), so 90 points west (−x).
  const a = (direction * Math.PI) / 180;
  return [-Math.sin(a), Math.cos(a), speed, gust];
}

/** The per-tree phase hash of a cell (the shader's `windPhase`), in `[0, 2π)`. */
export function windPhase(cellX: number, cellY: number): number {
  let h = (Math.imul(cellX | 0, 0x27d4eb2d) ^ Math.imul(cellY | 0, 0x165667b1)) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b) >>> 0;
  h = (h ^ (h >>> 13)) >>> 0;
  return ((h & 0xffff) / 65536) * 2 * Math.PI;
}

/**
 * The CPU mirror of `treeWindOffset` in `TREE_WIND_GLSL`: the displacement
 * of a vertex `height` metres above a tree base at `base` (world metres)
 * of a `treeHeight` m tree, at wind time `time` s.
 */
export function treeWindOffset(
  wind: readonly [number, number, number, number],
  base: readonly [number, number],
  cellSize: readonly [number, number],
  height: number,
  treeHeight: number,
  time: number,
): [number, number, number] {
  const [dx, dy, speed, gustAmount] = wind;
  if (!(speed > 0) || !(treeHeight > 0)) return [0, 0, 0];
  const r = Math.min(Math.max(height / treeHeight, 0), 1.5);
  const bend = r * r;
  const phase = windPhase(Math.floor(base[0] / cellSize[0]), Math.floor(base[1] / cellSize[1]));
  const omega = 1.2 + 0.08 * speed;
  const along = base[0] * dx + base[1] * dy;
  const gust = 1 + gustAmount * Math.sin(0.35 * time - along * 0.004);
  const amplitude = Math.min(WIND_LEAN * speed * treeHeight * gust, WIND_MAX_LEAN * treeHeight);
  const sway = 0.7 + 0.3 * Math.sin(omega * time + phase);
  const flutter = 0.15 * Math.sin(1.7 * omega * time + 2 * phase);
  const ox = (dx * sway - dy * flutter) * amplitude * bend;
  const oy = (dy * sway + dx * flutter) * amplitude * bend;
  const dz = height > 1e-3 ? (-0.5 * (ox * ox + oy * oy)) / height : 0;
  return [ox, oy, dz];
}

/**
 * The shader form. Needs `uGridParams` (the per-frame block) in scope; declares
 * `uWind` (`windUniform`) and `uWindTime` (seconds).
 */
export const TREE_WIND_GLSL = `
uniform vec4 uWind;
uniform float uWindTime;

float windPhase(vec2 cell) {
  uvec2 c = uvec2(ivec2(cell));
  uint h = (c.x * 0x27d4eb2du) ^ (c.y * 0x165667b1u);
  h = (h ^ (h >> 15u)) * 0x85ebca6bu;
  h = h ^ (h >> 13u);
  return float(h & 0xffffu) / 65536.0 * 6.28318530718;
}

vec3 treeWindOffset(vec3 base, float height, float treeHeight) {
  float speed = uWind.z;
  if (speed <= 0.0 || treeHeight <= 0.0) return vec3(0.0);
  vec2 dir = uWind.xy;
  float r = clamp(height / treeHeight, 0.0, 1.5);
  float bend = r * r;
  float phase = windPhase(floor(base.xy / uGridParams.xy));
  float t = uWindTime;
  float omega = 1.2 + 0.08 * speed;
  float gust = 1.0 + uWind.w * sin(0.35 * t - dot(base.xy, dir) * 0.004);
  float amplitude = min(${WIND_LEAN} * speed * treeHeight * gust, ${WIND_MAX_LEAN} * treeHeight);
  float sway = 0.7 + 0.3 * sin(omega * t + phase);
  float flutter = 0.15 * sin(1.7 * omega * t + 2.0 * phase);
  vec2 offset = (dir * sway + vec2(-dir.y, dir.x) * flutter) * amplitude * bend;
  float dz = height > 1e-3 ? -0.5 * dot(offset, offset) / height : 0.0;
  return vec3(offset, dz);
}
`;
