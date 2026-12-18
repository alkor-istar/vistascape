import type { CSSProperties, ReactNode } from 'react';
import styled from 'styled-components';

import { TOUCH_BUTTON_PX } from './density';

const Bar = styled.div<{ $vertical: boolean }>`
  position: absolute;
  z-index: 5;
  display: flex;
  flex-direction: ${({ $vertical }) => ($vertical ? 'column' : 'row')};
  gap: 4px;
  padding: 4px;
  background: ${({ theme }) => theme.material};
  border: 2px solid;
  border-color: ${({ theme }) =>
    `${theme.borderLightest} ${theme.borderDarkest} ${theme.borderDarkest} ${theme.borderLightest}`};
  box-shadow: 2px 2px 8px rgba(0, 0, 0, 0.35);
  touch-action: manipulation;
`;

const Tool = styled.button`
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: ${TOUCH_BUTTON_PX}px;
  height: ${TOUCH_BUTTON_PX}px;
  padding: 0;
  font: inherit;
  color: ${({ theme }) => theme.materialText};
  background: ${({ theme }) => theme.material};
  border: 2px solid;
  border-color: ${({ theme }) =>
    `${theme.borderLightest} ${theme.borderDarkest} ${theme.borderDarkest} ${theme.borderLightest}`};

  &[aria-pressed='true'] {
    border-color: ${({ theme }) =>
      `${theme.borderDarkest} ${theme.borderLightest} ${theme.borderLightest} ${theme.borderDarkest}`};
    background: ${({ theme }) => theme.flatLight};
    color: ${({ theme }) => theme.app.accent};
  }

  &:disabled {
    color: ${({ theme }) => theme.materialTextDisabled};
  }

  &:focus-visible {
    outline: 2px dotted ${({ theme }) => theme.materialText};
    outline-offset: -6px;
  }
`;

export interface TouchToolbarItem {
  id: string;
  /** Accessible name (icon buttons have no text). */
  label: string;
  /** The icon, e.g. a 22 px `lucide-react` element. */
  icon: ReactNode;
  /** A toggled tool (armed). Exposed as `aria-pressed`. */
  active?: boolean;
  disabled?: boolean;
}

export interface TouchToolbarProps {
  items: readonly TouchToolbarItem[];
  /** Called with the tapped item's id. */
  onSelect: (id: string) => void;
  orientation?: 'vertical' | 'horizontal';
  ariaLabel: string;
  /** Position it with `style`/`className` (it is `position: absolute`). */
  style?: CSSProperties;
  className?: string;
}

/**
 * Floating icon bar of 48 px buttons for surface tools (topo map, image
 * window, tool rail). It sits over its host: give the host `position:
 * relative` and place the bar with `style`.
 */
export function TouchToolbar({
  items,
  onSelect,
  orientation = 'vertical',
  ariaLabel,
  style,
  className,
}: TouchToolbarProps) {
  return (
    <Bar
      role="toolbar"
      aria-label={ariaLabel}
      aria-orientation={orientation}
      $vertical={orientation === 'vertical'}
      style={style}
      className={className}
    >
      {items.map((item) => (
        <Tool
          key={item.id}
          type="button"
          aria-label={item.label}
          title={item.label}
          aria-pressed={item.active === undefined ? undefined : item.active}
          disabled={item.disabled}
          data-testid={`touch-tool-${item.id}`}
          onClick={() => onSelect(item.id)}
        >
          {item.icon}
        </Tool>
      ))}
    </Bar>
  );
}
