/**
 * Terrain screen (docs/user-guide.md): tree/snow line, boundary
 * roughness, the valley term, cliffs and stratified cliffs, and the stacking
 * direction picker.
 *
 * The colour map is recomputed when any of these change (`scene/colorMaps.ts`);
 * the strata direction is stored as the unit vector the renderer saves
 * (`strata_dir = (−cos D·sin A, cos D·cos A, sin D)`).
 */
import { useState } from 'react';

import { Button, Field, NumberField, Panel, PolarPicker, Stack, Toggle } from '@/app/ui';
import { selectSettings, useSceneStore } from '@/scene/store';
import { useUiStore } from '@/scene/uiState';

import { ColourEditorDialog } from './colours/ColourEditorDialog';
import { FlagToggle, Group, GroupTitle, Note, Row, applySettings as apply } from './shared';
import { strataAngles, strataVector } from './terrain/strataDirection';

export function TerrainScreen() {
  const settings = useSceneStore(selectSettings);
  const placement = useUiStore((state) => state.placement);
  const togglePlacement = useUiStore((state) => state.togglePlacement);
  const [coloursOpen, setColoursOpen] = useState(false);
  const [colourPage, setColourPage] = useState<'ground' | 'cliff'>('ground');
  const angles = strataAngles(settings.strata_dir);

  const openColours = (page: 'ground' | 'cliff'): void => {
    setColourPage(page);
    setColoursOpen(true);
  };

  return (
    <Panel title="Terrain">
      <Stack gap={8}>
        <Note>
          Colours by altitude and slope. The tree and snow lines are noisy bands: boundary roughness
          jitters each cell&apos;s effective elevation by up to ±253 m at the default.
        </Note>

        <Group>
          <GroupTitle>Altitude bands</GroupTitle>
          <Row>
            <Field label="Tree line" help="Altitude above which tree colours stop.">
              <NumberField
                value={settings.tree_line}
                step={1}
                unit="m"
                ariaLabel="Tree line"
                onChange={(value) => apply({ tree_line: value }, 'tree-line')}
              />
            </Field>
            <Button
              size="sm"
              active={placement === 'tree-line'}
              onClick={() => togglePlacement('tree-line')}
            >
              Set from map
            </Button>
            <Field label="Snow line" help="Altitude above which snow colours are used.">
              <NumberField
                value={settings.snow_line}
                step={1}
                unit="m"
                ariaLabel="Snow line"
                onChange={(value) => apply({ snow_line: value }, 'snow-line')}
              />
            </Field>
            <Button
              size="sm"
              active={placement === 'snow-line'}
              onClick={() => togglePlacement('snow-line')}
            >
              Set from map
            </Button>
          </Row>
          <Field
            label="Boundary roughness"
            help="Dither: the jitter amplitude of the tree/snow boundaries (0 = clean lines)."
          >
            <NumberField
              value={settings.dither}
              min={0}
              max={255}
              step={1}
              ariaLabel="Boundary roughness"
              onChange={(value) => apply({ dither: value }, 'dither')}
            />
          </Field>
        </Group>

        <Group>
          <GroupTitle>Valley effect</GroupTitle>
          <FlagToggle
            value={settings.valley_effect}
            onChange={(valley_effect) => apply({ valley_effect })}
          />
          <Row>
            <Field label="Width" help="Width of the valley effect (m).">
              <NumberField
                value={settings.valley_width}
                min={0}
                step={1}
                unit="m"
                ariaLabel="Valley width"
                onChange={(value) => apply({ valley_width: value }, 'valley-width')}
              />
            </Field>
            <Field label="Strength" help="Strength of the valley effect.">
              <NumberField
                value={settings.valley_strength}
                min={0}
                step={1}
                ariaLabel="Valley strength"
                onChange={(value) => apply({ valley_strength: value }, 'valley-strength')}
              />
            </Field>
          </Row>
          <Note>
            Snow descends and trees ascend into valleys: the term samples the elevation over the
            valley width and shifts the tree/snow tests by it (kernel colour map and leaf picker,
            byte-exact against the renderer).
          </Note>
        </Group>

        <Group>
          <GroupTitle>Cliffs</GroupTitle>
          <FlagToggle value={settings.cliffs} onChange={(cliffs) => apply({ cliffs })} />
          <Row>
            <Field label="Threshold" help="Facet tilt above which cliff colours apply (degrees).">
              <NumberField
                value={settings.cliff_threshold}
                min={0}
                max={90}
                step={1}
                unit="°"
                ariaLabel="Cliff threshold"
                onChange={(value) => apply({ cliff_threshold: value }, 'cliff-threshold')}
              />
            </Field>
            <Toggle
              label="Stratified cliffs"
              checked={settings.cliff_strata === 2}
              onChange={(checked) => apply({ cliff_strata: checked ? 2 : 1 })}
            />
          </Row>
          <Row>
            <Field label="Strata thickness" help="Average thickness of the strata bands (m).">
              <NumberField
                value={settings.cliff_strata_thickness}
                min={1}
                step={1}
                unit="m"
                ariaLabel="Strata thickness"
                onChange={(value) => apply({ cliff_strata_thickness: value }, 'strata-thickness')}
              />
            </Field>
            <Field label="Strata warp" help="Deformation of the strata bands (100 = nominal).">
              <NumberField
                value={settings.cliff_strata_warp}
                min={0}
                step={1}
                ariaLabel="Strata warp"
                onChange={(value) => apply({ cliff_strata_warp: value }, 'strata-warp')}
              />
            </Field>
          </Row>
          <Field
            label="Stacking direction"
            help="Normal of the strata planes; the centre is horizontal layers (0, 0, 1)."
          >
            <Row>
              <PolarPicker
                declination={angles.declination}
                azimuth={angles.azimuth}
                ariaLabel="Strata stacking direction"
                caption={`decl ${angles.declination}° / az ${angles.azimuth}°`}
                onChange={(declination, azimuth) =>
                  apply({ strata_dir: strataVector(declination, azimuth) }, 'strata-dir')
                }
              />
              <Note>{settings.strata_dir.map((value) => value.toFixed(3)).join(', ')}</Note>
            </Row>
          </Field>
        </Group>

        <Row>
          <Button onClick={() => openColours('ground')}>Colors…</Button>
          <Button onClick={() => openColours('cliff')}>Cliff colors…</Button>
        </Row>
      </Stack>
      <ColourEditorDialog
        open={coloursOpen}
        initialPage={colourPage}
        onClose={() => setColoursOpen(false)}
      />
    </Panel>
  );
}
