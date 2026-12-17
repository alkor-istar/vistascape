/**
 * Sky screen (docs/user-guide.md): the sky and horizon switches, haze
 * density, stars and moon, the sun and moon discs (direction, size, texture
 * rotation), the cloud layer (pattern, generation seed, size, coverage,
 * sharpness, altitude, edge brightness, fractal detail, colour) and the two
 * original dialogs — Sky attributes (the dome's colours and gradient presets)
 * and Sky colour (the shared colour editor on the sky page).
 *
 * Every control writes the document through the store, so the preview
 * re-renders and the edit is undoable. `stars_moon` is a pair
 * (`stars_moon`, `stars_moon_render`) and the renderer reads index 1, so both
 * are written together (docs/parameters.md §Sun and moon); turning the pair on
 * also performs the renderer's sky-haze swap (see `setStarsMoon`).
 */
import { useState } from 'react';
import styled from 'styled-components';

import { useEnhancedToggle } from '@/app/featureSettings';
import {
  Button,
  ColorSlot,
  Field,
  NumberField,
  PolarPicker,
  SelectField,
  Stack,
  Vec3Field,
} from '@/app/ui';
import {
  CLOUD_GENERATE_SEED,
  CLOUD_SEED_MAX,
  applyLandscapeCloud,
  generateCloudPattern,
  landscapeCloudRange,
  randomCloudSeed,
} from '@/scene/cloudPattern';
import { selectColours, selectSettings, useSceneStore } from '@/scene/store';
import { useTerrainRuntime } from '@/scene/terrainRuntime';
import { useUiStore } from '@/scene/uiState';

import { useMaterialUi } from '@/scene/materialUiState';
import {
  CUSTOM_PATTERN,
  GENERATED_PATTERN,
  importCloudImage,
  loadUserCloudFile,
  saveCloudFile,
} from './sky/cloudFiles';
import { SKY_COLOUR_SLOTS, hexToRgb, rgbToHex, setSlotColour, type Rgb } from './sky/colours';
import { SkyAttributesDialog } from './sky/SkyAttributesDialog';
import { moonAngles, moonDistance, moonPosition } from './sky/moon';
import {
  EnhancedSwitch,
  FlagToggle,
  Group,
  GroupTitle,
  Note,
  SliderNumber,
  applySettings as apply,
  errorMessage,
} from './shared';

const Row = styled.div`
  display: flex;
  gap: 8px;
  align-items: flex-start;
  flex-wrap: wrap;
  min-width: 0;
`;

const Column = styled.div`
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  flex: 1 1 150px;
`;

/** The renderer's cloud size buttons S / M / L / X (0x7da … 0x7d7). */
const CLOUD_SIZES = [
  { label: 'S', value: 16, help: 'Small clouds' },
  { label: 'M', value: 8, help: 'Medium clouds' },
  { label: 'L', value: 4, help: 'Large clouds' },
  { label: 'X', value: 2, help: 'Extra large clouds' },
] as const;

/** Haze density slider ceiling: the renderer's auto-haze clamp (10 000). */
const HAZE_SLIDER_MAX = 10_000;

/** Deepest cloud-fractal recursion the UI offers (CloudTextureOn is 6). */
const CLOUD_DETAIL_MAX = 10;

/**
 * The sky-haze colour the renderer's Stars and moon switch installs
 * (`docs/parameters.md` §Sun and moon: the switch saves the current sky-haze
 * colour and sets it to (16, 16, 24)).
 */
export const STARS_MOON_SKY_HAZE: Rgb = [16, 16, 24];

