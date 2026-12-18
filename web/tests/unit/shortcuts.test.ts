/**
 * S2 — the keyboard-shortcut registry: matching, scope, enabled predicates and
 * the accelerator the menu displays. Pure data plus helpers, so no rendering is
 * needed; the App-level dispatch is covered by escape-shortcut.test.tsx and the
 * dialog by menu-window-help.test.tsx.
 */
import { afterEach, describe, expect, it } from 'vitest';

import {
  acceleratorFor,
  displayShortcut,
  escapeOwnedElsewhere,
  formatCombo,
  GLOBAL_SHORTCUTS,
  groupShortcuts,
  isTypingTarget,
  LOCAL_SHORTCUTS,
  matchesCombo,
  parseCombo,
  resolveShortcut,
  SHORTCUT_SCOPES,
  SHORTCUTS,
  type ShortcutContext,
} from '@/app/shortcuts';

function key(
  value: string,
  modifiers: Partial<Pick<KeyboardEvent, 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>> = {},
  options: { target?: EventTarget; repeat?: boolean; preventDefault?: boolean } = {},
): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key: value,
    bubbles: true,
    cancelable: true,
    ...modifiers,
  });
  if (options.target) {
    Object.defineProperty(event, 'target', { value: options.target });
  } else {
    Object.defineProperty(event, 'target', { value: document.body });
  }
  if (options.repeat) Object.defineProperty(event, 'repeat', { value: true });
  if (options.preventDefault) event.preventDefault();
  return event;
}

const NO_POPUPS: ShortcutContext = { dialog: false, menu: false };

afterEach(() => {
  document.body.innerHTML = '';
});

describe('the registry', () => {
  it('has unique ids, known scopes and non-empty combos', () => {
    const ids = SHORTCUTS.map((shortcut) => shortcut.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const shortcut of SHORTCUTS) {
      expect(shortcut.combos.length).toBeGreaterThan(0);
      expect(shortcut.label.length).toBeGreaterThan(8);
      expect(Object.keys(SHORTCUT_SCOPES)).toContain(shortcut.scope);
      for (const combo of shortcut.combos) expect(parseCombo(combo).key).not.toBe('');
    }
  });

  it('gives every global shortcut an action and every local one none', () => {
    for (const shortcut of GLOBAL_SHORTCUTS) {
      expect(shortcut.action).toBeTruthy();
      expect(shortcut.local).toBeUndefined();
    }
    for (const shortcut of LOCAL_SHORTCUTS) {
      expect(shortcut.action).toBeUndefined();
      expect(shortcut.local).toBe(true);
    }
    expect(SHORTCUTS).toHaveLength(GLOBAL_SHORTCUTS.length + LOCAL_SHORTCUTS.length);
  });

  it('covers the app’s real global shortcuts', () => {
    const global = Object.fromEntries(
      GLOBAL_SHORTCUTS.map((shortcut) => [shortcut.id, shortcut.combos]),
    );
    expect(global.stop).toEqual(['Escape']);
    expect(global.undo).toEqual(['Ctrl+Z']);
    expect(global.redo).toEqual(['Ctrl+Shift+Z', 'Ctrl+Y']);
    expect(global.exit).toEqual(['Alt+X']);
  });

  it('registers the topo centre and Image-window scale/pan keys (S10, S11)', () => {
    const byId = Object.fromEntries(SHORTCUTS.map((shortcut) => [shortcut.id, shortcut]));
    expect(byId['topo-centre-camera']?.combos).toEqual(['C']);
    expect(byId['topo-centre-target']?.combos).toEqual(['T']);
    expect(byId['topo-centre-camera']?.scope).toBe('topo');
    expect(byId['image-scale']?.combos).toEqual(['*']);
    expect(byId['image-pan']?.combos).toEqual(['Insert', 'Delete', 'Home', 'End', '/']);
    expect(byId['image-pan']?.scope).toBe('image');
    expect(byId['path-profile-scrub']?.combos).toEqual([
      'ArrowLeft',
      'ArrowRight',
      'PageUp',
      'PageDown',
      'Home',
      'End',
    ]);
    expect(byId['path-profile-scrub']?.scope).toBe('path');
  });

  it('groups every shortcut for the dialog, in scope order', () => {
    const groups = groupShortcuts();
    expect(groups.map((group) => group.scope)).toEqual([
      'global',
      'viewport',
      'field',
      'dialog',
      'menu',
      'topo',
      'path',
      'placement',
      'image',
    ]);
    expect(groups.flatMap((group) => group.shortcuts)).toHaveLength(SHORTCUTS.length);
  });

  it('records the touch replacement of the keys the plan lists (§4.5)', () => {
    const touch = Object.fromEntries(
      SHORTCUTS.flatMap((shortcut) => (shortcut.touch ? [[shortcut.id, shortcut.touch]] : [])),
    );
    expect(Object.keys(touch).sort()).toEqual(
      [
        'image-pan',
        'image-scale',
        'palette',
        'path-profile-scrub',
        'placement-delete',
        'redo',
        'stop',
        'topo-centre-camera',
        'topo-centre-target',
        'undo',
        'viewport-fly',
      ].sort(),
    );
    expect(touch['undo']).toEqual({ icon: 'Undo2', surface: 'top' });
    expect(touch['viewport-fly']?.surface).toBe('viewport');
    expect(touch['topo-centre-camera']?.surface).toBe('topo');
    expect(touch['image-scale']?.surface).toBe('image');
    expect(touch['path-profile-scrub']?.surface).toBe('path');
    // The metadata does not change what the desktop dialog and menus show.
    expect(acceleratorFor('undo', false)).toBe('Ctrl+Z');
  });
});

