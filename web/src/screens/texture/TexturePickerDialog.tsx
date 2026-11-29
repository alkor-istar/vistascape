/**
 * One texture-map dialog of the renderer (docs/user-guide.md "Actions &
 * dialogs"): a group of slots, each with its file name, a picker and — for the
 * ground and water groups — its Deformation field.
 *
 * The renderer's file-name fields become two sources per row: the bundled maps
 * of the group's `Texture/` subfolder (development only, Global user input 3)
 * and a file from the user's computer. The chooser is inline rather than a
 * second modal, because `Dialog` closes on Escape and a nested overlay would
 * close both at once.
 */
import { useEffect, useState } from 'react';
import styled from 'styled-components';

import { Button, Dialog, NumberField } from '@/app/ui';
import type { BundledTexture } from '@/scene/bundledAssets';
import { selectDocument, useSceneStore } from '@/scene/store';

import { Note } from '../shared';
import {
  applyBundledTexture,
  chooseTextureFile,
  clearTexture,
  bundledTextureFiles,
  saveTextureImage,
  setTextureDeformation,
} from './textureFiles';
import {
  DEFAULT_DEFORMATION,
  textureRefOf,
  type TextureGroup,
  type TextureSlot,
} from './textureSlots';

const List = styled.div<{ $compact: boolean }>`
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: ${({ $compact }) => ($compact ? '22vh' : '52vh')};
  overflow: auto;
  padding-right: 4px;
`;

const Row = styled.div`
  display: grid;
  grid-template-columns: 88px minmax(0, 1fr) auto auto auto;
  gap: 6px;
  align-items: center;
  padding-bottom: 4px;
  border-bottom: 1px solid ${({ theme }) => theme.borderDark};
`;

const Label = styled.span`
  font-size: 11px;
  color: ${({ theme }) => theme.canvasText};
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
`;

const Name = styled.span`
  font-size: 11px;
  color: ${({ theme }) => theme.app.textMuted};
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  direction: rtl;
  text-align: left;
`;

const Chooser = styled.div`
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 8px;
  padding: 6px;
  border: 1px solid ${({ theme }) => theme.borderDark};
  background: ${({ theme }) => theme.material};
`;

const ChooserTitle = styled.span`
  font-size: 11px;
  font-weight: bold;
  color: ${({ theme }) => theme.canvasText};
`;

const FileList = styled.div`
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  max-height: 30vh;
  overflow: auto;
`;

export interface TexturePickerDialogProps {
  open: boolean;
  group: TextureGroup;
  onClose: () => void;
}

