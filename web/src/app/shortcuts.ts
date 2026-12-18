/**
 * The app's keyboard-shortcut registry (S2).
 *
 * One list describes every shortcut, global and component-local, so the
 * dispatcher (`app/useGlobalShortcuts.ts`), the Help ▸ Keyboard Shortcuts
 * dialog and the menu accelerators all read the same data instead of each
 * component inventing its own `keydown` branch.
 *
 * Scope semantics:
 * - `global` shortcuts are installed once by `App` through `useGlobalShortcuts`.
 *   They fire from the body, the canvas and plain buttons, but never from a
 *   text field (a field keeps Ctrl+Z for its own undo and Alt+X for typing).
 *   Escape is the exception that proves the rule: it is the "stop" shortcut,
 *   and `escapeOwnedElsewhere` decides whether a field, dialog, menu or select
 *   owns it instead (see below).
 * - every other scope is *local*: the owning component keeps its own handler
 *   (NumberField's arrows/Enter/Escape, Dialog's Escape, the viewport's fly
 *   keys, the topo map's brush release, …). They are registered here for
 *   documentation — the shortcuts dialog lists them, the dispatcher never
 *   matches them — because their handling needs component state the registry
 *   cannot know.
 *
 * The registry is plain data plus pure matching helpers, so a unit test can
 * drive dispatch, scope and enabled predicates without rendering the app.
 */

/** The dialog's grouping and the dispatcher's vocabulary. */
export const SHORTCUT_SCOPES = {
  global: 'Global',
  viewport: '3D viewport',
  field: 'Number and text fields',
  dialog: 'Dialogs',
  menu: 'Menus',
  topo: 'Topographic map',
  path: 'Path altitude strip',
  placement: 'Placement',
  image: 'Image window',
} as const;

export type ShortcutScope = keyof typeof SHORTCUT_SCOPES;

/**
 * What a shortcut's predicate can see when it is evaluated. The dispatcher
 * fills in `typing`/`dialog`/`menu` from the DOM; `App` adds the session
 * flags; a test can pass all of them.
 */
export interface ShortcutContext {
  /** A text field, text area or contenteditable has the focus. */
  typing?: boolean;
  /** A modal dialog is open (`[role="dialog"], [aria-modal="true"]`). */
  dialog?: boolean;
  /** A menu is open (`[role="menu"]`). */
  menu?: boolean;
  /** The scene store has an undo step. */
  canUndo?: boolean;
  /** The scene store has a redo step. */
  canRedo?: boolean;
  /** File ▸ Exit already closed the session. */
  sessionClosed?: boolean;
}

/** Where a shortcut's touch replacement lives (plan §4.5). */
export type TouchSurface = 'top' | 'viewport' | 'topo' | 'image' | 'path';

/**
 * The touch replacement of a keyboard shortcut: a `lucide-react` icon name and
 * the surface that hosts the control. Help ▸ Keyboard Shortcuts ignores it.
 */
export interface TouchShortcut {
  icon: string;
  surface: TouchSurface;
}

export interface ShortcutDefinition {
  /** Stable id: the shortcuts dialog's row key and the test handle. */
  id: string;
  /** Canonical combos, e.g. `Ctrl+Shift+Z`. Any one fires the shortcut. */
  combos: readonly string[];
  /** Optional macOS spellings, parallel to `combos` (display only). */
  macCombos?: readonly string[];
  /**
   * Menu spelling when the platform's combo form differs from the renderer's
   * label (`Alt-X` rather than `Alt+X`). Falls back to `displayShortcut`.
   */
  menuAccelerator?: string;
  /** Human sentence shown in Help ▸ Keyboard Shortcuts. */
  label: string;
  scope: ShortcutScope;
  /**
   * The `App` action id fired when the shortcut matches. Absent for local
   * shortcuts (their component handles the key itself).
   */
  action?: string;
  /** Handled by a component, not by the global dispatcher. */
  local?: boolean;
  /** Fire while the key repeats (default: first press only). */
  repeat?: boolean;
  /** The touch control that stands in for this shortcut, if there is one. */
  touch?: TouchShortcut;
  /** Extra condition; a returning false leaves the key to the browser. */
  enabled?: (context: ShortcutContext) => boolean;
}

