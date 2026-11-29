/**
 * Roads through the terrain leaf re-pick (M9 step 4; objects.md rule 2,
 * coloring.md rule 4).
 *
 * A road is not an object: it is a terrain cell whose colour slot is `0x58..=0x5b`
 * (the Road tool writes the whole colour-map word). The leaf re-pick in
 * `shaders/terrain.ts` overwrites the cell's slot from the cliff pass and the
 * zone picker, so the road branch has to come **first** and substitute the base
 * slot `0x58` — that is the first check in the leaf re-pick
 * (`avg[0xc] < −30000` ⇒ slot 0x58; the corner tag is −30100 for a road against
 * −29996 for land, so "any corner is a road" is the same condition).
 *
 * The shader cannot be run here, so the checks are structural, in the style of
 * `render-shader-defines.test.ts`: the helper's range, the any-corner test and
 * the branch order inside the fragment's `main`.
 */
import { describe, expect, it } from 'vitest';

import { TERRAIN_COLOR_FRAGMENT } from '@/render/shaders/terrain';

/** The fragment's `main` (the road order only matters there). */
function fragmentMain(): string {
  const start = TERRAIN_COLOR_FRAGMENT.indexOf('void main()');
  expect(start).toBeGreaterThan(-1);
  return TERRAIN_COLOR_FRAGMENT.slice(start);
}

describe('the road slot helper', () => {
  it('covers exactly the four road slots 0x58..=0x5b', () => {
    expect(TERRAIN_COLOR_FRAGMENT).toContain(
      'bool isRoadSlot(uint slot) {\n  return slot >= 0x58u && slot <= 0x5bu;\n}',
    );
  });
});

describe('the leaf re-pick', () => {
  it('substitutes the base road slot when any corner of the leaf is a road', () => {
    expect(fragmentMain()).toContain(
      'bool road = isRoadSlot(s00) || isRoadSlot(s10) || isRoadSlot(s01) || isRoadSlot(s11);',
    );
  });

  it('tests the road branch before water, cliffs and the zone picker', () => {
    const main = fragmentMain();
    const slotAt = main.indexOf('uint slot = s00;');
    const road = main.indexOf('if (road) {');
    const water = main.indexOf('} else if (water) {');
    const cliff = main.indexOf('} else if (fineLeaf) {');
    expect(slotAt).toBeGreaterThan(-1);
    expect(road).toBeGreaterThan(slotAt);
    expect(water).toBeGreaterThan(road);
    expect(cliff).toBeGreaterThan(water);
    // The road branch assigns the base slot and nothing else, so a road cell
    // survives the re-pick with slot 0x58 (and therefore the texture table's
    // road entry, whose Deformation is forced to 0).
    expect(main.slice(road, water)).toContain('slot = 0x58u;');
  });
});
