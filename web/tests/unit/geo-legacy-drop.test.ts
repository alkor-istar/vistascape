// @vitest-environment node
/**
 * `document.geo` is not part of any legacy format: a `.V4S` exported with and
 * without it must be byte-identical (U9; the shared table-driven guard in
 * `legacy-drop.test.ts` is another milestone's, this file owns geo's case).
 */
import { describe, expect, it } from 'vitest';

import { gridFrom, buildSyntheticScene } from './helpers/legacyScene';

describe('geo is dropped on legacy export', () => {
  it('exports identical .V4S bytes with and without document.geo', async () => {
    const grid = gridFrom(8, 8, (col, row) => row * 40 + col * 5);
    const plain = await buildSyntheticScene({ grid });
    const located = await buildSyntheticScene({
      grid,
      mutate: (document) => {
        document.geo = {
          lat: 46.5,
          lon: 7.5,
          crs: 'EPSG:4326',
          cellMetres: [30, 30],
          northUp: true,
          source: 'GeoTIFF',
        };
      },
    });
    expect(located.document.geo).toBeDefined();
    expect(Array.from(located.bytes)).toEqual(Array.from(plain.bytes));
  });
});
