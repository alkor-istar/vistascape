import { useEffect, useRef, useState } from 'react';
import { MenuList, MenuListItem, Separator } from 'react95';
import styled from 'styled-components';

import { acceleratorFor } from '@/app/shortcuts';

import appIcon from '../../../assets/icon.svg';

type MenuLeaf = {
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

type MenuItem = MenuLeaf | { kind: 'separator' };

interface MenuDefinition {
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
      // Replaces the open scene with the compiled-in default document
      // (`createDefaultDocument`), asking first when there are unsaved edits.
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
      separator,
      // Alt-X is the renderer's only accelerator. The browser cannot close the
      // tab reliably, so the action closes the session instead. The menu shows
      // the accelerator from the shortcut registry (S2), not from a hardcoded
      // string here.
      action('Exit', 'exit'),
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
        separator,
        action('Save BMP…', 'image-save-bmp'),
        // Shift+click asks "Use run-length compression?" and stores targa_rle.
        action('Save Targa…', 'image-save-targa'),
        excluded(
          'Save PCX… (excluded — use PNG, JPG, BMP or Targa)',
          'The renderer’s PCX is the 8-bit palette framebuffer, and VistaScape renders true colour without one. Save PNG, JPG, BMP or Targa instead.',
        ),
      ]),
    ],
  },
  {
    id: 'quality',
    label: 'Quality',
    items: [
      // Each item runs the install's IQ\Iq_*.scr equivalents.
      action('Low', 'quality-low'),
      action('Medium', 'quality-medium'),
      action('High', 'quality-high'),
      action('Ultra', 'quality-ultra'),
      separator,
      action('User', 'quality-user'),
    ],
  },
  {
    id: 'window',
    label: 'Window',
    items: [
      // VistaScape has one window and no MDI children, so Cascade/Tile/Arrange
      // Icons are not menu items at all (docs/user-guide.md § Window
      // and Help menus). Next/Previous walk the stacked screen sections; the
      // rest raise the shell's panels.
      action('Next', 'window-next'),
      action('Previous', 'window-previous'),
      separator,
      action('Topographic Map', 'window-focus-topo'),
      action('3D View', 'window-focus-view'),
      action('Screen Panel', 'window-focus-screens'),
      action('Image Window', 'window-image'),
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

const Bar = styled.header`
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  row-gap: 2px;
  padding: 2px 6px;
  background: ${({ theme }) => theme.material};
  border-bottom: 1px solid ${({ theme }) => theme.borderDark};
  flex: none;
  position: relative;
  z-index: 500;
`;

const Title = styled.span`
  font-weight: 700;
  letter-spacing: 0.04em;
  color: ${({ theme }) => theme.materialText};
  padding-right: 8px;
  white-space: nowrap;

  /* The menu row keeps the whole width on a phone-sized window. */
  @media (max-width: 700px) {
    display: none;
  }
`;

/** The application icon (web/assets/icon.svg) beside the title. */
const TitleIcon = styled.img`
  width: 18px;
  height: 18px;
  display: block;
  flex: none;

  @media (max-width: 700px) {
    display: none;
  }
`;

const MenuRow = styled.nav`
  display: flex;
  align-items: stretch;
  gap: 1px;
  min-width: 0;
  overflow: hidden;
`;

const MenuButton = styled.button<{ $open: boolean }>`
  appearance: none;
  border: 1px solid transparent;
  background: ${({ theme, $open }) => ($open ? theme.hoverBackground : 'transparent')};
  color: ${({ theme, $open }) => ($open ? theme.headerText : theme.materialText)};
  padding: 2px 8px;
  font-size: 13px;
  cursor: default;
  white-space: nowrap;

  &:hover {
    background: ${({ theme }) => theme.hoverBackground};
    color: ${({ theme }) => theme.headerText};
  }
`;

const Spacer = styled.span`
  flex: 1 1 0;
  min-width: 0;
`;

const Actions = styled.div`
  display: flex;
  align-items: center;
  gap: 4px;
  margin-left: auto;
`;

const ActionButton = styled.button`
  appearance: none;
  border: 1px solid ${({ theme }) => theme.borderDark};
  border-top-color: ${({ theme }) => theme.borderLightest};
  border-left-color: ${({ theme }) => theme.borderLightest};
  background: ${({ theme }) => theme.material};
  color: ${({ theme }) => theme.materialText};
  padding: 1px 8px;
  font-size: 12px;
  cursor: pointer;

  &:hover {
    background: ${({ theme }) => theme.flatLight};
  }
`;

const DropdownSlot = styled.div`
  position: relative;
`;

/**
 * `position: fixed` on purpose: the menu row clips its overflow so the labels
 * never spill on narrow windows, and an absolutely positioned dropdown would be
 * clipped with it. A fixed box is laid out against the viewport, so it escapes
 * the clip; its coordinates come from the button's rect when it opens.
 */
const Dropdown = styled.div<{ $left: number; $top: number }>`
  position: fixed;
  left: ${({ $left }) => $left}px;
  top: ${({ $top }) => $top}px;
  min-width: 190px;
  z-index: 600;
`;

const Menu = styled(MenuList)`
  min-width: 190px;
`;

const SubmenuItem = styled(MenuListItem)`
  position: relative;

  &:hover > ul,
  &:focus-within > ul {
    display: block;
  }
`;

const Submenu = styled(MenuList)`
  display: none;
  position: absolute;
  top: -4px;
  left: 100%;
  min-width: 190px;
  z-index: 610;
`;

const Arrow = styled.span`
  margin-left: 16px;
  float: right;
  opacity: 0.7;
`;

const Accel = styled.span`
  margin-left: 24px;
  float: right;
  opacity: 0.7;
`;

/**
 * Tooltip host for a disabled leaf. react95 sets `pointer-events: none` on a
 * disabled item, which also stops its `title` from showing, so the label lives
 * in a child that is hit-testable again.
 */
const Hint = styled.span`
  pointer-events: auto;
`;

interface MenuItemsProps {
  items: readonly MenuItem[];
  onAction?: (id: string, modifiers?: { shiftKey: boolean }) => void;
  onClose: () => void;
}

function MenuItems({ items, onAction, onClose }: MenuItemsProps) {
  return (
    <>
      {items.map((entry, index) => {
        if (entry.kind === 'separator') {
          return <Separator key={`sep-${index}`} />;
        }
        if (entry.items) {
          return (
            // A submenu parent is not a placeholder: it opens a menu that may hold
            // working actions, so it must not be aria-disabled (that also makes
            // assistive tech and automated clicks treat the whole subtree as dead).
            <SubmenuItem key={entry.label} aria-haspopup="menu" tabIndex={0}>
              {entry.label}
              <Arrow aria-hidden>▸</Arrow>
              <Submenu role="menu" aria-label={entry.label}>
                <MenuItems items={entry.items} onAction={onAction} onClose={onClose} />
              </Submenu>
            </SubmenuItem>
          );
        }
        const actionId = entry.action;
        const disabled = actionId === undefined || onAction === undefined;
        const accelerator =
          entry.accelerator ?? (actionId === undefined ? undefined : acceleratorFor(actionId));
        return (
          <MenuListItem
            key={entry.label}
            data-action={actionId}
            disabled={disabled}
            onClick={(event) => {
              if (actionId === undefined || !onAction) return;
              onClose();
              onAction(actionId, { shiftKey: event.shiftKey });
            }}
          >
            {entry.hint ? <Hint title={entry.hint}>{entry.label}</Hint> : entry.label}
            {accelerator ? <Accel>{accelerator}</Accel> : null}
          </MenuListItem>
        );
      })}
    </>
  );
}

export interface MenuBarProps {
  /** Right-hand side actions (theme toggle, drawer toggles). */
  actions?: React.ReactNode;
  /** Handler for menu leaves that carry an action id. */
  onAction?: (id: string, modifiers?: { shiftKey: boolean }) => void;
}

interface OpenMenu {
  id: string;
  left: number;
  top: number;
}

const MENU_WIDTH = 200;

/** Viewport position for a dropdown, kept on screen at both edges. */
function anchorFor(button: HTMLElement): { left: number; top: number } {
  const rect = button.getBoundingClientRect();
  const maxLeft = Math.max(4, globalThis.innerWidth - MENU_WIDTH - 4);
  return { left: Math.min(Math.max(4, rect.left), maxLeft), top: rect.bottom };
}

/**
 * App menu bar. Items mirror docs/user-guide.md; the legacy Image /
 * File import-export items are placeholders.
 */
export function MenuBar({ actions, onAction }: MenuBarProps) {
  const [open, setOpen] = useState<OpenMenu | null>(null);
  const barRef = useRef<HTMLElement>(null);
  const buttonRefs = useRef(new Map<string, HTMLButtonElement>());

  const openMenu = (id: string, button: HTMLElement | null) => {
    if (!button) return;
    setOpen({ id, ...anchorFor(button) });
  };

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (!barRef.current?.contains(event.target as Node)) setOpen(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(null);
    };
    const onResize = () => {
      const button = buttonRefs.current.get(open.id);
      if (button) setOpen({ id: open.id, ...anchorFor(button) });
    };
    globalThis.document.addEventListener('mousedown', onPointerDown);
    globalThis.document.addEventListener('keydown', onKeyDown);
    globalThis.addEventListener('resize', onResize);
    return () => {
      globalThis.document.removeEventListener('mousedown', onPointerDown);
      globalThis.document.removeEventListener('keydown', onKeyDown);
      globalThis.removeEventListener('resize', onResize);
    };
  }, [open]);

  return (
    <Bar ref={barRef} aria-label="Application menu">
      <TitleIcon src={appIcon} alt="" aria-hidden />
      <Title>VistaScape</Title>
      <MenuRow role="menubar">
        {menuDefinitions.map((menu) => (
          <DropdownSlot key={menu.id}>
            <MenuButton
              ref={(element) => {
                if (element) buttonRefs.current.set(menu.id, element);
                else buttonRefs.current.delete(menu.id);
              }}
              type="button"
              role="menuitem"
              aria-haspopup="true"
              aria-expanded={open?.id === menu.id}
              $open={open?.id === menu.id}
              onClick={(event) =>
                open?.id === menu.id ? setOpen(null) : openMenu(menu.id, event.currentTarget)
              }
              onMouseEnter={(event) => {
                if (open) openMenu(menu.id, event.currentTarget);
              }}
            >
              {menu.label}
            </MenuButton>
            {open?.id === menu.id ? (
              <Dropdown $left={open.left} $top={open.top}>
                <Menu role="menu" aria-label={menu.label} shadow>
                  <MenuItems items={menu.items} onAction={onAction} onClose={() => setOpen(null)} />
                </Menu>
              </Dropdown>
            ) : null}
          </DropdownSlot>
        ))}
      </MenuRow>
      <Spacer />
      <Actions>{actions}</Actions>
    </Bar>
  );
}

export { ActionButton };
