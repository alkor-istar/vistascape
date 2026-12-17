import { describe, expect, it } from 'vitest';

import {
  dollyToPointPatch,
  focusPatch,
  frameAllPatch,
  orbitPatch,
  panPatch,
  sunMarker,
} from '@/render/navigation';
import { headingPitchFrom, sunFromRay, sunVector, viewDistance } from '@/scene/derived';
import { createDefaultDocument } from '@/scene/document';
import type { SceneSettings } from '@/scene/schema.gen';

type P3 = [number, number, number];

function settings(overrides: Partial<SceneSettings> = {}): SceneSettings {
  const base = createDefaultDocument().settings;
  const camera: P3 = [1000, 200, 600];
  const target: P3 = [1000, 1200, 300];
  return {
    ...base,
    camera_position: camera,
    target_position: target,
    camera_locks: [0, 0, 0],
    bank: 0,
    focal_length: 1.5,
    ...headingPitchFrom(camera, target),
    ...overrides,
  } as SceneSettings;
}

const distance = (patch: {
  camera_position: readonly number[];
  target_position: readonly number[];
}) => viewDistance(patch.camera_position as P3, patch.target_position as P3);

/** A level camera at the origin looking north. */
function level(): SceneSettings {
  const camera: P3 = [0, 0, 100];
  const target: P3 = [0, 1000, 100];
  return settings({
    camera_position: camera,
    target_position: target,
    ...headingPitchFrom(camera, target),
  });
}

describe('orbitPatch', () => {
  it('keeps the target and the camera-target distance', () => {
    const s = settings();
    const patch = orbitPatch(s, 40, -25);
    expect(patch.target_position).toEqual(s.target_position);
    expect(distance(patch)).toBeCloseTo(distance(s), 6);
    expect(patch.camera_position).not.toEqual(s.camera_position);
  });

  it('a zero drag is the identity', () => {
    const s = settings();
    const patch = orbitPatch(s, 0, 0);
    patch.camera_position.forEach((value, i) =>
      expect(value).toBeCloseTo(s.camera_position[i]!, 6),
    );
  });

  it('drags right to move the camera left (the scene follows the cursor)', () => {
    const s = settings();
    expect(orbitPatch(s, 50, 0).camera_position[0]).toBeLessThan(s.camera_position[0]);
  });

  it('clamps the pitch short of the poles', () => {
    const patch = orbitPatch(settings(), 0, -100000);
    expect(patch.pitch).toBeLessThanOrEqual(89.0001);
    expect(Number.isFinite(patch.heading)).toBe(true);
  });

  it('respects a locked camera axis', () => {
    const s = settings({ camera_locks: [0, 0, 1] });
    expect(orbitPatch(s, 10, 30).camera_position[2]).toBe(s.camera_position[2]);
  });
});

describe('panPatch', () => {
  it('moves camera and target by the same vector', () => {
    const s = settings();
    const patch = panPatch(s, 30, 20, 800, 600);
    const dc = patch.camera_position.map((v, i) => v - s.camera_position[i]!);
    const dt = patch.target_position.map((v, i) => v - s.target_position[i]!);
    dc.forEach((v, i) => expect(v).toBeCloseTo(dt[i]!, 6));
    expect(Math.hypot(...dc)).toBeGreaterThan(0);
    expect(patch.heading).toBeCloseTo(s.heading, 6);
    expect(patch.pitch).toBeCloseTo(s.pitch, 6);
  });

  it('drags right to move the camera left', () => {
    const s = settings();
    expect(panPatch(s, 40, 0, 800, 600).camera_position[0]).toBeLessThan(s.camera_position[0]);
  });
});

describe('dollyToPointPatch', () => {
  it('moves the camera toward the hit and keeps the view direction', () => {
    const s = settings();
    const point: P3 = [1400, 900, 100];
    const patch = dollyToPointPatch(s, 1, point)!;
    const before = Math.hypot(...point.map((v, i) => v - s.camera_position[i]!));
    const after = Math.hypot(...point.map((v, i) => v - patch.camera_position[i]!));
    expect(after).toBeLessThan(before);
    expect(patch.heading).toBeCloseTo(s.heading, 6);
    expect(distance(patch)).toBeCloseTo(distance(s), 6);
  });

  it('moves away for a negative notch and never passes the point', () => {
    const s = settings();
    const point: P3 = [1400, 900, 100];
    const far = dollyToPointPatch(s, -2, point)!;
    expect(far.camera_position[1]).toBeLessThan(s.camera_position[1]);
    const near = dollyToPointPatch(s, 1000, point)!;
    const rest = Math.hypot(...point.map((v, i) => v - near.camera_position[i]!));
    expect(rest).toBeGreaterThan(0);
  });

  it('returns null for zero notches', () => {
    expect(dollyToPointPatch(settings(), 0, [0, 0, 0])).toBeNull();
  });
});

describe('focusPatch', () => {
  it('targets the hit and keeps the camera offset', () => {
    const s = settings();
    const point: P3 = [500, 700, 120];
    const patch = focusPatch(s, point);
    expect(patch.target_position).toEqual(point);
    patch.camera_position.forEach((v, i) =>
      expect(v - point[i]!).toBeCloseTo(s.camera_position[i]! - s.target_position[i]!, 6),
    );
  });

  it('moves in to a third of the offset with close', () => {
    const s = settings();
    const point: P3 = [500, 700, 120];
    expect(distance(focusPatch(s, point, true))).toBeCloseTo(distance(s) / 3, 6);
  });
});

describe('frameAllPatch', () => {
  it('aims at the middle of the terrain from a distance that fits it', () => {
    const patch = frameAllPatch(settings(), { width: 4000, depth: 3000, minZ: 0, maxZ: 800 });
    expect(patch.target_position).toEqual([2000, 1500, 400]);
    expect(distance(patch)).toBeGreaterThan(2500);
  });
});

describe('sunFromRay', () => {
  it('inverts sunVector across quadrants', () => {
    for (const azimuth of [-170, -90, -10, 0, 35, 90, 135, 179]) {
      for (const declination of [0, 15, 45, 80]) {
        const back = sunFromRay(sunVector(azimuth, declination, 1));
        expect(back.azimuth).toBeCloseTo(azimuth, 6);
        expect(back.declination).toBeCloseTo(declination, 6);
      }
    }
  });

  it('clamps a sun below the horizon and survives zenith', () => {
    expect(sunFromRay([1, 0, -1]).declination).toBe(0);
    const zenith = sunFromRay([0, 0, 1], 25);
    expect(zenith.declination).toBe(90);
    expect(zenith.azimuth).toBe(25);
  });
});

describe('sunMarker', () => {
  it('puts a sun straight ahead in the middle of the frame', () => {
    const marker = sunMarker(level(), 0, 0, 800, 600);
    expect(marker.onScreen).toBe(true);
    expect(marker.x).toBeCloseTo(400, 3);
  });

  it('rides the edge for a sun behind the camera', () => {
    const marker = sunMarker(level(), 180, 30, 800, 600);
    expect(marker.onScreen).toBe(false);
    expect(marker.x).toBeGreaterThanOrEqual(0);
    expect(marker.x).toBeLessThanOrEqual(800);
    expect(marker.y).toBeGreaterThanOrEqual(0);
    expect(marker.y).toBeLessThanOrEqual(600);
  });
});
