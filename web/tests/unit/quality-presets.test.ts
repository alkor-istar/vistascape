// @vitest-environment node
/**
 * The Quality menu presets (M8 step 5): applying a preset sets exactly the
 * fields its script commands set.
 */
import { describe, expect, it } from 'vitest';

import { createDefaultDocument, type SceneDocument } from '@/scene/document';
import { applyQualityPreset, QUALITY_PRESETS, qualityPreset } from '@/scene/qualityPresets';
import { runScript } from '@/scene/script/interpreter';
import { createSceneStore } from '@/scene/store';
import type { SceneSettings } from '@/scene/schema.gen';

/** The settings each preset must produce, from the script commands' effects. */
const EXPECTED: Record<string, Partial<SceneSettings>> = {
  // TextureOff, CloudTextureOff, Tree2d
  low: {
    texture_mode_level: [0, 0],
    fractal_texture_size: 32000,
    fractal_texture_depth: 0,
    cloud_detail: [0, 11],
    tree_3d: 0,
  },
  // AltitudeTextureLow, CloudTextureOff, Tree3d, TreeDetailMedium
  medium: {
    texture_mode_level: [1, 1],
    fractal_texture_size: 20,
    fractal_texture_depth: 4,
    cloud_detail: [0, 11],
    tree_3d: 1,
    tree_detail: 0,
  },
  // AltitudeTextureMedium, CloudTextureOn, Tree3d, TreeDetailHigh
  high: {
    texture_mode_level: [1, 2],
    fractal_texture_size: 15,
    fractal_texture_depth: 6,
    cloud_detail: [6, 11],
    tree_3d: 1,
    tree_detail: 1,
  },
  // AltitudeTextureHigh, CloudTextureOn, Tree3d, TreeDetailHigh
  ultra: {
    texture_mode_level: [1, 3],
    fractal_texture_size: 10,
    fractal_texture_depth: 8,
    cloud_detail: [6, 11],
    tree_3d: 1,
    tree_detail: 1,
  },
  // Iq_user.scr is comments only.
  user: {},
};

function applied(id: string): SceneDocument {
  const preset = qualityPreset(id);
  expect(preset, `preset ${id}`).toBeDefined();
  const document = createDefaultDocument();
  applyQualityPreset(document, preset!);
  return document;
}

describe('quality presets', () => {
  it('has the five menu presets in menu order', () => {
    expect(QUALITY_PRESETS.map((preset) => preset.id)).toEqual([
      'low',
      'medium',
      'high',
      'ultra',
      'user',
    ]);
    expect(QUALITY_PRESETS.map((preset) => preset.label)).toEqual([
      'Low',
      'Medium',
      'High',
      'Ultra',
      'User',
    ]);
    expect(QUALITY_PRESETS.map((preset) => preset.script)).toEqual([
      'IQ/Iq_low.scr',
      'IQ/Iq_med.scr',
      'IQ/Iq_hi.scr',
      'IQ/Iq_ultra.scr',
      'IQ/Iq_user.scr',
    ]);
  });

  it('sets the settings the IQ scripts set', () => {
    for (const [id, expected] of Object.entries(EXPECTED)) {
      const settings = applied(id).settings;
      for (const [key, value] of Object.entries(expected)) {
        expect(settings[key as keyof SceneSettings], `${id}.${key}`).toEqual(value);
      }
    }
  });

  it('leaves everything else alone', () => {
    const base = createDefaultDocument().settings;
    const user = applied('user').settings;
    expect(user).toEqual(base);
    // The presets only touch the quality fields.
    const touched = new Set(Object.keys(EXPECTED.high!));
    const high = applied('high').settings;
    for (const key of Object.keys(base) as (keyof SceneSettings)[]) {
      if (touched.has(key)) continue;
      expect(high[key], key).toEqual(base[key]);
    }
  });

  it('applies exactly what the interpreter does for the same command lines', async () => {
    for (const preset of QUALITY_PRESETS) {
      const store = createSceneStore();
      const script = ['Vista Script File', '', ...preset.commands, ''].join('\r\n');
      const result = await runScript(script, store);
      expect(result.errors, `${preset.id}: script errors`).toBe(0);
      expect(applied(preset.id).settings, preset.id).toEqual(store.getState().document.settings);
    }
  });
});
