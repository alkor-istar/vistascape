/**
 * Building blocks the screens share: the group/note layout, the one-call
 * settings write and the slider + number pair.
 */
import styled, { css } from 'styled-components';

import {
  setEnhancedToggle,
  useFeatureSettings,
  type EnhancedToggleId,
} from '@/app/featureSettings';
import { isTouch, NumberField, SliderField, Toggle } from '@/app/ui';
import type { SceneSettings } from '@/scene/schema.gen';
import { useSceneStore } from '@/scene/store';

export const Row = styled.div`
  display: flex;
  gap: 8px;
  align-items: flex-end;
  flex-wrap: wrap;
  min-width: 0;
`;

export const Group = styled.div.attrs(() => ({ 'data-group': '' }) as Record<string, string>)`
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 6px;
  border: 1px solid ${({ theme }) => theme.borderDark};
  background: ${({ theme }) => theme.material};
`;

export const GroupTitle = styled.span`
  font-size: 16px;
  font-weight: bold;
  color: ${({ theme }) => theme.canvasText};
`;

export const Note = styled.p`
  margin: 0;
  font-size: 16px;
  line-height: 1.45;
  color: ${({ theme }) => theme.app.textMuted};
`;

export const SliderRow = styled.div`
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 6px;
  align-items: center;

  /* Touch steppers are 48 px each: in a narrow column the number field goes
     under the slider rather than squeezing its track to nothing. */
  ${(props) =>
    isTouch(props) &&
    css`
      display: flex;
      flex-wrap: wrap;

      > :first-child {
        flex: 1 1 150px;
      }
    `}
`;

export const Status = styled.div`
  display: flex;
  align-items: baseline;
  gap: 8px;
  font-size: 12px;
  color: ${({ theme }) => theme.canvasText};
`;

export const Pending = styled.span`
  font-size: 11px;
  color: ${({ theme }) => theme.app.textMuted};
`;

/**
 * Merge a patch into `document.settings` as one store update (one undo step).
 * Edits sharing a `coalesce` key in a run (a slider drag) fold into one step.
 */
export function applySettings(patch: Partial<SceneSettings>, coalesce?: string): void {
  useSceneStore.getState().update(
    (draft) => {
      Object.assign(draft.settings, patch);
    },
    coalesce === undefined ? undefined : { coalesce },
  );
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** True while a text field has the key focus (screen shortcuts stand aside). */
export function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

/** An On/Off toggle over a 0/1 settings flag. */
export function FlagToggle({
  value,
  onChange,
  ariaLabel,
  dataParam,
}: {
  value: number;
  onChange: (value: 0 | 1) => void;
  ariaLabel?: string;
  /** Setting id the command palette focuses. */
  dataParam?: string;
}) {
  return (
    <Toggle
      label={value ? 'On' : 'Off'}
      checked={value !== 0}
      ariaLabel={ariaLabel}
      dataParam={dataParam}
      onChange={(checked) => onChange(checked ? 1 : 0)}
    />
  );
}

export interface SliderNumberProps {
  value: number;
  /** The slider's range; the number field shares it unless `unbounded`. */
  min: number;
  max: number;
  step?: number;
  /** The slider's position when it differs from `value` (a clamped ceiling). */
  sliderValue?: number;
  sliderAriaLabel: string;
  ariaLabel: string;
  width?: number;
  unit?: string;
  /** The number field accepts values outside the slider's range. */
  unbounded?: boolean;
  onChange: (value: number) => void;
  /** The number field's commit, when it normalises differently from the slider. */
  onNumberChange?: (value: number) => void;
  /** Setting id the command palette focuses. */
  dataParam?: string;
}

/** A slider with a number field beside it, both editing the same value. */
export function SliderNumber({
  value,
  min,
  max,
  step = 1,
  sliderValue = value,
  sliderAriaLabel,
  ariaLabel,
  width,
  unit,
  unbounded = false,
  onChange,
  onNumberChange = onChange,
  dataParam,
}: SliderNumberProps) {
  return (
    <SliderRow>
      <SliderField
        value={sliderValue}
        min={min}
        max={max}
        step={step}
        ariaLabel={sliderAriaLabel}
        onChange={onChange}
      />
      <NumberField
        value={value}
        min={unbounded ? undefined : min}
        max={unbounded ? undefined : max}
        step={step}
        width={width}
        unit={unit}
        ariaLabel={ariaLabel}
        dataParam={dataParam}
        onChange={onNumberChange}
      />
    </SliderRow>
  );
}

/**
 * One Enhanced feature's own on/off switch, placed in the panel the feature
 * affects. Rendered only while File ▸ Settings ▸ Enhanced is on; the feature's
 * settings stay hidden until this switch is on too (see `useEnhancedToggle`).
 */
export function EnhancedSwitch({ id, label }: { id: EnhancedToggleId; label: string }) {
  const settings = useFeatureSettings();
  if (!settings.enhanced) return null;
  return (
    <Toggle
      checked={settings.toggles[id] === true}
      onChange={(on) => setEnhancedToggle(id, on)}
      label={label}
      ariaLabel={`${label} (Enhanced)`}
    />
  );
}
