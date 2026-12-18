/**
 * The command registry: one model behind the menu bar and the command palette.
 *
 * The menu tree (`menuDefinitions`) is the single source of the File / Image /
 * Help items. `COMMANDS` flattens it into searchable
 * commands (id, label, group, shortcut, `run`, `enabled`), plus the few
 * commands that have no menu item (undo, redo). `MenuBar` renders the tree and
 * the palette searches the registry, so the two cannot drift apart: a leaf
 * added to the tree is searchable, and `command-registry.test.ts` checks it.
 *
 * Commands do not own behaviour. `run` hands the action id to the app's single
 * dispatcher (`App` `handleMenuAction`), the same one the menu calls.
 */
import { acceleratorFor } from '@/app/shortcuts';

export type MenuLeaf = {
  kind: 'item';
  label: string;
  accelerator?: string;
  /**
   * Tooltip for a disabled leaf: why the renderer's item is excluded and which
   * port feature replaces it. Only placeholders carry one.
   */
  hint?: string;
  /** Nested submenu (the renderer's Import ▶ Elevations ▶ …). */
  items?: readonly MenuItem[];
  /**
   * Action id the app handles (`MenuBarProps.onAction`). A leaf without one is
   * a placeholder and stays disabled.
   */
  action?: string;
};

export type MenuItem = MenuLeaf | { kind: 'separator' };

export interface MenuDefinition {
  id: string;
  label: string;
  items: readonly MenuItem[];
}

const item = (label: string, accelerator?: string): MenuLeaf =>
  accelerator === undefined ? { kind: 'item', label } : { kind: 'item', label, accelerator };

/** A menu leaf wired to an action. */
const action = (label: string, id: string, accelerator?: string): MenuLeaf => ({
  ...item(label, accelerator),
  action: id,
});

/**
 * A disabled leaf for an original format VistaScape deliberately does not
 * implement. The label names the exclusion and the alternative in the menu
 * itself (the existing placeholder pattern); the hint is the full reason,
 * shown as a tooltip.
 */
const excluded = (label: string, hint: string): MenuLeaf => ({ kind: 'item', label, hint });

const submenu = (label: string, items: readonly MenuItem[]): MenuLeaf => ({
  kind: 'item',
  label,
  items,
});

const separator: MenuItem = { kind: 'separator' };

/**
 * Menu contents from docs/user-guide.md. Leaves with an action id
 * are wired in `App`; the others stay disabled.
 */
