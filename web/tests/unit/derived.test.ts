/**
 * Derived values (M1 step 3) against the catalog's sample values
 * (docs/parameters.json `samples`) and the formulas in docs/parameters.md.
 */
import { describe, expect, it } from 'vitest';

import {
  applyCameraPosition,
  applyHeadingPitch,
  applyTargetPosition,
  cloudThresholds,
  factorToFocalMm,
  focalMmToFactor,
  focalToFov,
  fovToFocal,
  headingPitchFrom,
  imageBuffer,
  resetCameraOnLoad,
  sunVector,
  targetFromHeadingPitch,
  texturePresets,
  treeMeans,
  treeSnowLines,
  viewDistance,
  wrapHeading,
} from '@/scene/derived';
import { defaultSettings } from '@/scene/document';

describe('camera', () => {
  it('derives heading and pitch from camera → target (sample scenes)', () => {
    const cases: [string, [number, number, number], [number, number, number], number, number][] = [
      [
        'Yosemite',
        [73440, 73440, 14300],
        [97319.28125, 85865.6875, 14507.3203125],
        -62.5096,
        0.441267,
      ],
      ['Half Moon Bay', [6080, 1200, 97], [10080, 4320, 274], -52.0458, 1.99831],
      ['Alcatraz', [3280, 14880, 10], [12669.5283203125, 16450.48828125, 46], -80.5046, 0.216665],
    ];
    for (const [name, camera, target, heading, pitch] of cases) {
      const result = headingPitchFrom(camera, target);
      expect(`${name}: ${result.heading.toFixed(2)}`).toBe(`${name}: ${heading.toFixed(2)}`);
      expect(result.pitch).toBeCloseTo(pitch, 3);
    }
  });

  it('wraps heading into (−180, 180]', () => {
    expect(wrapHeading(0)).toBe(0);
    expect(wrapHeading(190)).toBeCloseTo(-170, 6);
    expect(wrapHeading(-190)).toBeCloseTo(170, 6);
    expect(wrapHeading(180)).toBe(180);
    expect(wrapHeading(-180)).toBe(180);
  });

  it('re-aims the target at the stored distance when heading/pitch are set', () => {
    const settings = defaultSettings();
    const distance = viewDistance(settings.camera_position, settings.target_position);
    const patch = applyHeadingPitch(settings, { heading: 30, pitch: -10 });
    expect(patch.camera_position).toEqual(settings.camera_position);
    expect(viewDistance(patch.camera_position, patch.target_position)).toBeCloseTo(distance, 6);
    const derived = headingPitchFrom(patch.camera_position, patch.target_position);
    expect(derived.heading).toBeCloseTo(30, 6);
    expect(derived.pitch).toBeCloseTo(-10, 6);
    expect(targetFromHeadingPitch(patch.camera_position, 30, -10, distance)).toEqual(
      patch.target_position,
    );
  });

  it('keeps a locked axis at the camera value and never moves the target (camera.md Locks)', () => {
    const settings = defaultSettings();
    settings.camera_locks = [1, 0, 0];
    const patch = applyCameraPosition(settings, [
      settings.camera_position[0] + 500,
      settings.camera_position[1] + 200,
      settings.camera_position[2],
    ]);
    expect(patch.camera_position[0]).toBe(settings.camera_position[0]);
    expect(patch.camera_position[1]).toBe(settings.camera_position[1] + 200);
    expect(patch.target_position).toEqual(settings.target_position);
  });

  it('keeps a locked axis at the target value and never moves the camera', () => {
    const settings = defaultSettings();
    settings.camera_locks = [0, 1, 0];
    const patch = applyTargetPosition(settings, [
      settings.target_position[0] + 50,
      settings.target_position[1] + 100,
      settings.target_position[2],
    ]);
    expect(patch.target_position[0]).toBe(settings.target_position[0] + 50);
    expect(patch.target_position[1]).toBe(settings.target_position[1]);
    expect(patch.camera_position).toEqual(settings.camera_position);
  });
});

