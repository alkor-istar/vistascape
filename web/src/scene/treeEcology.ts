/**
 * The ecological tree placement's moisture input (Enhanced `ecologicalTrees`).
 *
 * The kernel's ecological pass (`kernel/src/trees/ecology.rs`) scales each
 * forest cell's Poisson acceptance by a suitability built from the slope, the
 * aspect, the altitude band and the **wetness**. Slope, aspect and altitude
 * come from the grid the kernel already has; the wetness is the terrain
 * analysis' topographic wetness index (`uTerrainAux` layer 0, channel G,
 * `scene/terrainAnalysis.ts`), which this module cuts out of the published
 * layers as one byte per grid buffer sample.
 *
 * The analysis is asynchronous. Until it describes the tree layer's grid, the
 * kernel gets no wetness and the moisture term is 1 (slope, aspect and the
 * altitude band still apply); when the layers land, the tree key changes and
 * the layer is re-placed once. A final render waits for the analysis before
 * the colour maps (`whenRenderInputsSettled`), so a still always uses it.
 */
import type { TerrainAuxMaps } from '@/render/terrainAux';

import type { TerrainGrid } from './terrain';

/** The wetness layer handed to the kernel, with the key the tree layer uses. */
export interface EcologyWetness {
  /** The analysis key (equal keys, equal bytes). */
  key: string;
  /** One byte per grid buffer sample, `(width+2)·(height+2)`. */
  data: Uint8Array;
}

/** Extracted channels, by analysis result. */
const extracted = new WeakMap<TerrainAuxMaps, EcologyWetness>();

/**
 * The wetness bytes of `maps` when they describe `grid` (same object, same
 * shape), else null. Cached per analysis result.
 */
export function ecologyWetness(
  maps: TerrainAuxMaps | null,
  grid: TerrainGrid,
): EcologyWetness | null {
  if (!maps || maps.grid !== grid) return null;
  const samples = (grid.width + 2) * (grid.height + 2);
  if (maps.width !== grid.width || maps.height !== grid.height) return null;
  if (maps.layers < 1 || maps.data.length < samples * 4) return null;
  const cached = extracted.get(maps);
  if (cached) return cached;
  const data = new Uint8Array(samples);
  // Layer 0 is the first `samples·4` bytes, RGBA; wetness is G.
  for (let index = 0; index < samples; index += 1) data[index] = maps.data[index * 4 + 1]!;
  const result = { key: maps.key, data };
  extracted.set(maps, result);
  return result;
}
