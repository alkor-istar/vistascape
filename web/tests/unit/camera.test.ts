import { describe, expect, it } from 'vitest';

import {
  aabbInFrustum,
  cameraFrame,
  factorFromFovDegrees,
  focalMmFromFactor,
  fovDegreesFromFactor,
  frustumPlanes,
  integerFrame,
  lensFactorFromMm,
  pixelRay,
  projectPoint,
  transformPoint,
  viewProjection,
  withIntegerFrame,
  type Vec3,
} from '@/render/camera';

/**
 * Reference values from the algorithm specification (the prototype that
 *), generated with the same six cases and the same
 * five probe points. VistaScape must agree to < 0.01 px (M3 step 2).
 */
interface RefCase {
  name: string;
  camera: Vec3;
  target: Vec3;
  factor: number;
  bank: number;
  width: number;
  height: number;
  points: { p: Vec3; x: number; y: number; depth: number }[];
}

const CASES: RefCase[] = [
  {
    name: 'base',
    camera: [3840, 0, 3505],
    target: [3840, 3840, 1306],
    factor: 2,
    bank: 0,
    width: 800,
    height: 600,
    points: [
      { p: [0, 0, 0], x: -1363.7118, y: 1696.9986, depth: 1741.7812 },
      { p: [3840, 3840, 1306], x: 400, y: 300, depth: 4425.0651 },
      { p: [7680, 7680, 0], x: 765.4375, y: 226.2529, depth: 8406.3611 },
      { p: [100, 200, 300], x: -1293.9793, y: 1514.7094, depth: 1766.2554 },
      { p: [-500, 4000, 2000], x: -422.9374, y: 170.7282, depth: 4219.0329 },
    ],
  },
  {
    name: 'focal-8 (F = 0.5)',
    camera: [3840, 0, 3505],
    target: [3840, 3840, 1306],
    factor: 0.5,
    bank: 0,
    width: 800,
    height: 600,
    points: [
      { p: [0, 0, 0], x: -40.928, y: 649.2497, depth: 1741.7812 },
      { p: [3840, 3840, 1306], x: 400, y: 300, depth: 4425.0651 },
      { p: [7680, 7680, 0], x: 491.3594, y: 281.5632, depth: 8406.3611 },
      { p: [100, 200, 300], x: -23.4948, y: 603.6774, depth: 1766.2554 },
      { p: [-500, 4000, 2000], x: 194.2656, y: 267.682, depth: 4219.0329 },
    ],
  },
  {
    name: 'bank-15',
    camera: [3840, 0, 3505],
    target: [3840, 3840, 1306],
    factor: 2,
    bank: 15,
    width: 800,
    height: 600,
    points: [
      { p: [0, 0, 0], x: -942.0449, y: 2105.8793, depth: 1741.7812 },
      { p: [3840, 3840, 1306], x: 400, y: 300, depth: 4425.0651 },
      { p: [7680, 7680, 0], x: 733.8984, y: 134.1836, depth: 8406.3611 },
      { p: [100, 200, 300], x: -921.8684, y: 1911.7533, depth: 1766.2554 },
      { p: [-500, 4000, 2000], x: -428.3545, y: 388.1249, depth: 4219.0329 },
    ],
  },
  {
    // Heading 60 re-aims the target at the stored distance (projection.md rule 2).
    name: 'heading-60',
    camera: [3840, 0, 3505],
    target: [514.4624494677555, 1920.0000000000005, 1306],
    factor: 2,
    bank: 0,
    width: 800,
    height: 600,
    points: [
      { p: [0, 0, 0], x: 68.0806, y: 540.1201, depth: 4627.6289 },
      { p: [3840, 3840, 1306], x: 1364.3012, y: 576.6672, depth: 2758.9201 },
      { p: [7680, 7680, 0], x: 3533.5284, y: 1318.5156, depth: 2188.2234 },
      { p: [100, 200, 300], x: 97.6874, y: 499.9016, depth: 4490.1725 },
      { p: [-500, 4000, 2000], x: 580.2033, y: 83.3762, depth: 5745.0744 },
    ],
  },
  {
    // Portrait: M = H = 600, so x is *not* recentred (left 400 columns of the square).
    //
    // The prototype's `sx`/`sy` use W/2 where the renderer and
    // textures.md rule 11 use M/2 = max(W,H)/2; they only differ for portrait
    // images, which projection.py never checked. These expectations follow the
    // documented M rule, not the
    // prototype — see the M3 report's deviations.
    name: 'portrait 400x600',
    camera: [1000, 2000, 500],
    target: [1000, 3000, 400],
    factor: 2,
    bank: 0,
    width: 400,
    height: 600,
    points: [
      { p: [3840, 3840, 1306], x: 1273.3425, y: -37.6151, depth: 1750.6684 },
      { p: [7680, 7680, 0], x: 1002.9651, y: 292.8796, depth: 5701.5631 },
      { p: [-500, 4000, 2000], x: -188.9129, y: -251.3514, depth: 1840.8188 },
    ],
  },
  {
    // 1600x300: M = W, a 2x vertical crop of the 1600x1600 square.
    name: 'wide 1600x300',
    camera: [1000, 2000, 500],
    target: [1000, 3000, 400],
    factor: 2,
    bank: 0,
    width: 1600,
    height: 300,
    points: [
      { p: [3840, 3840, 1306], x: 3395.58, y: -750.3069, depth: 1750.6684 },
      { p: [7680, 7680, 0], x: 2674.5737, y: 131.0122, depth: 5701.5631 },
      { p: [-500, 4000, 2000], x: -503.7676, y: -1320.2703, depth: 1840.8188 },
    ],
  },
];

