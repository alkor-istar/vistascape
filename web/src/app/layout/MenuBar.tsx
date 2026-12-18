import styled from 'styled-components';

import type { ReactNode } from 'react';

/** The menu model lives in `app/commands.ts`; re-exported for existing importers. */
export { menuDefinitions } from '@/app/commands';

import appIcon from '../../../assets/icon.svg';

const Bar = styled.header<{ $stacked: boolean; $touch: boolean }>`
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

  /* Touch layouts: one full-width 48 dp row, never stacked or wrapped (the
     page root already pads by the safe-area insets). */
  ${({ $touch }) =>
    $touch
      ? `
    flex-wrap: nowrap;
    min-height: 48px;
    padding: 0 4px;
    gap: 6px;
  `
      : ''}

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
  font-size: 16px;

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

const ToolbarSlot = styled.div<{ $stacked: boolean }>`
  display: flex;
  align-items: center;
  min-width: 0;
  ${({ $stacked }) => ($stacked ? 'order: 3; flex: 1 0 100%;' : '')}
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

export interface MenuBarProps {
  /** Right-hand side actions (theme toggle, drawer toggles). */
  actions?: React.ReactNode;
  /** The quick-action toolbar (open, save, undo, help, …). */
  toolbar?: ReactNode;
  /** Lay out for the left sidebar: title + actions row, toolbar wrapping below. */
  stacked?: boolean;
  /** Touch layouts (tablet, phone): a single 48 dp top-bar row. */
  touch?: boolean;
}

/** The application header: icon, title, and the quick-action toolbar. */
export function MenuBar({ actions, toolbar, stacked = false, touch = false }: MenuBarProps) {
  return (
    <Bar $stacked={stacked} $touch={touch} aria-label="Application toolbar">
      <TitleIcon src={appIcon} alt="" aria-hidden />
      <Title>VistaScape</Title>
      <ToolbarSlot $stacked={stacked}>{toolbar}</ToolbarSlot>
      {stacked ? null : <Spacer />}
      <Actions>{actions}</Actions>
    </Bar>
  );
}

export { ActionButton };
