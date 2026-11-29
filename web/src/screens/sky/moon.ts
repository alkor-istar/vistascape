/**
 * The moon's direction (docs/parameters.md §Sun and moon): `moon_pos` is the
 * only record of it — a vector at `moon_distance` with the same convention as
 * `sun_pos`, `(−d·cos D·sin A, d·cos D·cos A, d·sin D)`, where `A` is the
 * azimuth (counter-clockwise from north, west positive) and `D` the
 * declination above the horizon.
 *
 * The Sky screen's moon position widget stores the vector from an
 * (azimuth, declination) pick and reads the angles back out of it, so the
 * distance of the current vector is preserved (a scene may carry a moon at
 * another distance).
 */
export const MOON_DISTANCE = 3.8e8;

const DEG = Math.PI / 180;

export interface SkyAngles {
  /** Degrees above the horizon, 0 … 90. */
  declination: number;
  /** Degrees counter-clockwise from north, −180 … 180. */
  azimuth: number;
}

/** The (declination, azimuth) pair a stored `moon_pos` points at. */
export function moonAngles(position: readonly [number, number, number]): SkyAngles {
  const [x, y, z] = position;
  const radius = Math.hypot(x, y, z);
  if (!(radius > 0)) return { declination: 0, azimuth: 0 };
  const declination = Math.round(Math.asin(Math.max(-1, Math.min(1, z / radius))) / DEG);
  const raw = Math.round(Math.atan2(-x, y) / DEG);
  // atan2 gives −180 for the exact south axis; the sun uses (−180, 180].
  return { declination, azimuth: raw === -180 ? 180 : raw };
}

/** The stored `moon_pos` for a direction at `distance` metres. */
export function moonPosition(
  declination: number,
  azimuth: number,
  distance: number = MOON_DISTANCE,
): [number, number, number] {
  const d = declination * DEG;
  const a = azimuth * DEG;
  return [
    -distance * Math.cos(d) * Math.sin(a),
    distance * Math.cos(d) * Math.cos(a),
    distance * Math.sin(d),
  ];
}

/** The distance of a stored `moon_pos`, or the constant when it has none. */
export function moonDistance(position: readonly [number, number, number]): number {
  const radius = Math.hypot(position[0], position[1], position[2]);
  return radius > 0 ? radius : MOON_DISTANCE;
}
