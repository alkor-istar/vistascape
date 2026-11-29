/**
 * Water screen (docs/user-guide.md): the sea level, the river/lake tools,
 * the wave block (on/off, length, amplitude, speed, direction) and the water
 * colours.
 *
 * The renderer is a single window with a "Water features" panel: two full-width
 * Create river / Create lake buttons, Set sea level + the Sea level field, the
 * Waves On/Off button with Wave length / amplitude / speed and the Wave
 * direction dial, and the Colors / Textures buttons. VistaScape keeps that order
 * in one panel and replaces the polar "Select wave source" dialog with the
 * compass dial (`wave/direction.ts`), which shows the needle the renderer's
 * dial draws and stores the same `wave_source` value.
 *
 * Every control writes the document through the store, so the preview
 * re-renders and the edit is undoable. The sea level and the waves are
 * non-destructive: the grid is re-derived with the level
 * applied and the waves displace the mesh at render time. Textures… opens the
 * shared texture picker on the water group, the same dialog the Texture screen
 * shows (docs/user-guide.md "Actions & dialogs").
 */
import { useState } from 'react';
import styled from 'styled-components';

import { Button, Field, NumberField, Panel, Stack } from '@/app/ui';
import { selectSettings, useSceneStore } from '@/scene/store';
import { setSeaLevel } from '@/scene/terrainRuntime';
import { useUiStore } from '@/scene/uiState';
import { wavePhasePercent, useWaveField } from '@/scene/waterField';

import { ColourEditorDialog } from './colours/ColourEditorDialog';
import {
  FlagToggle,
  Group,
  GroupTitle,
  Note,
  SliderNumber,
  applySettings as apply,
} from './shared';
import { TexturePickerDialog } from './texture/TexturePickerDialog';
import { textureGroup } from './texture/textureSlots';
import { WaterToolPrompts } from './topo/WaterToolPrompts';
import { WaveDirectionDial } from './water/WaveDirectionDial';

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
  flex: 1 1 160px;
