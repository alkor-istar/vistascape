/**
 * Camera screen (docs/user-guide.md): camera and target position, the
 * axis locks, height above ground, the derived heading/pitch/distance, the
 * lens and auto exposure.
 *
 * Heading, pitch and distance are readouts, not stored duplicates: the
 * document's heading/pitch are re-derived by `scene/derived.ts` whenever
 * either point moves, and an edit to one of the three is translated into a
 * move of the camera or the target (`./camera/edits.ts`, camera.md "Port
 * notes"). Every edit goes through `useSceneStore.update`, so it is undoable.
 */
import { Field, NumberField, Stack, Toggle } from '@/app/ui';
import { useSceneStore, selectSettings } from '@/scene/store';
import { useTerrainRuntime } from '@/scene/terrainRuntime';
import { useUiStore } from '@/scene/uiState';

import {
  cameraReadout,
  coalesceKey,
  formatFov,
  withAutoExposure,
  withBank,
  withCameraAxis,
  withCameraDistance,
  withCameraHeight,
  withFocalMm,
  withHeadingPitch,
  withLock,
  withTargetAxis,
  CAMERA_AXIS_FIELDS,
  FOCAL_MAX_MM,
  FOCAL_MIN_MM,
  TARGET_AXIS_FIELDS,
  type Axis,
  type CameraField,
  type SettingsPatch,
} from './camera/edits';
import {
  AxisFields,
  FieldStack,
  LensButtons,
  PlaceButtons,
  Row,
  ViewSummary,
} from './camera/fields';
import { Note, Pending } from './shared';
import { BoundingBoxFields } from './topo/BoundingBoxFields';

const AXIS_NAMES = ['X', 'Y', 'Z'] as const;

export function CameraScreen() {
  const settings = useSceneStore(selectSettings);
  const terrain = useTerrainRuntime();
  const placement = useUiStore((state) => state.placement);
  const togglePlacement = useUiStore((state) => state.togglePlacement);
  const readout = cameraReadout(settings);
  const locks: [boolean, boolean, boolean] = [
    settings.camera_locks[0] !== 0,
    settings.camera_locks[1] !== 0,
    settings.camera_locks[2] !== 0,
  ];

  /**
   * Commit a patch as one undoable step. `coalesce` is the field's key, so a
   * run of nudges in one field is a single step; discrete actions (locks, lens
   * presets, toggles) pass none and always start a new one.
   */
  const apply = (patch: SettingsPatch, coalesce?: CameraField): void => {
    if (Object.keys(patch).length === 0) return;
    useSceneStore.getState().update(
      (draft) => {
        Object.assign(draft.settings, patch);
      },
      { coalesce: coalesce === undefined ? undefined : coalesceKey(coalesce) },
    );
  };

  return (
    <>
      <Stack gap={8}>
        <Note>
          Camera and target in world metres (X east, Y north, Z up). Heading, pitch and distance are
          derived from the two points.
        </Note>
        {placement === 'none' ? null : <Pending>{`place ${placement}`}</Pending>}

        <PlaceButtons placement={placement} onToggle={togglePlacement} />

        <Field
          label="Camera"
          help="Viewpoint in world metres. Setting it re-derives heading and pitch from the target."
        >
          <AxisFields
            value={settings.camera_position}
            onChange={(axis, value) =>
              apply(withCameraAxis(settings, axis, value), CAMERA_AXIS_FIELDS[axis])
            }
            disabledAxes={locks}
            ariaLabel="Camera position"
          />
        </Field>

        <Field
          label="Target"
          help="Point the camera looks at. Setting it re-derives heading and pitch."
        >
          <AxisFields
            value={settings.target_position}
            onChange={(axis, value) =>
              apply(withTargetAxis(settings, axis, value), TARGET_AXIS_FIELDS[axis])
            }
            disabledAxes={locks}
            ariaLabel="Target position"
          />
        </Field>

        <Field
          label="Locks"
          inline
          help="A locked axis keeps the camera and target coordinate fixed when either is moved."
        >
          <Row role="group" aria-label="Axis locks">
            {AXIS_NAMES.map((name, index) => (
              <Toggle
                key={name}
                checked={locks[index] ?? false}
                onChange={(checked) => apply(withLock(settings, index as Axis, checked))}
                label={name}
              />
            ))}
          </Row>
        </Field>

        <Field
          label="Height above ground"
          inline
          help="Places the camera this many metres above the surface at its X/Y."
        >
          <FieldStack>
            <NumberField
              value={settings.camera_height}
              dataParam="camera_height"
              onChange={(value) => {
                const grid = terrain.grid;
                if (!grid) return;
                apply(
                  withCameraHeight(settings, value, grid, terrain.spacingX, terrain.spacingY),
                  'height',
                );
              }}
              step={1}
              precision={0}
              unit="m"
              disabled={terrain.grid === null}
              ariaLabel="Height above ground"
            />
            {terrain.grid === null ? <Note>needs a landscape</Note> : null}
          </FieldStack>
        </Field>

        <Field
          label="Camera–target distance"
          inline
          help="Total distance between camera and target. Editing it moves the camera along the view line."
        >
          <NumberField
            value={readout.distance}
            onChange={(value) => apply(withCameraDistance(settings, value), 'distance')}
            min={0}
            step={1}
            precision={0}
            unit="m"
            ariaLabel="Camera–target distance"
          />
        </Field>

        <Field
          label="Bank"
          inline
          help="Camera banking angle: rolls the image about the view axis."
        >
          <NumberField
            value={settings.bank}
            dataParam="bank"
            onChange={(value) => apply(withBank(value), 'bank')}
            step={1}
            precision={0}
            unit="°"
            ariaLabel="Bank"
          />
        </Field>

        <Field
          label="Heading"
          inline
          help="Camera heading angle: 0 faces north (+Y), positive turns left. Editing it re-aims the target."
        >
          <NumberField
            value={readout.heading}
            onChange={(value) => apply(withHeadingPitch(settings, { heading: value }), 'heading')}
            step={1}
            precision={0}
            unit="°"
            ariaLabel="Heading"
          />
        </Field>

        <Field
          label="Pitch"
          inline
          help="Camera pitch angle: positive looks up. Editing it re-aims the target."
        >
          <NumberField
            value={readout.pitch}
            onChange={(value) => apply(withHeadingPitch(settings, { pitch: value }), 'pitch')}
            min={-90}
            max={90}
            step={1}
            precision={0}
            unit="°"
            ariaLabel="Pitch"
          />
        </Field>

        <Field label="Focal length" inline help="Focal length of the lens.">
          <FieldStack>
            <NumberField
              value={readout.focalMm}
              onChange={(value) => apply(withFocalMm(value), 'focal')}
              min={FOCAL_MIN_MM}
              max={FOCAL_MAX_MM}
              step={1}
              precision={0}
              unit="mm"
              ariaLabel="Focal length"
            />
            <Note data-testid="focal-fov">FOV {formatFov(readout.fov)}</Note>
          </FieldStack>
        </Field>

        <LensButtons settings={settings} onSelect={(mm) => apply(withFocalMm(mm))} />

        <Toggle
          checked={settings.auto_exposure !== 0}
          onChange={(checked) => apply(withAutoExposure(checked))}
          label="Auto exposure"
        />

        <ViewSummary readout={readout} />

        <BoundingBoxFields />
      </Stack>
    </>
  );
}
