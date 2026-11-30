// @vitest-environment node
/**
 * The moon's phase terminator (R9 / A2, D3 §4): the renderer shades the sphere
 * with `ftol(sqrt(max(dot(sun, n̂), 0))·255.9)`, so the visible disc is a
 * sphere lit from the sun direction — a full moon when the sun is behind the
 * camera, a half when it is at 90°, a crescent as it goes behind — and the
 * port draws only the near hemisphere (the far one would paint over it, the
 * defect that made the disc look wrong).
 *
 * The reference numbers are in
 * (the moon-phase probe).
 */
import { describe, expect, it } from 'vitest';

import {
  disc,
  moonShade,
  MOON_RADIUS_SCALE,
  type AtmosphereInputs,
  type SlotColour,
} from '@/render/atmosphere';
import { dot, normalize, type Vec3 } from '@/render/camera';

/** The `moon-in-view-b2` scene: `startup.v4s` colours, az -90°, decl 45°. */
const CAMERA: Vec3 = [3840, 0, 3505];
const MOON_POS: Vec3 = [0, 357068995, 129967664];

function inputs(sunDir: Vec3): AtmosphereInputs {
  return {
    camera: CAMERA,
    minElevation: 352,
    maxElevation: 5200,
    hazeDensity: 0,
    sunDir,
    sun: [237, 237, 237],
    ambient: [17, 17, 17],
    hazeLit: [128, 128, 128],
    skyHazeLit: [128, 128, 128],
    gain: 200,
    reference: 181,
    phong: true,
    antialiasing: true,
    imageSize: [800, 600],
    frame: {
      forward: [0, 1, 0],
      right: [1, 0, 0],
      up: [0, 0, 1],
    },
    factor: 2,
    aerialPerspective: false,
    starCatalogue: false,
  };
}

const MOON: SlotColour = { rgb: [255, 255, 255], phongIntensity: 0, phongSharpness: 0 };

/** The sun vector: x = -sin az·cos decl, y = cos az·cos decl, z = sin decl. */
function sunVector(azDeg: number, declDeg: number): Vec3 {
  const az = (azDeg * Math.PI) / 180;
  const decl = (declDeg * Math.PI) / 180;
  return [-Math.sin(az) * Math.cos(decl), Math.cos(az) * Math.cos(decl), Math.sin(decl)];
}

describe('moonShade', () => {
  it('is 255 at the sub-solar point, 0 at and beyond the terminator', () => {
    const sun: Vec3 = [0, 0, 1];
    expect(moonShade(sun, [0, 0, 1])).toBe(255);
    expect(moonShade(sun, [1, 0, 0])).toBe(0);
    expect(moonShade(sun, [0, 0, -1])).toBe(0);
    // dot = 1/4: sqrt(1/4)·255.9 = 127.95
    expect(moonShade(sun, normalize([Math.sqrt(0.9375), 0, 0.25]))).toBe(127);
  });

  it('is a sphere field: scale does not change the shade', () => {
    const sun = sunVector(-90, 45);
    const n: Vec3 = [0.3, -0.5, 0.81];
    expect(moonShade(sun, n)).toBe(moonShade(sun, [n[0] * 1e6, n[1] * 1e6, n[2] * 1e6]));
  });
});

