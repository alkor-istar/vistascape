import { useId, useRef, useState } from 'react';
import { TextInput } from 'react95';
import styled from 'styled-components';

const Wrap = styled.div`
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
`;

const Unit = styled.span`
  color: ${({ theme }) => theme.app.textMuted};
  font-size: 11px;
  white-space: nowrap;
  flex: none;
`;

/** Decimals implied by a step: 1 → 0, 0.5 → 1, 0.01 → 2. */
export function precisionForStep(step: number | undefined): number {
  if (step === undefined || !Number.isFinite(step) || step === 0) return 3;
  const text = String(step);
  const dot = text.indexOf('.');
  if (dot === -1) return 0;
  return Math.min(6, text.length - dot - 1);
}

export function formatNumber(value: number, precision: number): string {
  if (!Number.isFinite(value)) return '';
  if (precision <= 0) return String(Math.round(value));
  return value.toFixed(precision).replace(/\.?0+$/, '');
}

/**
 * Round to the field's displayed precision, so the committed value is the one
 * the field shows (precision 0 commits 3 for a typed 2.6, not 2.6, which a
 * kernel would truncate to 2).
 */
export function roundToPrecision(value: number, precision: number): number {
  if (!Number.isFinite(value)) return value;
  const factor = 10 ** Math.max(0, precision);
  const rounded = Math.round(value * factor) / factor;
  // Normalise -0 so a commit of "-0.2" at precision 0 is plain 0.
  return rounded === 0 ? 0 : rounded;
}

export function clamp(value: number, min?: number, max?: number): number {
  let out = value;
  if (min !== undefined && out < min) out = min;
  if (max !== undefined && out > max) out = max;
  return out;
}

export interface NumberFieldProps {
  value: number;
  /** Called on Enter, blur and arrow-key steps — never on every keystroke. */
  onChange: (value: number) => void;
  min?: number;
  max?: number;
  step?: number;
  /** Shown after the input, e.g. `m`, `°`, `%`. */
  unit?: string;
  /** Decimal places in the formatted value; defaults to what `step` implies. */
  precision?: number;
  disabled?: boolean;
  id?: string;
  ariaLabel?: string;
  width?: number | string;
  className?: string;
}

/**
 * Numeric input that commits on Enter/blur (port-plan §6). Typing is never
 * destructive: an invalid or out-of-range draft is clamped on commit and
 * reverted on Escape.
 *
 * The displayed text is derived from `value` whenever the field is not being
 * edited, so an external change (undo, another panel) is always reflected
 * without a synchronising effect.
 */
export function NumberField({
  value,
  onChange,
  min,
  max,
  step,
  unit,
  precision,
  disabled = false,
  id,
  ariaLabel,
  width = 72,
  className,
}: NumberFieldProps) {
  const autoId = useId();
  const inputId = id ?? autoId;
  const digits = precision ?? precisionForStep(step);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const inputRef = useRef<HTMLInputElement | HTMLTextAreaElement>(null);
  /** Set by Escape so the blur that follows does not commit the draft. */
  const cancelBlurRef = useRef(false);

  const shown = editing ? draft : formatNumber(value, digits);

  const commit = (raw: string) => {
    const parsed = Number.parseFloat(raw.replace(',', '.'));
    if (!Number.isFinite(parsed)) return;
    const next = clamp(roundToPrecision(parsed, digits), min, max);
    if (next !== value) onChange(next);
  };

  const nudge = (direction: 1 | -1, multiplier: number) => {
    const delta = (step ?? 1) * multiplier * direction;
    const next = clamp(roundToPrecision(value + delta, digits), min, max);
    if (editing) setDraft(formatNumber(next, digits));
    if (next !== value) onChange(next);
  };

  return (
    <Wrap className={className}>
      <TextInput
        ref={inputRef}
        id={inputId}
        aria-label={ariaLabel}
        role="spinbutton"
        aria-valuenow={value}
        aria-valuemin={min}
        aria-valuemax={max}
        inputMode="decimal"
        disabled={disabled}
        value={shown}
        style={{ width, fontVariantNumeric: 'tabular-nums' }}
        onFocus={() => {
          setDraft(formatNumber(value, digits));
          setEditing(true);
        }}
        onChange={(event) => setDraft(event.currentTarget.value)}
        onBlur={(event) => {
          const cancelled = cancelBlurRef.current;
          cancelBlurRef.current = false;
          setEditing(false);
          if (!cancelled) commit(event.currentTarget.value);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            commit(event.currentTarget.value);
            inputRef.current?.blur();
          } else if (event.key === 'Escape') {
            event.preventDefault();
            cancelBlurRef.current = true;
            setEditing(false);
            inputRef.current?.blur();
          } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
            event.preventDefault();
            const direction = event.key === 'ArrowUp' ? 1 : -1;
            const multiplier = event.shiftKey ? 10 : event.altKey ? 0.1 : 1;
            nudge(direction, multiplier);
          }
        }}
      />
      {unit ? <Unit aria-hidden>{unit}</Unit> : null}
    </Wrap>
  );
}