describe('camera projection (projection.py parity)', () => {
  for (const testCase of CASES) {
    it(`matches the prototype for ${testCase.name}`, () => {
      const frame = cameraFrame(testCase.camera, testCase.target, testCase.bank);
      for (const point of testCase.points) {
        const projected = projectPoint(
          point.p,
          testCase.camera,
          frame,
          testCase.factor,
          testCase.width,
          testCase.height,
        );
        expect(projected.inFront).toBe(true);
        expect(Math.abs(projected.x - point.x)).toBeLessThan(0.01);
        expect(Math.abs(projected.y - point.y)).toBeLessThan(0.01);
        expect(Math.abs(projected.depth - point.depth)).toBeLessThan(0.01);
      }
    });
  }

  it('puts the target at the image centre', () => {
    const frame = cameraFrame([3840, 0, 3505], [3840, 3840, 1306]);
    const projected = projectPoint([3840, 3840, 1306], [3840, 0, 3505], frame, 2, 800, 600);
    expect(projected.x).toBeCloseTo(400, 9);
    expect(projected.y).toBeCloseTo(300, 9);
  });

  it('reports points behind the camera as not in front', () => {
    const frame = cameraFrame([0, 0, 0], [0, 100, 0]);
    const behind = projectPoint([0, -50, 0], [0, 0, 0], frame, 2, 800, 600);
    expect(behind.inFront).toBe(false);
  });
});

describe('camera matrix path', () => {
  /**
   * The GPU draws into the M×M square with `gl.viewport(0, -(M-H)/2, M, M)`
   * (textures.md rule 11: square frame + top-left crop). This emulates that
   * viewport transform and must agree with `projectPoint` exactly.
   */
  function projectViaMatrix(
    testCase: RefCase,
    point: Vec3,
  ): { x: number; y: number; depth: number } {
    const frame = cameraFrame(testCase.camera, testCase.target, testCase.bank);
    const m = Math.max(testCase.width, testCase.height);
    const matrix = viewProjection(
      testCase.camera,
      frame,
      testCase.factor,
      testCase.width,
      testCase.height,
    );
    const [cx, cy, , cw] = transformPoint(matrix, point);
    const ndcX = cx / cw;
    const ndcY = cy / cw;
    return {
      x: (ndcX * 0.5 + 0.5) * m,
      y: (0.5 - ndcY * 0.5) * m - (m - testCase.height) / 2,
      depth: cw,
    };
  }

  for (const testCase of CASES) {
    it(`agrees with projectPoint for ${testCase.name}`, () => {
      for (const point of testCase.points) {
        const viaMatrix = projectViaMatrix(testCase, point.p);
        expect(Math.abs(viaMatrix.x - point.x)).toBeLessThan(0.01);
        expect(Math.abs(viaMatrix.y - point.y)).toBeLessThan(0.01);
        expect(Math.abs(viaMatrix.depth - point.depth)).toBeLessThan(0.01);
      }
    });
  }
});