describe('the phase geometry on the visible disc', () => {
  /** The lit fraction of the apparent disc for a phase angle θ (`(1 + cos θ)/2`). */
  function litFraction(sunDir: Vec3): number {
    const centre = normalize([
      MOON_POS[0] - CAMERA[0],
      MOON_POS[1] - CAMERA[1],
      MOON_POS[2] - CAMERA[2],
    ]);
    const cameraDir = normalize([-centre[0], -centre[1], -centre[2]]);
    // An orthonormal screen basis around the moon's direction.
    const right = normalize([centre[1], -centre[0], 0]);
    const up: Vec3 = [
      centre[1] * right[2] - centre[2] * right[1],
      centre[2] * right[0] - centre[0] * right[2],
      centre[0] * right[1] - centre[1] * right[0],
    ];
    let lit = 0;
    let total = 0;
    const step = 1 / 400;
    for (let x = -1; x < 1; x += step) {
      for (let y = -1; y < 1; y += step) {
        const r2 = x * x + y * y;
        if (r2 >= 1) continue;
        // The near surface: the normal points towards the camera.
        const w = Math.sqrt(1 - r2);
        const normal: Vec3 = [
          right[0] * x + up[0] * y + cameraDir[0] * w,
          right[1] * x + up[1] * y + cameraDir[1] * w,
          right[2] * x + up[2] * y + cameraDir[2] * w,
        ];
        total += 1;
        if (moonShade(sunDir, normal) > 0) lit += 1;
      }
    }
    return lit / total;
  }

  it('a full moon (sun behind the camera) is fully lit', () => {
    const cameraDir = normalize([
      CAMERA[0] - MOON_POS[0],
      CAMERA[1] - MOON_POS[1],
      CAMERA[2] - MOON_POS[2],
    ]);
    expect(litFraction(cameraDir)).toBeGreaterThan(0.995);
  });

  it('a half moon (sun square to the view) lights half the disc', () => {
    const centre = normalize([
      MOON_POS[0] - CAMERA[0],
      MOON_POS[1] - CAMERA[1],
      MOON_POS[2] - CAMERA[2],
    ]);
    // Any direction perpendicular to the moon's direction.
    const side = normalize([1, 0, 0]);
    const perp = normalize([
      side[0] - dot(side, centre) * centre[0],
      side[1] - dot(side, centre) * centre[1],
      side[2] - dot(side, centre) * centre[2],
    ]);
    expect(litFraction(perp)).toBeCloseTo(0.5, 2);
  });

  it('the `moon-in-view-b2` sun lights the disc as the renderer does', () => {
    // az -90° / decl 45° against a moon 20° up due north: cos θ = -0.242, so
    // (1 + cos θ)/2 = 0.379 of the apparent disc. Measured on a captured frame:
    // 0.28 above the "lit" threshold (the sqrt profile dims the terminator side).
    const fraction = litFraction(sunVector(-90, 45));
    expect(fraction).toBeCloseTo((1 - 0.242) / 2, 1);
  });
});

describe('the moon disc mesh', () => {
  const sun = sunVector(-90, 45);

  it('keeps the near hemisphere and drops the far one', () => {
    const moon = disc(inputs(sun), MOON, MOON_POS, MOON_RADIUS_SCALE * 60, [0, 0, 0], 'moon');
    const toCamera = normalize([
      CAMERA[0] - moon.centre[0],
      CAMERA[1] - moon.centre[1],
      CAMERA[2] - moon.centre[2],
    ]);
    const indices = moon.indices!;
    // Every *vertex* an emitted triangle uses is on the near side, up to the
    // fringe: the cull tests a quad's mean normal, so a corner can sit half a
    // cell *diagonal* (≈ 3.5°) behind the eye plane — sin(3.5°) = 0.061.
    const used = new Set<number>();
    for (const index of indices) used.add(index);
    let behind = 0;
    let worst = 1;
    for (const index of used) {
      const normal = normalize([
        moon.positions[index * 3]! - moon.centre[0],
        moon.positions[index * 3 + 1]! - moon.centre[1],
        moon.positions[index * 3 + 2]! - moon.centre[2],
      ]);
      const facing = dot(normal, toCamera);
      if (facing < 0) behind += 1;
      worst = Math.min(worst, facing);
    }
    expect(worst).toBeGreaterThan(-0.07);
    expect(behind / used.size).toBeLessThan(0.05);
    expect(indices.length / 3).toBeGreaterThan(1000);
  });

  it('does not cull the sun (it is emissive and whole)', () => {
    const atmosphere = inputs(sun);
    const sunDir = normalize([sun[0], sun[1], sun[2]]);
    const position: Vec3 = [
      CAMERA[0] + sunDir[0] * 5e6,
      CAMERA[1] + sunDir[1] * 5e6,
      CAMERA[2] + sunDir[2] * 5e6,
    ];
    const radius = 6.923e8 * 10 * (5e6 / 1.5e11);
    const sunDisc = disc(atmosphere, MOON, position, radius, [0, 0, 0], 'sun');
    const moonDisc = disc(atmosphere, MOON, position, radius, [0, 0, 0], 'moon');
    // Same geometry, so the moon keeps about half of the sun's triangles.
    expect(moonDisc.triangles).toBeGreaterThan(sunDisc.triangles * 0.4);
    expect(moonDisc.triangles).toBeLessThan(sunDisc.triangles * 0.6);
    expect(sunDisc.triangles).toBeGreaterThan(200);
  });

  it('reports the sphere centre the fragment shader needs', () => {
    const moon = disc(inputs(sun), MOON, MOON_POS, MOON_RADIUS_SCALE * 60, [0, 0, 0], 'moon');
    expect(moon.centre).toEqual(MOON_POS);
  });
});
