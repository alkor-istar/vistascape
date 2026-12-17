/**
 * Shading screen (docs/user-guide.md): the 3D surface detail group (the
 * subdivision level with its two roughness gains, horizontal deformation, the
 * Enhanced-only smooth shading flag and smooth surface sliders), then the tree/snow line, boundary
 * roughness, the valley term, cliffs and stratified cliffs, the stacking
 * direction picker and the Enhanced-only material blending group.
 *
 * The colour map is recomputed when any of these change (`scene/colorMaps.ts`);
 * the strata direction is stored as the unit vector the renderer saves
 * (`strata_dir = (−cos D·sin A, cos D·cos A, sin D)`).
 *
 * The surface detail level must never store its derived values as if they were
 * independent: a level pick writes the level *and* `FrTextureSize`/
 * `FrTextureDepth` (docs/architecture.md rule 6); those two are the terrain
 * quadtree's stop criteria (rule 7), so a level change rewrites them and a
 * script that sets them afterwards wins. The mode half of
 * `texture_mode_level` is kept as stored: the renderer never reads it, but the
 * file and the scripts do.
 */

import {
  isEnhancedToggleOn,
  useFeatureSettings,
  type EnhancedToggleId,
} from '@/app/featureSettings';
import {
  Button,
  Field,
  NumberField,
  PolarPicker,
  SelectField,
  SliderField,
  Stack,
  Toggle,
} from '@/app/ui';
import { textureDetail } from '@/scene/derived';
import { selectSettings, useSceneStore } from '@/scene/store';
import { useUiStore } from '@/scene/uiState';

import { useMaterialUi } from '@/scene/materialUiState';
import {
  EnhancedSwitch,
  FlagToggle,
  Group,
  GroupTitle,
  Note,
  Row,
  applySettings as apply,
} from './shared';
import { MaterialGroup } from './terrain/MaterialGroup';
import { strataAngles, strataVector } from './terrain/strataDirection';

/** The renderer's four buttons plus Ultra (Quality menu / script only). */
const TEXTURE_LEVELS = [
  { value: 0, label: 'Off' },
  { value: 1, label: 'Low' },
  { value: 2, label: 'Medium' },
  { value: 3, label: 'High' },
  { value: 4, label: 'Ultra' },
] as const;