/**
 * Turn the stars and moon on or off, performing the renderer's sky-haze swap
 * (`docs/user-guide.md` §Derived & linked fields).
 *
 * On: the sky-haze slot's RGB is remembered in `useUiStore.starsMoonSkyHaze`
 * (transient: the renderer's saved colour is a process global, not a `.V4S`
 * field) and the slot is set to (16, 16, 24). Off: the remembered colour is
 * restored. Both the `stars_moon` pair and the slot are written in **one**
 * `update`, so a single undo reverts the whole swap and the preview re-renders;
 * the slot write is the same path `setSlotColour` (and the Sky attributes
 * dialog) uses, just folded into the settings step.
 *
 * A redundant call (already on/off) does nothing, so a second On never
 * overwrites the remembered colour with (16, 16, 24). With nothing remembered
 * — a reload or a loaded document that already has stars on — Off leaves the
 * stored colour untouched rather than writing a fabricated or NaN value.
 */
export function setStarsMoon(enabled: boolean): void {
  const store = useSceneStore.getState();
  const current = store.document.settings.stars_moon[0] !== 0;
  if (enabled === current) return;

  if (enabled) {
    const slot = store.document.colours.slots[SKY_COLOUR_SLOTS.skyHaze]?.rgb;
    useUiStore.getState().setStarsMoonSkyHaze(slot ? [slot[0], slot[1], slot[2]] : null);
  }
  const remembered = useUiStore.getState().starsMoonSkyHaze;

  store.update((draft) => {
    draft.settings.stars_moon = [enabled ? 1 : 0, enabled ? 1 : 0];
    const entry = draft.colours.slots[SKY_COLOUR_SLOTS.skyHaze];
    if (!entry) return;
    if (enabled) {
      entry.rgb = [...STARS_MOON_SKY_HAZE];
    } else if (remembered) {
      entry.rgb = [...remembered];
    }
  });
}

interface CloudStatus {
  busy: boolean;
  error: string | null;
  note: string | null;
}

