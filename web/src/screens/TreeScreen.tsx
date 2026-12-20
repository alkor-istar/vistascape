/**
 * Tree screen (docs/user-guide.md, docs/parameters.md §Trees): the master
 * switch, 2D/3D drawing with the 3D detail level and branch bending, the two
 * derived averages, the tree line, the four leaf colours and the two original
 * dialogs — the Tree Control Panel (per-zone species, density, size, leaves)
 * and the 2D tree texture dialog (the shared texture picker's tree group).
 *
 * Two things this screen must not do:
 *
 *  - **Derive the per-zone type list from the masks.** The list is real
 *    document state (`document.trees.zoneLists`); only a mask edit rebuilds it
 *    (`trees/treeTypes.ts`). The master switch writes `settings.trees` alone,
 *    which is what keeps the renderer's `TreeNone` + `TreeOn` behaviour.
 *  - **Store the averages.** "Average tree size/density" are derived
 *    (`treeMeans`); editing one rescales the four per-type/per-zone values.
 */
import {
  isEnhancedToggleOn,
  useFeatureSettings,
  type EnhancedToggleId,
} from '@/app/featureSettings';
import { useState } from 'react';

import { Button, ColorSlot, Field, NumberField, Stack } from '@/app/ui';
import { selectColours, selectSettings, useSceneStore } from '@/scene/store';
import { useUiStore } from '@/scene/uiState';

import { useMaterialUi } from '@/scene/materialUiState';
import {
  Group,
  GroupTitle,
  Note,
  Row,
  SliderNumber,
  applySettings as apply,
  EnhancedSwitch,
} from './shared';
import { hexToRgb, rgbToHex, setSlotColour } from './sky/colours';
import { TREE_DETAILS, TREE_SPECIES, rescaleToMean, treeMeansOf } from './trees/treeTypes';
import { TreeTextureDialog } from './trees/TreeTextureDialog';
import { TreeTypesDialog } from './trees/TreeTypesDialog';