export const menuDefinitions: readonly MenuDefinition[] = [
  {
    id: 'file',
    label: 'File',
    items: [
      // Replaces the open scene with the bundled startup scene
      // (`public/scenes/startup.vscape`), asking first when there are unsaved edits.
      action('New Landscape', 'new-scene'),
      separator,
      action('Open Landscape…', 'open-landscape'),
      // Assembles a set of overlapping .DEM tiles into one landscape
      // (docs/formats/dem.md § Region assembly).
      action('Open Region…', 'open-region'),
      // Saves the native .vscape (lossless for VistaScape); .V4S is under Export.
      action('Save Landscape…', 'save-landscape'),
      // The renderer's heights-only landscape: the header plus the elevation
      // section, with no colours/maps/clouds/textures/path (v4s.md).
      action('Save Elevations Only…', 'save-elevations-only'),
      separator,
      submenu('Import', [
        // Modern height data: the kernel parses the grids and the raster
        // feeds the same `imported` terrain source as a .V4S (docs/formats/dem.md).
        action('ESRI ASCII Grid (.asc)…', 'import-esri-ascii'),
        action('USGS ASCII DEM (.dem)…', 'import-usgs-ascii'),
        // SDTS is a multi-module ISO 8211 transfer (CEL0 + AHDR/IREF/RSDF)
        // that one picked file cannot assemble; excluded on purpose (T7).
        // dem.md § USGS SDTS DEM.
        excluded(
          'USGS SDTS DEM (.ddf)… (excluded — import ASCII or a heightmap)',
          'SDTS is a set of ISO 8211 modules (CEL0 plus the AHDR/IREF/RSDF headers), not one file, so a single-file picker cannot assemble the transfer. Import the ASCII DEM that ships with the transfer, or convert it to ESRI ASCII or a 16-bit heightmap in your GIS tool and import that. To open an existing set of overlapping .DEM tiles, use File ▸ Open Region…',
        ),
        action('16-bit PNG Heightmap (.png)…', 'import-png16'),
        action('GeoTIFF Heightmap (.tif, .tiff)…', 'import-geotiff'),
        // Real-world DEM tiles: the location is read into the scene's geo field.
        action('SRTM Tile (.hgt)…', 'import-srtm'),
        action('Terrarium Tile (.png)…', 'import-terrarium'),
        // Opt-in network fetch; off until File ▸ Settings enables it.
        action('Online Elevation Tiles…', 'import-online-tiles'),
        separator,
        submenu('Elevations', [
          excluded(
            'PCX as Elevations… (excluded — use a 16-bit PNG or GeoTIFF)',
            'Reading elevations from an 8-bit PCX is out of scope (F2): it needs the renderer Index/Grey-scale dialog and its base/interval mapping. Import a 16-bit PNG heightmap, a GeoTIFF, raw Binary Elevation Data, or an ESRI/USGS ASCII grid instead.',
          ),
          excluded(
            'View as Elevations… (excluded — import a height file)',
            'Turning the current rendered image back into elevations is out of scope (F2). Import real height data instead: ESRI ASCII, USGS ASCII DEM, 16-bit PNG, GeoTIFF or raw int16.',
          ),
          // Raw int16 with the width/height/byte-order/spacing dialog.
          action('Binary Elevation Data…', 'import-binary-elevations'),
        ]),
        submenu('Ground Colors', [
          excluded(
            'PCX as Ground Colors… (excluded — keep the colour map in the scene)',
            'PCX ground-colour images are out of scope (F2). The colour map lives in the scene document (.V4S/.vscape) and exports as TGA (File ▸ Export ▸ Ground Colors).',
          ),
          excluded(
            'View as Ground Colors… (excluded — keep the colour map in the scene)',
            'Reading ground colours off the rendered image is out of scope (F2). The colour map lives in the scene document and exports as TGA.',
          ),
        ]),
      ]),
      submenu('Export', [
        action('VistaScape Scene (.V4S)…', 'export-v4s'),
        submenu('Elevations', [
          excluded(
            'Elevations as PCX… (excluded — use ASCII Z or GRD)',
            'PCX elevation export is out of scope (F2): it is an 8-bit clamp against the renderer’s base/interval pair. Export Elevations as ASCII Z, GRD or DXF instead.',
          ),
          action('Elevations as DXF…', 'export-dxf'),
          action('Elevations as ASCII Z…', 'export-ascii-z'),
          // Not in the observed 4.2 File menu, but the renderer has a GRD
          // writer; VistaScape exposes it here (docs/formats/dem.md).
          action('Elevations as GRD…', 'export-grd'),
        ]),
        submenu('Ground Colors', [
          // PCX ground colours stay excluded (F2); the TGA is the renderer's
          // texture-map export and reuses the 24-bit Targa writer.
          excluded(
            'Ground Colors as PCX… (excluded — use TGA)',
            'PCX ground colours are out of scope (F2). Ground Colors as TGA… writes the same 24-bit picture with VistaScape’s Targa writer.',
          ),
          action('Ground Colors as TGA…', 'export-ground-tga'),
        ]),
      ]),
      separator,
      action('Load Color Scheme…', 'load-scheme'),
      action('Save Color Scheme…', 'save-scheme'),
      action('Run Script…', 'run-script'),
      separator,
      // App-level feature switches (experimental / enhanced options). They are
      // preferences, not part of the scene, so they live outside undo/save.
      action('Settings…', 'settings'),
    ],
  },
  {
    id: 'image',
    label: 'Image',
    items: [
      // Load opens the picked image in the Image window. The renderer's stereo
      // pair is out of scope (VR/stereo, docs/architecture.md).
      submenu('Load', [
        action('Load PCX…', 'image-load-pcx'),
        action('Load BMP…', 'image-load-bmp'),
        action('Load JPG…', 'image-load-jpg'),
        action('Load Targa…', 'image-load-targa'),
        separator,
        excluded(
          'Load Stereo… (excluded — stereo pairs out of scope)',
          'The renderer’s stereographic Targa pair belongs to the dropped VR Control feature. Load a single image (PCX, BMP, JPG, Targa) instead.',
        ),
      ]),
      // PNG, JPEG, BMP and Targa are 24-bit outputs (F1). The renderer's PCX
      // is 8-bit palette output and stays a placeholder (port-plan §8.3).
      submenu('Save', [
        action('Save PNG…', 'image-save-png'),
        action('Save JPG…', 'image-save-jpeg'),
        // Enhanced HDR renders only: the float frame is kept for these two.
        action('Save 16-bit PNG…', 'image-save-png16'),
        action('Save OpenEXR…', 'image-save-exr'),
        separator,
        action('Save BMP…', 'image-save-bmp'),
        // Shift+click asks "Use run-length compression?" and stores targa_rle.
        action('Save Targa…', 'image-save-targa'),
        // Touch has no Shift: the explicit variant asks the same question.
        action('Save Targa (RLE)…', 'image-save-targa-rle'),
        excluded(
          'Save PCX… (excluded — use PNG, JPG, BMP or Targa)',
          'The renderer’s PCX is the 8-bit palette framebuffer, and VistaScape renders true colour without one. Save PNG, JPG, BMP or Targa instead.',
        ),
      ]),
      separator,
      // Batch renders of saved views and looks (usability plan U10).
      action('Render Queue…', 'window-render-queue'),
    ],
  },
  {
    id: 'help',
    label: 'Help',
    items: [
      action('Hints…', 'help-hints'),
      // Generated from app/shortcuts.ts (S2), so the dialog and the handlers
      // never drift apart.
      action('Keyboard Shortcuts…', 'help-shortcuts'),
      separator,
      // Online support/download links are omitted; the Help menu keeps the
      // local hints, shortcuts and About dialogs.
      action('About VistaScape', 'help-about-vistascape'),
      action('About Landscape', 'help-about-landscape'),
      action('About Image', 'help-about-image'),
    ],
  },
];

