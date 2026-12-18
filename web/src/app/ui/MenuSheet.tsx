import { useState } from 'react';
import styled from 'styled-components';

import type { MenuItem } from '@/app/commands';
import { acceleratorFor } from '@/app/shortcuts';

import { TOUCH_TARGET_PX } from './density';
import { Sheet, type SheetProps } from './Sheet';

const Row = styled.button<{ $depth: number }>`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  min-height: ${TOUCH_TARGET_PX}px;
  box-sizing: border-box;
  padding: 4px 12px 4px ${({ $depth }) => 12 + $depth * 16}px;
  font: inherit;
  font-size: 16px;
  text-align: left;
  color: ${({ theme }) => theme.materialText};
  background: transparent;
  border: 0;
  border-bottom: 1px solid ${({ theme }) => theme.borderDark};

  &:active:not(:disabled),
  &:focus-visible {
    background: ${({ theme }) => theme.hoverBackground};
    color: ${({ theme }) => theme.materialTextInvert};
    outline: none;
  }

  &:disabled {
    color: ${({ theme }) => theme.materialTextDisabled};
  }
`;

const Text = styled.span`
  display: flex;
  flex-direction: column;
  min-width: 0;
`;

const Reason = styled.span`
  font-size: 12px;
  opacity: 0.85;
  white-space: normal;
`;

const Accel = styled.span`
  flex: none;
  font-size: 12px;
  opacity: 0.7;
`;

const Chevron = styled.span`
  flex: none;
  width: 16px;
  text-align: center;
  opacity: 0.8;
`;

const Rule = styled.hr`
  margin: 4px 0;
  border: 0;
  border-top: 2px solid ${({ theme }) => theme.borderDark};
`;

export interface MenuSheetProps extends Pick<SheetProps, 'title' | 'className'> {
  open: boolean;
  items: readonly MenuItem[];
  /** Action ids disabled for now, with the reason shown under the label. */
  disabledActions?: Readonly<Record<string, string>>;
  /** Called with the action id (and modifiers, always `shiftKey: false` on touch); the sheet closes first. */
  onAction: (id: string, modifiers?: { shiftKey: boolean }) => void;
  onClose: () => void;
}

/**
 * A `MenuItem[]` tree (the `MenuItems` model of `@/app/commands`) in a bottom
 * sheet: 48 px rows, submenus as tap-to-expand accordion sections (hover
 * fly-outs do not exist on touch), disabled leaves keep their reason visible.
 */
export function MenuSheet({
  open,
  items,
  disabledActions,
  onAction,
  onClose,
  title,
  className,
}: MenuSheetProps) {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());

  const toggle = (path: string): void => {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const render = (list: readonly MenuItem[], depth: number, parent: string): React.ReactNode =>
    list.map((entry, index) => {
      if (entry.kind === 'separator') return <Rule key={`${parent}/sep-${index}`} />;
      const path = `${parent}/${entry.label}`;
      if (entry.items) {
        const isOpen = expanded.has(path);
        return (
          <div key={path}>
            <Row type="button" $depth={depth} aria-expanded={isOpen} onClick={() => toggle(path)}>
              <Text>{entry.label}</Text>
              <Chevron aria-hidden>{isOpen ? '▾' : '▸'}</Chevron>
            </Row>
            {isOpen ? (
              <div role="group" aria-label={entry.label}>
                {render(entry.items, depth + 1, path)}
              </div>
            ) : null}
          </div>
        );
      }
      const actionId = entry.action;
      const reason = actionId === undefined ? undefined : disabledActions?.[actionId];
      const disabled = actionId === undefined || reason !== undefined;
      const why = entry.hint ?? reason;
      const accelerator =
        entry.accelerator ?? (actionId === undefined ? undefined : acceleratorFor(actionId));
      return (
        <Row
          key={path}
          type="button"
          $depth={depth}
          disabled={disabled}
          data-action={actionId}
          onClick={() => {
            if (actionId === undefined) return;
            onClose();
            onAction(actionId, { shiftKey: false });
          }}
        >
          <Text>
            {entry.label}
            {disabled && why ? <Reason>{why}</Reason> : null}
          </Text>
          {accelerator ? <Accel aria-hidden>{accelerator}</Accel> : null}
        </Row>
      );
    });

  return (
    <Sheet open={open} defaultSnap="half" onClose={onClose} title={title} className={className}>
      <div role="menu" data-testid="menu-sheet">
        {render(items, 0, '')}
      </div>
    </Sheet>
  );
}
