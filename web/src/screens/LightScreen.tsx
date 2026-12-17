/**
 * Light screen (docs/user-guide.md): sun direction (the polar light-source
 * picker plus the four 45° presets), shadows, irregularity, exaggeration,
 * contrast and brightness, and the sun/ambient colour slots.
 *
 * Every control writes `document.settings` through the store, so the preview
 * re-renders and the edit is undoable. The shade map is recomputed only for
 * the parameters it depends on (`scene/colorMaps.ts`).
 */
import styled from 'styled-components';

import {
  isEnhancedToggleOn,
  useFeatureSettings,
  type EnhancedToggleId,
} from '@/app/featureSettings';
import { Button, Field, NumberField, PolarPicker, SelectField, Stack } from '@/app/ui';
import { exposureGain, referenceShade } from '@/render/lighting';
import { TONE_CURVE } from '@/render/shaders/toneMap';
import { selectSettings, useSceneStore } from '@/scene/store';

import { useMaterialUi } from '@/scene/materialUiState';
import { applySunSettings } from '@/scene/sunActions';

import { EnhancedSwitch, FlagToggle, Note, SliderNumber, applySettings as apply } from './shared';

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
/** The Enhanced HDR resolve's tone curves (`tone_curve`). */
const TONE_CURVE_OPTIONS = [
  { label: 'AgX', value: TONE_CURVE.agx },
  { label: 'ACES', value: TONE_CURVE.aces },
  { label: 'Soft knee', value: TONE_CURVE.knee },
] as const;

const PRESETS = [
  { label: 'N', azimuth: 0 },
  { label: 'W', azimuth: 90 },
  { label: 'S', azimuth: 180 },
  { label: 'E', azimuth: -90 },
] as const;

