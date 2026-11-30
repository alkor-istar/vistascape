import { describe, expect, it } from 'vitest';

import { PORT_HINTS } from '@/app/helpContent';
import { appRows, imageFormatFromName, imageRows, landscapeRows } from '@/app/helpFacts';
import { menuDefinitions } from '@/app/layout/MenuBar';
import { cycleScreenId } from '@/app/layout/screenCycle';

const labels = menuDefinitions.map((menu) => menu.label);

describe('menu bar', () => {
  it('has the five menus from the renderer, without Communities', () => {
    expect(labels).toEqual(['File', 'Image', 'Quality', 'Window', 'Help']);
  });

  it('lists the File items from docs/user-guide.md', () => {
    const file = menuDefinitions.find((menu) => menu.id === 'file');
    expect(file).toBeDefined();
    const text = JSON.stringify(file?.items);
    for (const expected of [
      'New Landscape',
      'Open Landscape…',
      'Open Region…',
      'Save Landscape…',
      'Save Elevations Only…',
      'Import',
      'Export',
      'Load Color Scheme…',
      'Save Color Scheme…',
      'Settings…',
      'VistaScape Scene (.V4S)…',
      'Exit',
    ]) {
      expect(text).toContain(expected);
    }
    // Alt-X is displayed from the shortcut registry (S2), not stored on the item.
    expect(text).toContain('"label":"Exit","action":"exit"');
    expect(text).not.toContain('accelerator');
  });

  it('wires File ▸ New Landscape to the default-scene reset', () => {
    const file = menuDefinitions.find((menu) => menu.id === 'file');
    const first = file?.items[0];
    expect(first?.kind === 'item' ? first.action : undefined).toBe('new-scene');
    expect(JSON.stringify(file?.items)).toContain('"label":"New Landscape","action":"new-scene"');
  });

  it('wires File ▸ Settings to the app-level feature switches', () => {
    const file = menuDefinitions.find((menu) => menu.id === 'file');
    expect(JSON.stringify(file?.items)).toContain('"label":"Settings…","action":"settings"');
  });

  it('wires File ▸ Save Elevations Only (T8)', () => {
    const file = menuDefinitions.find((menu) => menu.id === 'file');
    const text = JSON.stringify(file?.items);
    expect(text).toContain('"label":"Save Elevations Only…","action":"save-elevations-only"');
  });

  it('nests Import ▶ Elevations ▶ …', () => {
    const file = menuDefinitions.find((menu) => menu.id === 'file');
    const items = file?.items ?? [];
    const importEntry = items.find((entry) => entry.kind === 'item' && entry.label === 'Import');
    expect(importEntry?.kind).toBe('item');
    if (importEntry?.kind !== 'item') return;
    const elevations = importEntry.items?.find(
      (entry) => entry.kind === 'item' && entry.label === 'Elevations',
    );
    expect(elevations?.kind).toBe('item');
    if (elevations?.kind !== 'item') return;
    expect(elevations.items).toHaveLength(3);
  });

  it('has the four quality presets plus User', () => {
    const quality = menuDefinitions.find((menu) => menu.id === 'quality');
    const labels = (quality?.items ?? [])
      .filter((entry) => entry.kind === 'item')
      .map((entry) => (entry.kind === 'item' ? entry.label : ''));
    expect(labels).toEqual(['Low', 'Medium', 'High', 'Ultra', 'User']);
  });

  it('has the Help items including the three About dialogs', () => {
    const help = menuDefinitions.find((menu) => menu.id === 'help');
    const text = JSON.stringify(help?.items);
    expect(text).toContain('Hints');
    expect(text).toContain('About VistaScape');
    expect(text).toContain('About Landscape');
    expect(text).toContain('About Image');
  });

  it('wires the five Quality presets (M8 step 5)', () => {
    const quality = menuDefinitions.find((menu) => menu.id === 'quality');
    const actions = (quality?.items ?? []).map((entry) =>
      entry.kind === 'item' ? entry.action : undefined,
    );
    expect(actions).toEqual([
      'quality-low',
      'quality-medium',
      'quality-high',
      'quality-ultra',
      undefined, // separator
      'quality-user',
    ]);
  });

  it('wires Image ▸ Load and Save (M8 step 6, F1)', () => {
    const image = menuDefinitions.find((menu) => menu.id === 'image');
    const text = JSON.stringify(image?.items);
    for (const id of [
      'image-load-pcx',
      'image-load-bmp',
      'image-load-jpg',
      'image-load-targa',
      'image-save-png',
      'image-save-jpeg',
      'image-save-bmp',
      'image-save-targa',
    ]) {
      expect(text).toContain(id);
    }
    // PCX stays out of scope (8-bit palette output) and its label says so.
    expect(text).toContain(
      '"label":"Save PCX… (excluded — use PNG, JPG, BMP or Targa)","hint":"The renderer',
    );
  });

  it('wires Ground Colors as TGA but leaves its PCX/excluded leaves (F2)', () => {
    const file = menuDefinitions.find((menu) => menu.id === 'file');
    const text = JSON.stringify(file?.items);
    expect(text).toContain('"label":"Ground Colors as TGA…","action":"export-ground-tga"');
    expect(text).toContain('"label":"Ground Colors as PCX… (excluded — use TGA)"');
    expect(text).toContain('"label":"PCX as Elevations… (excluded — use a 16-bit PNG or GeoTIFF)"');
    expect(text).toContain('"label":"View as Elevations… (excluded — import a height file)"');
  });

  it('states the exclusion and the alternative on every disabled leaf (T7, F7, F2)', () => {
    type Node =
      | { kind: 'item'; label: string; hint?: string; action?: string; items?: readonly Node[] }
      | { kind: 'separator' };
    const leaves: { label: string; hint?: string; action?: string }[] = [];
    const walk = (items: readonly Node[] | undefined) => {
      for (const entry of items ?? []) {
        if (entry.kind !== 'item') continue;
        if (entry.items) walk(entry.items);
        else leaves.push({ label: entry.label, hint: entry.hint, action: entry.action });
      }
    };
    for (const menu of menuDefinitions) {
      walk(menu.items as unknown as readonly Node[]);
    }
    const placeholders = leaves.filter((leaf) => leaf.action === undefined);
    expect(placeholders.map((leaf) => leaf.label)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('USGS SDTS DEM (.ddf)'),
        expect.stringContaining('PCX as Elevations'),
        expect.stringContaining('View as Elevations'),
        expect.stringContaining('PCX as Ground Colors'),
        expect.stringContaining('View as Ground Colors'),
        expect.stringContaining('Elevations as PCX'),
        expect.stringContaining('Ground Colors as PCX'),
        expect.stringContaining('Save PCX'),
        expect.stringContaining('Load Stereo'),
      ]),
    );
    for (const leaf of placeholders) {
      // Each disabled item is a stated exclusion with a reason/tooltip, never a
      // bare placeholder.
      expect(leaf.label).toMatch(/\(excluded — /);
      expect(leaf.hint?.length ?? 0).toBeGreaterThan(40);
    }
  });
});