/** Shortcuts `App` installs once. */
export const GLOBAL_SHORTCUTS: readonly ShortcutDefinition[] = [
  {
    id: 'stop',
    touch: { icon: 'Square', surface: 'top' },
    combos: ['Escape'],
    label: 'Stop the running landscape generation or final render',
    scope: 'global',
    action: 'stop',
    repeat: true,
  },
  {
    id: 'undo',
    touch: { icon: 'Undo2', surface: 'top' },
    combos: ['Ctrl+Z'],
    macCombos: ['Cmd+Z'],
    label: 'Undo the last scene edit',
    scope: 'global',
    action: 'undo',
    repeat: true,
    // A closed session (File ▸ Exit) keeps the document for Reopen but must
    // not be edited, so its history is off too.
    enabled: (context) => !context.sessionClosed && (context.canUndo ?? true),
  },
  {
    id: 'redo',
    touch: { icon: 'Redo2', surface: 'top' },
    combos: ['Ctrl+Shift+Z', 'Ctrl+Y'],
    macCombos: ['Cmd+Shift+Z', 'Cmd+Y'],
    label: 'Redo the last undone edit',
    scope: 'global',
    action: 'redo',
    repeat: true,
    // A closed session (File ▸ Exit) keeps the document for Reopen but must
    // not be edited, so its history is off too.
    enabled: (context) => !context.sessionClosed && (context.canRedo ?? true),
  },
  {
    id: 'palette',
    touch: { icon: 'Search', surface: 'top' },
    combos: ['Ctrl+K', 'Ctrl+Shift+P'],
    macCombos: ['Cmd+K', 'Cmd+Shift+P'],
    label: 'Open the command palette (search settings, commands and screens)',
    scope: 'global',
    action: 'palette',
    // Like the other global shortcuts it stays out of text fields; the palette
    // handles its own toggle. Another modal dialog keeps the key to itself.
    enabled: (context) => !context.sessionClosed && !context.dialog,
  },
  {
    id: 'materials',
    combos: ['M'],
    label: 'Open or close the Materials panel (Window ▸ Materials)',
    scope: 'global',
    action: 'window-materials',
    enabled: (context) => !context.sessionClosed,
  },
  {
    id: 'exit',
    combos: ['Alt+X'],
    label: 'Exit the session (File ▸ Exit)',
    scope: 'global',
    action: 'exit',
    // The renderer menu's spelling.
    menuAccelerator: 'Alt-X',
    // The first press only: a held Alt-X must not open a second exit path.
    repeat: false,
    enabled: (context) => !context.sessionClosed,
  },
];

/**
 * Component-local shortcuts. Their handlers stay where the state is; this list
 * exists so the dialog documents them and so their scope is recorded next to
 * the global keys instead of living only in a comment.
 */