export function LightScreen() {
  const settings = useSceneStore(selectSettings);
  const features = useFeatureSettings();
  const on = (id: EnhancedToggleId): boolean => isEnhancedToggleOn(features, id);

  const reference = referenceShade(
    settings.sun_declination,
    settings.contrast,
    settings.exaggeration !== 0,
  );
  const gain = exposureGain(settings.exposure, settings.auto_exposure !== 0, reference);

  return (
    <>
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
                applySunSettings({ sun_declination: declination, sun_azimuth: azimuth }, 'sun')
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
                      applySunSettings(
                        { sun_declination: 45, sun_azimuth: preset.azimuth },
                        'sun-preset',
                      )
                    }
                  >
                    {preset.label}
                  </Button>
                ))}
              </Presets>
              <Field label="Declination" inline keyable={{ id: 'sun_declination' }}>
                <NumberField
                  value={settings.sun_declination}
                  min={0}
                  max={90}
                  step={1}
                  unit="°"
                  ariaLabel="Declination"
                  dataParam="sun_declination"
                  onChange={(value) => applySunSettings({ sun_declination: value }, 'declination')}
                />
              </Field>
              <Field label="Azimuth" inline keyable={{ id: 'sun_azimuth' }}>
                <NumberField
                  value={settings.sun_azimuth}
                  min={-180}
                  max={180}
                  step={1}
                  unit="°"
                  ariaLabel="Azimuth"
                  dataParam="sun_azimuth"
                  onChange={(value) => applySunSettings({ sun_azimuth: value }, 'azimuth')}
                />
              </Field>
            </Column>
          </Row>
        </Field>

        <EnhancedSwitch id="sunFromTime" label="Sun from date and time" />
        {on('sunFromTime') ? (
          <>
            <Field
              label="Sun from date and time"
              inline
              help="Computes the sun direction from the date, time and place, and writes it into the azimuth and declination above. Editing the direction by hand turns this off. Enhanced features."
            >
              <FlagToggle
                value={settings.sun_from_time}
                dataParam="sun_from_time"
                ariaLabel="Sun from date and time"
                onChange={(sun_from_time) => applySunSettings({ sun_from_time })}
              />
            </Field>
            <Row>
              {(
                [
                  ['Year', 0, 1800, 2200],
                  ['Month', 1, 1, 12],
                  ['Day', 2, 1, 31],
                  ['Hour', 3, 0, 23],
                  ['Minute', 4, 0, 59],
                ] as const
              ).map(([label, index, min, max]) => (
                <Field key={label} label={label} inline>
                  <NumberField
                    value={settings.sun_datetime[index] ?? 0}
                    min={min}
                    max={max}
                    step={1}
                    ariaLabel={`Sun ${label.toLowerCase()}`}
                    onChange={(value) => {
                      const sun_datetime: [number, number, number, number, number] = [
                        ...settings.sun_datetime,
                      ];
                      sun_datetime[index] = Math.round(value);
                      applySunSettings({ sun_datetime }, `sun-time-${index}`);
                    }}
                  />
                </Field>
              ))}
            </Row>
            <Row>
              <Field label="UTC offset" inline help="Hours east of UTC, daylight saving included.">
                <NumberField
                  value={settings.utc_offset_h}
                  dataParam="utc_offset_h"
                  min={-12}
                  max={14}
                  step={0.5}
                  unit="h"
                  ariaLabel="UTC offset"
                  onChange={(value) => applySunSettings({ utc_offset_h: value }, 'sun-utc')}
                />
              </Field>
              <Field label="Latitude" inline help="North positive.">
                <NumberField
                  value={settings.geo_location[0] ?? 0}
                  min={-90}
                  max={90}
                  step={0.1}
                  unit="°"
                  ariaLabel="Latitude"
                  onChange={(value) =>
                    applySunSettings(
                      { geo_location: [value, settings.geo_location[1] ?? 0] },
                      'sun-lat',
                    )
                  }
                />
              </Field>
              <Field label="Longitude" inline help="East positive.">
                <NumberField
                  value={settings.geo_location[1] ?? 0}
                  min={-180}
                  max={180}
                  step={0.1}
                  unit="°"
                  ariaLabel="Longitude"
                  onChange={(value) =>
                    applySunSettings(
                      { geo_location: [settings.geo_location[0] ?? 0, value] },
                      'sun-lon',
                    )
                  }
                />
              </Field>
            </Row>
          </>
        ) : null}

        <Field label="Shadows" inline help="Terrain casts self shadows (a per-vertex flag).">
          <FlagToggle value={settings.shadows} onChange={(shadows) => apply({ shadows })} />
        </Field>
        <EnhancedSwitch id="shadowMaps" label="Shadow maps" />
        <EnhancedSwitch id="cascadedShadows" label="Cascaded shadows" />
        {on('cascadedShadows') ? (
          <Field
            label="Shadow softness"
            inline
            help="Soft shadow edges as a multiple of the real sun disc (1); 0 gives hard edges."
          >
            <NumberField
              value={settings.shadow_softness}
              dataParam="shadow_softness"
              min={0}
              max={8}
              step={0.25}
              width={64}
              unit="×"
              ariaLabel="Shadow softness"
              onChange={(value) =>
                apply({ shadow_softness: Math.min(8, Math.max(0, value)) }, 'shadow-softness')
              }
            />
          </Field>
        ) : null}

        <Field label="Irregularity" help="Shading grain; 0 is exactly smooth and ~1 % darker.">
          <NumberField
            value={settings.lighting_roughness}
            dataParam="lighting_roughness"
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
            dataParam="exaggeration"
            onChange={(exaggeration) => apply({ exaggeration })}
          />
        </Field>

        <Field
          label="Contrast"
          keyable={{ id: 'contrast' }}
          help="Splits the light between sun (255) and ambient (0)."
        >
          <SliderNumber
            value={settings.contrast}
            dataParam="contrast"
            min={0}
            max={255}
            sliderAriaLabel="Contrast"
            ariaLabel="Contrast value"
            onChange={(value) => apply({ contrast: value }, 'contrast')}
          />
        </Field>

        <Field
          label="Brightness"
          keyable={{ id: 'exposure' }}
          help="Exposure; the gain is linear in this value."
        >
          <SliderNumber
            value={settings.exposure}
            dataParam="exposure"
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

        {/* Enhanced-only (File ▸ Settings…): the HDR resolve's exposure and
            tone curve. Classic rendering ignores both settings. */}
        <EnhancedSwitch id="blinnPhong" label="Specular highlights" />
        <EnhancedSwitch id="shAmbient" label="Sky ambient light" />
        <EnhancedSwitch id="toneMapping" label="Tone mapping" />
        <EnhancedSwitch id="hdrPipeline" label="HDR pipeline" />
        {on('hdrPipeline') ? (
          <>
            <Field
              label="Exposure (EV)"
              help="HDR exposure offset in stops, on top of Brightness: +1 doubles the light, −1 halves it. Enhanced features only."
            >
              <SliderNumber
                value={settings.exposure_ev}
                dataParam="exposure_ev"
                min={-6}
                max={6}
                step={0.1}
                unit="EV"
                sliderAriaLabel="Exposure EV"
                ariaLabel="Exposure EV value"
                onChange={(value) =>
                  apply({ exposure_ev: Math.min(6, Math.max(-6, value)) }, 'exposure-ev')
                }
              />
            </Field>
            <Field
              label="Tone curve"
              help="How the HDR picture is mapped to the screen. AgX keeps bright colours natural and rolls them off to white; ACES has more contrast and saturation; Soft knee is the earlier Enhanced curve. Enhanced features only."
            >
              <SelectField<number>
                value={settings.tone_curve}
                options={TONE_CURVE_OPTIONS}
                ariaLabel="Tone curve"
                onChange={(tone_curve) => apply({ tone_curve })}
              />
            </Field>
          </>
        ) : null}
        <EnhancedSwitch id="bloom" label="Bloom" />
        {on('bloom') ? (
          <>
            <Field
              label="Bloom"
              help="How much of the light glows into its surroundings, mixed in before the tone curve; 0 turns bloom off. Colours with a flare (water glints, the sun) glow through it while Flare effects is on. Enhanced features only."
            >
              <SliderNumber
                value={settings.bloom[0]}
                min={0}
                max={1}
                step={0.01}
                sliderAriaLabel="Bloom intensity"
                ariaLabel="Bloom intensity value"
                onChange={(value) =>
                  apply(
                    {
                      bloom: [
                        Math.min(1, Math.max(0, value)),
                        settings.bloom[1],
                        settings.bloom[2],
                      ],
                    },
                    'bloom-intensity',
                  )
                }
              />
            </Field>
            <Field
              label="Bloom threshold"
              help="Only light brighter than this (after the exposure, in linear units) blooms; 0 lets all light bloom, which keeps the picture's overall brightness. Enhanced features only."
            >
              <SliderNumber
                value={settings.bloom[1]}
                min={0}
                max={16}
                step={0.1}
                sliderAriaLabel="Bloom threshold"
                ariaLabel="Bloom threshold value"
                onChange={(value) =>
                  apply(
                    {
                      bloom: [
                        settings.bloom[0],
                        Math.min(16, Math.max(0, value)),
                        settings.bloom[2],
                      ],
                    },
                    'bloom-threshold',
                  )
                }
              />
            </Field>
            <Field
              label="Bloom radius"
              help="The glow's spread: 0 keeps it tight around bright spots, 1 is balanced, higher values favour a wide halo. Enhanced features only."
            >
              <SliderNumber
                value={settings.bloom[2]}
                min={0}
                max={8}
                step={0.1}
                sliderAriaLabel="Bloom radius"
                ariaLabel="Bloom radius value"
                onChange={(value) =>
                  apply(
                    {
                      bloom: [
                        settings.bloom[0],
                        settings.bloom[1],
                        Math.min(8, Math.max(0, value)),
                      ],
                    },
                    'bloom-radius',
                  )
                }
              />
            </Field>
          </>
        ) : null}

        <Button onClick={() => useMaterialUi.getState().openPanel({ page: 'sky' })}>Colors…</Button>
      </Stack>
    </>
  );
}
