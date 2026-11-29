import { describe, expect, it } from 'vitest';

import {
  DEFAULT_NEAR,
  NEAR_CAP,
  TERRAIN_PAD,
  nearestDistanceBound,
  sceneNearPlane,
  type NearPlaneInputs,
} from '@/render/depthRange';
import type { TerrainGrid } from '@/scene/terrain';

/** A `cells × cells` grid at constant elevation `z` (data is `(w+2)·(h+2)`). */
function flatGrid(cells: number, z: number): TerrainGrid {
  return {
    width: cells,
    height: cells,
    data: new Int16Array((cells + 2) * (cells + 2)).fill(z),
  };
}

function inputs(overrides: Partial<NearPlaneInputs>): NearPlaneInputs {
  return {
    camera: [1500, 1500, 500],
    factor: 2,
    grid: flatGrid(100, 100),
    dx: 30,
    dy: 30,
    verticalScale: 1,
    ...overrides,
  };
}

describe('sceneNearPlane', () => {
  it('keeps the old 1 m near plane for a camera close to the ground', () => {
    expect(sceneNearPlane(inputs({ camera: [1500, 1500, 100 + TERRAIN_PAD + 1] }))).toBe(
      DEFAULT_NEAR,
    );
    // Below the terrain's top (a valley camera): nothing can be proven.
    expect(sceneNearPlane(inputs({ camera: [1500, 1500, 50] }))).toBe(DEFAULT_NEAR);
  });

  it('raises near with the clearance, within the frustum bound and the cap', () => {
    const bound = nearestDistanceBound(inputs({}));
    expect(bound).toBe(500 - 100 - TERRAIN_PAD);
    const near = sceneNearPlane(inputs({}));
    // Half the view depth that distance can have inside the pyramid.
    expect(near).toBeCloseTo((bound / Math.sqrt(1 + 2 / 4)) * 0.5, 6);
    expect(sceneNearPlane(inputs({ camera: [1500, 1500, 20000] }))).toBe(NEAR_CAP);
  });

  it('accounts for trees, houses, waves, clouds, the horizon and the stars', () => {
    const base = nearestDistanceBound(inputs({}));
    const tree = new Float32Array(10);
    tree.set([1500, 1500, 100, 1, 0, 0, 0, 0, 0, 0]);
    const withTree = nearestDistanceBound(
      inputs({ trees: { instances: tree, count: 1, stride: 10, sizes: [100] } }),
    );
    expect(withTree).toBe(500 - (100 + 151));
    const house = new Float32Array(10);
    house.set([1500, 1500, 100, 10, 10, 200]);
    expect(
      nearestDistanceBound(inputs({ houses: { instances: house, count: 1, stride: 10 } })),
    ).toBe(500 - (100 + 221));
    expect(nearestDistanceBound(inputs({ waveHeight: 30 }))).toBe(base - 30);
    expect(nearestDistanceBound(inputs({ horizonZ: 450 }))).toBe(50);
    // The camera inside the cloud layer's height band.
    expect(
      nearestDistanceBound(inputs({ clouds: { altitude: 1000, minElevation: 100, spacingX: 30 } })),
    ).toBe(0);
    expect(
      nearestDistanceBound(inputs({ camera: [1500, 1500, 30000], starsOn: true })),
    ).toBeLessThanOrEqual(15000);
  });
});