describe('matchesCombo', () => {
  it('treats Ctrl and Cmd as one primary modifier', () => {
    expect(matchesCombo(key('z', { ctrlKey: true }), 'Ctrl+Z')).toBe(true);
    expect(matchesCombo(key('z', { metaKey: true }), 'Ctrl+Z')).toBe(true);
    expect(matchesCombo(key('Z', { ctrlKey: true }), 'Ctrl+Z')).toBe(true);
  });

  it('requires the other modifiers to match exactly', () => {
    expect(matchesCombo(key('z', { ctrlKey: true, shiftKey: true }), 'Ctrl+Z')).toBe(false);
    expect(matchesCombo(key('z', { ctrlKey: true }), 'Ctrl+Shift+Z')).toBe(false);
    expect(matchesCombo(key('x', { altKey: true }), 'Alt+X')).toBe(true);
    expect(matchesCombo(key('x', { altKey: true, ctrlKey: true }), 'Alt+X')).toBe(false);
    expect(matchesCombo(key('é', { altKey: true }), 'Alt+X')).toBe(false);
  });

  it('matches named keys and refuses unknown combos', () => {
    expect(matchesCombo(key('Escape'), 'Escape')).toBe(true);
    expect(matchesCombo(key('Escape', { ctrlKey: true }), 'Escape')).toBe(false);
    expect(matchesCombo(key('ArrowUp'), 'ArrowUp')).toBe(true);
    expect(matchesCombo(key('x'), '')).toBe(false);
  });
});

describe('display formatting', () => {
  it('writes platform accelerators and mac symbols', () => {
    expect(formatCombo('Ctrl+Shift+Z', false)).toBe('Ctrl+Shift+Z');
    expect(formatCombo('Alt+X', false)).toBe('Alt+X');
    expect(formatCombo('Ctrl+Shift+Z', true)).toBe('⌘⇧Z');
    expect(formatCombo('Alt+X', true)).toBe('⌥X');
    expect(formatCombo('Escape', true)).toBe('Escape');
    expect(formatCombo('ArrowUp', false)).toBe('ArrowUp');
  });

  it('uses the mac spellings when the definition has them', () => {
    const redo = SHORTCUTS.find((shortcut) => shortcut.id === 'redo')!;
    expect(displayShortcut(redo, false)).toBe('Ctrl+Shift+Z / Ctrl+Y');
    expect(displayShortcut(redo, true)).toBe('⌘⇧Z / ⌘Y');
  });

  it('derives the menu accelerator from the registry', () => {
    expect(acceleratorFor('exit', false)).toBe('Alt-X');
    expect(acceleratorFor('exit', true)).toBe('⌥X');
    expect(acceleratorFor('undo', false)).toBe('Ctrl+Z');
    expect(acceleratorFor('help-hints')).toBeUndefined();
  });
});

