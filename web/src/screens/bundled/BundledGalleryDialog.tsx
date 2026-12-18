/**
 * The bundled-image gallery: the folders of the bundled library as tabs and
 * their images as thumbnails, so a slot or an overlay can take any bundled
 * image — not only the ones of its own folder.
 *
 * Two callers share it: the texture picker (a colour slot's map) and the Image
 * screen (the background/foreground overlays). It is a modal over the screen's
 * own dialog or panel; `app/ui/Dialog` stacks modal windows, so Escape and an
 * outside click close the gallery alone.
 *
 * Picking a tile hands the manifest entry to `onPick` and closes the gallery;
 * what the caller does with it (write a texture ref, load an overlay) is its
 * business.
 */
import { useState } from 'react';
import styled, { css } from 'styled-components';

import { Button, Dialog, isTouch, TOUCH_TARGET_PX } from '@/app/ui';
import {
  bundledGroupListings,
  bundledTexture,
  bundledTexturesIn,
  bundledTextureUrl,
  normaliseBundledFileName,
  type BundledTexture,
} from '@/scene/bundledAssets';

import { Note } from '../shared';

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
  ${(props) =>
    isTouch(props) &&
    css`
      min-height: ${TOUCH_TARGET_PX}px;
    `}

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
  font-size: ${(props) => (isTouch(props) ? 12 : 10)}px;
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

export interface BundledGalleryDialogProps {
  open: boolean;
  /** Window title (`Bundled textures — Snow 4`, `Bundled background images`). */
  title: string;
  /** Library folder the gallery opens on. */
  folder: string;
  /** The bundled `file` path the target currently holds, marked in the grid. */
  current?: string | null;
  /** One sentence under the grid; the default is the texture-slot wording. */
  note?: string;
  /** Called with the chosen entry; the gallery closes straight after. */
  onPick: (texture: BundledTexture) => void;
  onClose: () => void;
}

/** The bundled library folder holding `fileName`'s image, if any. */
function folderOf(fileName: string | null): string | null {
  return fileName === null ? null : (bundledTexture(fileName)?.group ?? null);
}

export function BundledGalleryDialog({
  open,
  title,
  folder,
  current = null,
  note = 'The image is stored in the scene by its bundled name, so the file stays small; the pixels come from the bundled library.',
  onPick,
  onClose,
}: BundledGalleryDialogProps) {
  const [chosenFolder, setChosenFolder] = useState(folder);
  const [error, setError] = useState<string | null>(null);

  // The document may hold the path with Windows separators or a dev-route
  // prefix; the manifest's `file` spelling is forward-slashed and lower-case.
  const currentName = current === null ? null : normaliseBundledFileName(current);
  const currentFolder = folderOf(currentName);
  const listings = bundledGroupListings();
  const listing = listings.find((entry) => entry.group === chosenFolder) ?? listings[0] ?? null;
  const files = listing ? bundledTexturesIn(listing.group) : [];

  const pick = (file: BundledTexture): void => {
    try {
      onPick(file);
      setError(null);
      onClose();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  };

  return (
    <Dialog
      open={open}
      title={title}
      onClose={onClose}
      width={760}
      footer={
        <Button aria-label="Close the bundled image gallery" onClick={onClose}>
          Cancel
        </Button>
      }
    >
      <Folders role="group" aria-label="Bundled image folders">
        {listings.map((entry) => (
          <Button
            key={entry.group}
            size="sm"
            active={entry.group === listing?.group}
            aria-pressed={entry.group === listing?.group}
            data-testid={`bundled-gallery-folder-${entry.group}`}
            onClick={() => setChosenFolder(entry.group)}
          >
            {entry.label} ({entry.count})
          </Button>
        ))}
      </Folders>

      <Heading>
        {listing ? `${listing.label} images (${files.length})` : 'No bundled images'}
        {currentFolder && listing && currentFolder !== listing.group
          ? ` — the current one is in ${currentFolder}`
          : ''}
      </Heading>

      {listing ? (
        <Grid role="group" aria-label={`${listing.label} bundled images`}>
          {files.map((file) => (
            <Tile
              key={file.file}
              type="button"
              $current={currentName === file.file.toLowerCase()}
              aria-current={currentName === file.file.toLowerCase() ? 'true' : undefined}
              title={`${file.file} — ${file.width}×${file.height}${
                file.alpha ? ', transparent' : ''
              }`}
              data-testid={`bundled-gallery-tile-${file.group}-${file.name}`}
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

      <Note>{note}</Note>
    </Dialog>
  );
}
