// @vitest-environment node
/**
 * AN9: the vehicle presets against the documented settings block.
 *
 * A preset writes surface type, bank, node height, smoothness, pitch on, extra
 * pitch 0, the two flag dwords at block `+0x1c`/`+0x24` (both 1) and the raw
 * `+0x3c` word. It never writes "avoid terrain" (`+0x04`), speed, clearance or
 * the closed loop, so applying one must not switch on the air avoid pass.
 */
import { describe, expect, it } from 'vitest';

import { createDefaultDocument, DEFAULT_PATH_SETTINGS_WORDS } from '@/scene/document';
import { PATH_SETTING, pathSetting, setPathSetting } from '@/scene/path';
import {
  applyVehiclePreset,
  findVehiclePreset,
  PATH_PRESET_FLAG_WORDS,
  PATH_PRESET_WORD,
  PRESET_SETTING_KEYS,
} from '@/screens/path/presets';

describe('vehicle presets (AN9)', () => {
  it('writes the whole Dune Buggy block, flag dwords and all', () => {
    const applied = applyVehiclePreset(
      createDefaultDocument().path,
      findVehiclePreset('dune-buggy')!,
    );

    // The default startup block plus type 3, bank −2, node height 50 and the
    // two flag dwords; the raw +0x3c word is 10.
    const expected = [...DEFAULT_PATH_SETTINGS_WORDS];
    expected[PATH_SETTING.type] = 3;
    expected[PATH_SETTING.bank] = -2;
    expected[PATH_SETTING.nodeHeight] = 50;
    expected[PATH_SETTING.smooth] = 20;
    expected[PATH_SETTING.pitchOn] = 1;
    expected[PATH_SETTING.extraPitch] = 0;
    for (const index of PATH_PRESET_FLAG_WORDS) expected[index] = 1;
    expected[PATH_PRESET_WORD] = 10;

    expect(applied.settingsWords).toEqual(expected);
    expect(applied.settingsWords[PATH_SETTING.avoid]).toBe(0);
    expect(applied.settingsWords[PATH_PRESET_FLAG_WORDS[0]]).toBe(1);
    expect(applied.settingsWords[PATH_PRESET_FLAG_WORDS[1]]).toBe(1);
    // Block offsets +0x1c and +0x24 (word 0 is +0x04).
    expect(PATH_PRESET_FLAG_WORDS).toEqual([6, 8]);
  });

  it('leaves avoid terrain, speed, clearance and closed untouched', () => {
    const before = setPathSetting(
      setPathSetting(createDefaultDocument().path, 'avoid', 1),
      'clearance',
      55,
    );
    for (const id of [
      'glider',
      'jet',
      'cruise-missile',
      'helicopter',
      'dune-buggy',
      'motorcycle',
    ]) {
      const applied = applyVehiclePreset(before, findVehiclePreset(id)!);
      expect(pathSetting(applied, 'avoid'), id).toBe(1);
      expect(pathSetting(applied, 'speed'), id).toBe(3000);
      expect(pathSetting(applied, 'clearance'), id).toBe(55);
      expect(pathSetting(applied, 'closed'), id).toBe(0);
      // Both flag dwords still 1 whatever the preset.
      expect(applied.settingsWords[PATH_PRESET_FLAG_WORDS[0]], id).toBe(1);
      expect(applied.settingsWords[PATH_PRESET_FLAG_WORDS[1]], id).toBe(1);
    }
  });

  it('does not treat avoid as a preset-owned field', () => {
    expect(PRESET_SETTING_KEYS).not.toContain('avoid');
  });
});
