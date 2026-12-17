// @vitest-environment node
/**
 * The generated schema (M1 step 1): the runtime rows and defaults must match
 * `docs/parameters.json`, and the human-readable colour metadata stays in the
 * lazy chunk.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  ENHANCED_ONLY_NOTE,
  ENHANCED_REALISM_GROUP,
  PORT_SETTINGS,
  SCREEN_IDS,
  checkPortSettings,
  checkSettingScreens,
  paletteSettings,
  readInputs,
  renderPortSettingsDoc,
  settingGroups,
  withPortSettingsDoc,
  type CatalogParameter as CatalogRow,
} from '../../scripts/gen-schema';
import {
  COLOR_SLOTS,
  COMMAND_TO_PARAMETER,
  DERIVED_ROWS,
  PARAMETER_ROWS,
  SCENE_DEFAULTS,
  SETTING_ROWS,
} from '@/scene/schema.gen';
import { COLOR_SLOT_META } from '@/scene/schema.meta.gen';
import { PALETTE_PARAMETERS } from '@/scene/schema.palette.gen';
import { screenDefinitions } from '@/screens';

const WEB_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));

interface CatalogParameter {
  id: string;
  kind: string;
  default: unknown;
  script: string[];
  v4s: { key: string }[] | null;
}

const catalog = JSON.parse(readFileSync(join(REPO_ROOT, 'docs/parameters.json'), 'utf8')) as {
  parameters: CatalogParameter[];
};

describe('generated schema', () => {
  it('has one settings key per catalog *setting* row, plus VistaScape-only ones', () => {
    const ids = [
      ...catalog.parameters.filter((row) => row.kind === 'setting').map((row) => row.id),
      ...PORT_SETTINGS.map((row) => row.id),
    ].sort();
    expect(Object.keys(SCENE_DEFAULTS).sort()).toEqual(ids);
    expect(Object.keys(SETTING_ROWS).sort()).toEqual(ids);
  });

  it('keeps VistaScape-only settings out of the catalog rows', () => {
    const catalogIds = new Set(catalog.parameters.map((row) => row.id));
    for (const row of PORT_SETTINGS) {
      expect(catalogIds.has(row.id)).toBe(false);
      // No `.V4S` field and no script command: they must not round-trip a file.
      expect(SETTING_ROWS[row.id as keyof typeof SETTING_ROWS].v4s).toEqual([]);
      expect(COMMAND_TO_PARAMETER[row.id]).toBeUndefined();
    }
  });

  it('takes every default from the catalog', () => {
    for (const row of catalog.parameters.filter((entry) => entry.kind === 'setting')) {
      expect(SCENE_DEFAULTS[row.id as keyof typeof SCENE_DEFAULTS]).toEqual(row.default);
      expect(SETTING_ROWS[row.id as keyof typeof SETTING_ROWS].default).toEqual(row.default);
    }
  });

  it('lists the derived rows and their fields', () => {
    const derived = catalog.parameters.filter((row) => row.kind === 'derived').map((row) => row.id);
    expect(DERIVED_ROWS.map((row) => row.id).sort()).toEqual(derived.sort());
    for (const row of DERIVED_ROWS) expect(row.v4s.length).toBeGreaterThan(0);
  });

  it('maps every setting script command to its parameter', () => {
    for (const row of catalog.parameters) {
      for (const command of row.script) {
        if (command.startsWith('(')) continue;
        expect(COMMAND_TO_PARAMETER[command]).toBeDefined();
      }
    }
  });

  it('covers all 50 named colour slots with default attributes', () => {
    expect(COLOR_SLOTS).toHaveLength(50);
    for (const slot of COLOR_SLOTS) {
      expect(slot.slot).toBeGreaterThanOrEqual(0);
      expect(slot.slot).toBeLessThan(256);
      expect(Object.keys(slot.defaultAttributes)).toHaveLength(5);
    }
  });

  it('keeps the kernel header field table in sync with v4s_fields.py', () => {
    const script = join(WEB_ROOT, 'scripts/gen-v4s-fields.py');
    if (!existsSync(script)) return;
    try {
      execFileSync('python3', [script, '--check'], { cwd: WEB_ROOT, stdio: 'pipe' });
    } catch (error) {
      const stderr = (error as { stderr?: Buffer }).stderr?.toString() ?? '';
      if (stderr.includes('No such file') || stderr.includes('ModuleNotFoundError')) return;
      throw new Error(`v4s_fields.rs is stale — run npm run gen\n${stderr}`, { cause: error });
    }
  });

  it('documents every catalog row', () => {
    expect(PARAMETER_ROWS).toHaveLength(catalog.parameters.length);
  });

  it('keeps the prose metadata in the lazy colour chunk only', () => {
    expect(COLOR_SLOT_META).toHaveLength(50);
    expect(COLOR_SLOT_META[0]).toHaveProperty('name');
    expect(COLOR_SLOT_META[0]).not.toHaveProperty('effect');
    // The runtime rows carry no labels or prose.
    expect(SETTING_ROWS.camera_position).not.toHaveProperty('label');
    expect(SETTING_ROWS.camera_position).not.toHaveProperty('effect');
  });
});

describe('port settings groups', () => {
  const inputs = readInputs(REPO_ROOT.endsWith('/') ? REPO_ROOT : `${REPO_ROOT}/`);
  /** A synthetic Enhanced realism row (no real one is needed to test the plumbing). */
  const enhancedRow: CatalogRow = {
    id: 'test_enhanced_strength',
    label: 'Test strength',
    group: ENHANCED_REALISM_GROUP,
    kind: 'setting',
    unit: '%',
    range: '0–100',
    effect: 'A synthetic Enhanced realism setting.',
    notes: `${ENHANCED_ONLY_NOTE}: the renderer ignores the setting when Enhanced is off.`,
    script: [],
    v4s: null,
    default: 50,
  };

  it('orders the catalog groups first, then the Enhanced realism group', () => {
    const groups = settingGroups(inputs.parameters);
    expect(groups.slice(0, 3)).toEqual(['Camera', 'Light', 'Sun and moon']);
    expect(groups[groups.length - 1]).toBe(ENHANCED_REALISM_GROUP);
    for (const row of PORT_SETTINGS) expect(groups).toContain(row.group);
  });

  it('accepts the real port rows and an Enhanced realism row', () => {
    expect(() => checkPortSettings(inputs.parameters)).not.toThrow();
    expect(() =>
      checkPortSettings(inputs.parameters, [...PORT_SETTINGS, enhancedRow]),
    ).not.toThrow();
  });

  it('refuses rows that would leak into the legacy formats or lose their group', () => {
    const bad = (patch: Partial<CatalogRow>) => () =>
      checkPortSettings(inputs.parameters, [{ ...enhancedRow, ...patch }]);
    expect(bad({ group: 'Nowhere' })).toThrow(/unknown group "Nowhere"/);
    expect(bad({ v4s: [{ key: 'x', offset: '0x0', type: 'i32' }] })).toThrow(/v4s: null/);
    expect(bad({ script: ['SetSomething'] })).toThrow(/script: \[\]/);
    expect(bad({ notes: null })).toThrow(/notes must start with "Enhanced features only"/);
    expect(bad({ id: 'camera_position' })).toThrow(/duplicates/);
    expect(bad({ kind: 'derived' })).toThrow(/kind must be 'setting'/);
  });

  it('documents an Enhanced realism row in its own section, after the catalog groups', () => {
    const nonEnhanced = PORT_SETTINGS.filter((row) => row.group !== ENHANCED_REALISM_GROUP);
    const without = renderPortSettingsDoc(inputs, nonEnhanced);
    expect(without).not.toContain(`### ${ENHANCED_REALISM_GROUP}`);
    const doc = renderPortSettingsDoc(inputs, [...nonEnhanced, enhancedRow]);
    const section = doc.indexOf(`### ${ENHANCED_REALISM_GROUP}`);
    expect(section).toBeGreaterThan(doc.indexOf('### Image and output'));
    expect(doc.slice(section)).toContain(
      '| **Test strength** (%)<br>`test_enhanced_strength` | 0–100 | 50 | A synthetic Enhanced realism setting. Enhanced features only:',
    );
  });

  it('keeps the generated section of docs/parameters.md current', () => {
    const markdown = readFileSync(join(REPO_ROOT, 'docs/parameters.md'), 'utf8');
    expect(withPortSettingsDoc(markdown, renderPortSettingsDoc(inputs))).toBe(markdown);
  });

  it('names a valid screen for every setting, and the palette chunk lists them all', () => {
    expect([...SCREEN_IDS].sort()).toEqual(Object.keys(screenDefinitions).sort());
    const rows = paletteSettings(readInputs());
    expect(() => checkSettingScreens(rows)).not.toThrow();
    for (const row of rows) expect(SCREEN_IDS, row.id).toContain(row.screen);
    expect(PALETTE_PARAMETERS.map((row) => row.id)).toEqual(rows.map((row) => row.id));
    expect(PALETTE_PARAMETERS.length).toBeGreaterThanOrEqual(96);
    for (const row of PALETTE_PARAMETERS) {
      expect(Object.keys(SCENE_DEFAULTS), row.id).toContain(row.id);
      expect(row.script.every((name) => !name.startsWith('('))).toBe(true);
    }
  });

  it('fails the generator for a setting without a screen or with an unknown one', () => {
    const base = readInputs();
    const row = paletteSettings(base)[0]!;
    expect(() => checkSettingScreens([{ ...row, screen: undefined }])).toThrow(/missing "screen"/);
    expect(() => checkSettingScreens([{ ...row, screen: 'nowhere' }])).toThrow(/unknown screen/);
  });
});