describe('lens', () => {
  it('converts focal length and field of view (F = mm/16 = 1/tan(FOV/2))', () => {
    expect(focalMmToFactor(32)).toBe(2);
    expect(factorToFocalMm(2)).toBe(32);
    expect(focalToFov(2)).toBeCloseTo(53.1301, 4);
    expect(fovToFocal(53.1301)).toBeCloseTo(2, 4);
    expect(focalToFov(1)).toBeCloseTo(90, 6);
    // The catalog's sample scenes store F = 2 and 4.5.
    expect(focalMmToFactor(0)).toBe(1 / 16);
  });

  it('clamps the field of view to 1–172°', () => {
    expect(fovToFocal(0)).toBeCloseTo(fovToFocal(1), 6);
    expect(fovToFocal(200)).toBeCloseTo(fovToFocal(172), 6);
  });
});

describe('sun', () => {
  it('matches the sample scenes’ sun position vectors', () => {
    const cases: [number, number, [number, number, number]][] = [
      [-105, 52, [8.92025e10, -2.39017e10, 1.18202e11]],
      [-133, 30, [9.50056e10, -8.85942e10, 7.5e10]],
      [-81, 0, [1.48153e11, 2.34652e10, 0]],
    ];
    for (const [azimuth, declination, expected] of cases) {
      const vector = sunVector(azimuth, declination, 1.5e11);
      vector.forEach((value, index) => {
        const target = expected[index]!;
        // Relative agreement; a zero component (declination 0) is absolute.
        if (target === 0) expect(Math.abs(value)).toBeLessThan(1);
        else expect(value / target).toBeCloseTo(1, 5);
      });
    }
  });
});

describe('terrain defaults for a landscape without settings', () => {
  it('uses the ⅓ / ⅔ elevation rule (startup.v4s: 111 … 2502)', () => {
    expect(treeSnowLines(111, 2502)).toEqual({ treeLine: 908, snowLine: 1705 });
  });

  it('resets the camera to the south edge and the target to the grid centre', () => {
    const reset = resetCameraOnLoad({
      width: 258,
      height: 258,
      dx: 30,
      dy: 30,
      minElevation: 111,
      maxElevation: 2502,
    });
    expect(reset.camera).toEqual([3840, 0, 0]);
    expect(reset.target).toEqual([3840, 3840, 1306]);
  });
});

describe('stored derived values', () => {
  it('computes the cloud thresholds of the sample scenes', () => {
    expect(cloudThresholds(20, 20)).toEqual([164, 244]);
    expect(cloudThresholds(60, 10)).toEqual([57, 147]);
    expect(cloudThresholds(40, 1)).toEqual([104, 202]);
    expect(cloudThresholds(35, 50)).toEqual([140, 190]);
  });

  it('computes the tree means with the +2/4 rounding', () => {
    expect(treeMeans([500, 500, 500, 500], [95, 67, 54, 162])).toEqual([500, 95]);
    expect(treeMeans([30, 30, 30, 30], [16, 27, 9, 27])).toEqual([30, 20]);
    expect(treeMeans([50, 150, 150, 150], [50, 40, 60, 30])).toEqual([125, 45]);
  });

  it('truncates instead of rounding for a Vista export', () => {
    // VP4: (a+b+c+d+2)>>2; Vista: trunc((a+b+c+d)/4). The size sum 79 is the
    // documented case that differs: 20 vs 19.
    expect(treeMeans([30, 30, 30, 30], [16, 27, 9, 27], 'vista')).toEqual([30, 19]);
    expect(treeMeans([30, 30, 30, 30], [16, 27, 9, 27], 'vp4')).toEqual([30, 20]);
    expect(treeMeans([50, 50, 50, 50], [50, 50, 50, 50], 'vista')).toEqual([50, 50]);
  });

  it('maps the texture level to its presets', () => {
    expect(texturePresets(0)).toEqual([5, 4]);
    expect(texturePresets(2)).toEqual([7, 6]);
    expect(texturePresets(3)).toEqual([8, 7]);
    expect(texturePresets(4)).toEqual([8, 7]);
  });

  it('sizes the image buffer to the larger side', () => {
    expect(imageBuffer(640, 480)).toEqual([640, 640]);
    expect(imageBuffer(400, 600)).toEqual([600, 600]);
  });
});
