/**
 * One texture-map dialog of the renderer (docs/user-guide.md "Actions &
 * dialogs"): a group of slots, each with its file name, a picker and — for the
 * ground and water groups — its Deformation field.
 *
 * The renderer's file-name fields become two sources per row: the bundled maps
 * of the library and a file from the user's computer. `Bundled…` opens the
 * gallery modal (`TextureGalleryDialog`), which lists every bundled folder;
 * `app/ui/Dialog` stacks it over this dialog so Escape closes the gallery
 * alone.
 */
import { useState } from 'react';
import styled from 'styled-components';

import { Button, Dialog, NumberField } from '@/app/ui';
import { selectDocument, useSceneStore } from '@/scene/store';

import { Note } from '../shared';
import { TextureGalleryDialog } from './TextureGalleryDialog';
import {
  chooseTextureFile,
  clearTexture,
  saveTextureImage,
  setTextureDeformation,
} from './textureFiles';
import {
  DEFAULT_DEFORMATION,
  textureRefOf,
  type TextureGroup,
  type TextureSlot,
} from './textureSlots';

const List = styled.div`
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 52vh;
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

export interface TexturePickerDialogProps {
  open: boolean;
  group: TextureGroup;
  onClose: () => void;
}

export function TexturePickerDialog({ open, group, onClose }: TexturePickerDialogProps) {
  const textures = useSceneStore(selectDocument).textures;
  /** The slot whose bundled gallery is open, or null. */
  const [choosing, setChoosing] = useState<TextureSlot | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /** Close the dialog, forgetting the row it was choosing for. */
  const close = (): void => {
    setChoosing(null);
    setError(null);
    onClose();
  };

  /** Run one picker action, reporting failure instead of throwing. */
  const run = async (action: () => Promise<unknown>): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await action();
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
            onClick={() => {
              setError(null);
              setChoosing(entry);
            }}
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

  return (
    <>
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
        <List role="group" aria-label={`${group.title} slots`}>
          {group.slots.map(row)}
        </List>

        {error ? <Note role="alert">{error}</Note> : null}

        <Note>
          {group.note ??
            (group.deformation
              ? 'Deformation is the UV jitter amplitude of the map: 0–3 none, 100 (the default) about ±12.5 texels. It moves no geometry.'
              : 'A slot is textured as soon as it has a file; Clear removes it and the surface draws its plain colour.')}
        </Note>
      </Dialog>

      {/* Keyed by slot, so the gallery opens on the group's folder every time. */}
      {choosing ? (
        <TextureGalleryDialog
          key={choosing.slot}
          open
          slot={choosing.slot}
          label={choosing.label}
          folder={group.folder}
          onClose={() => setChoosing(null)}
        />
      ) : null}
    </>
  );
}
