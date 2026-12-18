import styled, { css } from 'styled-components';

import { Button, isTouch, NumberField } from '@/app/ui';
import type { Vec3 } from '@/scene/derived';
import type { SceneSettings } from '@/scene/schema.gen';
import type { PlacementMode } from '@/scene/uiState';

import { Note } from '../shared';
import {
  formatFov,
  isPresetLens,
  POSITION_LIMIT,
  WIDE_ANGLE_MM,
  ZOOM_LENS_MM,
  type Axis,
  type CameraReadout,
} from './edits';

export const Row = styled.div`
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
  min-width: 0;
`;

const AxisRow = styled.div`
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 4px;
  min-width: 0;
  ${(props) =>
    isTouch(props) &&
    css`
      /* Three pairs of 48 px steppers do not fit a row: one axis per row. */
      grid-template-columns: minmax(0, 1fr);
      gap: 8px;
    `}
`;

/**
 * A numeric control with a readout under it. Stacked rather than placed beside
 * the field so the readout cannot widen the inline field's control column and
 * steal room from the label.
 */
export const FieldStack = styled.div`
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  min-width: 0;
`;

const AxisCell = styled.div`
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

const AxisLabel = styled.span`
  color: ${({ theme }) => theme.app.textMuted};
  font-size: 11px;
  text-transform: uppercase;
  margin-right: 2px;
`;

const AXIS_LABELS = ['x', 'y', 'z'] as const;

export interface AxisFieldsProps {
  value: Vec3;
  onChange: (axis: Axis, value: number) => void;
  /** Per-axis read-only flags: a locked axis snaps back (camera.md "Locks"). */
  disabledAxes?: readonly [boolean, boolean, boolean];
  ariaLabel: string;
}

/**
 * Three coordinate inputs on one row, each independently disabled by its lock
 * (the shared `Vec3Field` can only disable all three at once).
 */
export function AxisFields({
  value,
  onChange,
  disabledAxes = [false, false, false],
  ariaLabel,
}: AxisFieldsProps) {
  return (
    <AxisRow role="group" aria-label={ariaLabel}>
      {AXIS_LABELS.map((label, index) => (
        <AxisCell key={label}>
          <AxisLabel aria-hidden>{label}</AxisLabel>
          <NumberField
            value={value[index] ?? 0}
            onChange={(next) => onChange(index as Axis, next)}
            min={-POSITION_LIMIT}
            max={POSITION_LIMIT}
            step={1}
            precision={0}
            disabled={disabledAxes[index] ?? false}
            ariaLabel={`${ariaLabel} ${label}`}
            width="90%"
            unitWidth={0}
          />
        </AxisCell>
      ))}
    </AxisRow>
  );
}

export interface LensButtonsProps {
  settings: SceneSettings;
  onSelect: (mm: number) => void;
}

/**
 * Wide angle (16 mm) and Zoom lens (32 mm): idempotent setters whose pressed
 * look is derived from the stored focal length, so a typed 16 mm lights up
 * Wide angle too (camera.md "Focal length and lens").
 */
export function LensButtons({ settings, onSelect }: LensButtonsProps) {
  const wide = isPresetLens(settings, WIDE_ANGLE_MM);
  const zoom = isPresetLens(settings, ZOOM_LENS_MM);
  return (
    <Row role="group" aria-label="Lens presets">
      <Button
        size="sm"
        active={wide}
        aria-pressed={wide}
        data-testid="wide-angle"
        title="Selects the standard wide angle lens (16 mm)."
        onClick={() => onSelect(WIDE_ANGLE_MM)}
      >
        Wide angle
      </Button>
      <Button
        size="sm"
        active={zoom}
        aria-pressed={zoom}
        data-testid="zoom-lens"
        title="Selects the standard zoom lens (32 mm)."
        onClick={() => onSelect(ZOOM_LENS_MM)}
      >
        Zoom lens
      </Button>
    </Row>
  );
}

export interface PlaceButtonsProps {
  /** The armed click mode (`scene/uiState.ts`); the terrain lines arm it too. */
  placement: PlacementMode;
  onToggle: (mode: 'camera' | 'target') => void;
}

/**
 * Place camera / Place target: click-mode toggles that arm the topo map. They
 * stay armed after a placement and arming one disarms the other; the pressed
 * look is the armed state (camera.md "Place camera / Place target").
 */
export function PlaceButtons({ placement, onToggle }: PlaceButtonsProps) {
  return (
    <Row role="group" aria-label="Placement">
      <Button
        active={placement === 'camera'}
        aria-pressed={placement === 'camera'}
        data-testid="place-camera"
        title="Position the camera by clicking on the topo map."
        onClick={() => onToggle('camera')}
      >
        Place camera
      </Button>
      <Button
        active={placement === 'target'}
        aria-pressed={placement === 'target'}
        data-testid="place-target"
        title="Position the target by clicking on the topo map."
        onClick={() => onToggle('target')}
      >
        Place target
      </Button>
    </Row>
  );
}

export interface ViewSummaryProps {
  readout: CameraReadout;
}

/** The compact derived view: what the camera looks at and with which lens. */
export function ViewSummary({ readout }: ViewSummaryProps) {
  return (
    <Note data-testid="camera-view">
      heading {readout.heading}° · pitch {readout.pitch}° · FOV {formatFov(readout.fov)} · distance{' '}
      {readout.distance} m
    </Note>
  );
}