export function TreeScreen() {
  const settingsEnhanced = useFeatureSettings();
  const on = (id: EnhancedToggleId): boolean => isEnhancedToggleOn(settingsEnhanced, id);
  const settings = useSceneStore(selectSettings);
  const colours = useSceneStore(selectColours);
  const placement = useUiStore((state) => state.placement);
  const togglePlacement = useUiStore((state) => state.togglePlacement);
  const [typesOpen, setTypesOpen] = useState(false);
  const [texturesOpen, setTexturesOpen] = useState(false);

  const [meanDensity, meanSize] = treeMeansOf(settings.tree_density, settings.tree_size);

  /** Write all four per-type values (the GUI's single bending field). */
  const setBend = (value: number, coalesce?: string): void => {
    apply({ tree_bend: [value, value, value, value] }, coalesce);
  };

  return (
    <>
      <Stack gap={8}>
        <Note>
          Trees are placed per colour-map cell from the tree-zone masks and drawn as 2D blade fans
          or 3D fractal trees. Only cells below the tree line and inside an under-tree band grow
          one; the population follows the masks, not the average fields.
        </Note>

        <Group>
          <GroupTitle>Trees</GroupTitle>
          <Field
            label="Draw as"
            help="Off: no trees (the per-zone types are kept, so switching back plants the same species). 2D: procedural flat blade fans. 3D: recursive fractal branches with the detail level and bending below."
          >
            <Row role="group" aria-label="Draw as">
              <Button
                size="sm"
                active={settings.trees === 0}
                aria-pressed={settings.trees === 0}
                onClick={() => apply({ trees: 0 })}
              >
                Off
              </Button>
              <Button
                size="sm"
                active={settings.trees !== 0 && settings.tree_3d === 0}
                aria-pressed={settings.trees !== 0 && settings.tree_3d === 0}
                onClick={() => apply({ trees: 1, tree_3d: 0 })}
              >
                2D
              </Button>
              <Button
                size="sm"
                active={settings.trees !== 0 && settings.tree_3d !== 0}
                aria-pressed={settings.trees !== 0 && settings.tree_3d !== 0}
                onClick={() => apply({ trees: 1, tree_3d: 1 })}
              >
                3D
              </Button>
            </Row>
          </Field>
          <Field
            label="3D detail"
            help="3D tree detail level; it adds to the distance-based depth, so it only matters in 3D."
          >
            <Row role="group" aria-label="3D detail">
              {TREE_DETAILS.map((detail) => (
                <Button
                  key={detail.id}
                  size="sm"
                  title={detail.help}
                  active={settings.tree_detail === detail.value}
                  aria-pressed={settings.tree_detail === detail.value}
                  aria-label={`3D detail ${detail.help}`}
                  onClick={() => apply({ tree_detail: detail.value })}
                >
                  {detail.label}
                </Button>
              ))}
            </Row>
          </Field>
          <Field
            label="3D branch bending"
            help="How bent the 3D branches are, 0–100. The renderer sets all four species to the same value from this field. Classic rendering reproduces the original's very subtle bending; the Enhanced Visible branch bending switch makes it clearly visible."
          >
            <SliderNumber
              value={settings.tree_bend[0] ?? 0}
              min={0}
              max={100}
              width={56}
              sliderAriaLabel="3D branch bending slider"
              ariaLabel="3D branch bending"
              onChange={(value) => setBend(value, 'tree-bend')}
              onNumberChange={(value) => setBend(Math.round(value), 'tree-bend')}
            />
          </Field>
          <Row>
            <Field
              label="Average tree size"
              help="Mean of the four per-type sizes (m). Editing it rescales all four, keeping their ratios."
            >
              <NumberField
                value={meanSize}
                min={1}
                step={1}
                unit="m"
                ariaLabel="Average tree size"
                onChange={(value) =>
                  apply({
                    tree_size: rescaleToMean(settings.tree_size, Math.max(1, Math.round(value))),
                  })
                }
              />
            </Field>
            <Field
              label="Average tree density"
              help="Mean of the four per-zone densities. The per-cell chance is density/256 and saturates at 256 (0 draws no trees); with Poisson placement, a zone above 256 grows about density/256 trees per cell."
            >
              <NumberField
                value={meanDensity}
                min={0}
                step={1}
                ariaLabel="Average tree density"
                onChange={(value) =>
                  apply({
                    tree_density: rescaleToMean(
                      settings.tree_density,
                      Math.max(0, Math.round(value)),
                    ),
                  })
                }
              />
            </Field>
          </Row>
        </Group>

        <Group>
          <GroupTitle>Types, sizes and leaves</GroupTitle>
          <Note>
            Which species grow in each elevation zone, their sizes, densities and 3D leaves live in
            the Tree Control Panel.
          </Note>
          <Row>
            <Button onClick={() => setTypesOpen(true)}>Tree types…</Button>
          </Row>
        </Group>

        <Group>
          <GroupTitle>Tree line</GroupTitle>
          <Row>
            <Field
              label="Tree line"
              help="Altitude above which no cell grows a tree (and tree colours stop). Shared with the Terrain screen."
            >
              <NumberField
                value={settings.tree_line}
                dataParam="tree_line"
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
          </Row>
        </Group>

        {settingsEnhanced.enhanced ? (
          <Group>
            <GroupTitle>Enhanced vegetation</GroupTitle>
            <EnhancedSwitch id="poissonTrees" label="Poisson tree placement" />
            <EnhancedSwitch id="ecologicalTrees" label="Ecological placement" />
            <EnhancedSwitch id="treeWind" label="Tree wind" />
            <EnhancedSwitch id="treeBending" label="Visible branch bending" />
            <EnhancedSwitch id="treeImpostors" label="Tree impostors" />
            {on('ecologicalTrees') ? (
              <Row>
                {(
                  [
                    [
                      'Moisture weight',
                      0,
                      0,
                      1,
                      0.05,
                      '',
                      'How much dry ground (ridges, convex slopes; from the terrain analysis wetness) thins the forest. 0 ignores moisture.',
                    ],
                    [
                      'Max slope',
                      1,
                      1,
                      90,
                      1,
                      'deg',
                      'Trees thin out above half this slope and vanish at it; 90 turns the slope limit off.',
                    ],
                    [
                      'Aspect bias',
                      2,
                      -1,
                      1,
                      0.05,
                      '',
                      'Positive favours north-facing slopes (thins the south-facing ones), negative the reverse.',
                    ],
                  ] as const
                ).map(([label, index, min, max, step, unit, help]) => (
                  <Field key={label} label={label} inline help={help}>
                    <NumberField
                      value={settings.tree_ecology[index] ?? 0}
                      min={min}
                      max={max}
                      step={step}
                      width={64}
                      unit={unit || undefined}
                      ariaLabel={`Tree ecology ${label.toLowerCase()}`}
                      onChange={(value) => {
                        const tree_ecology = [...settings.tree_ecology] as [number, number, number];
                        tree_ecology[index] = value;
                        apply({ tree_ecology }, `tree-ecology-${index}`);
                      }}
                    />
                  </Field>
                ))}
              </Row>
            ) : null}
            {on('treeWind') ? (
              <Row>
                {(
                  [
                    ['Wind', 0, 0, 40, 0.5, 'm/s', 'Wind speed; 0 keeps the trees still.'],
                    [
                      'Wind direction',
                      1,
                      0,
                      360,
                      5,
                      'deg',
                      'Where the wind blows toward, counter-clockwise from north like the sun azimuth.',
                    ],
                    ['Gust', 2, 0, 1, 0.05, '', 'Slow gusts that travel across the landscape.'],
                  ] as const
                ).map(([label, index, min, max, step, unit, help]) => (
                  <Field key={label} label={label} inline help={help}>
                    <NumberField
                      value={settings.wind[index] ?? 0}
                      min={min}
                      max={max}
                      step={step}
                      width={64}
                      unit={unit || undefined}
                      ariaLabel={`Tree ${label.toLowerCase()}`}
                      onChange={(value) => {
                        const wind = [...settings.wind] as [number, number, number];
                        wind[index] = value;
                        apply({ wind }, `tree-wind-${index}`);
                      }}
                    />
                  </Field>
                ))}
              </Row>
            ) : null}
            <Note>
              Enhanced features: ecological placement thins the forest on dry, steep or unfavourably
              facing ground and toward the top of the forest band (it needs Poisson placement and
              keeps the overall density); wind sways the trees (stills show time 0, animations
              move); far trees in the preview draw as baked 3D impostors. Classic rendering ignores
              these settings.
            </Note>
          </Group>
        ) : null}

        <Group>
          <GroupTitle>Tree colours</GroupTitle>
          <Row>
            {TREE_SPECIES.map((species) => (
              <Field key={species.id} label={`${species.label} colour`}>
                <ColorSlot
                  color={rgbToHex(colours.slots[species.leafSlot]?.rgb ?? [0, 0, 0])}
                  slot={species.leafSlot}
                  ariaLabel={`${species.label} leaf colour`}
                  onChange={(value) => setSlotColour(species.leafSlot, hexToRgb(value))}
                />
              </Field>
            ))}
          </Row>
          <Row>
            <Button onClick={() => useMaterialUi.getState().openPanel({ page: 'tree' })}>
              Tree colours…
            </Button>
          </Row>
        </Group>

        <Group>
          <GroupTitle>2D tree textures</GroupTitle>
          <Note data-testid="tree-textures-note">
            One image per species for the 2D billboards. Without a species texture 2D trees draw
            their procedural blade fans, exactly as the renderer does when no texture is loaded.
          </Note>
          <Row>
            <Button onClick={() => setTexturesOpen(true)}>2D textures…</Button>
          </Row>
        </Group>
      </Stack>

      <TreeTypesDialog open={typesOpen} onClose={() => setTypesOpen(false)} />
      <TreeTextureDialog open={texturesOpen} onClose={() => setTexturesOpen(false)} />
    </>
  );
}