export const LOCAL_SHORTCUTS: readonly ShortcutDefinition[] = [
  {
    id: 'viewport-fly',
    touch: { icon: 'Gamepad2', surface: 'viewport' },
    combos: ['W', 'A', 'S', 'D', 'Q', 'E'],
    label: 'Fly the camera (hold Shift to go faster)',
    scope: 'viewport',
    local: true,
    repeat: true,
  },
  {
    id: 'viewport-frame',
    combos: ['F'],
    label: 'Frame the whole terrain in the 3D view',
    scope: 'viewport',
    local: true,
  },
  {
    id: 'viewport-sun',
    combos: ['L'],
    label: 'Hold L and drag in the 3D view to move the sun',
    scope: 'viewport',
    local: true,
    repeat: true,
  },
  {
    id: 'viewport-recall-view',
    combos: [
      'Ctrl+Shift+1',
      'Ctrl+Shift+2',
      'Ctrl+Shift+3',
      'Ctrl+Shift+4',
      'Ctrl+Shift+5',
      'Ctrl+Shift+6',
      'Ctrl+Shift+7',
      'Ctrl+Shift+8',
      'Ctrl+Shift+9',
    ],
    macCombos: [
      'Cmd+Shift+1',
      'Cmd+Shift+2',
      'Cmd+Shift+3',
      'Cmd+Shift+4',
      'Cmd+Shift+5',
      'Cmd+Shift+6',
      'Cmd+Shift+7',
      'Cmd+Shift+8',
      'Cmd+Shift+9',
    ],
    label: 'Go to saved view 1-9 (save views with the Save view button)',
    scope: 'viewport',
    local: true,
  },
  {
    id: 'field-step',
    combos: ['ArrowUp', 'ArrowDown'],
    label: 'Step the focused number field (Shift ×10, Alt ×0.1)',
    scope: 'field',
    local: true,
    repeat: true,
  },
  {
    id: 'field-commit',
    combos: ['Enter'],
    label: 'Commit the focused field and leave it',
    scope: 'field',
    local: true,
  },
  {
    id: 'field-revert',
    combos: ['Escape'],
    label: 'Revert the field draft to the stored value',
    scope: 'field',
    local: true,
  },
  {
    id: 'dialog-close',
    combos: ['Escape'],
    label: 'Close the dialog (the render progress dialog cancels)',
    scope: 'dialog',
    local: true,
  },
  {
    id: 'palette-navigate',
    combos: ['ArrowUp', 'ArrowDown', 'Enter', 'Alt+Enter'],
    label:
      'In the command palette: arrows pick a result, Enter runs it or sets the value, Alt+Enter jumps to the setting on its screen',
    scope: 'dialog',
    local: true,
    repeat: true,
  },
  {
    id: 'menu-close',
    combos: ['Escape'],
    label: 'Close the open menu',
    scope: 'menu',
    local: true,
  },
  {
    id: 'topo-brush-end',
    combos: ['Escape'],
    label: 'Release the armed sculpting brush',
    scope: 'topo',
    local: true,
  },
  {
    id: 'landscape-placement-cancel',
    combos: ['Escape'],
    label: 'Cancel the Manual/Auto landscape placement picker',
    scope: 'topo',
    local: true,
  },
  {
    id: 'topo-centre-camera',
    touch: { icon: 'Locate', surface: 'topo' },
    combos: ['C'],
    label: 'Centre the topographic map on the camera (C)',
    scope: 'topo',
    local: true,
  },
  {
    id: 'topo-centre-target',
    touch: { icon: 'Crosshair', surface: 'topo' },
    combos: ['T'],
    label: 'Centre the topographic map on the target (T)',
    scope: 'topo',
    local: true,
  },
  {
    id: 'path-profile-scrub',
    touch: { icon: 'ChevronsLeftRight', surface: 'path' },
    combos: ['ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End'],
    label:
      'Scrub the path altitude strip: arrows step one frame, PageUp/PageDown ten, Home/End the ends',
    scope: 'path',
    local: true,
    repeat: true,
  },
  {
    id: 'placement-cancel',
    combos: ['Escape'],
    label: 'Disarm the placement tool and clear the selection',
    scope: 'placement',
    local: true,
  },
  {
    id: 'placement-delete',
    touch: { icon: 'Trash2', surface: 'topo' },
    combos: ['Delete', 'Backspace'],
    label: 'Delete the selected object or road cell',
    scope: 'placement',
    local: true,
  },
  {
    id: 'image-close',
    combos: ['Escape'],
    label: 'Close the Image window',
    scope: 'image',
    local: true,
  },
  {
    id: 'image-scale',
    touch: { icon: 'Maximize', surface: 'image' },
    combos: ['*'],
    label: 'Toggle the Image window between fit and 1:1 (Keypad *)',
    scope: 'image',
    local: true,
  },
  {
    id: 'image-pan',
    touch: { icon: 'Move', surface: 'image' },
    combos: ['Insert', 'Delete', 'Home', 'End', '/'],
    label: 'Pan the 1:1 image to a corner or the centre — Insert, Delete, Home, End, Keypad /',
    scope: 'image',
    local: true,
  },
];