export function TexturePickerDialog({ open, group, onClose }: TexturePickerDialogProps) {
  const textures = useSceneStore(selectDocument).textures;
  /** The slot whose chooser is open, or null. */
  const [choosing, setChoosing] = useState<number | null>(null);
  const [files, setFiles] = useState<readonly BundledTexture[]>([]);
  const [listing, setListing] = useState<'idle' | 'loading' | 'ready'>('idle');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // The bundled maps of this group's folder, loaded when a chooser opens (the
  // chooser's own click sets the loading state, so the effect only reports).
  useEffect(() => {
    if (choosing === null) return;
    let live = true;
    void Promise.resolve(bundledTextureFiles(group.folder)).then((names) => {
      if (!live) return;
      setFiles(names);
      setListing('ready');
    });
    return () => {
      live = false;
    };
  }, [choosing, group.folder]);

  /** Close the dialog, forgetting the row it was choosing for. */
  const close = (): void => {
    setChoosing(null);
    setError(null);
    onClose();
  };

  /** Open the chooser for one row. */
  const startChoosing = (slot: number): void => {
    setError(null);
    setFiles([]);
    setListing('loading');
    setChoosing(slot);
  };

  /** Run one picker action, reporting failure instead of throwing. */
  const run = async (action: () => Promise<unknown>): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await action();
      setChoosing(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  };

  /**
   * Save a slot's level 0. A plain click writes PNG; Shift+click writes a
   * 24-bit Targa, the renderer's Shift+click on a texture field (F11).
   */
  const saveRow = async (slot: number, targa: boolean): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await saveTextureImage(slot, targa ? 'tga' : 'png');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  };

  const row = (entry: TextureSlot) => {
    const ref = textureRefOf(textures, entry.slot);
    return (
      <Row key={entry.slot} data-testid={`texture-row-${entry.slot}`}>
        <Label>{entry.label}</Label>
        <Name data-testid={`texture-name-${entry.slot}`} title={ref?.name ?? undefined}>
          {ref ? ref.name : '(none)'}
        </Name>
        <div style={{ display: 'flex', gap: 4 }}>
          <Button
            size="sm"
            aria-label={`Choose ${entry.label} texture`}
            disabled={busy}
            onClick={() => void run(async () => chooseTextureFile(entry.slot))}
          >
            Choose…
          </Button>
          <Button
            size="sm"
            aria-label={`Bundled ${entry.label} texture`}
            disabled={busy}
            onClick={() => startChoosing(entry.slot)}
          >
            Bundled…
          </Button>
          <Button
            size="sm"
            aria-label={`Save ${entry.label} texture image`}
            title="Save this map's level 0 as PNG (Shift+click for Targa)"
            disabled={busy || !ref}
            onClick={(event) => void saveRow(entry.slot, event.shiftKey)}
          >
            Save image…
          </Button>
        </div>
        <Button
          size="sm"
          aria-label={`Clear ${entry.label} texture`}
          disabled={busy || !ref}
          onClick={() => clearTexture(entry.slot)}
        >
          Clear
        </Button>
        {group.deformation ? (
          <NumberField
            value={ref?.deformation ?? DEFAULT_DEFORMATION}
            step={1}
            width={64}
            disabled={!ref}
            ariaLabel={`${entry.label} deformation`}
            onChange={(value) => setTextureDeformation(entry.slot, value)}
          />
        ) : (
          <span />
        )}
      </Row>
    );
  };

  const chosenRow = group.slots.find((entry) => entry.slot === choosing) ?? null;

  return (
    <Dialog
      open={open}
      title={group.title}
      onClose={close}
      width={640}
      footer={
        <Button aria-label="OK" onClick={close}>
          OK
        </Button>
      }
    >
      {/* The chooser sits under the list, so the list shrinks while one is open. */}
      <List $compact={chosenRow !== null} role="group" aria-label={`${group.title} slots`}>
        {group.slots.map(row)}
      </List>

      {chosenRow ? (
        <Chooser role="group" aria-label={`Choose a texture for ${chosenRow.label}`}>
          <ChooserTitle>{chosenRow.label}</ChooserTitle>
          {listing === 'loading' ? <Note>Reading the bundled textures…</Note> : null}
          {listing === 'ready' && files.length > 0 ? (
            <FileList>
              {files.map((file) => (
                <Button
                  key={file.legacy}
                  size="sm"
                  disabled={busy}
                  onClick={() => void run(async () => applyBundledTexture(chosenRow.slot, file))}
                >
                  {file.name}
                </Button>
              ))}
            </FileList>
          ) : null}
          {listing === 'ready' && files.length === 0 ? (
            <Note data-testid="texture-install-note">
              No bundled {group.folder.toLowerCase()} textures are available in this build — the
              install directory is only read by the dev server. Choose a file from your computer
              instead.
            </Note>
          ) : null}
          <div>
            <Button
              size="sm"
              disabled={busy}
              onClick={() => void run(async () => chooseTextureFile(chosenRow.slot))}
            >
              Choose a file…
            </Button>{' '}
            <Button size="sm" disabled={busy} onClick={() => setChoosing(null)}>
              Cancel
            </Button>
          </div>
          {error ? <Note role="alert">{error}</Note> : null}
        </Chooser>
      ) : null}

      <Note>
        {group.note ??
          (group.deformation
            ? 'Deformation is the UV jitter amplitude of the map: 0–3 none, 100 (the default) about ±12.5 texels. It moves no geometry.'
            : 'A slot is textured as soon as it has a file; Clear removes it and the surface draws its plain colour.')}
      </Note>
    </Dialog>
  );
}
