import styled, { css } from 'styled-components';

import { isTouch } from './density';
import { NumberField } from './NumberField';

const Row = styled.div`
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 4px;
  min-width: 0;
  ${(props) =>
    isTouch(props) &&
    css`
      /* Three 48 px steppers pairs do not fit a row: one component per row. */
      grid-template-columns: minmax(0, 1fr);
      gap: 8px;
    `}
`;

const Axis = styled.span`
  color: ${({ theme }) => theme.app.textMuted};
  font-size: 11px;
  text-transform: uppercase;
  margin-right: 2px;
  ${(props) =>
    isTouch(props) &&
    css`
      font-size: 14px;
      min-width: 14px;
    `}
`;

const Cell = styled.div`
  display: flex;
  align-items: center;
  min-width: 0;
  ${(props) =>
    isTouch(props) &&
    css`
      & > div {
        flex: 1 1 auto;
      }
    `}
`;

export type Vec3 = readonly [number, number, number];

export interface Vec3FieldProps {
  value: Vec3;
  onChange: (value: Vec3) => void;
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  precision?: number;
  disabled?: boolean;
  /** Axis letters; defaults to x/y/z. */
  labels?: readonly [string, string, string];
  ariaLabel?: string;
  className?: string;
}

/** Three numeric inputs on one row, used for vectors (light source, camera…). */
export function Vec3Field({
  value,
  onChange,
  min,
  max,
  step,
  unit,
  precision,
  disabled = false,
  labels = ['x', 'y', 'z'],
  ariaLabel,
  className,
}: Vec3FieldProps) {
  const set = (index: 0 | 1 | 2) => (next: number) => {
    const out: [number, number, number] = [value[0], value[1], value[2]];
    out[index] = next;
    onChange(out);
  };

  return (
    <Row className={className} role="group" aria-label={ariaLabel}>
      {labels.map((label, index) => (
        <Cell key={label}>
          <Axis aria-hidden>{label}</Axis>
          <NumberField
            value={value[index] ?? 0}
            onChange={set(index as 0 | 1 | 2)}
            min={min}
            max={max}
            step={step}
            unit={unit}
            precision={precision}
            disabled={disabled}
            ariaLabel={ariaLabel ? `${ariaLabel} ${label}` : label}
            width="100%"
          />
        </Cell>
      ))}
    </Row>
  );
}
