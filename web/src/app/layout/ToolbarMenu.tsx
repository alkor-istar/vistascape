import { useEffect, useRef, useState, type ReactNode } from 'react';
import styled from 'styled-components';

import type { MenuItem } from '@/app/commands';
import { Menu, MenuItems } from '@/app/layout/MenuItems';
import { Button } from '@/app/ui';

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

/** A square icon button that opens a drop-down menu of command leaves. */
export function ToolbarMenu({ icon, label, items, onAction, disabledActions }: ToolbarMenuProps) {
  const [anchor, setAnchor] = useState<{ left: number; top: number } | null>(null);
  const slotRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!anchor) return;
    const close = () => setAnchor(null);
    const onPointerDown = (event: MouseEvent) => {
      if (!slotRef.current?.contains(event.target as Node)) close();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
    };
    globalThis.document.addEventListener('mousedown', onPointerDown);
    globalThis.document.addEventListener('keydown', onKeyDown);
    globalThis.addEventListener('resize', close);
    return () => {
      globalThis.document.removeEventListener('mousedown', onPointerDown);
      globalThis.document.removeEventListener('keydown', onKeyDown);
      globalThis.removeEventListener('resize', close);
    };
  }, [anchor]);

  return (
    <Slot ref={slotRef}>
      <Button
        square
        title={label}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={anchor !== null}
        onClick={(event) => {
          if (anchor) return setAnchor(null);
          const rect = event.currentTarget.getBoundingClientRect();
          const maxLeft = Math.max(4, globalThis.innerWidth - 204);
          setAnchor({ left: Math.min(Math.max(4, rect.left), maxLeft), top: rect.bottom });
        }}
      >
        {icon}
      </Button>
      {anchor ? (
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
