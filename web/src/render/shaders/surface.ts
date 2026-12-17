/**
 * The smooth sub-cell surface GLSL (Enhanced `SMOOTH_TERRAIN`), shared by the
 * lit terrain vertex stage (`terrain.ts`) and the shadow depth pass
 * (`shadow.ts`), so the shadow caster is the surface the frame draws.
 * An embedding stage defines `heightAt`, `waveAt`, `uGridMax` and the
 * per-frame block (`uTerrainLines`, `uGridParams`).
 */

/**
 * The smooth sub-cell surface (Enhanced `SMOOTH_TERRAIN`), the GLSL mirror of
 * `terrainSurface.ts`: a monotone bicubic through the grid samples (limited
 * Fritsch–Butland tangents, one-sided sharpness-scaled tangents at an
 * extremum, the linear/cubic `smoothness` blend, the x-then-y and y-then-x
 * orders averaged) with its analytic gradient carried as a dual number
 * through the second pass. The samples are the same `height · scale + wave`
 * values `heightSample` interpolates, extrapolated linearly past the grid.
 *
 * `uSurface` = (smoothness, peak sharpness, steep-face kick damping, 1 = low
 * tier: bilinear heights, bicubic normals). Compiles to nothing without the
 * flag.
 */
export const SURFACE_GLSL = `#if SMOOTH_TERRAIN
uniform vec4 uSurface;

float surfaceCorner(ivec2 c) {
  ivec2 k = clamp(c, ivec2(0), ivec2(uGridMax));
  return float(heightAt(k)) * uTerrainLines.w + waveAt(k);
}

// The limited knot tangent: own = this cell's secant, other = the far one.
float surfaceTangent(float own, float other) {
  float p = own * other;
  if (p > 0.0) return 2.0 * p / (own + other);
  if (p < 0.0) return uSurface.y * sign(own) * min(abs(own), abs(other));
  return 0.0;
}

// The tangent's derivative along another axis (its dual part).
float surfaceTangentDual(float own, float other, float dOwn, float dOther) {
  float p = own * other;
  if (p > 0.0) {
    float sum = own + other;
    return 2.0 * (other * other * dOwn + own * own * dOther) / (sum * sum);
  }
  if (p < 0.0) {
    return abs(own) <= abs(other)
      ? uSurface.y * dOwn
      : uSurface.y * sign(own) * sign(other) * dOther;
  }
  return 0.0;
}

// One 1D cell [p.y, p.z] at t: (value, d/dt, d/d(other axis) from dp).
vec3 surfaceCell(vec4 p, vec4 dp, float t) {
  float a = p.y - p.x;
  float d = p.z - p.y;
  float b = p.w - p.z;
  float m1 = surfaceTangent(d, a);
  float m2 = surfaceTangent(d, b);
  float t2 = t * t;
  float t3 = t2 * t;
  float h00 = 2.0 * t3 - 3.0 * t2 + 1.0;
  float h01 = 3.0 * t2 - 2.0 * t3;
  float h10 = t3 - 2.0 * t2 + t;
  float h11 = t3 - t2;
  float s = uSurface.x;
  float linear = (1.0 - t) * p.y + t * p.z;
  float cubic = h00 * p.y + h01 * p.z + h10 * m1 + h11 * m2;
  float dh00 = 6.0 * t2 - 6.0 * t;
  float cubicDt = dh00 * p.y - dh00 * p.z + (3.0 * t2 - 4.0 * t + 1.0) * m1
                + (3.0 * t2 - 2.0 * t) * m2;
  float dm1 = surfaceTangentDual(d, a, dp.z - dp.y, dp.y - dp.x);
  float dm2 = surfaceTangentDual(d, b, dp.z - dp.y, dp.w - dp.z);
  float dLinear = (1.0 - t) * dp.y + t * dp.z;
  float dCubic = h00 * dp.y + h01 * dp.z + h10 * dm1 + h11 * dm2;
  return vec3(linear + s * (cubic - linear),
              d + s * (cubicDt - d),
              dLinear + s * (dCubic - dLinear));
}

// The surface at a fractional grid point: (h, dh/dgx, dh/dgy).
vec3 surfaceSample(vec2 g) {
  vec2 gc = clamp(g, vec2(0.0), uGridMax);
  vec2 maxCell = max(uGridMax - vec2(1.0), vec2(0.0));
  vec2 cell = clamp(floor(gc), vec2(0.0), maxCell);
  vec2 t = gc - cell;
  ivec2 c0 = ivec2(cell);
  // The 4×4 neighbourhood, rows y = -1..2, extrapolated past the grid.
  mat4 p;
  for (int r = 0; r < 4; r++) {
    for (int k = 0; k < 4; k++) p[r][k] = surfaceCorner(c0 + ivec2(k - 1, r - 1));
  }
  bool lowX = c0.x - 1 < 0;
  bool highX = float(c0.x + 2) > uGridMax.x;
  bool lowY = c0.y - 1 < 0;
  bool highY = float(c0.y + 2) > uGridMax.y;
  for (int r = 0; r < 4; r++) {
    if (lowX) p[r][0] = 2.0 * p[r][1] - p[r][2];
    if (highX) p[r][3] = 2.0 * p[r][2] - p[r][1];
  }
  if (lowY) p[0] = 2.0 * p[1] - p[2];
  if (highY) p[3] = 2.0 * p[2] - p[1];
  // x then y.
  vec4 rv;
  vec4 rd;
  for (int r = 0; r < 4; r++) {
    vec3 e = surfaceCell(p[r], vec4(0.0), t.x);
    rv[r] = e.x;
    rd[r] = e.y;
  }
  vec3 xy = surfaceCell(rv, rd, t.y);
  // y then x.
  for (int k = 0; k < 4; k++) {
    vec3 e = surfaceCell(vec4(p[0][k], p[1][k], p[2][k], p[3][k]), vec4(0.0), t.y);
    rv[k] = e.x;
    rd[k] = e.y;
  }
  vec3 yx = surfaceCell(rv, rd, t.x);
  return vec3((xy.x + yx.x) * 0.5, (xy.z + yx.y) * 0.5, (xy.y + yx.z) * 0.5);
}

// The surface normal from a surfaceSample result (gradient per grid unit).
vec3 surfaceNormal(vec3 surf) {
  return normalize(vec3(-surf.y / uGridParams.x, -surf.z / uGridParams.y, 1.0));
}

// The steep-face kick factor 1 - steep * smoothstep(tan²30°, tan²55°, |∇h|²).
float surfaceKickScale(vec3 surf) {
  vec2 grad = surf.yz / uGridParams.xy;
  return 1.0 - uSurface.z * smoothstep(${(1 / 3).toFixed(9)}, ${(Math.tan((55 * Math.PI) / 180) ** 2).toFixed(9)}, dot(grad, grad));
}
#endif`;
