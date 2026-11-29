/**
 * The wave height function  in TypeScript (docs/architecture.md
 * rules 2–4).
 *
 * The kernel (`kernel/src/water.rs`) owns the same function and evaluates it
 * per grid sample, which is all the coarse mesh and the preview need. The
 * original, however, evaluates it at **every leaf-quad corner** — including the
 * subdivision midpoints — *after* the mesh is subdivided
 * (docs/architecture.md rule 2: "for each leaf-quad corner identified as water, the wave
 * height function is added directly to the corner's world z"). Sampling it at
 * 30 m grid spacing instead makes the water a bilinear interpolation of the
 * grid samples: coarse 30 m facets where the renderer has the fine ripple the
 * 10 m wavelength produces. The adaptive detail mesh therefore calls this
 * module per vertex.
 *
 * Every `Math.fround` below is one of the renderer's float32 stores, read off
 * the expected behaviour (docs/architecture.md rule 4): at the three distant sources (1e7 m away)
 * the per-axis offsets round to 0.5–1 m and the phases of terms 2–4 to
 * 0.25–0.5 rad, which is the renderer's fine staircase. `tests/unit/wave.test.ts`
 * checks this against the kernel's own field at every grid sample.
 */
import type { TerrainGrid } from '@/scene/terrain';

/** The three distant sources' bearings relative to `wave_source` (degrees). */
const SOURCE_OFFSETS = [90, 91, 87] as const;
/** Their ring divisors (, , , ). */
const DIVISORS = [23, 19, 13, 51] as const;
/** The peak term's weight. */
const PEAK_RING_COEFF = 0.14;
/** Distance of the three distant sources ( / ). */
const DISTANT_SOURCE_R = 1e7;
/** Degrees → radians divisor. */
const DEG_TO_RAD = 57.29577951308232;
const TWO_PI = Math.PI * 2;

/** The wave inputs the renderer has (a subset of the kernel's `WaveParams`). */
export interface WaveInputs {
  length: number;
  amplitude: number;
  /** Phase in percent of a cycle. */
  phase: number;
  source: number;
  cell_x: number;
  cell_y: number;
  /**
   * The three distant sources (, float x/y/z triples) are computed
   * only by the wave setters, which a VP4 load runs and a Vista-format load
   * does not (the header has no wave fields): after loading a Vista scene in a
   * fresh session they are still zero, so the "plane waves" are rings centred
   * on the grid origin. Read from the live process after
   * `LoadLandscape mountain2.v4s; Render` (all nine floats 0) against
   * `mountain4.v4s` (7071068, 7071068, …).
   */
  sources_at_origin?: boolean;
}

/** The derived constants the setters (…) build. */
export interface WaveConstants {
  /** `80 / length`. */
  kL: number;
  /** `amplitude / 10`. */
  amp: number;
  /** The current phase in radians (, a float32). */
  phi: number;
  /** The three distant sources' float32 positions. */
  sources: readonly (readonly [number, number])[];
  /**
   * The peak source's world position: `(int)col · (float)cellX`, which the
   * x87 forms exactly (`fild` · `fmul dword`).
   */
  peak: readonly [number, number];
}

/** The grid's working-area extremes and the first strict maximum. */
export interface MinMaxPeak {
  min: number;
  max: number;
  peakCol: number;
  peakRow: number;
}

/**
 * : min (ignoring 0 and −0x8000), max and the first strict maximum in
 * row-major order over the working area `0..=w × 0..=h`.
 */
export function minMaxPeak(grid: TerrainGrid): MinMaxPeak {
  const stride = grid.width + 2;
  let min = 0x7fff;
  let max = -0x7fff;
  let peakCol = 0;
  let peakRow = 0;
  for (let row = 0; row <= grid.height; row += 1) {
    for (let col = 0; col <= grid.width; col += 1) {
      const value = grid.data[row * stride + col] ?? 0;
      if (value < min && value !== 0 && value > -0x8000) min = value;
      if (max < value) {
        max = value;
        peakCol = col;
        peakRow = row;
      }
    }
  }
  if (max < min) min = max;
  return { min, max, peakCol, peakRow };
}

/** Build the derived constants (…). `L = 0` maps to 1, like the GUI. */
export function waveConstants(inputs: WaveInputs, peak: readonly [number, number]): WaveConstants {
  const length = inputs.length === 0 ? 1 : inputs.length;
  const sources: [number, number][] = [];
  for (const offset of SOURCE_OFFSETS) {
    if (inputs.sources_at_origin) {
      sources.push([0, 0]);
      continue;
    }
    const theta = (inputs.source + offset) / DEG_TO_RAD;
    sources.push([
      Math.fround(Math.cos(theta) * -DISTANT_SOURCE_R),
      Math.fround(Math.sin(theta) * DISTANT_SOURCE_R),
    ]);
  }
  return {
    kL: Math.fround(80 / length),
    amp: Math.fround(inputs.amplitude / 10),
    // the implementation is a float32.
    phi: Math.fround((inputs.phase * TWO_PI) / 100),
    sources,
    peak,
  };
}

/**
 * One ring term's sine, matching the expected rounding
 * (the renderer stores the per-axis offsets as float32):
 *
 * - the per-axis offsets to the source are stored as **float32** — at 1e7 m
 *   that rounds each to 0.5–1 m, which is the staircase; the distance itself
 *   stays double;
 * - the phase `d·kL/D` is stored as float32 for the 2nd–4th terms (at ~3e6 rad
 *   that quantises it to 0.25–0.5 rad) but the first term keeps the unrounded
 *   value;
 * - `phi` is a float32 global (`fadd dword [the implementation]`).
 */
function ringSin(
  ox: number,
  oy: number,
  divisor: number,
  constants: WaveConstants,
  roundPhase: boolean,
): number {
  const a = Math.fround(ox);
  const b = Math.fround(oy);
  const distance = Math.sqrt(a * a + b * b);
  let phase = (distance * constants.kL) / divisor;
  if (roundPhase) phase = Math.fround(phase);
  return Math.sin(phase + constants.phi);
}

/** : the wave height at world position `(x, y)` (float32 inputs). */
export function waveAt(x: number, y: number, constants: WaveConstants): number {
  const fx = Math.fround(x);
  const fy = Math.fround(y);
  const [s1, s2, s3] = constants.sources;
  // The running sum is stored as float32 after every term.
  let sum = Math.fround(ringSin(s1![0] - fx, s1![1] - fy, DIVISORS[0], constants, false));
  sum = Math.fround(ringSin(s2![0] - fx, s2![1] - fy, DIVISORS[1], constants, true) + sum);
  sum = Math.fround(ringSin(s3![0] - fx, s3![1] - fy, DIVISORS[2], constants, true) + sum);
  const peak = ringSin(
    constants.peak[0] - fx,
    constants.peak[1] - fy,
    DIVISORS[3],
    constants,
    true,
  );
  sum = Math.fround(peak * PEAK_RING_COEFF + sum);
  return (sum * constants.amp) / constants.kL;
}

/**
 * The constants for a document's wave settings and a grid: the peak source is
 * the grid's own highest sample, exactly what the kernel's
 * `wave_heights` uses when the params do not pin it.
 */
export function waveConstantsForGrid(inputs: WaveInputs, grid: TerrainGrid): WaveConstants {
  const scan = minMaxPeak(grid);
  return waveConstants(inputs, [
    scan.peakCol * Math.fround(inputs.cell_x),
    scan.peakRow * Math.fround(inputs.cell_y),
  ]);
}