describe('Window menu (S1)', () => {
  const windowMenu = menuDefinitions.find((menu) => menu.id === 'window');

  it('cycles the screen sections with Next and Previous', () => {
    const items = (windowMenu?.items ?? []).filter((entry) => entry.kind === 'item');
    expect(items.map((entry) => (entry.kind === 'item' ? entry.action : undefined))).toEqual([
      'window-next',
      'window-previous',
      'window-focus-topo',
      'window-focus-view',
      'window-focus-screens',
      'window-image',
    ]);
  });

  it('removes the MDI-only commands instead of leaving dead items', () => {
    const text = JSON.stringify(windowMenu?.items);
    for (const removed of ['Cascade', 'Tile Horizontally', 'Tile Vertically', 'Arrange Icons']) {
      expect(text).not.toContain(removed);
    }
    // Every leaf in this menu works: no placeholders and no disabled entries.
    const leaves = (windowMenu?.items ?? []).filter((entry) => entry.kind === 'item');
    expect(leaves).not.toHaveLength(0);
    for (const leaf of leaves) {
      expect(leaf.kind === 'item' ? leaf.action : undefined).toBeTruthy();
    }
  });

  it('walks every section in page order and wraps at the ends', () => {
    expect(cycleScreenId('camera', 1)).toBe('image');
    expect(cycleScreenId('image', 1)).toBe('path');
    expect(cycleScreenId('animation', 1)).toBe('creation');
    expect(cycleScreenId('camera', -1)).toBe('placement');
    expect(cycleScreenId('path', -1)).toBe('image');
  });
});