/** Every shortcut, global first, in scope order. */
export const SHORTCUTS: readonly ShortcutDefinition[] = [...GLOBAL_SHORTCUTS, ...LOCAL_SHORTCUTS];

/** Modifier state a combo constrains. `primary` is Ctrl or Cmd. */
export interface ParsedCombo {
  key: string;
  primary: boolean;
  shift: boolean;
  alt: boolean;
}

/** `Ctrl+Shift+Z` → `{ key: 'z', primary: true, shift: true, alt: false }`. */
export function parseCombo(combo: string): ParsedCombo {
  const parts = combo.split('+').map((part) => part.trim());
  const key = parts.pop() ?? '';
  let primary = false;
  let shift = false;
  let alt = false;
  for (const modifier of parts) {
    switch (modifier.toLowerCase()) {
      case 'ctrl':
      case 'control':
      case 'cmd':
      case 'meta':
        primary = true;
        break;
      case 'shift':
        shift = true;
        break;
      case 'alt':
      case 'option':
        alt = true;
        break;
      default:
        // An unknown modifier would make the combo impossible to press; keep
        // it out of the key so the mismatch is visible in a test.
        break;
    }
  }
  return { key, primary, shift, alt };
}

/** The subset of a KeyboardEvent the matcher reads. */
export interface ComboEvent {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

/**
 * Whether a keyboard event is the combo. Ctrl and Cmd are one "primary"
 * modifier (the old handler accepted either), and every other modifier must
 * match exactly — so `Ctrl+Z` does not fire on Ctrl+Shift+Z.
 */
export function matchesCombo(event: ComboEvent, combo: string): boolean {
  const parsed = parseCombo(combo);
  if (!parsed.key) return false;
  if (parsed.primary !== (event.ctrlKey || event.metaKey)) return false;
  if (parsed.shift !== event.shiftKey) return false;
  if (parsed.alt !== event.altKey) return false;
  return event.key.toLowerCase() === parsed.key.toLowerCase();
}

/** A combo for display; `Ctrl` becomes ⌘, Shift ⇧ and Alt ⌥ on macOS. */
export function formatCombo(combo: string, isMac: boolean): string {
  const parsed = parseCombo(combo);
  if (!parsed.key) return combo;
  const key = parsed.key.length === 1 ? parsed.key.toUpperCase() : parsed.key;
  if (isMac) {
    return `${parsed.primary ? '⌘' : ''}${parsed.shift ? '⇧' : ''}${parsed.alt ? '⌥' : ''}${key}`;
  }
  const parts: string[] = [];
  if (parsed.primary) parts.push('Ctrl');
  if (parsed.shift) parts.push('Shift');
  if (parsed.alt) parts.push('Alt');
  parts.push(key);
  return parts.join('+');
}

/** The current platform's display spelling of a shortcut (alternatives joined by " / "). */
export function displayShortcut(shortcut: ShortcutDefinition, isMac: boolean): string {
  const combos = isMac && shortcut.macCombos ? shortcut.macCombos : shortcut.combos;
  return combos.map((combo) => formatCombo(combo, isMac)).join(' / ');
}

/** `navigator.platform`-based, for menu accelerators and the dialog. */
export function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /mac|iphone|ipad|ipod/i.test(navigator.platform ?? '');
}

/** The accelerator MenuBar shows for an action id, or undefined. */
export function acceleratorFor(
  actionId: string,
  isMac: boolean = isMacPlatform(),
): string | undefined {
  const shortcut = GLOBAL_SHORTCUTS.find((entry) => entry.action === actionId);
  if (!shortcut) return undefined;
  if (!isMac && shortcut.menuAccelerator) return shortcut.menuAccelerator;
  return displayShortcut(shortcut, isMac);
}

