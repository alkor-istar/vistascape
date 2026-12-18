import { useEffect, useRef, useState, type ReactNode } from 'react';
import styled from 'styled-components';

import type { MenuItem } from '@/app/commands';
import { Menu, MenuItems } from '@/app/layout/MenuItems';
import { Button, MenuSheet, useLayoutModeContext } from '@/app/ui';

const Slot = styled.div`
  position: relative;
  display: inline-flex;
`;

/** Fixed so the toolbar and column never clip it; placed from the button rect. */
const Dropdown = styled.div<{ $left: number; $top: number }>`
  position: fixed;
  left: ${({ $left }) => $left}px;
  top: ${({ $top }) => $top}px;
  min-width: 190px;
  z-index: 600;
`;

export interface ToolbarMenuProps {
  icon: ReactNode;
  label: string;
  items: readonly MenuItem[];
  onAction: (id: string, modifiers?: { shiftKey: boolean }) => void;
  disabledActions?: Readonly<Record<string, string>>;
}

/**
 * A square icon button that opens a drop-down menu of command leaves. In the
 * touch layouts it opens the same leaves as a `MenuSheet` (48 px rows, submenus
 * as tap-to-expand sections) instead.
 */
export function ToolbarMenu({ icon, label, items, onAction, disabledActions }: ToolbarMenuProps) {
  const [anchor, setAnchor] = useState<{ left: number; top: number } | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const slotRef = useRef<HTMLDivElement>(null);
  const mode = useLayoutModeContext();
  const touch = mode === 'phone' || mode === 'tablet';
  const open = anchor !== null || sheetOpen;

  useEffect(() => {
    if (!open) return;
    const close = () => {
      setAnchor(null);
      setSheetOpen(false);
    };
    const onPointerDown = (event: PointerEvent) => {
      if (!slotRef.current?.contains(event.target as Node)) close();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
    };
    globalThis.document.addEventListener('pointerdown', onPointerDown);
    globalThis.document.addEventListener('keydown', onKeyDown);
    // A phone's keyboard or the URL bar also resizes the window; the sheet
    // stays open then, only the floating dropdown closes.
    if (!touch) globalThis.addEventListener('resize', close);
    return () => {
      globalThis.document.removeEventListener('pointerdown', onPointerDown);
      globalThis.document.removeEventListener('keydown', onKeyDown);
      globalThis.removeEventListener('resize', close);
    };
  }, [open, touch]);

  return (
    <Slot ref={slotRef}>
      <Button
        square
        title={label}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={(event) => {
          if (touch) return setSheetOpen((current) => !current);
          if (anchor) return setAnchor(null);
          const rect = event.currentTarget.getBoundingClientRect();
          const maxLeft = Math.max(4, globalThis.innerWidth - 204);
          setAnchor({ left: Math.min(Math.max(4, rect.left), maxLeft), top: rect.bottom });
        }}
      >
        {icon}
      </Button>
      {touch ? (
        <MenuSheet
          open={sheetOpen}
          title={label}
          items={items}
          disabledActions={disabledActions}
          onAction={onAction}
          onClose={() => setSheetOpen(false)}
        />
      ) : null}
      {!touch && anchor ? (
        <Dropdown $left={anchor.left} $top={anchor.top}>
          <Menu role="menu" aria-label={label} shadow>
            <MenuItems
              items={items}
              disabledActions={disabledActions}
              onAction={onAction}
              onClose={() => setAnchor(null)}
            />
          </Menu>
        </Dropdown>
      ) : null}
    </Slot>
  );
}