describe('Help menu (S1)', () => {
  const helpMenu = menuDefinitions.find((menu) => menu.id === 'help');

  it('wires Hints, Keyboard Shortcuts and the three About dialogs', () => {
    const leaves = (helpMenu?.items ?? []).filter((entry) => entry.kind === 'item');
    expect(leaves.map((entry) => (entry.kind === 'item' ? entry.action : undefined))).toEqual([
      'help-hints',
      'help-shortcuts',
      'help-about-vistascape',
      'help-about-landscape',
      'help-about-image',
    ]);
  });

  it('omits the retired external links rather than shipping dead ones', () => {
    const text = JSON.stringify(helpMenu?.items);
    for (const omitted of [
      'VistaScape Support Website',
      'Downloads and Updates',
      'Post a VistaScape FAQ',
    ]) {
      expect(text).not.toContain(omitted);
    }
  });

  it('has eight real port hints, not numbered placeholders', () => {
    expect(PORT_HINTS).toHaveLength(8);
    for (const hint of PORT_HINTS) {
      expect(hint).not.toMatch(/^Hint \d/);
      expect(hint.length).toBeGreaterThan(40);
    }
  });

  it('formats About VistaScape, Landscape and Image facts', () => {
    expect(appRows({ version: '1.2.3', kernelVersion: '0.1.0', mode: 'test' })).toEqual([
      { label: 'Application', value: 'VistaScape' },
      { label: 'Version', value: '1.2.3' },
      { label: 'UI', value: 'React 18 + react95 widgets' },
      { label: 'Engine', value: 'WebGL2 renderer · Rust/WASM kernel (0.1.0)' },
      { label: 'Build', value: 'web build · test' },
    ]);

    expect(
      landscapeRows({
        fileName: 'yosemite.v4s',
        width: 2050,
        height: 2050,
        spacingX: 12.5,
        spacingY: 30,
        source: 'imported',
        range: { min: 1200, max: 3999 },
      }),
    ).toEqual([
      { label: 'File', value: 'yosemite.v4s' },
      { label: 'Grid', value: '2050 × 2050 samples' },
      { label: 'Spacing', value: '12.5 × 30 m' },
      { label: 'Elevation range', value: '1200 … 3999 m' },
      { label: 'Source', value: 'Imported file' },
    ]);

    expect(
      landscapeRows({
        fileName: null,
        width: 258,
        height: 258,
        spacingX: 30,
        spacingY: 30,
        source: 'generated',
        seed: 123456,
        range: null,
      }).slice(3),
    ).toEqual([
      { label: 'Elevation range', value: 'not generated yet' },
      { label: 'Source', value: 'Generated (fractal, seed 123456)' },
    ]);

    expect(imageRows({ width: 1024, height: 768, format: 'JPEG', source: 'beach.jpg' })).toEqual([
      { label: 'Size', value: '1024 × 768 px' },
      { label: 'Format', value: 'JPEG' },
      { label: 'Source', value: 'beach.jpg' },
      { label: 'Frame', value: '1 (still image)' },
    ]);
  });

  it('labels a loaded picture by its file extension', () => {
    expect(imageFormatFromName('render.png')).toBe('PNG');
    expect(imageFormatFromName('beach.jpg')).toBe('JPEG');
    expect(imageFormatFromName('scan.TGA')).toBe('TGA');
    expect(imageFormatFromName('untitled')).toBe('PNG');
  });
});