/** What a command needs from the app to run or to decide it is enabled. */
export interface CommandContext {
  /** The app's action dispatcher (`App` `handleMenuAction`). */
  runAction: (id: string, modifiers?: { shiftKey?: boolean }) => void;
  /** Action ids that are disabled for now, with the reason. */
  disabledActions?: Readonly<Record<string, string>>;
}

export interface Command {
  /** Unique: the action id, or a path slug for a placeholder leaf. */
  id: string;
  /** Leaf label as the menu shows it. */
  label: string;
  /** The top-level menu (`File`, `Image`, ...), or `Edit` for menu-less commands. */
  group: string;
  /** Submenu labels between the group and the leaf. */
  path: readonly string[];
  /** Display accelerator, from the shortcut registry. */
  shortcut?: string;
  /** Placeholder tooltip (why an excluded item is excluded). */
  hint?: string;
  /** Run the command. */
  run: (context: CommandContext, modifiers?: { shiftKey?: boolean }) => void;
  /** False for placeholders and for actions the app has disabled right now. */
  enabled: (context?: Pick<CommandContext, 'disabledActions'>) => boolean;
}

function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/…/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** Flatten a menu tree into commands, in menu order. */
export function commandsFromMenus(menus: readonly MenuDefinition[]): Command[] {
  const commands: Command[] = [];
  const walk = (
    group: string,
    menuId: string,
    path: readonly string[],
    items: readonly MenuItem[],
  ) => {
    for (const entry of items) {
      if (entry.kind === 'separator') continue;
      if (entry.items) {
        walk(group, menuId, [...path, entry.label], entry.items);
        continue;
      }
      const actionId = entry.action;
      const shortcut =
        entry.accelerator ?? (actionId === undefined ? undefined : acceleratorFor(actionId));
      commands.push({
        id: actionId ?? `${menuId}/${[...path, entry.label].map(slug).join('/')}`,
        label: entry.label,
        group,
        path,
        ...(shortcut === undefined ? {} : { shortcut }),
        ...(entry.hint === undefined ? {} : { hint: entry.hint }),
        run: (context, modifiers) => {
          if (actionId !== undefined) context.runAction(actionId, modifiers);
        },
        enabled: (context) =>
          actionId !== undefined && context?.disabledActions?.[actionId] === undefined,
      });
    }
  };
  for (const menu of menus) walk(menu.label, menu.id, [], menu.items);
  return commands;
}