describe('resolveShortcut', () => {
  it('opens the command palette on Ctrl+K and Ctrl+Shift+P, outside fields and dialogs', () => {
    expect(resolveShortcut(key('k', { ctrlKey: true }), NO_POPUPS)?.action).toBe('palette');
    expect(resolveShortcut(key('k', { metaKey: true }), NO_POPUPS)?.action).toBe('palette');
    expect(resolveShortcut(key('P', { ctrlKey: true, shiftKey: true }), NO_POPUPS)?.action).toBe(
      'palette',
    );
    const input = document.createElement('input');
    document.body.append(input);
    expect(resolveShortcut(key('k', { ctrlKey: true }, { target: input }), NO_POPUPS)).toBeNull();
    expect(resolveShortcut(key('k', { ctrlKey: true }), { dialog: true, menu: false })).toBeNull();
    expect(
      resolveShortcut(key('k', { ctrlKey: true }), { ...NO_POPUPS, sessionClosed: true }),
    ).toBeNull();
    expect(acceleratorFor('palette', false)).toBe('Ctrl+K / Ctrl+Shift+P');
  });

  it('dispatches the global keys from the body', () => {
    expect(resolveShortcut(key('z', { ctrlKey: true }), NO_POPUPS)?.action).toBe('undo');
    expect(resolveShortcut(key('z', { metaKey: true, shiftKey: true }), NO_POPUPS)?.action).toBe(
      'redo',
    );
    expect(resolveShortcut(key('y', { ctrlKey: true }), NO_POPUPS)?.action).toBe('redo');
    expect(resolveShortcut(key('x', { altKey: true }), NO_POPUPS)?.action).toBe('exit');
    expect(resolveShortcut(key('Escape'), NO_POPUPS)?.action).toBe('stop');
  });

  it('never dispatches local shortcuts', () => {
    expect(resolveShortcut(key('ArrowUp'), NO_POPUPS)).toBeNull();
    expect(resolveShortcut(key('Enter'), NO_POPUPS)).toBeNull();
    expect(resolveShortcut(key('Delete'), NO_POPUPS)).toBeNull();
    expect(resolveShortcut(key('w'), NO_POPUPS)).toBeNull();
  });

  it('leaves the keys to a focused field', () => {
    const input = document.body.appendChild(document.createElement('input'));
    expect(isTypingTarget(input)).toBe(true);
    expect(resolveShortcut(key('z', { ctrlKey: true }, { target: input }), NO_POPUPS)).toBeNull();
    expect(resolveShortcut(key('x', { altKey: true }, { target: input }), NO_POPUPS)).toBeNull();
    // A field also reverts its draft on Escape, so the stop shortcut stands down.
    expect(resolveShortcut(key('Escape', {}, { target: input }), NO_POPUPS)).toBeNull();
  });

  it('stands down for an open dialog, an open menu or a handled event', () => {
    const dialog = document.body.appendChild(document.createElement('div'));
    dialog.setAttribute('role', 'dialog');
    expect(resolveShortcut(key('Escape'), { dialog: true, menu: false })).toBeNull();
    expect(resolveShortcut(key('Escape'), { dialog: false, menu: true })).toBeNull();
    expect(resolveShortcut(key('Escape', {}, { preventDefault: true }), NO_POPUPS)).toBeNull();

    const menu = document.body.appendChild(document.createElement('ul'));
    menu.setAttribute('role', 'menu');
    // Undo is not Escape-specific: no dialog/menu is consulted for it.
    expect(resolveShortcut(key('z', { ctrlKey: true }), {})?.action).toBe('undo');
  });

  it('consults the enabled predicates', () => {
    const undo = key('z', { ctrlKey: true });
    expect(resolveShortcut(undo, { ...NO_POPUPS, canUndo: false })).toBeNull();
    expect(resolveShortcut(undo, { ...NO_POPUPS, canUndo: true })?.action).toBe('undo');

    const redo = key('y', { ctrlKey: true });
    expect(resolveShortcut(redo, { ...NO_POPUPS, canRedo: false })).toBeNull();

    // After File ▸ Exit the closed document keeps no live history.
    expect(resolveShortcut(undo, { ...NO_POPUPS, canUndo: true, sessionClosed: true })).toBeNull();
    expect(resolveShortcut(redo, { ...NO_POPUPS, canRedo: true, sessionClosed: true })).toBeNull();

    const exit = key('x', { altKey: true });
    expect(resolveShortcut(exit, { ...NO_POPUPS, sessionClosed: true })).toBeNull();
    expect(resolveShortcut(exit, { ...NO_POPUPS, sessionClosed: false })?.action).toBe('exit');
  });

  it('fires once for Exit, but repeats for undo and the stop key', () => {
    expect(resolveShortcut(key('x', { altKey: true }, { repeat: true }), NO_POPUPS)).toBeNull();
    expect(resolveShortcut(key('z', { ctrlKey: true }, { repeat: true }), NO_POPUPS)?.action).toBe(
      'undo',
    );
    expect(resolveShortcut(key('Escape', {}, { repeat: true }), NO_POPUPS)?.action).toBe('stop');
  });

  it('does not fire twice for an event a component already handled', () => {
    const event = key('z', { ctrlKey: true });
    event.preventDefault();
    expect(resolveShortcut(event, NO_POPUPS)).toBeNull();
  });
});

describe('escapeOwnedElsewhere', () => {
  it('leaves Escape to the body and the canvas', () => {
    expect(escapeOwnedElsewhere(key('Escape'))).toBe(false);
    const canvas = document.body.appendChild(document.createElement('canvas'));
    expect(escapeOwnedElsewhere(key('Escape', {}, { target: canvas }))).toBe(false);
  });

  it('defers to fields, selects, dialogs and menus', () => {
    const select = document.body.appendChild(document.createElement('select'));
    expect(escapeOwnedElsewhere(key('Escape', {}, { target: select }))).toBe(true);

    const dialog = document.body.appendChild(document.createElement('div'));
    dialog.setAttribute('role', 'dialog');
    expect(escapeOwnedElsewhere(key('Escape'))).toBe(true);

    dialog.remove();
    const menu = document.body.appendChild(document.createElement('div'));
    menu.setAttribute('role', 'menu');
    expect(escapeOwnedElsewhere(key('Escape'))).toBe(true);
  });
});