/** A text field, text area or contenteditable: it keeps its own shortcuts. */
export function isTypingTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable ||
      target.tagName === 'INPUT' ||
      target.tagName === 'TEXTAREA' ||
      target.tagName === 'SELECT')
  );
}

/**
 * Whether an Escape belongs to something other than the global "stop" action:
 * a field (NumberField reverts its draft on Escape and prevents `default`), an
 * already handled event, a native select, a dialog (it closes on Escape — the
 * render progress dialog's close *is* Cancel) or an open menu. Focus on the
 * body, the canvas or a plain button keeps the shortcut.
 *
 * Exported through `App` for the Escape tests; the dispatcher uses it too.
 */
export function escapeOwnedElsewhere(event: KeyboardEvent): boolean {
  const target = event.target;
  if (event.defaultPrevented || isTypingTarget(target)) return true;
  // A native select closes its own list on Escape.
  if (target instanceof HTMLElement && target.tagName === 'SELECT') return true;
  if (target instanceof Element && target.closest('[role="dialog"], [aria-modal="true"]')) {
    return true;
  }
  const doc = globalThis.document;
  return doc
    ? doc.querySelector(
        '[aria-modal="true"], [role="dialog"]:not([aria-modal="false"]), [role="menu"]',
      ) !== null
    : false;
}

function hasOpenDialog(): boolean {
  return (
    // A non-modal panel (`aria-modal="false"`, e.g. Materials) is not a dialog.
    (globalThis.document?.querySelector(
      '[role="dialog"]:not([aria-modal="false"]), [aria-modal="true"]',
    ) ?? null) !== null
  );
}

function hasOpenMenu(): boolean {
  return (globalThis.document?.querySelector('[role="menu"]') ?? null) !== null;
}

/**
 * The global shortcut an event should fire, or null. Pure apart from the DOM
 * probes the dispatcher would otherwise repeat:
 *
 * - `defaultPrevented` never dispatches (a component already handled the key);
 * - a typing target blocks every shortcut except the Escape "stop", which
 *   `escapeOwnedElsewhere` still vets (fields revert, dialogs close);
 * - a definition's `enabled` predicate can veto (no undo step, session closed);
 * - a repeat only fires definitions that opt in.
 */
export function resolveShortcut(
  event: KeyboardEvent,
  context: ShortcutContext = {},
): ShortcutDefinition | null {
  if (event.defaultPrevented) return null;
  const typing = context.typing ?? isTypingTarget(event.target);
  const dialog = context.dialog ?? hasOpenDialog();
  const menu = context.menu ?? hasOpenMenu();
  for (const shortcut of GLOBAL_SHORTCUTS) {
    if (!shortcut.combos.some((combo) => matchesCombo(event, combo))) continue;
    if (shortcut.id === 'stop') {
      if (escapeOwnedElsewhere(event) || dialog || menu) return null;
    } else if (typing) {
      return null;
    }
    if (event.repeat && shortcut.repeat !== true) return null;
    if (shortcut.enabled && !shortcut.enabled({ ...context, typing, dialog, menu })) return null;
    return shortcut;
  }
  return null;
}

export interface ShortcutGroup {
  scope: ShortcutScope;
  label: string;
  shortcuts: readonly ShortcutDefinition[];
}

/** The dialog's rows, grouped by scope in `SHORTCUT_SCOPES` order. */
export function groupShortcuts(
  shortcuts: readonly ShortcutDefinition[] = SHORTCUTS,
): readonly ShortcutGroup[] {
  return (Object.keys(SHORTCUT_SCOPES) as ShortcutScope[])
    .map((scope) => ({
      scope,
      label: SHORTCUT_SCOPES[scope],
      shortcuts: shortcuts.filter((shortcut) => shortcut.scope === scope),
    }))
    .filter((group) => group.shortcuts.length > 0);
}
