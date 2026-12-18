import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent,
} from 'react';
import { NumberInput } from 'react95';
import styled from 'styled-components';
import { Button } from './Button';

const Wrap = styled.div`
  display: flex;
  align-items: center;
  gap: 2px;
  min-width: 0;
`;

/**
 * react95 hard-codes these sizes. The CSS variables let `NumberField` resize
 * the control without passing extra props through `NumberInput`'s wrapper.
 */
const DEFAULT_HEIGHT = 26;
const DEFAULT_FONT_SIZE = 16;
const DEFAULT_STEPPER_WIDTH = 18;
const DEFAULT_INPUT_PADDING = 4;
/** Pixels reserved inside the text area per unit character, plus a margin. */
const UNIT_CHAR_PX = 12;
const UNIT_MARGIN_PX = 6;
const STEPPER_GAP = 2;
const WHEEL_STEP_PX = 100;

const StyledNumberInput = styled(NumberInput)`
  input {
    font-size: var(--nf-font-size, 1rem);
    min-height: calc(var(--nf-height, 36px) - 9px);
    padding: 0 var(--nf-padding-x, 8px);
    padding-right: calc(var(--nf-padding-x, 8px) + var(--nf-unit-width, 0px));
  }

  > div:first-child {
    min-height: var(--nf-height, 36px);
  }

  > div:last-child {
    height: var(--nf-height, 36px);
  }

  button {
    width: var(--nf-stepper-width, 30px);
  }
`;

/** Positioning context for the unit, which sits inside the text area. */
const InputBox = styled.div`
  position: relative;
  display: flex;
  min-width: 0;
`;

