/**
 * Texture screen (docs/user-guide.md): blend and Gouraud colouring and the
 * five texture-map dialogs. The 3D surface detail controls live on the Shading
 * screen.
 *
 * Two things this screen must not do:
 *
 *  - **Grow a mapping-enable flag.** A slot is textured iff it has a file
 *    (rule 3); the dialogs only ever add or remove a `TextureRef`.
 *
 * The mode half of `texture_mode_level` is kept as stored wherever it is
 * edited: the renderer never reads it (rule 6), but the file and the scripts
 * do.
 */
import { useState } from 'react';

import { Button, Field, Stack, Toggle } from '@/app/ui';
import type { RoleFilter } from '@/scene/materialRoles';
import { useMaterialUi } from '@/scene/materialUiState';
import { selectSettings, useSceneStore } from '@/scene/store';
import { useUiStore } from '@/scene/uiState';

import { FlagToggle, Group, GroupTitle, Note, applySettings as apply } from './shared';
import { TexturePickerDialog } from './texture/TexturePickerDialog';
import { TEXTURE_GROUPS, type TextureGroupId } from './texture/textureSlots';

/** The Materials role each texture group's slots belong to. */
const TEXTURE_GROUP_ROLES: Record<TextureGroupId, RoleFilter> = {
  sky: 'sky',
  house: 'houses',
  tree: 'trees',
  ground: 'terrain',
  water: 'water',
};

export function TextureScreen() {
  const settings = useSceneStore(selectSettings);
  const embedTextures = useUiStore((state) => state.embedTextures);
  const setEmbedTextures = useUiStore((state) => state.setEmbedTextures);
  const [openGroup, setOpenGroup] = useState<TextureGroupId | null>(null);

  const openGroupDefinition = TEXTURE_GROUPS.find((group) => group.id === openGroup) ?? null;

  return (
    <>
      <Stack gap={8}>
        <Note>
          The texture maps below are projected onto the terrain from above; a slot is textured as
          soon as it has a file. Both colouring flags and the maps are live: the preview re-renders
          on every change.
        </Note>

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
              <div key={group.id} style={{ display: 'flex', gap: 4 }}>
                <Button style={{ flex: '1 1 auto' }} onClick={() => setOpenGroup(group.id)}>
                  {group.button}
                </Button>
                <Button
                  title="Edit these slots (colour, attributes and texture) in the Materials panel"
                  aria-label={`Edit ${group.button} in the Materials panel`}
                  onClick={() =>
                    useMaterialUi.getState().openPanel({ role: TEXTURE_GROUP_ROLES[group.id] })
                  }
                >
                  Materials…
                </Button>
              </div>
            ))}
          </Stack>
        </Group>
      </Stack>

      {openGroupDefinition ? (
        <TexturePickerDialog open group={openGroupDefinition} onClose={() => setOpenGroup(null)} />
      ) : null}
    </>
  );
}
