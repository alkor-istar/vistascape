/**
 * Texture screen (docs/user-guide.md): the 3D surface detail level with
 * its derived subdivision values, the two roughness gains, horizontal
 * deformation, blend and Gouraud, and the five texture-map dialogs.
 *
 * Two things this screen must not do:
 *
 *  - **Store the level's derived values as if they were independent.** The
 *    expected  writes the level *and* `FrTextureSize`/`FrTextureDepth`
 *    (docs/architecture.md rule 6); those two are the terrain quadtree's stop criteria
 *    (rule 7), so a level change rewrites them and a script that sets them
 *    afterwards wins.
 *  - **Grow a mapping-enable flag.** A slot is textured iff it has a file
 *    (rule 3); the dialogs only ever add or remove a `TextureRef`.
 *
 * The mode half of `texture_mode_level` is kept as stored: the renderer never
 * reads it (rule 6), but the file and the scripts do.
 */
import { useState } from 'react';

import { Button, Field, NumberField, Panel, SelectField, Stack, Toggle } from '@/app/ui';
import { textureDetail } from '@/scene/derived';
import { selectSettings, useSceneStore } from '@/scene/store';
import { useUiStore } from '@/scene/uiState';

import { FlagToggle, Group, GroupTitle, Note, Row, applySettings as apply } from './shared';
import { TexturePickerDialog } from './texture/TexturePickerDialog';
import { TEXTURE_GROUPS, type TextureGroupId } from './texture/textureSlots';

/** The renderer's four buttons plus Ultra (Quality menu / script only). */
export const TEXTURE_LEVELS = [
  { value: 0, label: 'Off' },
  { value: 1, label: 'Low' },
  { value: 2, label: 'Medium' },
  { value: 3, label: 'High' },
  { value: 4, label: 'Ultra' },
] as const;

export function TextureScreen() {
  const settings = useSceneStore(selectSettings);
  const embedTextures = useUiStore((state) => state.embedTextures);
  const setEmbedTextures = useUiStore((state) => state.setEmbedTextures);
  const [openGroup, setOpenGroup] = useState<TextureGroupId | null>(null);

  /** : the level, then the size/depth it derives (docs/architecture.md rule 6). */
  const setLevel = (level: number): void => {
    const [size, depth] = textureDetail(level);
    apply({
      texture_mode_level: [settings.texture_mode_level[0], level],
      fractal_texture_size: size,
      fractal_texture_depth: depth,
    });
  };

  const openGroupDefinition = TEXTURE_GROUPS.find((group) => group.id === openGroup) ?? null;

  return (
    <Panel title="Texture">
      <Stack gap={8}>
        <Note>
          3D surface detail subdivides the terrain and adds the surface-detail noise; the texture
          maps below are projected onto it from above. Both are live: the preview re-renders on
          every change.
        </Note>

        <Group>
          <GroupTitle>Surface detail</GroupTitle>
          <Field
            label="3D surface detail"
            help="Fractal surface detail level. It also sets the terrain subdivision size and depth (Off 32000/0, Low 20/4, Medium 15/6, High 10/8, Ultra 7/8); the altitude/shade mode is stored but never used."
          >
            <SelectField
              value={settings.texture_mode_level[1]}
              options={TEXTURE_LEVELS}
              ariaLabel="3D surface detail"
              onChange={setLevel}
            />
          </Field>
          <Row>
            <Field
              label="Large scale roughness"
              help="Gain of the surface-detail noise at the coarsest subdivision depth (default 100)."
            >
              <NumberField
                value={settings.texture_large_roughness}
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
              onChange={(horizontal_deformation) => apply({ horizontal_deformation })}
            />
          </Field>
        </Group>

        <Group>
          <GroupTitle>Colouring</GroupTitle>
          <Field
            label="Blend colors"
            help="Blend the texture with the vertex colour instead of replacing it."
          >
            <FlagToggle value={settings.blend} onChange={(blend) => apply({ blend })} />
          </Field>
          <Field
            label="Gouraud coloring"
            help="Smooth (interpolated) shading instead of the flat per-polygon colour."
          >
            <FlagToggle value={settings.gouraud} onChange={(gouraud) => apply({ gouraud })} />
          </Field>
        </Group>

        <Group>
          <GroupTitle>Texture maps</GroupTitle>
          <Note>
            Each slot takes a bundled map from the install directory (development) or one of your
            own images. A slot is textured as soon as it has a file.
          </Note>
          <Field
            label="Embed texture pixels in .V4S — names-only when off"
            help="The .V4S export carries the pixels, the renderer's “Embed textures” answer, so the scene renders without the texture files."
          >
            <Toggle
              label={embedTextures ? 'On' : 'Off'}
              checked={embedTextures}
              onChange={setEmbedTextures}
            />
          </Field>
          <Stack gap={4}>
            {TEXTURE_GROUPS.map((group) => (
              <Button key={group.id} onClick={() => setOpenGroup(group.id)}>
                {group.button}
              </Button>
            ))}
          </Stack>
        </Group>
      </Stack>

      {openGroupDefinition ? (
        <TexturePickerDialog open group={openGroupDefinition} onClose={() => setOpenGroup(null)} />
      ) : null}
    </Panel>
  );
}
