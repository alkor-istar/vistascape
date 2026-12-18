import { useRef, useState } from 'react';
import { MenuList, MenuListItem, Separator } from 'react95';
import styled from 'styled-components';

import type { MenuItem, MenuLeaf } from '@/app/commands';
import { acceleratorFor } from '@/app/shortcuts';

export const Menu = styled(MenuList)`
  min-width: 190px;
`;

const SubmenuItem = styled(MenuListItem)`
  position: relative;

  &:hover > ul,
  &:focus-within > ul,
  &[data-open='true'] > ul {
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

export function MenuItems({ items, disabledActions, onAction, onClose }: MenuItemsProps) {
  return (
    <>
      {items.map((entry, index) => {
        if (entry.kind === 'separator') {
          return <Separator key={`sep-${index}`} />;
        }
        if (entry.items) {
          return (
            <SubmenuParent
              key={entry.label}
              entry={entry}
              disabledActions={disabledActions}
              onAction={onAction}
              onClose={onClose}
            />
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

/**
 * A submenu parent opens on hover/focus and on tap or click: `:hover` never
 * fires reliably on touch, so the click toggles `data-open` as well. A click
 * inside the open submenu belongs to its leaves and does not toggle.
 */
function SubmenuParent({
  entry,
  disabledActions,
  onAction,
  onClose,
}: Omit<MenuItemsProps, 'items'> & { entry: MenuLeaf }) {
  const [open, setOpen] = useState(false);
  const listRef = useRef<HTMLUListElement>(null);
  return (
    // A submenu parent is not a placeholder: it opens a menu that may hold
    // working actions, so it must not be aria-disabled (that also makes
    // assistive tech and automated clicks treat the whole subtree as dead).
    <SubmenuItem
      aria-haspopup="menu"
      aria-expanded={open}
      tabIndex={0}
      data-open={open}
      onClick={(event) => {
        if (listRef.current?.contains(event.target as Node)) return;
        setOpen((current) => !current);
      }}
      onKeyDown={(event) => {
        if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault();
          setOpen((current) => !current);
        }
      }}
    >
      {entry.label}
      <Arrow aria-hidden>▸</Arrow>
      <Submenu ref={listRef} role="menu" aria-label={entry.label}>
        <MenuItems
          items={entry.items ?? []}
          disabledActions={disabledActions}
          onAction={onAction}
          onClose={onClose}
        />
      </Submenu>
    </SubmenuItem>
  );
}