`;

/** Wave length/amplitude/speed slider ceilings (the renderer's fields are unbounded). */
const WAVE_SLIDER_MAX = { length: 500, amplitude: 300, speed: 100 } as const;

/** The Texture screen's water group: the same definition, so the two screens cannot drift. */
const WATER_TEXTURE_GROUP = textureGroup('water');

export function WaterScreen() {
  const settings = useSceneStore(selectSettings);
  const placement = useUiStore((state) => state.placement);
  const togglePlacement = useUiStore((state) => state.togglePlacement);
  const field = useWaveField();
  const [colourEditorOpen, setColourEditorOpen] = useState(false);
  const [texturePickerOpen, setTexturePickerOpen] = useState(false);

  const phase = field.field ? (field.field.phi * 100) / (Math.PI * 2) : wavePhasePercent();

  return (
    <Panel title="Water">
      <Stack gap={8}>
        <Note>
          Sea level sinks the landscape and fills everything below it with water; the wave block
          shapes the water surface. Both are live — changing them re-renders the preview without
          regenerating the terrain.
        </Note>

        <Group>
          <GroupTitle>Rivers, lakes and the sea</GroupTitle>
          <Row>
            <Column>
              <Button
                active={placement === 'river'}
                onClick={() => togglePlacement('river')}
                title="Create a river by clicking on the topo map: it runs downhill to the edge or to water."
              >
                Create river
              </Button>
              <Button
                active={placement === 'lake'}
                onClick={() => togglePlacement('lake')}
                title="Create a lake by clicking on the topo map: asks for the lake level (default: the clicked height)."
              >
                Create lake
              </Button>
            </Column>
            <Column>
              <Button
                active={placement === 'sea-level'}
                onClick={() => togglePlacement('sea-level')}
                title="Sink the landscape by clicking on the topo map: the clicked height is added to the sea level."
              >
                Set sea level
              </Button>
              <Field
                label="Sea level"
                help="Sink the landscape by this many metres (world metres; the raw grid takes round(sea / vertical scale)). Applied to the derived grid, so the raw elevations are never edited; like the renderer, a change asks to erase old rivers/lakes/seas (when there are any) and to accept the new sea, then lowers the camera and the target and recomputes the tree and snow lines."
              >
                <NumberField
                  value={settings.sea_level}
                  step={1}
                  width={80}
                  unit="m"
                  ariaLabel="Sea level"
                  onChange={(value) =>
                    void setSeaLevel(value, { shiftCamera: true, coalesce: 'sea-level' })
                  }
                />
              </Field>
            </Column>
          </Row>
          <Note>
            Create river / Create lake / Set sea level arm a topo-map tool: click the map to apply
            it. Click the button again to disarm.
          </Note>
        </Group>

        <Group>
          <GroupTitle>Waves</GroupTitle>
          <Field
            label="Waves"
            inline
            help="Displace the water surface with the wave function (docs/architecture.md)."
          >
            <FlagToggle value={settings.waves} onChange={(waves) => apply({ waves })} />
          </Field>
          <Row>
            <Column>
              <Field
                label="Wave length"
                help="Distance from one crest to the next, in metres. It also scales the wave height (amplitude is a percentage of the length)."
              >
                <SliderNumber
                  value={settings.wave_length}
                  sliderValue={Math.min(settings.wave_length, WAVE_SLIDER_MAX.length)}
                  min={1}
                  max={WAVE_SLIDER_MAX.length}
                  unbounded
                  width={64}
                  sliderAriaLabel="Wave length slider"
                  ariaLabel="Wave length"
                  onChange={(value) => apply({ wave_length: value }, 'wave-length')}
                />
              </Field>
              <Field label="Wave amplitude" help="Wave height as a percentage of the length.">
                <SliderNumber
                  value={settings.wave_amplitude}
                  sliderValue={Math.min(settings.wave_amplitude, WAVE_SLIDER_MAX.amplitude)}
                  min={0}
                  max={WAVE_SLIDER_MAX.amplitude}
                  unbounded
                  width={64}
                  unit="%"
                  sliderAriaLabel="Wave amplitude slider"
                  ariaLabel="Wave amplitude"
                  onChange={(value) => apply({ wave_amplitude: value }, 'wave-amplitude')}
                />
              </Field>
              <Field
                label="Wave speed"
                help="Frames per wave cycle: every completed render advances the phase by 100 / speed percent."
              >
                <SliderNumber
                  value={settings.wave_speed}
                  sliderValue={Math.min(settings.wave_speed, WAVE_SLIDER_MAX.speed)}
                  min={1}
                  max={WAVE_SLIDER_MAX.speed}
                  unbounded
                  width={64}
                  sliderAriaLabel="Wave speed slider"
                  ariaLabel="Wave speed"
                  onChange={(value) => apply({ wave_speed: value }, 'wave-speed')}
                />
              </Field>
            </Column>
            <Column>
              <WaveDirectionDial
                value={settings.wave_source}
                onChange={(value) => apply({ wave_source: value }, 'wave-source')}
              />
            </Column>
          </Row>
          <Field
            label="Phase"
            help="Animation state, not a user field: it advances by 100 / wave speed after every completed render (docs/architecture.md rule 5)."
          >
            <NumberField
              value={Math.round(phase * 10) / 10}
              step={1}
              width={72}
              unit="%"
              ariaLabel="Wave phase"
              disabled
              onChange={() => {}}
            />
          </Field>
        </Group>

        <Group>
          <GroupTitle>Water materials</GroupTitle>
          <Row>
            <Button onClick={() => setColourEditorOpen(true)}>Colours…</Button>
            <Button onClick={() => setTexturePickerOpen(true)}>Textures…</Button>
          </Row>
          <Note>
            Water 1–5 are picked per leaf triangle by its tilt — water1 on flat water, water5 on
            waterfalls — and Beach marks the shore ring the sea level creates. Textures… opens the
            same water dialog as the Texture screen; each slot also carries its Deformation.
          </Note>
        </Group>
      </Stack>

      <ColourEditorDialog
        open={colourEditorOpen}
        initialPage="water"
        onClose={() => setColourEditorOpen(false)}
      />

      {texturePickerOpen ? (
        <TexturePickerDialog
          open
          group={WATER_TEXTURE_GROUP}
          onClose={() => setTexturePickerOpen(false)}
        />
      ) : null}

      {/* The sea-level field asks the same confirmations the topo map does. */}
      <WaterToolPrompts />
    </Panel>
  );
}