/** Commands that have no menu item; they reuse the shortcut registry's accelerators. */
const extraCommands: readonly Command[] = [
  {
    id: 'undo',
    label: 'Undo',
    group: 'Edit',
    path: [],
    shortcut: acceleratorFor('undo') ?? 'Ctrl+Z',
    run: (context) => context.runAction('undo'),
    enabled: () => true,
  },
  {
    id: 'redo',
    label: 'Redo',
    group: 'Edit',
    path: [],
    shortcut: acceleratorFor('redo') ?? 'Ctrl+Shift+Z',
    run: (context) => context.runAction('redo'),
    enabled: () => true,
  },
  // The Materials and Looks panels and the final render have no menu leaf (the
  // Window menu is gone); pointer and touch users reach them from here, the
  // toolbar's Panels menu and the touch overflow sheet.
  {
    id: 'window-materials',
    label: 'Materials panel',
    group: 'View',
    path: [],
    shortcut: acceleratorFor('window-materials') ?? 'M',
    run: (context) => context.runAction('window-materials'),
    enabled: () => true,
  },
  {
    id: 'window-looks',
    label: 'Looks panel',
    group: 'View',
    path: [],
    run: (context) => context.runAction('window-looks'),
    enabled: () => true,
  },
  {
    id: 'render',
    label: 'Render',
    group: 'Image',
    path: [],
    run: (context) => context.runAction('render'),
    enabled: (context) => context?.disabledActions?.render === undefined,
  },
  // Saved cameras (U4): `document.views`, recalled in order.
  {
    id: 'view-save',
    label: 'Save view',
    group: 'View',
    path: [],
    run: (context) => context.runAction('view-save'),
    enabled: () => true,
  },
  ...Array.from({ length: 9 }, (_, index): Command => {
    const n = index + 1;
    return {
      id: `view-recall-${n}`,
      label: `Go to saved view ${n}`,
      group: 'View',
      path: [],
      shortcut: `Ctrl+Shift+${n}`,
      run: (context) => context.runAction(`view-recall-${n}`),
      enabled: () => true,
    };
  }),
];

/** Every command: the menu items in menu order, then the menu-less ones. */
export const COMMANDS: readonly Command[] = [
  ...commandsFromMenus(menuDefinitions),
  ...extraCommands,
];

function findLeaf(items: readonly MenuItem[], match: (leaf: MenuLeaf) => boolean): MenuLeaf {
  for (const entry of items) {
    if (entry.kind !== 'item') continue;
    if (match(entry)) return entry;
    const nested = entry.items && findNested(entry.items, match);
    if (nested) return nested;
  }
  throw new Error('menu leaf not found');
}

function findNested(items: readonly MenuItem[], match: (leaf: MenuLeaf) => boolean) {
  try {
    return findLeaf(items, match);
  } catch {
    return undefined;
  }
}

const fileItems = menuDefinitions.find((menu) => menu.id === 'file')!.items;
const imageItems = menuDefinitions.find((menu) => menu.id === 'image')!.items;
const byAction = (items: readonly MenuItem[], id: string) =>
  findLeaf(items, (leaf) => leaf.action === id);
const byLabel = (items: readonly MenuItem[], label: string) =>
  findLeaf(items, (leaf) => leaf.label === label && leaf.items !== undefined);

/**
 * The sidebar toolbar's Open menu: the File-menu open/import leaves and the
 * Image ▸ Load submenu, reusing the same leaves so the actions cannot drift.
 */
export const openToolbarItems: readonly MenuItem[] = [
  byAction(fileItems, 'open-landscape'),
  byAction(fileItems, 'open-region'),
  byLabel(fileItems, 'Import'),
  { ...byLabel(imageItems, 'Load'), label: 'Load Image' },
  byAction(fileItems, 'load-scheme'),
  separator,
  byAction(fileItems, 'run-script'),
];

/** The sidebar toolbar's Save menu: every save and export leaf. */
export const saveToolbarItems: readonly MenuItem[] = [
  byAction(fileItems, 'save-landscape'),
  byAction(fileItems, 'save-elevations-only'),
  byAction(fileItems, 'save-scheme'),
  separator,
  byLabel(fileItems, 'Export'),
  { ...byLabel(imageItems, 'Save'), label: 'Save Image' },
];

/** The sidebar toolbar's Help menu: every item of the Help menu. */
export const helpToolbarItems: readonly MenuItem[] = menuDefinitions.find(
  (menu) => menu.id === 'help',
)!.items;

/**
 * The toolbar's Panels menu (desktop) and its section of the touch overflow
 * sheet: the floating panels that lost their Window-menu entries. Render Queue
 * is the Image menu's leaf.
 */
export const panelsToolbarItems: readonly MenuItem[] = [
  action('Materials panel', 'window-materials', acceleratorFor('window-materials')),
  action('Looks panel', 'window-looks'),
  byAction(imageItems, 'window-render-queue'),
];

export interface OverflowOptions {
  /** The Fullscreen API is available. */
  fullscreen: boolean;
  /** Show Swap views (the bar has no room for the button). */
  swap: boolean;
}

/** The touch overflow ⋯ sheet: what the top bar has no room for. */
export function overflowToolbarItems(options: OverflowOptions): readonly MenuItem[] {
  return [
    action('Settings…', 'settings'),
    submenu('Help', helpToolbarItems),
    separator,
    ...panelsToolbarItems,
    ...(options.swap ? [action('Swap 3D view and map', 'swap-views')] : []),
    ...(options.fullscreen ? [action('Fullscreen', 'toggle-fullscreen')] : []),
  ];
}
