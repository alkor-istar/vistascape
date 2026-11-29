/**
 * W7: the corner `[0xd]` depth-bias codes on a mountain landscape.
 *
 * The cell renderer's corner record is a stack local, so an offline probe reads
 * the expected live colour map (256×256 working + guards, byte-identical to the
 * scene's stored map) and evaluates the decoded depth-bias formula on every
 * corner. These goldens are that table's river/sea/beach/land corners: each
 * slot is the live map's byte at `[col, row]`, the code is
 * `depthBiasCode(slot, cornerHash(col, row))`.
 *
 * The probe also shows the bands are disjoint about the gates
 * (water ≤ −30100 < −30050 < beach ≥ −30035 < −30000 ≤ land): the hash only
 * jitters inside a class, so a *pure* corner can never be misclassified — only
 * a leaf whose three-corner *average* straddles the gate can, and VistaScape
 * interpolates that average exactly (the midpoint/centre rules).
 * That is why W7 closes as the span-fill vs GPU-coverage difference.
 */
import { describe, expect, it } from 'vitest';

import { cornerHash } from '@/render/detail';
import { depthBiasCode } from '@/render/detailMesh';

/** [col, row, the live colour map's slot byte, cornerHash, code]. */
const GOLDEN: [number, number, number, number, number][] = [
  [129, 44, 0x37, -284813041, -30115], // river, water5
  [129, 45, 0x37, 611413563, -30159],
  [128, 52, 0x37, 791441796, -30232],
  [132, 56, 0x35, 1864612574, -30322], // river, water3
  [128, 49, 0x36, -1882835160, -30140], // river, water4
  [128, 44, 0x38, -1512800858, -29478], // land beside the river
  [10, 10, 0x33, -538637428, -30240], // sea, water1
  [200, 200, 0x33, 1816265225, -30109],
  [182, 5, 0x32, -1400339965, -30023], // beach
  [184, 5, 0x32, -772856542, -30022],
];

describe('mountain4 corner [0xd] codes (W7)', () => {
  it('matches the live colour map for the river, sea, beach and land cells', () => {
    for (const [col, row, slot, hash, code] of GOLDEN) {
      expect(cornerHash(col, row)).toBe(hash);
      expect(depthBiasCode(slot, hash)).toBe(code);
    }
  });

  it('keeps the classes disjoint about the gates (no hash can cross)', () => {
    for (let hash = -512; hash < 512; hash += 1) {
      const water = depthBiasCode(0x35, hash);
      const beach = depthBiasCode(0x32, hash);
      const land = depthBiasCode(0x2e, hash);
      expect(water).toBeLessThan(-0x7562);
      expect(beach).toBeGreaterThanOrEqual(-0x7562);
      expect(beach).toBeLessThan(-30000);
      expect(land).toBeGreaterThanOrEqual(-30000);
    }
  });
});
