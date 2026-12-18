// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';

import {
  COMMANDS,
  commandsFromMenus,
  helpToolbarItems,
  menuDefinitions,
  overflowToolbarItems,
  panelsToolbarItems,
  type MenuItem,
} from '@/app/commands';
import { commandEntry, staticEntries } from '@/app/paletteEntries';

function leaves(items: readonly MenuItem[]): { label: string; action?: string }[] {
  return items.flatMap((entry) => {
    if (entry.kind === 'separator') return [];
    if (entry.items) return leaves(entry.items);
    return [{ label: entry.label, ...(entry.action ? { action: entry.action } : {}) }];
  });
}

describe('command registry', () => {
  const all = menuDefinitions.flatMap((menu) => leaves(menu.items));

  it('has a command for every menu item, in menu order', () => {
    const fromMenus = commandsFromMenus(menuDefinitions);
    expect(fromMenus.map((command) => command.label)).toEqual(all.map((leaf) => leaf.label));
    for (const leaf of all) {
      if (leaf.action) expect(COMMANDS.some((command) => command.id === leaf.action)).toBe(true);
    }
    expect(COMMANDS.length).toBeGreaterThanOrEqual(all.length);
  });

  it('has unique ids', () => {
    const ids = COMMANDS.map((command) => command.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('keeps placeholders out of reach and runs actions through the dispatcher', () => {
    const placeholder = COMMANDS.find((command) => command.label.includes('excluded'));
    expect(placeholder).toBeDefined();
    expect(placeholder?.enabled()).toBe(false);
    expect(placeholder?.hint).toBeTruthy();

    const runAction = vi.fn();
    const save = COMMANDS.find((command) => command.id === 'save-landscape');
    expect(save?.enabled()).toBe(true);
    save?.run({ runAction });
    expect(runAction).toHaveBeenCalledWith('save-landscape', undefined);

    const disabled = { 'save-landscape': 'busy' };
    expect(save?.enabled({ disabledActions: disabled })).toBe(false);
  });

  it('carries the menu path and the shortcut registry accelerator', () => {
    const undo = COMMANDS.find((command) => command.id === 'undo');
    expect(undo?.group).toBe('Edit');
    expect(undo?.shortcut).toBeTruthy();
    const ascii = COMMANDS.find((command) => command.id === 'export-ascii-z');
    expect(ascii?.path).toEqual(['Export', 'Elevations']);
    expect(COMMANDS.find((command) => command.id === 'undo')?.group).toBe('Edit');
  });

  it('feeds the palette: one entry per command, none for placeholders once filtered', () => {
    const entries = staticEntries().filter((entry) => entry.kind === 'command');
    expect(entries).toHaveLength(COMMANDS.length);
    const host = {
      runAction: vi.fn(),
      showScreen: vi.fn(),
      openColourEditor: vi.fn(),
      openGuide: vi.fn(),
    };
    const usable = entries.filter((entry) => entry.enabled?.(host) !== false);
    expect(usable.length).toBe(COMMANDS.filter((command) => command.enabled()).length);
    const entry = commandEntry(COMMANDS.find((command) => command.id === 'save-landscape')!);
    entry.run(host, { jump: false });
    expect(host.runAction).toHaveBeenCalledWith('save-landscape', undefined);
  });

  it('has pointer routes for the panels that lost their Window-menu entries', () => {
    for (const [id, label] of [
      ['window-materials', 'Materials panel'],
      ['window-looks', 'Looks panel'],
      ['window-render-queue', 'Render Queue…'],
    ] as const) {
      const command = COMMANDS.find((entry) => entry.id === id);
      expect(command?.label).toBe(label);
      const runAction = vi.fn();
      command?.run({ runAction });
      expect(runAction.mock.calls[0]?.[0]).toBe(id);
    }
    expect(COMMANDS.find((entry) => entry.id === 'window-materials')?.shortcut).toBe('M');
    const panels = panelsToolbarItems.flatMap((entry) =>
      entry.kind === 'item' && entry.action ? [entry.action] : [],
    );
    expect(panels).toEqual(['window-materials', 'window-looks', 'window-render-queue']);
  });

  it('has an explicit Save Targa (RLE) leaf for touch, next to Save Targa', () => {
    const rle = COMMANDS.find((entry) => entry.id === 'image-save-targa-rle');
    expect(rle?.label).toBe('Save Targa (RLE)…');
    expect(rle?.path).toEqual(['Save']);
    expect(COMMANDS.some((entry) => entry.id === 'image-save-targa')).toBe(true);
    const runAction = vi.fn();
    rle?.run({ runAction });
    expect(runAction).toHaveBeenCalledWith('image-save-targa-rle', undefined);
  });

  it('builds the touch overflow sheet from the options', () => {
    const ids = (items: ReturnType<typeof overflowToolbarItems>): string[] =>
      items.flatMap((entry) => (entry.kind === 'item' && entry.action ? [entry.action] : []));
    expect(ids(overflowToolbarItems({ fullscreen: false, swap: false }))).toEqual([
      'settings',
      'window-materials',
      'window-looks',
      'window-render-queue',
    ]);
    expect(ids(overflowToolbarItems({ fullscreen: true, swap: true }))).toEqual([
      'settings',
      'window-materials',
      'window-looks',
      'window-render-queue',
      'swap-views',
      'toggle-fullscreen',
    ]);
    const help = overflowToolbarItems({ fullscreen: false, swap: false }).find(
      (entry) => entry.kind === 'item' && entry.label === 'Help',
    );
    expect(help && help.kind === 'item' ? help.items : undefined).toBe(helpToolbarItems);
  });
});