describe('pixel ray', () => {
  it('inverts projectPoint for interior pixels', () => {
    const camera: Vec3 = [3840, 0, 3505];
    const target: Vec3 = [3840, 3840, 1306];
    const frame = cameraFrame(camera, target, 12);
    for (const [px, py] of [
      [400, 300],
      [120, 480],
      [700, 90],
    ] as const) {
      const ray = pixelRay(px, py, camera, frame, 2, 800, 600);
      const along = projectPoint(
        [
          camera[0] + ray.direction[0] * 500,
          camera[1] + ray.direction[1] * 500,
          camera[2] + ray.direction[2] * 500,
        ],
        camera,
        frame,
        2,
        800,
        600,
      );
      expect(along.x).toBeCloseTo(px, 6);
      expect(along.y).toBeCloseTo(py, 6);
    }
  });

  it('inverts projectPoint for an odd frame', () => {
    const camera: Vec3 = [3840, 0, 3505];
    const target: Vec3 = [3840, 3840, 1306];
    const frame = cameraFrame(camera, target, 12);
    for (const [px, py] of [
      [400, 300],
      [120, 480],
      [700, 90],
    ] as const) {
      const ray = pixelRay(px, py, camera, frame, 2, 801, 601);
      const along = projectPoint(
        [
          camera[0] + ray.direction[0] * 500,
          camera[1] + ray.direction[1] * 500,
          camera[2] + ray.direction[2] * 500,
        ],
        camera,
        frame,
        2,
        801,
        601,
      );
      expect(along.x).toBeCloseTo(px, 6);
      expect(along.y).toBeCloseTo(py, 6);
    }
  });
});

/**
 * R17: the renderer projects with the integer `⌊M/2⌋` and shifts rows by the
 * integer `⌊(M−H)/2⌋`, so the centre is
 * `(⌊M/2⌋, ⌊M/2⌋ − ⌊(M−H)/2⌋)` with scale `⌊M/2⌋`. Even sizes must stay
 * bit-identical to the old exact-`M/2` projection.
 */
