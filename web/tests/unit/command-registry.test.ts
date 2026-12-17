// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';

import { COMMANDS, commandsFromMenus, menuDefinitions, type MenuItem } from '@/app/commands';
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
});