export function TerrainScreen() {
  const settings = useSceneStore(selectSettings);
  const features = useFeatureSettings();
  const on = (id: EnhancedToggleId): boolean => isEnhancedToggleOn(features, id);
  const placement = useUiStore((state) => state.placement);
  const togglePlacement = useUiStore((state) => state.togglePlacement);
  const angles = strataAngles(settings.strata_dir);

  const openColours = (page: 'ground' | 'cliff'): void => {
    useMaterialUi.getState().openPanel({ page });
  };

  /**
   * Writes the level, then the size/depth it derives (docs/architecture.md
   * rule 6), keeping the mode half of `texture_mode_level` as stored.
   */
  const setDetailLevel = (level: number): void => {
    const [size, depth] = textureDetail(level);
    apply({
      texture_mode_level: [settings.texture_mode_level[0], level],
      fractal_texture_size: size,
      fractal_texture_depth: depth,
    });
  };

  /** One component of the `[smoothness, sharpness, steep]` triple; a drag is one undo step. */
  const setSurface = (index: 0 | 1 | 2, value: number): void => {
    const next: [number, number, number] = [...settings.surface_smoothness];
    next[index] = Math.min(1, Math.max(0, value));
    apply({ surface_smoothness: next }, 'surface-smoothness');
  };

  return (
    <>
      <Stack gap={8}>
        <Group>
          <GroupTitle>3D surface detail</GroupTitle>
          <Field
            label="3D surface detail"
            help="Fractal surface detail level. It also sets the terrain subdivision size and depth (Off 32000/0, Low 20/4, Medium 15/6, High 10/8, Ultra 7/8); the altitude/shade mode is stored but never used."
          >
            <SelectField
              value={settings.texture_mode_level[1]}
              options={TEXTURE_LEVELS}
              ariaLabel="3D surface detail"
              onChange={setDetailLevel}
            />
          </Field>
          <Row>
            <Field
              label="Large scale roughness"
              help="Gain of the surface-detail noise at the coarsest subdivision depth (default 100)."
            >
              <NumberField
                value={settings.texture_large_roughness}
                dataParam="texture_large_roughness"
                step={1}
                ariaLabel="Large scale roughness"
                onChange={(value) => apply({ texture_large_roughness: Math.round(value) })}
              />
            </Field>
            <Field
              label="Small scale roughness"
              help="Gain of the surface-detail noise at the finest subdivision depth (default 50)."
            >
              <NumberField
                value={settings.texture_small_roughness}
                dataParam="texture_small_roughness"
                step={1}
                ariaLabel="Small scale roughness"
                onChange={(value) => apply({ texture_small_roughness: Math.round(value) })}
              />
            </Field>
          </Row>
          <Field
            label="Horizontal deformation"
            help="Jitter the grid vertices sideways, so the mesh breaks into irregular triangles. Unrelated to a texture's Deformation."
          >
            <FlagToggle
              value={settings.horizontal_deformation}
              dataParam="horizontal_deformation"
              ariaLabel="Horizontal deformation"
              onChange={(horizontal_deformation) => apply({ horizontal_deformation })}
            />
          </Field>
          {/* Enhanced-only (File ▸ Settings…): shades from the smooth
              heightfield normal instead of the flat facet normals. The
              renderer also ignores the flag whenever Enhanced is off, so
              Classic and shared scenes are unchanged. */}
          <EnhancedSwitch id="continuousLod" label="Continuous LOD" />
          <EnhancedSwitch id="triplanar" label="Triplanar texturing" />
          <EnhancedSwitch id="nonDestructiveStretch" label="Non-destructive stretch" />
          <EnhancedSwitch id="smoothShading" label="Smooth shading" />
          {on('smoothShading') ? (
            <Field
              label="Smooth shading"
              help="Shade the terrain from smooth per-vertex normals instead of the flat per-triangle facets: the coarse 30 m surface loses its banding and the detail mesh keeps its displaced relief. Enhanced features only."
            >
              <FlagToggle
                value={settings.smooth_shading}
                dataParam="smooth_shading"
                ariaLabel="Smooth shading"
                onChange={(smooth_shading) => apply({ smooth_shading })}
              />
            </Field>
          ) : null}
          {/* Enhanced-only: the smooth sub-cell surface (surface_smoothness,
              render/terrainSurface.ts). Classic ignores the setting. */}
          <EnhancedSwitch id="smoothTerrain" label="Smooth terrain surface" />
          {on('smoothTerrain') ? (
            <>
              <Field
                label="Surface smoothness"
                help="Between grid points the terrain follows a smooth curve through the grid heights instead of straight lines: 0 is the faceted linear surface, 1 the full smooth surface. No height is changed and the surface never rises above its cell's corners. Smooth shading is implied. Enhanced features only."
              >
                <SliderField
                  value={settings.surface_smoothness[0]}
                  min={0}
                  max={1}
                  step={0.05}
                  ariaLabel="Surface smoothness"
                  onChange={(value) => setSurface(0, value)}
                />
              </Field>
              <Field
                label="Peak sharpness"
                help="How peaks and ridges meet at their grid point: 0 rounds them into domes, 1 keeps a sharp crest. Enhanced features only."
              >
                <SliderField
                  value={settings.surface_smoothness[1]}
                  min={0}
                  max={1}
                  step={0.05}
                  ariaLabel="Peak sharpness"
                  onChange={(value) => setSurface(1, value)}
                />
              </Field>
              <Field
                label="Steep-face smoothing"
                help="Damps the surface-detail bumps on faces steeper than 30° (fully at 55°), so cliffs read as smooth sweeping faces: 0 keeps the bumps everywhere. Enhanced features only."
              >
                <SliderField
                  value={settings.surface_smoothness[2]}
                  min={0}
                  max={1}
                  step={0.05}
                  ariaLabel="Steep-face smoothing"
                  onChange={(value) => setSurface(2, value)}
                />
              </Field>
            </>
          ) : null}
        </Group>

        <Note>
          Colours by altitude and slope. The tree and snow lines are noisy bands: boundary roughness
          jitters each cell&apos;s effective elevation by up to ±253 m at the default.
        </Note>

        <Group>
          <GroupTitle>Altitude bands</GroupTitle>
          <Row>
            <Field
              label="Tree line"
              keyable={{ id: 'tree_line' }}
              help="Altitude above which tree colours stop."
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
            <Field
              label="Snow line"
              keyable={{ id: 'snow_line' }}
              help="Altitude above which snow colours are used."
            >
              <NumberField
                value={settings.snow_line}
                dataParam="snow_line"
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
              dataParam="dither"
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
            dataParam="valley_effect"
            onChange={(valley_effect) => apply({ valley_effect })}
          />
          <Row>
            <Field label="Width" help="Width of the valley effect (m).">
              <NumberField
                value={settings.valley_width}
                dataParam="valley_width"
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
                dataParam="valley_strength"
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
                dataParam="cliff_threshold"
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
                dataParam="cliff_strata_thickness"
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
                dataParam="cliff_strata_warp"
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

        {/* Enhanced-only: material splatting (material_rules). */}
        <EnhancedSwitch id="materialSplat" label="Material blending" />
        {on('materialSplat') ? <MaterialGroup /> : null}

        <Row>
          <Button onClick={() => openColours('ground')}>Colors…</Button>
          <Button onClick={() => openColours('cliff')}>Cliff colors…</Button>
        </Row>
      </Stack>
    </>
  );
}
