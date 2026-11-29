/**
 * The strata stacking direction as the renderer stores it: one unit vector
 * (`strata_dir = (−cos D·sin A, cos D·cos A, sin D)`), picked as a
 * (declination, azimuth) pair on the `getvect` "Stack direction" dial.
 *
 * Shared by the Terrain screen's stacking block and the Placement screen's own
 * copy of it (features/terrain.md, features/placement.md): both write the same
 * `settings.strata_dir`, so the conversion lives here, not in either screen.
 */

const DEG = Math.PI / 180;

/** The declination/azimuth pair the stacking vector came from. */
export function strataAngles(vector: readonly [number, number, number]): {
  declination: number;
  azimuth: number;
} {
  const [x, y, z] = vector;
  const declination = Math.round(Math.asin(Math.max(-1, Math.min(1, z))) / DEG);
  const azimuth = Math.round(Math.atan2(-x, y) / DEG);
  return { declination, azimuth };
}

/** The stored unit vector for an integer (declination, azimuth) pick. */
export function strataVector(declination: number, azimuth: number): [number, number, number] {
  const d = declination * DEG;
  const a = azimuth * DEG;
  return [-Math.cos(d) * Math.sin(a), Math.cos(d) * Math.cos(a), Math.sin(d)];
}
