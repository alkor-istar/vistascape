/**
 * Light screen (docs/user-guide.md): sun direction (the polar light-source
 * picker plus the four 45° presets), shadows, irregularity, exaggeration,
 * contrast and brightness, and the sun/ambient colour slots.
 *
 * Every control writes `document.settings` through the store, so the preview
 * re-renders and the edit is undoable. The shade map is recomputed only for
 * the parameters it depends on (`scene/colorMaps.ts`).
 */
import { useState } from 'react';
import styled from 'styled-components';

import { Button, Field, NumberField, Panel, PolarPicker, Stack } from '@/app/ui';
import { exposureGain, referenceShade } from '@/render/lighting';
import { selectSettings, useSceneStore } from '@/scene/store';

import { ColourEditorDialog } from './colours/ColourEditorDialog';
import { FlagToggle, Note, SliderNumber, applySettings as apply } from './shared';

const Row = styled.div`
  display: flex;
  gap: 10px;
  align-items: flex-start;
  flex-wrap: wrap;
  min-width: 0;
`;

const Column = styled.div`
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
`;

const Presets = styled.div`
  display: flex;
  gap: 4px;
`;

/** The four 45° presets (features/light.md): N 0, W +90, S 180, E −90. */
const PRESETS = [
  { label: 'N', azimuth: 0 },
  { label: 'W', azimuth: 90 },
  { label: 'S', azimuth: 180 },
  { label: 'E', azimuth: -90 },
] as const;

export function LightScreen() {
  const settings = useSceneStore(selectSettings);
  const [coloursOpen, setColoursOpen] = useState(false);

  const reference = referenceShade(
    settings.sun_declination,
    settings.contrast,
    settings.exaggeration !== 0,
  );
  const gain = exposureGain(settings.exposure, settings.auto_exposure !== 0, reference);

  return (
    <Panel title="Light">
      <Stack gap={8}>
        <Note>
          Sun direction is azimuth (counter-clockwise from north, west positive) and declination
          above the horizon. Click the dial to pick a direction.
        </Note>

        <Field
          label="Light source"
          help="Click the dial: centre is straight up (90°), the rim is the horizon (0°)."
        >
          <Row>
            <PolarPicker
              declination={settings.sun_declination}
              azimuth={settings.sun_azimuth}
              ariaLabel="Sun direction"
              caption={`${settings.sun_declination}° / ${settings.sun_azimuth}°`}
              onChange={(declination, azimuth) =>
                apply({ sun_declination: declination, sun_azimuth: azimuth }, 'sun')
              }
            />
            <Column>
              <Presets role="group" aria-label="Sun presets">
                {PRESETS.map((preset) => (
                  <Button
                    key={preset.label}
                    size="sm"
                    active={
                      settings.sun_declination === 45 && settings.sun_azimuth === preset.azimuth
                    }
                    onClick={() =>
                      apply({ sun_declination: 45, sun_azimuth: preset.azimuth }, 'sun-preset')
                    }
                  >
                    {preset.label}
                  </Button>
                ))}
              </Presets>
              <Field label="Declination" inline>
                <NumberField
                  value={settings.sun_declination}
                  min={0}
                  max={90}
                  step={1}
                  unit="°"
                  ariaLabel="Declination"
                  onChange={(value) => apply({ sun_declination: value }, 'declination')}
                />
              </Field>
              <Field label="Azimuth" inline>
                <NumberField
                  value={settings.sun_azimuth}
                  min={-180}
                  max={180}
                  step={1}
                  unit="°"
                  ariaLabel="Azimuth"
                  onChange={(value) => apply({ sun_azimuth: value }, 'azimuth')}
                />
              </Field>
            </Column>
          </Row>
        </Field>

        <Field label="Shadows" inline help="Terrain casts self shadows (a per-vertex flag).">
          <FlagToggle value={settings.shadows} onChange={(shadows) => apply({ shadows })} />
        </Field>

        <Field label="Irregularity" help="Shading grain; 0 is exactly smooth and ~1 % darker.">
          <NumberField
            value={settings.lighting_roughness}
            min={0}
            max={255}
            step={1}
            ariaLabel="Irregularity"
            onChange={(value) => apply({ lighting_roughness: value }, 'roughness')}
          />
        </Field>

        <Field label="Exaggeration" inline help="Flatter, linear-in-angle shading falloff.">
          <FlagToggle
            value={settings.exaggeration}
            onChange={(exaggeration) => apply({ exaggeration })}
          />
        </Field>

        <Field label="Contrast" help="Splits the light between sun (255) and ambient (0).">
          <SliderNumber
            value={settings.contrast}
            min={0}
            max={255}
            sliderAriaLabel="Contrast"
            ariaLabel="Contrast value"
            onChange={(value) => apply({ contrast: value }, 'contrast')}
          />
        </Field>

        <Field label="Brightness" help="Exposure; the gain is linear in this value.">
          <SliderNumber
            value={settings.exposure}
            min={0}
            max={255}
            sliderAriaLabel="Brightness"
            ariaLabel="Brightness value"
            onChange={(value) => apply({ exposure: value }, 'exposure')}
          />
        </Field>

        <Note>
          Auto exposure {settings.auto_exposure ? 'on' : 'off'}: reference shade {reference}, gain{' '}
          {gain} ({((gain / 128) * 100).toFixed(0)}%).
        </Note>

        <Button onClick={() => setColoursOpen(true)}>Colors…</Button>
      </Stack>
      <ColourEditorDialog
        open={coloursOpen}
        initialPage="sky"
        onClose={() => setColoursOpen(false)}
      />
    </Panel>
  );
}
