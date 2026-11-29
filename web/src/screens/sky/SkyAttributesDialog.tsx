/**
 * Sky attributes (docs/user-guide.md, the renderer's Colors dialog on the
 * sky page): the dome's colours — sky at the zenith, the sky-haze band, the
 * distance haze and the horizon plane — plus the gradient presets.
 *
 * The four swatches write the same slots the shared colour editor edits, so
 * the "All sky colours…" button hands over to it for the attributes
 * (Phong/flare/roughness) and the sun, moon and ambient slots.
 */
import styled from 'styled-components';

import { Button, ColorSlot, Dialog, Field, Stack } from '@/app/ui';
import { selectColours, useSceneStore } from '@/scene/store';

import { Note } from '../shared';
import {
  applySkyGradient,
  hexToRgb,
  rgbToHex,
  setSlotColour,
  SKY_COLOUR_SLOTS,
  SKY_GRADIENT_PRESETS,
  type Rgb,
} from './colours';

const Gradient = styled.div`
  height: 46px;
  border: 1px solid ${({ theme }) => theme.borderDark};
`;

const Row = styled.div`
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  min-width: 0;
`;

const SWATCHES = [
  { slot: SKY_COLOUR_SLOTS.sky, label: 'Sky (zenith)', ariaLabel: 'Sky colour' },
  { slot: SKY_COLOUR_SLOTS.skyHaze, label: 'Sky haze', ariaLabel: 'Sky haze colour' },
  { slot: SKY_COLOUR_SLOTS.haze, label: 'Haze', ariaLabel: 'Haze colour' },
  { slot: SKY_COLOUR_SLOTS.horizon, label: 'Horizon', ariaLabel: 'Horizon colour' },
] as const;

export interface SkyAttributesDialogProps {
  open: boolean;
  onClose: () => void;
  /** Hand over to the shared colour editor (sky page). */
  onOpenColourEditor: () => void;
}

export function SkyAttributesDialog({
  open,
  onClose,
  onOpenColourEditor,
}: SkyAttributesDialogProps) {
  const colours = useSceneStore(selectColours);
  const rgbOf = (slot: number): Rgb => colours.slots[slot]?.rgb ?? [0, 0, 0];
  const sky = rgbOf(SKY_COLOUR_SLOTS.sky);
  const skyHaze = rgbOf(SKY_COLOUR_SLOTS.skyHaze);
  const horizon = rgbOf(SKY_COLOUR_SLOTS.horizon);

  return (
    <Dialog
      open={open}
      title="Sky attributes"
      onClose={onClose}
      width={360}
      footer={
        <>
          <Button onClick={onOpenColourEditor}>All sky colours…</Button>
          <Button onClick={onClose}>Close</Button>
        </>
      }
    >
      <Stack gap={8}>
        <Note>
          The dome fades from the sky colour at the zenith to the horizon colour, through the
          sky-haze band; the haze colour tints the terrain with distance.
        </Note>
        <Gradient
          data-testid="sky-gradient"
          aria-hidden
          style={{
            background: `linear-gradient(to bottom, ${rgbToHex(sky)} 0%, ${rgbToHex(
              skyHaze,
            )} 62%, ${rgbToHex(horizon)} 100%)`,
          }}
        />
        {SWATCHES.map((entry) => (
          <Field key={entry.slot} label={entry.label} inline>
            <ColorSlot
              color={rgbToHex(rgbOf(entry.slot))}
              slot={entry.slot}
              ariaLabel={entry.ariaLabel}
              onChange={(value) => setSlotColour(entry.slot, hexToRgb(value))}
            />
          </Field>
        ))}
        <Field
          label="Gradient presets"
          help="Writes the sky, sky-haze, haze, horizon and cloud colours as one undoable step."
        >
          <Row role="group" aria-label="Gradient presets">
            {SKY_GRADIENT_PRESETS.map((preset) => (
              <Button key={preset.id} size="sm" onClick={() => applySkyGradient(preset)}>
                {preset.label}
              </Button>
            ))}
          </Row>
        </Field>
      </Stack>
    </Dialog>
  );
}
