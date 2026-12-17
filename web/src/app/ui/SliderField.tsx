import { useEffect, useRef } from 'react';
import { Slider } from 'react95';
import styled from 'styled-components';

import { formatNumber, precisionForStep } from './NumberField';

const Wrap = styled.div`
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 8px;
  min-width: 0;
`;

const Readout = styled.output`
  min-width: 46px;
  text-align: right;
  font-variant-numeric: tabular-nums;
  font-size: 12px;
  color: ${({ theme }) => theme.canvasText};
`;

export interface SliderFieldProps {
  value: number;
  min: number;
  max: number;
  step?: number;
  /** Live value while dragging. */
  onChange: (value: number) => void;
  /** Final value on release — use for expensive recomputes. */
  onChangeCommitted?: (value: number) => void;
  unit?: string;
  precision?: number;
  disabled?: boolean;
  ariaLabel?: string;
  /** Setting id the command palette focuses (`data-param`). */
  dataParam?: string;
  className?: string;
}

/** react95 slider plus a tabular readout; live + committed callbacks. */
export function SliderField({
  value,
  min,
  max,
  step,
  onChange,
  onChangeCommitted,
  unit,
  precision,
  disabled = false,
  ariaLabel,
  dataParam,
  className,
}: SliderFieldProps) {
  const digits = precision ?? precisionForStep(step);
  const wrapRef = useRef<HTMLDivElement>(null);

  // react95's Slider puts extra props on its wrapper `<div>`, not on the
  // `[role="slider"]` thumb, so an `aria-label` passed to it names a generic
  // element and the focusable thumb stays unnamed (S2 a11y audit). Name the
  // thumb directly and add the formatted value as its spoken value.
  useEffect(() => {
    const thumb = wrapRef.current?.querySelector<HTMLElement>('[role="slider"]');
    if (!thumb) return;
    if (ariaLabel) thumb.setAttribute('aria-label', ariaLabel);
    else thumb.removeAttribute('aria-label');
    thumb.setAttribute('aria-valuetext', `${formatNumber(value, digits)}${unit ? ` ${unit}` : ''}`);
  }, [ariaLabel, digits, unit, value]);

  return (
    <Wrap className={className} ref={wrapRef} data-param={dataParam}>
      <Slider
        value={value}
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        onChange={onChange}
        onChangeCommitted={onChangeCommitted}
      />
      <Readout>
        {formatNumber(value, digits)}
        {unit ? ` ${unit}` : ''}
      </Readout>
    </Wrap>
  );
}
