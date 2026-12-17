// @vitest-environment node
/** Ray picking against the heightfield (`render/pick.ts`). */
import { describe, expect, it } from 'vitest';

import { cameraFrame, normalize, pixelRay, subtract, type Ray, type Vec3 } from '@/render/camera';
import { pickTerrain } from '@/render/pick';
import { elevationAt } from '@/scene/terrainSampling';
import type { TerrainGrid } from '@/scene/terrain';

/** A padded working grid (`(w+2)·(h+2)`), heights from a function of the sample. */
function grid(
  width: number,
  height: number,
  at: (col: number, row: number) => number,
): TerrainGrid {
  const stride = width + 2;
  const data = new Int16Array(stride * (height + 2));
  for (let row = 0; row < height + 2; row += 1) {
    for (let col = 0; col < width + 2; col += 1) data[row * stride + col] = at(col, row);
  }
  return { width, height, data };
}

const ray = (origin: Vec3, toward: Vec3): Ray => ({
  origin,
  direction: normalize(subtract(toward, origin)),
});

describe('pickTerrain', () => {
  const flat = grid(10, 10, () => 100);

  it('hits a flat plane straight below', () => {
    const hit = pickTerrain(ray([35, 45, 500], [35, 45, 0]), flat, 10, 10);
    expect(hit).not.toBeNull();
    expect(hit!.point[0]).toBeCloseTo(35, 6);
    expect(hit!.point[1]).toBeCloseTo(45, 6);
    expect(hit!.point[2]).toBeCloseTo(100, 6);
    expect(hit!.distance).toBeCloseTo(400, 6);
    expect(hit!.cell).toEqual([3, 4]);
  });

  it('hits a flat plane along an oblique ray from outside the footprint', () => {
    // 45 degrees down toward +X from west of the grid; the plane is at z = 100.
    const hit = pickTerrain(
      { origin: [-200, 50, 400], direction: normalize([1, 0, -1]) },
      flat,
      10,
      10,
    );
    expect(hit).not.toBeNull();
    expect(hit!.point[0]).toBeCloseTo(100, 4);
    expect(hit!.point[2]).toBeCloseTo(100, 4);
    expect(hit!.cell).toEqual([9, 5]);
  });

  it('finds the surface of a ramp', () => {
    // Height rises 10 m per column on 10 m cells: z = x.
    const ramp = grid(20, 20, (col) => col * 10);
    const hit = pickTerrain(ray([50, 100, 300], [50, 100, 0]), ramp, 10, 10);
    expect(hit!.point[2]).toBeCloseTo(50, 6);
    // A shallow ray down the slope hits where the surface crosses it.
    const across = pickTerrain(
      { origin: [0, 100, 150], direction: normalize([1, 0, -0.25]) },
      ramp,
      10,
      10,
    );
    // z = 150 - 0.25 x meets z = x at x = 120.
    expect(across!.point[0]).toBeCloseTo(120, 4);
    expect(across!.point[2]).toBeCloseTo(120, 4);
  });

  it('agrees with elevationAt at the hit on rough ground', () => {
    const rough = grid(16, 16, (col, row) => ((col * 37 + row * 91) % 53) * 3);
    const hit = pickTerrain(ray([10, 10, 900], [120, 100, 0]), rough, 10, 10);
    expect(hit).not.toBeNull();
    const [x, y, z] = hit!.point;
    expect(z).toBeCloseTo(elevationAt(rough, x, y, 10, 10), 6);
  });

  it('misses when the ray looks away or leaves the footprint', () => {
    expect(pickTerrain(ray([50, 50, 500], [50, 50, 900]), flat, 10, 10)).toBeNull();
    expect(pickTerrain({ origin: [-50, 50, 500], direction: [1, 0, 0] }, flat, 10, 10)).toBeNull();
    expect(pickTerrain(ray([500, 500, 500], [600, 600, 0]), flat, 10, 10)).toBeNull();
    expect(pickTerrain({ origin: [0, 0, 0], direction: [0, 0, 0] }, flat, 10, 10)).toBeNull();
  });

  it('honours maxDistance', () => {
    const down = ray([35, 45, 500], [35, 45, 0]);
    expect(pickTerrain(down, flat, 10, 10, 1, { maxDistance: 300 })).toBeNull();
    expect(pickTerrain(down, flat, 10, 10, 1, { maxDistance: 450 })).not.toBeNull();
  });

  it('clamps cells at the grid edge', () => {
    const hit = pickTerrain(ray([99.999, 99.999, 300], [99.999, 99.999, 0]), flat, 10, 10);
    expect(hit!.cell).toEqual([9, 9]);
    const corner = pickTerrain(ray([0, 0, 300], [0, 0, 0]), flat, 10, 10);
    expect(corner!.cell).toEqual([0, 0]);
  });

  it('scales the surface by the vertical scale', () => {
    const down = ray([35, 45, 1000], [35, 45, 0]);
    expect(pickTerrain(down, flat, 10, 10, 1)!.point[2]).toBeCloseTo(100, 6);
    expect(pickTerrain(down, flat, 10, 10, 2.5)!.point[2]).toBeCloseTo(250, 6);
    // A ridge one column wide that a level ray clears at scale 1 and hits at scale 2.
    const ridge = grid(10, 10, (col) => (col === 5 ? 100 : 0));
    const level = ray([0, 50, 150], [100, 50, 150]);
    expect(pickTerrain(level, ridge, 10, 10, 1)).toBeNull();
    expect(pickTerrain(level, ridge, 10, 10, 2)).not.toBeNull();
  });

  it('reports the entry point for a ray that starts below the ground', () => {
    const hit = pickTerrain(ray([35, 45, 10], [35, 45, 0]), flat, 10, 10);
    expect(hit!.distance).toBe(0);
  });

  it('works with a camera ray from pixelRay (the viewport centre looks at the target)', () => {
    const camera: Vec3 = [20, 20, 400];
    const target: Vec3 = [70, 80, 100];
    const frame = cameraFrame(camera, target);
    const centre = pixelRay(320, 240, camera, frame, 1, 640, 480);
    const hit = pickTerrain(centre, flat, 10, 10);
    expect(hit!.point[0]).toBeCloseTo(70, 1);
    expect(hit!.point[1]).toBeCloseTo(80, 1);
  });
});
