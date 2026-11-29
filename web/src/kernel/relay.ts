import type { TerrainGrid } from '@/scene/terrain';

import type { KernelClient } from './client';

/** The part of the client a relay needs (the scene modules' fakes omit it). */
export interface GridCopyKernel {
  /** See {@link KernelClient.privateGrid}; absent on the test seams. */
  privateGrid?: KernelClient['privateGrid'];
}

/**
 * One reusable kernel-private copy of the grid a pass is working on.
 *
 * The kernel calls clone their input grid into the worker, so a pass that runs
 * several grid calls over the same landscape (the colour-map drain runs five:
 * colour, placement, instances, houses, shade; the wave drain runs one per
 * phase change) would copy 8.4 MB (2050²) or 33.6 MB (4098²) per call. A grid
 * from `KernelClient.privateGrid` is instead *moved* into the worker and handed
 * back in the reply, so copying it once and reusing it costs one copy for the
 * whole batch and nothing per call.
 *
 * The copy is invisible to the renderer and the UI (they read the source grid),
 * which is what makes moving its buffer safe. It is remade only when the source
 * grid object — or its `data` buffer — changes, and when a failed call left it
 * empty (`KernelClient.privateGrid`'s contract): the source is always intact,
 * so the relay heals itself on the next call.
 */
export class GridRelay {
  private source: TerrainGrid | null = null;
  private sourceData: Int16Array | null = null;
  private copy: TerrainGrid | null = null;

  /** The private copy of `source`, made once per source grid version. */
  kernelGrid(client: GridCopyKernel, source: TerrainGrid): TerrainGrid {
    const copy = this.copy;
    if (
      copy !== null &&
      copy.data.length > 0 &&
      this.source === source &&
      this.sourceData === source.data
    ) {
      return copy;
    }
    const next = client.privateGrid?.(source) ?? source;
    this.source = source;
    this.sourceData = source.data;
    this.copy = next;
    return next;
  }

  /** Drop the copy, so the next `kernelGrid` makes a new one. */
  reset(): void {
    this.source = null;
    this.sourceData = null;
    this.copy = null;
  }
}
