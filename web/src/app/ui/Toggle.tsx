import { Checkbox } from 'react95';
import styled from 'styled-components';

const Wrap = styled.div`
  display: flex;
  align-items: center;
  min-width: 0;
  color: ${({ theme }) => theme.canvasText};
  font-size: 12px;
`;

export interface ToggleProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  disabled?: boolean;
  id?: string;
  /** Accessible name when the visible label is shared (e.g. a row of On/Off). */
  ariaLabel?: string;
  /** Setting id the command palette focuses (`data-param`). */
  dataParam?: string;
  className?: string;
}

/** Boolean field on top of react95's checkbox. */
export function Toggle({
  checked,
  onChange,
  label,
  disabled = false,
  id,
  ariaLabel,
  dataParam,
  className,
}: ToggleProps) {
  return (
    <Wrap className={className} data-param={dataParam}>
      <Checkbox
        id={id}
        aria-label={ariaLabel}
        checked={checked}
        disabled={disabled}
        label={label}
        onChange={(event) => onChange(event.currentTarget.checked)}
      />
    </Wrap>
  );
}
