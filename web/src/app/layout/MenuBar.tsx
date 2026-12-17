import { useEffect, useRef, useState } from 'react';
import { MenuList, MenuListItem, Separator } from 'react95';
import styled from 'styled-components';

import { menuDefinitions, type MenuItem } from '@/app/commands';
import { acceleratorFor } from '@/app/shortcuts';

import appIcon from '../../../assets/icon.svg';

/** The menu model lives in `app/commands.ts`; re-exported for existing importers. */
export { menuDefinitions };

const Bar = styled.header<{ $stacked: boolean }>`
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

  /* Sidebar variant: title and search on one row, the menus wrapping below. */
  ${({ $stacked, theme }) =>
    $stacked
      ? `
    border: 1px solid ${theme.borderDark};
    padding: 4px 6px;
  `
      : ''}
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

const MenuRow = styled.nav<{ $stacked: boolean }>`
  display: flex;
  align-items: stretch;
  gap: 1px;
  min-width: 0;
  overflow: hidden;
  ${({ $stacked }) => ($stacked ? 'order: 3; flex: 1 0 100%; flex-wrap: wrap;' : '')}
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
  /** Action ids that are disabled for now, with the reason shown as a tooltip. */
  disabledActions?: Readonly<Record<string, string>>;
  onAction?: (id: string, modifiers?: { shiftKey: boolean }) => void;
  onClose: () => void;
}

function MenuItems({ items, disabledActions, onAction, onClose }: MenuItemsProps) {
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
                <MenuItems
                  items={entry.items}
                  disabledActions={disabledActions}
                  onAction={onAction}
                  onClose={onClose}
                />
              </Submenu>
            </SubmenuItem>
          );
        }
        const actionId = entry.action;
        const reason = actionId === undefined ? undefined : disabledActions?.[actionId];
        const disabled = actionId === undefined || onAction === undefined || reason !== undefined;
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
            {entry.hint || reason ? (
              <Hint title={entry.hint ?? reason}>{entry.label}</Hint>
            ) : (
              entry.label
            )}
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
  /** Action ids to show disabled, each with the reason (a tooltip). */
  disabledActions?: Readonly<Record<string, string>>;
  /** Lay out for the left sidebar: title + actions row, menus wrapping below. */
  stacked?: boolean;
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
export function MenuBar({ actions, onAction, disabledActions, stacked = false }: MenuBarProps) {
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
    <Bar ref={barRef} $stacked={stacked} aria-label="Application menu">
      <TitleIcon src={appIcon} alt="" aria-hidden />
      <Title>VistaScape</Title>
      <MenuRow role="menubar" $stacked={stacked}>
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
                  <MenuItems
                    items={menu.items}
                    disabledActions={disabledActions}
                    onAction={onAction}
                    onClose={() => setOpen(null)}
                  />
                </Menu>
              </Dropdown>
            ) : null}
          </DropdownSlot>
        ))}
      </MenuRow>
      {stacked ? null : <Spacer />}
      <Actions>{actions}</Actions>
    </Bar>
  );
}

export { ActionButton };
