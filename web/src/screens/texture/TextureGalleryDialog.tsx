/**
 * The bundled-texture gallery, opened by a texture row's `Bundled…` button: the
 * folders of the bundled library as tabs and their maps as thumbnails, so a
 * slot can take any bundled map — not only the ones of its own folder.
 *
 * It is a modal over the texture picker rather than a panel inside it, so the
 * picker keeps its full slot list behind it. `app/ui/Dialog` stacks the two:
 * Escape and an outside click close the gallery alone.
 *
 * Picking a tile writes the slot's names-only reference
 * (`textureFiles.applyBundledTexture`, one undo step) and closes only the
 * gallery, so the picker shows the chosen name straight away.
 */
import { useState } from 'react';
import styled from 'styled-components';

import { Button, Dialog } from '@/app/ui';
import {
  bundledGroupListings,
  bundledTexture,
  bundledTexturesIn,
  bundledTextureUrl,
  normaliseLegacyTextureName,
  type BundledTexture,
} from '@/scene/bundledAssets';
import { selectDocument, useSceneStore } from '@/scene/store';

import { Note } from '../shared';
import { applyBundledTexture } from './textureFiles';
import { textureRefOf } from './textureSlots';

const Folders = styled.div`
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-bottom: 8px;
`;

const Grid = styled.div`
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(96px, 1fr));
  gap: 6px;
  max-height: 46vh;
  overflow: auto;
  padding: 4px;
  border: 1px solid ${({ theme }) => theme.borderDark};
  background: ${({ theme }) => theme.app.panelBackground};
`;

const Tile = styled.button<{ $current: boolean }>`
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: 0;
  padding: 3px;
  border: 1px solid ${({ theme, $current }) => ($current ? theme.app.accent : theme.borderDark)};
  background: ${({ theme }) => theme.material};
  color: ${({ theme }) => theme.canvasText};
  font: inherit;
  text-align: center;
  cursor: pointer;

  &:hover,
  &:focus-visible {
    background: ${({ theme }) => theme.hoverBackground};
  }
`;

const Thumb = styled.img`
  width: 100%;
  height: 76px;
  object-fit: contain;
  background: ${({ theme }) => theme.app.viewportSurround};
`;

const TileName = styled.span`
  font-size: 10px;
  line-height: 1.2;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
`;

const TileSize = styled.span`
  font-size: 9px;
  line-height: 1.2;
  color: ${({ theme }) => theme.app.textMuted};
`;

const Heading = styled.span`
  display: block;
  margin-bottom: 6px;
  font-size: 11px;
  font-weight: bold;
  color: ${({ theme }) => theme.canvasText};
`;

export interface TextureGalleryDialogProps {
  open: boolean;
  /** The colour slot the chosen map goes to. */
  slot: number;
  /** The slot's row label, for the window title (`Snow 4`, `Oak`, …). */
  label: string;
  /** Folder the gallery opens on — the picker group's own `Texture/` folder. */
  folder: string;
  onClose: () => void;
}

/** The bundled library folder holding `legacyName`'s map, if any. */
function folderOf(legacyName: string | null): string | null {
  return legacyName === null ? null : (bundledTexture(legacyName)?.group ?? null);
}

export function TextureGalleryDialog({
  open,
  slot,
  label,
  folder,
  onClose,
}: TextureGalleryDialogProps) {
  const textures = useSceneStore(selectDocument).textures;
  const [chosenFolder, setChosenFolder] = useState(folder);
  const [error, setError] = useState<string | null>(null);

  const current = textureRefOf(textures, slot);
  const currentName = current ? normaliseLegacyTextureName(current.name) : null;
  const currentFolder = folderOf(currentName);
  const listings = bundledGroupListings();
  const listing = listings.find((entry) => entry.group === chosenFolder) ?? listings[0] ?? null;
  const files = listing ? bundledTexturesIn(listing.group) : [];

  const pick = (file: BundledTexture): void => {
    try {
      applyBundledTexture(slot, file);
      setError(null);
      onClose();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  };

  return (
    <Dialog
      open={open}
      title={`Bundled textures — ${label}`}
      onClose={onClose}
      width={760}
      footer={
        <Button aria-label="Close the bundled texture gallery" onClick={onClose}>
          Cancel
        </Button>
      }
    >
      <Folders role="group" aria-label="Bundled texture folders">
        {listings.map((entry) => (
          <Button
            key={entry.group}
            size="sm"
            active={entry.group === listing?.group}
            aria-pressed={entry.group === listing?.group}
            data-testid={`texture-gallery-folder-${entry.group}`}
            onClick={() => setChosenFolder(entry.group)}
          >
            {entry.label} ({entry.count})
          </Button>
        ))}
      </Folders>

      <Heading>
        {listing ? `${listing.label} maps` : 'No bundled maps'} — pick one for {label}
        {currentFolder && listing && currentFolder !== listing.group
          ? ` (the slot's own map is in ${currentFolder})`
          : ''}
      </Heading>

      {listing ? (
        <Grid role="group" aria-label={`${listing.label} bundled textures`}>
          {files.map((file) => (
            <Tile
              key={file.legacy}
              type="button"
              $current={currentName === file.legacy}
              aria-current={currentName === file.legacy ? 'true' : undefined}
              title={`${file.legacy} — ${file.width}×${file.height}${
                file.alpha ? ', transparent' : ''
              }`}
              data-testid={`texture-gallery-tile-${file.group}-${file.name}`}
              onClick={() => pick(file)}
            >
              <Thumb src={bundledTextureUrl(file.file)} alt="" loading="lazy" decoding="async" />
              <TileName>{file.name}</TileName>
              <TileSize>
                {file.width}×{file.height}
              </TileSize>
            </Tile>
          ))}
        </Grid>
      ) : null}

      {error ? <Note role="alert">{error}</Note> : null}

      <Note>
        The map is stored as its bundled name, so the scene file stays small; the pixels come from
        the bundled library. Nothing here changes the terrain — only which image the slot draws.
      </Note>
    </Dialog>
  );
}