const Unit = styled.span`
  position: absolute;
  top: 50%;
  /* Just left of the step buttons (their width plus the field's border). */
  right: calc(var(--nf-stepper-width, 30px) + 8px);
  transform: translateY(-50%);
  color: ${({ theme }) => theme.app.textMuted};
  font-family: 'Web IBM Model3x Alt2', 'WebPlus IBM VGA 8x16', monospace;
  font-size: 16px;
  white-space: nowrap;
  pointer-events: none;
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
  /** Width of the editable text area, excluding the step buttons. */
  width?: number | string;
  /** Overall control height in pixels; defaults to react95's 36. */
  height?: number;
  /** Text font size in pixels; defaults to 16. */
  fontSize?: number;
  /** Width of each ▼/▲ step button in pixels; defaults to react95's 30. */
  stepperWidth?: number;
  /** Horizontal padding inside the text area in pixels; defaults to 8. */
  inputPadding?: number;
  /** Width reserved inside the text area for the unit; defaults to its length. */
  unitWidth?: number | string;
  /** Setting id the command palette focuses (`data-param`). */
  dataParam?: string;
  className?: string;
  /**
   * Adds an apply button (a play icon) after the field. The field then acts
   * as a parameter for an action rather than a setting: `onApply` receives the
   * value as currently typed (clamped), also when it has not been committed
   * with Enter yet. Pressing Enter in the field does not apply.
   */
  onApply?: (value: number) => void;
  /** Tooltip and accessible name of the apply button; defaults to `Apply`. */
  applyLabel?: string;
  /** Disables only the apply button (e.g. when applying would be a no-op). */
  applyDisabled?: boolean;
}

/**
 * Numeric input that commits on Enter/blur (port-plan §6). Typing is never
 * destructive: an invalid or out-of-range draft is clamped on commit and
 * reverted on Escape.
 *
 * Built on react95's `NumberInput` so the field has its own step buttons.
 * The mouse wheel steps the value while the pointer is over the field; its
 * listener is non-passive so hovering the field does not scroll the panel.
 *
 * `width` sizes the text area itself; `height`, `fontSize`, `stepperWidth`
 * and `inputPadding` resize the rest of the control. For a compact field:
 * `<NumberField height={28} fontSize={12} stepperWidth={22} width={56} />`.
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
  height: heightProp = DEFAULT_HEIGHT,
  fontSize: fontSizeProp = DEFAULT_FONT_SIZE,
  stepperWidth: stepperWidthProp = DEFAULT_STEPPER_WIDTH,
  inputPadding = DEFAULT_INPUT_PADDING,
  unitWidth,
  dataParam,
  className,
  onApply,
  applyLabel = 'Apply',
  applyDisabled = false,
}: NumberFieldProps) {
  const height = heightProp;
  const fontSize = fontSizeProp;
  const stepperWidth = stepperWidthProp;
  const autoId = useId();
  const inputId = id ?? autoId;
  const digits = precision ?? precisionForStep(step);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  /** Set by Escape so the blur that follows does not commit the draft. */
  const cancelBlurRef = useRef(false);
  /** Set by Enter so the blur commit that follows is not a second commit. */
  const skipBlurCommitRef = useRef(false);

  // The unit is drawn inside the text area, over the right end of the input;
  // the input is widened by the same amount so the digits keep their room.
  const unitPx =
    unit === undefined || unit === ''
      ? 0
      : typeof unitWidth === 'number'
        ? unitWidth
        : unit.length * UNIT_CHAR_PX + UNIT_MARGIN_PX;

  const shown = editing ? draft : formatNumber(value, digits);

  const commit = (raw: string) => {
    const parsed = Number.parseFloat(raw.replace(',', '.'));
    if (!Number.isFinite(parsed)) return;
    const next = clamp(roundToPrecision(parsed, digits), min, max);
    if (next !== value) onChange(next);
  };

  /**
   * react95 keeps `min`/`max`/`id`/ARIA props on its wrapper. Put the ones that
   * belong on the control itself there, where labels and assistive tech find
   * them.
   */
  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.id = inputId;
    input.setAttribute('role', 'spinbutton');
    input.setAttribute('inputmode', 'decimal');
    if (ariaLabel) input.setAttribute('aria-label', ariaLabel);
    else input.removeAttribute('aria-label');
    input.setAttribute('aria-valuenow', String(value));
    if (min !== undefined) input.setAttribute('aria-valuemin', String(min));
    else input.removeAttribute('aria-valuemin');
    if (max !== undefined) input.setAttribute('aria-valuemax', String(max));
    else input.removeAttribute('aria-valuemax');
    if (min !== undefined) input.setAttribute('min', String(min));
    else input.removeAttribute('min');
    if (max !== undefined) input.setAttribute('max', String(max));
    else input.removeAttribute('max');
    input.setAttribute('step', String(step ?? 1));
    if (dataParam) input.setAttribute('data-param', dataParam);
    else input.removeAttribute('data-param');

    // react95's two step buttons are unnamed, and the accessibility audit
    // treats every button as a control. Name them from the field's label.
    const labelledBy = Array.from(input.labels ?? [])
      .map((label) => label.textContent?.trim() ?? '')
      .filter(Boolean)
      .join(' ');
    const fieldLabel = ariaLabel?.trim() || labelledBy;
    const prefix = fieldLabel ? `${fieldLabel}: ` : '';
    const increment = wrapRef.current?.querySelector('button[data-testid="increment"]');
    const decrement = wrapRef.current?.querySelector('button[data-testid="decrement"]');
    increment?.setAttribute('aria-label', `${prefix}Increase`);
    decrement?.setAttribute('aria-label', `${prefix}Decrease`);
  }, [ariaLabel, dataParam, inputId, max, min, step, value]);

  const applyValue = (): void => {
    if (!onApply) return;
    const parsed = Number.parseFloat(draft.replace(',', '.'));
    const typed =
      editing && Number.isFinite(parsed)
        ? clamp(roundToPrecision(parsed, digits), min, max)
        : value;
    onApply(typed);
  };

  const nudge = useCallback(
    (direction: 1 | -1, multiplier: number) => {
      const parsedDraft = Number.parseFloat(draft.replace(',', '.'));
      const base = editing && Number.isFinite(parsedDraft) ? parsedDraft : value;
      const delta = (step ?? 1) * multiplier * direction;
      const next = clamp(roundToPrecision(base + delta, digits), min, max);
      if (editing) setDraft(formatNumber(next, digits));
      if (next !== value) onChange(next);
    },
    [digits, draft, editing, max, min, onChange, step, value],
  );

  // Keep the wheel handler stable while using the latest value/step props.
  const nudgeRef = useRef(nudge);
  useEffect(() => {
    nudgeRef.current = nudge;
  }, [nudge]);

  useEffect(() => {
    const element = wrapRef.current;
    if (!element || disabled) return undefined;

    let accumulated = 0;
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY === 0) return;
      event.preventDefault();

      const multiplier = event.shiftKey ? 10 : event.altKey ? 0.1 : 1;
      // Firefox reports lines/pages instead of pixels; one event is one step.
      if (event.deltaMode !== 0) {
        nudgeRef.current(event.deltaY < 0 ? 1 : -1, multiplier);
        return;
      }

      accumulated += event.deltaY;
      while (Math.abs(accumulated) >= WHEEL_STEP_PX) {
        const direction = accumulated < 0 ? 1 : -1;
        nudgeRef.current(direction, multiplier);
        accumulated += direction * WHEEL_STEP_PX;
      }
    };

    element.addEventListener('wheel', onWheel, { passive: false });
    return () => element.removeEventListener('wheel', onWheel);
  }, [disabled]);

  // react95's step buttons calculate from its `value` prop, which is a
  // formatted string while editing. Route them through `nudge` instead, so
  // they honour this field's step, precision, clamping and draft.
  const handleStepperClick = (event: MouseEvent<HTMLDivElement>) => {
    const button = (event.target as HTMLElement).closest('button[data-testid]');
    const purpose = button?.getAttribute('data-testid');
    if (purpose !== 'increment' && purpose !== 'decrement') return;
    event.preventDefault();
    event.stopPropagation();
    nudge(purpose === 'increment' ? 1 : -1, 1);
  };

  // Listen natively so both real typing and programmatic `change` events
  // (used by callers/tests) update the draft. React's synthetic change does
  // not bubble reliably to a wrapper around react95's input.
  useEffect(() => {
    const input = inputRef.current;
    if (!input) return undefined;
    const updateDraft = () => {
      setEditing(true);
      setDraft(input.value);
    };
    input.addEventListener('input', updateDraft);
    input.addEventListener('change', updateDraft);
    return () => {
      input.removeEventListener('input', updateDraft);
      input.removeEventListener('change', updateDraft);
    };
  }, []);

  return (
    <Wrap
      ref={wrapRef}
      className={className}
      style={
        {
          '--nf-height': `${height}px`,
          '--nf-font-size': `${fontSize}px`,
          '--nf-stepper-width': `${stepperWidth}px`,
          '--nf-padding-x': `${inputPadding}px`,
          '--nf-unit-width': `${unitPx}px`,
        } as CSSProperties
      }
      onFocus={(event) => {
        if (event.target !== inputRef.current) return;
        cancelBlurRef.current = false;
        skipBlurCommitRef.current = false;
        setDraft(formatNumber(value, digits));
        setEditing(true);
      }}
      onBlur={(event) => {
        if (event.target !== inputRef.current) return;
        cancelBlurRef.current = false;
        skipBlurCommitRef.current = false;
        setEditing(false);
      }}
      onKeyDown={(event) => {
        if (event.target !== inputRef.current) return;
        if (event.key === 'Enter') {
          event.preventDefault();
          skipBlurCommitRef.current = true;
          if (inputRef.current) commit(inputRef.current.value);
          setEditing(false);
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
      onClickCapture={handleStepperClick}
    >
      <InputBox style={typeof width === 'string' ? { flex: '1 1 auto' } : undefined}>
        <StyledNumberInput
          ref={inputRef}
          /* react95 types this as a number, but the formatted text keeps drafts
           such as "2." intact while typing. It is only ever read back as text. */
          value={shown as unknown as number}
          onChange={(next) => {
            if (cancelBlurRef.current || skipBlurCommitRef.current) return;
            commit(String(next));
          }}
          min={min}
          max={max}
          step={step}
          disabled={disabled}
          width={typeof width === 'number' ? width + unitPx + stepperWidth + STEPPER_GAP : width}
          style={{ fontVariantNumeric: 'tabular-nums' }}
        />
        {unitPx > 0 ? <Unit aria-hidden>{unit}</Unit> : null}
      </InputBox>
      {onApply ? (
        <Button
          square
          size="sm"
          disabled={disabled || applyDisabled}
          onClick={applyValue}
          title={applyLabel}
          aria-label={ariaLabel ? `${applyLabel}: ${ariaLabel}` : applyLabel}
          data-testid="number-apply"
        >
          <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden focusable="false">
            <path d="M3 1.5v9l7-4.5z" fill="currentColor" />
          </svg>
        </Button>
      ) : null}
    </Wrap>
  );
}