export function SkyScreen() {
  const settings = useSceneStore(selectSettings);
  const physicalSky = useEnhancedToggle('physicalSky');
  const volumetricClouds = useEnhancedToggle('volumetricClouds');
  const colours = useSceneStore(selectColours);
  // The derived landscape: *Landscape → Cloud* resamples its grid (the
  // expected  reads the working grid and the stored range pair).
  const terrain = useTerrainRuntime();
  // The pattern in use: an explicit blob, or the cloud section an imported
  // scene carries (`scene/atmosphereAssets.ts` prefers the explicit one).
  const patternBlobId = useSceneStore(
    (state) => state.document.cloudPatternBlobId ?? state.document.importV4s?.cloudBlobId ?? null,
  );
  const [attributesOpen, setAttributesOpen] = useState(false);
  const storedCloudSeed = useUiStore((state) => state.cloudSeed);
  const setCloudSeed = useUiStore((state) => state.setCloudSeed);
  /** The seed of the next generated pattern; null until the user changes it. */
  const cloudSeed = storedCloudSeed ?? CLOUD_GENERATE_SEED;
  const [cloudStatus, setCloudStatus] = useState<CloudStatus>({
    busy: false,
    error: null,
    note: null,
  });
  /** The name of the last pattern the user loaded (the document keeps a blob id). */
  const [loadedPattern, setLoadedPattern] = useState<string | null>(null);

  const moon = moonAngles(settings.moon_pos);
  const cloudColour = colours.slots[SKY_COLOUR_SLOTS.clouds]?.rgb ?? [0, 0, 0];

  /** Run one cloud-pattern action, reporting failure instead of throwing. */
  const runCloudAction = async (action: () => Promise<string | null>): Promise<void> => {
    setCloudStatus({ busy: true, error: null, note: null });
    try {
      const label = await action();
      setCloudStatus({ busy: false, error: null, note: label });
      if (label) setLoadedPattern(label);
    } catch (error) {
      setCloudStatus({ busy: false, error: errorMessage(error), note: null });
    }
  };

  const patternValue = patternBlobId ? CUSTOM_PATTERN : GENERATED_PATTERN;
  const patternOptions = [
    { value: GENERATED_PATTERN, label: 'Generated (startup pattern)' },
    {
      value: CUSTOM_PATTERN,
      label: loadedPattern ? `Loaded: ${loadedPattern}` : 'Loaded pattern',
    },
  ];

  /** Generate and apply the pattern for a cloud size and seed. */
  const regenerate = (size: number, seed: number): void => {
    void runCloudAction(async () => {
      await generateCloudPattern(size, seed);
      return null;
    });
  };

  const changeSeed = (seed: number): void => {
    setCloudSeed(seed);
    regenerate(settings.cloud_size, seed);
  };

  const choosePattern = (value: string): void => {
    if (value !== GENERATED_PATTERN) return;
    useSceneStore.getState().update((draft) => {
      draft.cloudPatternBlobId = null;
      // An imported scene's own cloud section would otherwise still win.
      if (draft.importV4s) draft.importV4s.cloudBlobId = null;
    });
    setLoadedPattern(null);
    setCloudStatus({ busy: false, error: null, note: null });
  };

  return (
    <>
      <Stack gap={8}>
        <Note>
          Sky, haze, sun and moon, and the cloud layer. Colours live in the sky page of the colour
          editor; the dials set the sun and moon directions.
        </Note>

        <Group>
          <GroupTitle>Sky and haze</GroupTitle>
          <Field label="Sky" inline help="Render the sky dome.">
            <FlagToggle value={settings.sky} onChange={(sky) => apply({ sky })} />
          </Field>
          <Field
            label="Horizon"
            inline
            help="Render the ground or ocean beyond the topographic area (horizon colour)."
          >
            <FlagToggle value={settings.horizon} onChange={(horizon) => apply({ horizon })} />
          </Field>
          <Field
            label="Haze density"
            keyable={{ id: 'haze' }}
            help="Blends every surface toward the haze colours with distance. The GUI turns a negative value positive."
          >
            <SliderNumber
              value={settings.haze}
              dataParam="haze"
              min={0}
              max={HAZE_SLIDER_MAX}
              unbounded
              width={64}
              sliderAriaLabel="Haze density slider"
              ariaLabel="Haze density"
              onChange={(value) => apply({ haze: value }, 'haze')}
              onNumberChange={(value) => apply({ haze: Math.abs(Math.round(value)) }, 'haze')}
            />
          </Field>
          <EnhancedSwitch id="aerialPerspective" label="Aerial perspective" />
          <EnhancedSwitch id="physicalSky" label="Physical sky" />
          {physicalSky && (
            <>
              <Field
                label="Physical sky"
                inline
                help="Colours the sky, the distance haze and the sun light with a physical atmosphere model instead of the sky colour slots. The haze colour tints the aerosols. Enhanced features."
              >
                <FlagToggle
                  value={settings.sky_model}
                  dataParam="sky_model"
                  ariaLabel="Physical sky"
                  onChange={(sky_model) => apply({ sky_model })}
                />
              </Field>
              {settings.sky_model === 1 && (
                <Row>
                  {(
                    [
                      ['Rayleigh', 0, 0, 10, 0.1, 'Air (blue) scattering scale; 1 is Earth.'],
                      ['Aerosols', 1, 0, 50, 0.1, 'Haze (Mie) density; 1 is a clear day.'],
                      ['Mie g', 2, -0.99, 0.99, 0.01, 'Forward glow around the sun (0.8 typical).'],
                      ['Ozone', 3, 0, 10, 0.1, 'Ozone absorption scale; 1 is Earth.'],
                      ['Albedo', 4, 0, 1, 0.05, 'Ground reflectance for multiple scattering.'],
                    ] as const
                  ).map(([label, index, min, max, step, help]) => (
                    <Field key={label} label={label} inline help={help}>
                      <NumberField
                        value={settings.atmosphere[index] ?? 0}
                        min={min}
                        max={max}
                        step={step}
                        ariaLabel={`Atmosphere ${label.toLowerCase()}`}
                        onChange={(value) => {
                          const atmosphere: [number, number, number, number, number] = [
                            ...settings.atmosphere,
                          ];
                          atmosphere[index] = value;
                          apply({ atmosphere }, `atmosphere-${index}`);
                        }}
                      />
                    </Field>
                  ))}
                </Row>
              )}
            </>
          )}
          <Row>
            <Button onClick={() => setAttributesOpen(true)}>Sky attributes…</Button>
            <Button onClick={() => useMaterialUi.getState().openPanel({ page: 'sky' })}>
              Sky colour…
            </Button>
          </Row>
        </Group>

        <Group>
          <GroupTitle>Sun and moon</GroupTitle>
          <Field
            label="Stars and moon"
            inline
            help="Night sky: draws the stars and the moon disc. Switching on saves the sky-haze colour and sets it to (16, 16, 24); switching off restores it."
          >
            <FlagToggle
              value={settings.stars_moon[0]}
              onChange={(value) => setStarsMoon(value === 1)}
            />
          </Field>

          <EnhancedSwitch id="starCatalogue" label="Star catalogue" />

          <GroupTitle>Sun</GroupTitle>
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
              <Field label="Sun size" help="Apparent size, × true size (0–99; 0 hides the disc).">
                <SliderNumber
                  value={settings.sun_size}
                  dataParam="sun_size"
                  min={0}
                  max={99}
                  width={52}
                  sliderAriaLabel="Sun size slider"
                  ariaLabel="Sun size"
                  onChange={(value) => apply({ sun_size: value }, 'sun-size')}
                />
              </Field>
            </Column>
          </Row>
          <Field label="Sun rotation" help="Rotation of the sun's texture map, degrees.">
            <Vec3Field
              value={settings.sun_rotation}
              step={1}
              unit="°"
              ariaLabel="Sun rotation"
              onChange={(value) =>
                apply({ sun_rotation: [value[0], value[1], value[2]] }, 'sun-rotation')
              }
            />
          </Field>

          <GroupTitle>Moon</GroupTitle>
          <Row>
            <PolarPicker
              declination={moon.declination}
              azimuth={moon.azimuth}
              ariaLabel="Moon position"
              caption={`${moon.declination}° / ${moon.azimuth}°`}
              onChange={(declination, azimuth) =>
                apply(
                  {
                    moon_pos: moonPosition(declination, azimuth, moonDistance(settings.moon_pos)),
                  },
                  'moon',
                )
              }
            />
            <Column>
              <Field label="Moon size" help="Apparent size, × true size (0–99; 0 hides the disc).">
                <SliderNumber
                  value={settings.moon_size}
                  dataParam="moon_size"
                  min={0}
                  max={99}
                  width={52}
                  sliderAriaLabel="Moon size slider"
                  ariaLabel="Moon size"
                  onChange={(value) => apply({ moon_size: value }, 'moon-size')}
                />
              </Field>
              <Note data-testid="moon-position">
                Moon position {settings.moon_pos.map((value) => value.toPrecision(4)).join(', ')} m
              </Note>
            </Column>
          </Row>
          <Field label="Moon rotation" help="Rotation of the moon's texture map, degrees.">
            <Vec3Field
              value={settings.moon_rotation}
              step={1}
              unit="°"
              ariaLabel="Moon rotation"
              onChange={(value) =>
                apply({ moon_rotation: [value[0], value[1], value[2]] }, 'moon-rotation')
              }
            />
          </Field>
        </Group>

        <Group>
          <GroupTitle>Clouds</GroupTitle>
          <Field label="Clouds" inline help="Render the cloud layer.">
            <FlagToggle value={settings.clouds} onChange={(clouds) => apply({ clouds })} />
          </Field>
          <Field
            label="Cloud pattern"
            help="The 256 × 256 density bitmap (0 = clear, 255 = dense): the app's startup pattern (size 8), a bundled .CLD — loaded raw, as the renderer does, so the PCX samples come out garbled — your own file, one generated for the current cloud size, or a picture imported with Import image… (luminance, centre square scaled to 256 × 256)."
          >
            <SelectField
              value={patternValue}
              options={patternOptions}
              ariaLabel="Cloud pattern"
              onChange={choosePattern}
            />
          </Field>
          <Row>
            <Button
              size="sm"
              disabled={cloudStatus.busy}
              onClick={() => void runCloudAction(loadUserCloudFile)}
            >
              Load .CLD…
            </Button>
            <Button
              size="sm"
              disabled={cloudStatus.busy}
              title="Port extra: read a picture (PNG, JPEG, WebP, BMP, TGA or PCX) as the cloud density pattern — luminance becomes density, the centre square is scaled to 256 × 256."
              onClick={() => void runCloudAction(importCloudImage)}
            >
              Import image…
            </Button>
            <Button
              size="sm"
              disabled={cloudStatus.busy}
              onClick={() => void runCloudAction(saveCloudFile)}
            >
              Save .CLD…
            </Button>
            <Button
              size="sm"
              disabled={cloudStatus.busy || terrain.status !== 'idle' || !terrain.grid}
              title={
                terrain.grid
                  ? "Convert the current landscape into a cloud pattern — the height grid resampled to 256 × 256, dark low and bright high (the renderer's Landscape -> Cloud)."
                  : 'Generate or open a landscape first: there is no height grid to convert.'
              }
              onClick={() =>
                void runCloudAction(async () => {
                  const grid = terrain.grid;
                  if (!grid) throw new Error('no landscape to convert — generate one first');
                  const [min, max] = landscapeCloudRange(
                    useSceneStore.getState().document,
                    [terrain.minElevation, terrain.maxElevation],
                    terrain.stretchApplied || terrain.stretchPreview !== null,
                  );
                  await applyLandscapeCloud(grid, min, max);
                  return null;
                })
              }
            >
              Landscape → Cloud
            </Button>
          </Row>
          <Note>
            Import image… is a port extra: it reads an ordinary picture and turns its luminance into
            density. Load .CLD… keeps the renderer's raw 64 KiB read.
          </Note>
          {cloudStatus.error ? <Note role="alert">{cloudStatus.error}</Note> : null}
          {cloudStatus.note ? <Note>Loaded {cloudStatus.note}</Note> : null}
          <Field
            label="Cloud size"
            help="Feature divisor for a generated pattern; smaller means larger clouds. Choosing a size generates a new pattern."
          >
            <Row role="group" aria-label="Cloud size">
              {CLOUD_SIZES.map((size) => (
                <Button
                  key={size.label}
                  size="sm"
                  title={size.help}
                  active={settings.cloud_size === size.value}
                  disabled={cloudStatus.busy}
                  onClick={() => {
                    apply({ cloud_size: size.value });
                    regenerate(size.value, cloudSeed);
                  }}
                >
                  {size.label}
                </Button>
              ))}
            </Row>
          </Field>
          <Field
            label="Seed"
            help="Seed of the generated cloud pattern (the renderer's startup pattern uses 123456). Entering a seed generates its clouds; Randomize picks a new seed and generates."
          >
            <Row>
              <NumberField
                value={cloudSeed}
                min={0}
                max={CLOUD_SEED_MAX}
                step={1}
                width={96}
                ariaLabel="Cloud seed"
                disabled={cloudStatus.busy}
                onChange={changeSeed}
              />
              <Button
                size="sm"
                disabled={cloudStatus.busy}
                onClick={() => changeSeed(randomCloudSeed())}
              >
                Randomize
              </Button>
            </Row>
          </Field>
          <Field label="Coverage" help="Fraction of the sky covered, 0–100 %.">
            <SliderNumber
              value={settings.cloud_coverage}
              dataParam="cloud_coverage"
              min={0}
              max={100}
              width={52}
              unit="%"
              sliderAriaLabel="Coverage slider"
              ariaLabel="Coverage"
              onChange={(value) => apply({ cloud_coverage: value }, 'coverage')}
            />
          </Field>
          <Field label="Edge sharpness" help="Hardness of the cloud edges, 0–100.">
            <SliderNumber
              value={settings.cloud_sharpness}
              dataParam="cloud_sharpness"
              min={0}
              max={100}
              width={52}
              sliderAriaLabel="Edge sharpness slider"
              ariaLabel="Edge sharpness"
              onChange={(value) => apply({ cloud_sharpness: value }, 'sharpness')}
            />
          </Field>
          <Field
            label="Altitude"
            inline
            help="Height of the cloud layer. Clouds draw behind the terrain below it and over it above."
          >
            <NumberField
              value={settings.cloud_altitude}
              dataParam="cloud_altitude"
              step={100}
              unit="m"
              ariaLabel="Cloud altitude"
              onChange={(value) => apply({ cloud_altitude: Math.round(value) }, 'altitude')}
            />
          </Field>
          <EnhancedSwitch id="cloudDetail" label="Cloud detail" />
          <EnhancedSwitch id="volumetricClouds" label="Volumetric clouds" />
          {volumetricClouds && (
            <>
              <Field
                label="Thickness"
                help="Volumetric clouds: depth of the cloud layer above its altitude. The clouds are lit by the sun and the sky and shade the terrain. 0 keeps the flat layer. Enhanced features."
              >
                <NumberField
                  value={settings.cloud_thickness}
                  dataParam="cloud_thickness"
                  min={0}
                  max={10000}
                  step={100}
                  unit="m"
                  ariaLabel="Cloud thickness"
                  onChange={(value) =>
                    apply(
                      { cloud_thickness: Math.min(10000, Math.max(0, value)) },
                      'cloud-thickness',
                    )
                  }
                />
              </Field>
              <Field
                label="Density"
                help="Volumetric clouds: optical density (1 is a fair-weather cumulus). Lower is wispier, higher darker. Enhanced features."
              >
                <NumberField
                  value={settings.cloud_density}
                  dataParam="cloud_density"
                  min={0.05}
                  max={10}
                  step={0.1}
                  ariaLabel="Cloud density"
                  onChange={(value) =>
                    apply({ cloud_density: Math.min(10, Math.max(0.05, value)) }, 'cloud-density')
                  }
                />
              </Field>
            </>
          )}
          <Field label="Edge brightness" help="Brightness of the cloud lining, 0–100.">
            <SliderNumber
              value={settings.cloud_edge_brightness}
              dataParam="cloud_edge_brightness"
              min={0}
              max={100}
              width={52}
              sliderAriaLabel="Edge brightness slider"
              ariaLabel="Edge brightness"
              onChange={(value) => apply({ cloud_edge_brightness: value }, 'edge-brightness')}
            />
          </Field>
          <Field
            label="Fractal detail"
            help="Fractal detail added to the clouds: the recursion depth cap. 0 is off (CloudTextureOff); 6 is the renderer's CloudTextureOn. Higher values subdivide the nearest cloud cells further, down to the 11 px screen-size threshold. With Volumetric clouds on it also breaks their surface into finer billows (0 is smooth, 10 the most ragged)."
          >
            <SliderNumber
              value={settings.cloud_detail[0]}
              min={0}
              max={CLOUD_DETAIL_MAX}
              width={52}
              sliderAriaLabel="Cloud fractal detail slider"
              ariaLabel="Cloud fractal detail"
              onChange={(value) =>
                apply(
                  {
                    cloud_detail: [
                      value,
                      // CloudTextureOn's threshold, unless the scene already
                      // carries a custom one; off leaves the stored one.
                      settings.cloud_detail[1] > 0 ? settings.cloud_detail[1] : 11,
                    ],
                  },
                  'cloud-detail',
                )
              }
            />
          </Field>
          <Field label="Cloud colour" help="Colour of the cloud layer (slot 0x4c).">
            <ColorSlot
              color={rgbToHex(cloudColour)}
              slot={SKY_COLOUR_SLOTS.clouds}
              ariaLabel="Cloud colour"
              onChange={(value) => setSlotColour(SKY_COLOUR_SLOTS.clouds, hexToRgb(value))}
            />
          </Field>
        </Group>
      </Stack>

      <SkyAttributesDialog
        open={attributesOpen}
        onClose={() => setAttributesOpen(false)}
        onOpenColourEditor={() => {
          setAttributesOpen(false);
          useMaterialUi.getState().openPanel({ page: 'sky' });
        }}
      />
    </>
  );
}
