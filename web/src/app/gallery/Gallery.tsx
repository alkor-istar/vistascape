import { useState } from 'react';
import { Button } from 'react95';
import styled from 'styled-components';

import {
  ColorSlot,
  Dialog,
  Field,
  NumberField,
  Panel,
  SelectField,
  SliderField,
  Stack,
  Toggle,
  Vec3Field,
  type Vec3,
} from '@/app/ui';

const Scroll = styled.div`
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  padding: 8px;
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
  gap: 8px;
  align-content: start;
`;

const Caption = styled.p`
  margin: 0;
  font-size: 11px;
  color: ${({ theme }) => theme.app.textMuted};
`;

const qualityOptions = [
  { label: 'Low', value: 'low' },
  { label: 'Medium', value: 'medium' },
  { label: 'High', value: 'high' },
  { label: 'Ultra', value: 'ultra' },
] as const;

type Quality = (typeof qualityOptions)[number]['value'];

/**
 * Dev-only gallery (`/#/gallery`) for the wrapper components in `app/ui`.
 * Screens may only use these wrappers, so this page is the visual contract
 * (port-plan §6).
 */
export function Gallery() {
  const [haze, setHaze] = useState(35);
  const [elevation, setElevation] = useState(1250.5);
  const [focal, setFocal] = useState(35);
  const [sun, setSun] = useState<Vec3>([0.4, 0.8, -0.45]);
  const [shadows, setShadows] = useState(true);
  const [quality, setQuality] = useState<Quality>('medium');
  const [ground, setGround] = useState('#6d7a5c');
  const [dialogOpen, setDialogOpen] = useState(false);

  return (
    <Scroll data-testid="gallery">
      <Panel title="Field + NumberField">
        <Stack gap={8}>
          <Field label="Haze" help="Atmospheric haze strength (0–100)." htmlFor="g-haze">
            <NumberField
              id="g-haze"
              value={haze}
              onChange={setHaze}
              min={0}
              max={100}
              step={1}
              unit="%"
            />
          </Field>
          <Field label="Elevation" help="Vertical scale in metres." htmlFor="g-elev">
            <NumberField
              id="g-elev"
              value={elevation}
              onChange={setElevation}
              min={0}
              max={9000}
              step={0.5}
              unit="m"
            />
          </Field>
          <Field label="Focal length" inline htmlFor="g-focal">
            <NumberField
              id="g-focal"
              value={focal}
              onChange={setFocal}
              min={8}
              max={300}
              step={1}
              unit="mm"
            />
          </Field>
          <Field label="Compact" inline htmlFor="g-compact">
            <NumberField
              id="g-compact"
              value={haze}
              onChange={setHaze}
              min={0}
              max={100}
              step={1}
              unit="%"
              width={56}
              height={28}
              fontSize={12}
              stepperWidth={22}
              inputPadding={5}
            />
          </Field>
          <Caption>
            NumberField commits on Enter/blur; arrows or the step buttons step, the mouse wheel
            steps while hovering, Shift ×10, Alt ×0.1. Compact uses height 28, font 12, steppers 22,
            text 56.
          </Caption>
        </Stack>
      </Panel>

      <Panel title="SliderField">
        <Stack gap={8}>
          <Field label="Haze" help="Live value while dragging.">
            <SliderField
              value={haze}
              min={0}
              max={100}
              step={1}
              unit="%"
              ariaLabel="Haze"
              onChange={setHaze}
            />
          </Field>
          <Field label="Focal length">
            <SliderField
              value={focal}
              min={8}
              max={300}
              step={1}
              unit="mm"
              ariaLabel="Focal length"
              onChange={setFocal}
            />
          </Field>
        </Stack>
      </Panel>

      <Panel title="Vec3Field">
        <Stack gap={8}>
          <Field label="Light source" help="Direction the sunlight comes from.">
            <Vec3Field
              value={sun}
              onChange={setSun}
              min={-1}
              max={1}
              step={0.01}
              ariaLabel="Light source"
            />
          </Field>
          <Field label="Camera target" help="Target position in world units.">
            <Vec3Field
              value={[0, 120, -400]}
              onChange={() => undefined}
              step={10}
              unit="m"
              ariaLabel="Camera target"
            />
          </Field>
        </Stack>
      </Panel>

      <Panel title="Toggle + SelectField">
        <Stack gap={8}>
          <Toggle checked={shadows} onChange={setShadows} label="Shadows" />
          <Field label="Quality">
            <SelectField
              value={quality}
              options={qualityOptions}
              onChange={setQuality}
              ariaLabel="Quality"
            />
          </Field>
          <Caption>
            Shadows: {shadows ? 'on' : 'off'} · quality: {quality}
          </Caption>
        </Stack>
      </Panel>

      <Panel title="ColorSlot">
        <Stack gap={8}>
          <Field label="Ground" help="Colour-map slot used for the ground zone.">
            <ColorSlot color={ground} onChange={setGround} slot={12} ariaLabel="Ground colour" />
          </Field>
          <ColorSlot color="#3d6b63" onChange={() => undefined} ariaLabel="Water colour" />
        </Stack>
      </Panel>

      <Panel title="Dialog">
        <Stack gap={8}>
          <Button onClick={() => setDialogOpen(true)}>Open dialog…</Button>
          <Caption>Closes on Escape, on the ✕ and on a click outside.</Caption>
        </Stack>
      </Panel>

      <Dialog
        open={dialogOpen}
        title="Ground texture"
        onClose={() => setDialogOpen(false)}
        footer={
          <>
            <Button onClick={() => setDialogOpen(false)}>Cancel</Button>
            <Button primary onClick={() => setDialogOpen(false)}>
              OK
            </Button>
          </>
        }
      >
        <Stack gap={8}>
          <Field label="Texture" help="Ground texture map.">
            <SelectField
              value="grass"
              options={[
                { label: 'Grass', value: 'grass' },
                { label: 'Rock', value: 'rock' },
                { label: 'Sand', value: 'sand' },
              ]}
              onChange={() => undefined}
              ariaLabel="Texture"
            />
          </Field>
          <Toggle checked label="Tile the texture" onChange={() => undefined} />
        </Stack>
      </Dialog>
    </Scroll>
  );
}
