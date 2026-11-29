// @vitest-environment node
/**
 * The generated split (S4): `schema.gen.ts` keeps the runtime half of the
 * catalog (types, defaults, field rows) and `schema.meta.gen.ts` carries the
 * human-readable half, loaded lazily by the editors.
 *
 * The spot checks pin the contract the document, codec and script interpreter
 * rely on; the loader test proves the lazy chunk resolves.
 */
import { describe, expect, it } from 'vitest';

import { COLOR_SLOTS, SCENE_DEFAULTS, SETTING_ROWS, type SceneSettings } from '@/scene/schema.gen';
import { loadSchemaCatalog } from '@/scene/schemaCatalog';

describe('generated schema split', () => {
  it('keeps the typed settings and defaults in the runtime module', () => {
    const defaults: SceneSettings = SCENE_DEFAULTS;
    expect(defaults.camera_position).toEqual([3840, 0, 3505]);
    expect(defaults.image_supersample).toBe(1);
    expect(Object.keys(SETTING_ROWS).sort()).toEqual(Object.keys(SCENE_DEFAULTS).sort());
    expect(SETTING_ROWS.camera_position.v4s).toHaveLength(3);
    expect(COLOR_SLOTS.find((row) => row.slot === 25)?.default).toEqual([152, 152, 152]);
  });

  it('leaves the prose metadata out of the runtime rows', () => {
    expect(SETTING_ROWS.camera_position).not.toHaveProperty('label');
    expect(SETTING_ROWS.camera_position).not.toHaveProperty('effect');
    expect(COLOR_SLOTS.find((row) => row.slot === 25)).not.toHaveProperty('page');
  });

  it('resolves the lazy catalog with the colour names', async () => {
    const catalog = await loadSchemaCatalog();
    expect(catalog.colors).toHaveLength(50);
    expect(catalog.colors.find((row) => row.slot === 25)?.name).toBe('sky_haze');
    expect(catalog.colors.find((row) => row.slot === 25)?.page).toBe('sky');
    // The runtime half is not in the lazy chunk.
    expect(catalog).not.toHaveProperty('parameters');
  });
});