describe('integer frame (R17)', () => {
  const camera: Vec3 = [3840, 0, 3505];
  const target: Vec3 = [3840, 3840, 1306];
  const frame = cameraFrame(camera, target);

  it('uses the integer half-size and row shift', () => {
    expect(integerFrame(800, 600)).toMatchObject({ max: 800, half: 400, shift: 100 });
    expect(integerFrame(800, 601)).toMatchObject({ max: 800, half: 400, shift: 99 });
    expect(integerFrame(801, 600)).toMatchObject({ max: 801, half: 400, shift: 100 });
    expect(integerFrame(801, 601)).toMatchObject({ max: 801, half: 400, shift: 100 });
  });

  it('puts the target at the integer centre', () => {
    for (const [width, height, x, y] of [
      // (⌊M/2⌋, ⌊M/2⌋ − ⌊(M−H)/2⌋)
      [800, 600, 400, 300],
      [800, 601, 400, 301],
      [801, 600, 400, 300],
      [801, 601, 400, 300],
    ] as const) {
      const projected = projectPoint(target, camera, frame, 2, width, height);
      expect(projected.x).toBe(x);
      expect(projected.y).toBe(y);
    }
  });

  it('keeps the projection scale at ⌊M/2⌋', () => {
    // 800×600, 801×600 and 801×601 all have half = 400 and the same row
    // centre, so the same world point must project to the same pixel; only
    // the odd H (800×601) adds the one-row shift.
    const reference = projectPoint([0, 0, 0], camera, frame, 2, 800, 600);
    for (const [width, height] of [
      [801, 600],
      [801, 601],
    ] as const) {
      const projected = projectPoint([0, 0, 0], camera, frame, 2, width, height);
      expect(projected.x).toBe(reference.x);
      expect(projected.y).toBe(reference.y);
    }
    const shifted = projectPoint([0, 0, 0], camera, frame, 2, 800, 601);
    expect(shifted.x).toBe(reference.x);
    expect(shifted.y).toBe(reference.y + 1);
  });

  it('is the identity for an even frame', () => {
    const matrix = viewProjection(camera, frame, 2, 800, 600);
    expect(withIntegerFrame(matrix, 800, 600)).toBe(matrix);
    expect(integerFrame(800, 600)).toMatchObject({ scale: 1, offsetX: 0, offsetY: 0 });
  });

  it('makes the integer GL viewport match projectPoint', () => {
    const factor = 1.7;
    for (const [width, height] of [
      [640, 480],
      [640, 481],
      [401, 600],
      [800, 601],
      [801, 600],
      [801, 601],
    ] as const) {
      const viewport = integerFrame(width, height).viewport;
      // The frame is drawn as this M×M viewport (GL bottom-up) on a W×H target.
      expect(viewport).toEqual({
        x: 0,
        y: -Math.floor((Math.max(width, height) - height) / 2),
        width: Math.max(width, height),
        height: Math.max(width, height),
      });
      const matrix = withIntegerFrame(
        viewProjection(camera, frame, factor, width, height),
        width,
        height,
      );
      for (const point of [
        [150, 400, 20],
        [80, 900, -30],
        [200, 250, 100],
      ] as Vec3[]) {
        const expected = projectPoint(point, camera, frame, factor, width, height);
        const [x, y, , w] = transformPoint(matrix, point);
        const glX = viewport.x + ((x / w + 1) * viewport.width) / 2;
        const glY = viewport.y + ((y / w + 1) * viewport.height) / 2;
        expect(glX).toBeCloseTo(expected.x, 3);
        // GL rows are bottom-up; the frame's y is top-down.
        expect(height - glY).toBeCloseTo(expected.y, 3);
      }
    }
  });
});

describe('frustum culling', () => {
  it('keeps a box in front of the camera and drops one behind it', () => {
    const camera: Vec3 = [0, 0, 100];
    const frame = cameraFrame(camera, [0, 1000, 100]);
    const planes = frustumPlanes(viewProjection(camera, frame, 2, 800, 600));
    expect(aabbInFrustum(planes, [-20, 300, 90], [20, 360, 110])).toBe(true);
    expect(aabbInFrustum(planes, [-50, -200, 0], [50, -100, 200])).toBe(false);
    // Far to the side, outside the 53° horizontal FOV.
    expect(aabbInFrustum(planes, [5000, 100, 0], [5100, 200, 200])).toBe(false);
  });
});

describe('lens helpers', () => {
  it('maps mm to the stored lens factor and back', () => {
    expect(lensFactorFromMm(32)).toBe(2);
    expect(lensFactorFromMm(0)).toBe(1 / 16);
    expect(focalMmFromFactor(2)).toBe(32);
  });

  it('reproduces the catalog FOV values', () => {
    expect(fovDegreesFromFactor(2)).toBeCloseTo(53.13, 2);
    expect(fovDegreesFromFactor(1)).toBeCloseTo(90, 9);
    expect(fovDegreesFromFactor(0.5)).toBeCloseTo(126.87, 2);
    expect(fovDegreesFromFactor(4)).toBeCloseTo(28.07, 2);
    expect(factorFromFovDegrees(90)).toBeCloseTo(1, 9);
  });
});
