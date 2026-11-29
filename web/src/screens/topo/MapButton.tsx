/**
 * The map's own small buttons (zoom, placement toggles).
 *
 * A plain styled `<button>` rather than react95's `Button`: screens reach the
 * widget library only through `@/app/ui`, which has no button wrapper, and the
 * map controls need a compact, modern look anyway (AGENTS.md "Frontend
 * guidelines").
 */
import styled from 'styled-components';

export const MapButton = styled.button<{ $active?: boolean }>`
  min-width: 24px;
  height: 24px;
  padding: 0 6px;
  border: 1px solid ${({ theme }) => theme.borderDark};
  border-radius: 3px;
  background: ${({ theme, $active }) => ($active ? theme.app.accent : theme.material)};
  color: ${({ theme, $active }) => ($active ? theme.app.accentText : theme.materialText)};
  font-size: 12px;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;

  &:hover:not(:disabled) {
    background: ${({ theme, $active }) => ($active ? theme.app.accent : theme.hoverBackground)};
    color: ${({ theme, $active }) => ($active ? theme.app.accentText : theme.materialTextInvert)};
  }

  &:disabled {
    color: ${({ theme }) => theme.materialTextDisabled};
    cursor: default;
  }
`;
