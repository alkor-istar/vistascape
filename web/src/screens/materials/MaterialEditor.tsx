/**
 * The Materials editor: every colour slot of the scene in one non-modal
 * panel (replaces the old modal Colors dialog). A slot list on the left
 * (grouped by role, searchable, virtualised), the inspector on the right
 * (picker, attributes, texture, shader features), and the multi-slot actions
 * (Copy, Paste, Swap, Spread, Gradient, Lock, Group) under the list.
 *
 * The panel never owns document state: edits are `materialEdits.ts`
 * dispatchers and the selection lives in `scene/materialUiState.ts`, so a
 * toolbar or the preview can share both.
 */
import { useEffect, useMemo, useState } from 'react';
import styled from 'styled-components';

import {
  Button,
  FloatingPanel,
  SelectField,
  TextField,
  Toggle,
  pushToast,
  type SelectOption,
} from '@/app/ui';
import { openFile, saveFile } from '@/io/fileAccess';
import {
  isPaletteImage,
  PALETTE_ACCEPT,
  paletteFromRgba,
  parsePaletteFile,
  writeGpl,
  writeHexList,
  type ParsedPalette,
} from '@/io/paletteFiles';
import { useMaterialUi } from '@/scene/materialUiState';
import { MATERIAL_ROLES, type RoleFilter } from '@/scene/materialRoles';
import { selectCanRedo, selectCanUndo, selectDocument, useSceneStore } from '@/scene/store';
import { decodeTextureFile } from '@/scene/textureAssets';
import { useMediaQuery } from '@/app/useMediaQuery';

import {
  applySlotWrites,
  copySlots,
  createGroup,
  deleteGroup,
  deletePalette,
  lockedSlots,
  pasteIntoSelection,
  savePalette,
  setLocked,
  spreadSelectionWrites,
  swapSelectionWrites,
} from '../colours/materialEdits';
import { GradientBar } from './GradientBar';
import { registerMaterialPaletteProvider } from './paletteProvider';
import { SlotInspector } from './SlotInspector';
import { SlotList } from './SlotList';
import { useSlotNames } from './useSlotNames';

const Body = styled.div`
  display: grid;
  grid-template-columns: minmax(240px, 5fr) minmax(0, 6fr);
  gap: 10px;
  min-width: 0;

  @media (max-width: 720px) {
    grid-template-columns: minmax(0, 1fr);
  }
`;

const Column = styled.div`
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
`;

const Row = styled.div`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
`;

const Status = styled.div`
  min-height: 28px;
  font-size: 11px;
  line-height: 1.3;
  color: ${({ theme }) => theme.app.textMuted};
`;

const Footer = styled.div`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  margin-top: 8px;
  padding-top: 6px;
  border-top: 1px solid ${({ theme }) => theme.borderDark};
`;

const Spacer = styled.span`
  flex: 1 1 auto;
`;

const Chip = styled.span`
  display: inline-flex;
  align-items: center;
  gap: 2px;
  font-size: 11px;
`;

export const PANEL_ID = 'materials';

/** The panel as the app mounts it: open state and dock live in the UI store. */
export function MaterialsPanel() {
  const open = useMaterialUi((state) => state.open);
  const narrow = useMediaQuery('(max-width: 900px)');
  // The panel is always mounted: it feeds the command palette.
  useEffect(() => registerMaterialPaletteProvider(), []);
  return (
    <FloatingPanel
      id={PANEL_ID}
      open={open}
      title="Materials"
      width={560}
      defaultDock={narrow ? 'bottom' : 'right'}
      onClose={() => useMaterialUi.getState().closePanel()}
    >
      <MaterialEditor />
    </FloatingPanel>
  );
}

export function MaterialEditor() {
  const document = useSceneStore(selectDocument);
  const canUndo = useSceneStore(selectCanUndo);
  const canRedo = useSceneStore(selectCanRedo);
  const { nameOf } = useSlotNames();
  const selection = useMaterialUi((state) => state.selection);
  const filter = useMaterialUi((state) => state.filter);
  const roleFilter = useMaterialUi((state) => state.roleFilter);
  const usedOnly = useMaterialUi((state) => state.usedOnly);
  const showUnassigned = useMaterialUi((state) => state.showUnassigned);
  const clipboard = useMaterialUi((state) => state.clipboard);
  const pasteParts = useMaterialUi((state) => state.pasteParts);
  const selectedPalette = useMaterialUi((state) => state.selectedPalette);
  const ui = useMaterialUi.getState;

  const [note, setNote] = useState<string | null>(null);
  const [gradient, setGradient] = useState(false);
  const [groupName, setGroupName] = useState<string | null>(null);

  const colours = document.colours;
  const locked = lockedSlots(document);
  const groups = useMemo(() => document.materials?.groups ?? [], [document.materials]);
  const palettes = useMemo(() => document.materials?.palettes ?? [], [document.materials]);
  const importedPalette = (document.importV4s as { palette?: number[][] } | null)?.palette ?? null;

  const label = (slot: number) => `${nameOf(slot)} (#${slot})`;
  const allLocked = selection.length > 0 && selection.every((slot) => locked.has(slot));

  const roleOptions = useMemo<SelectOption<string>[]>(
    () => [
      { label: 'All roles', value: 'all' },
      ...MATERIAL_ROLES.map((role) => ({ label: role.label, value: role.id })),
      ...groups.map((group) => ({ label: `Group: ${group.name}`, value: `group:${group.id}` })),
    ],
    [groups],
  );
  const paletteOptions = useMemo<SelectOption<string>[]>(
    () => [
      { label: 'No palette', value: '' },
      ...palettes.map((palette) => ({ label: palette.name, value: palette.id })),
      ...(importedPalette ? [{ label: 'Imported scene palette', value: 'imported' }] : []),
    ],
    [importedPalette, palettes],
  );

  const swap = () => {
    const writes = swapSelectionWrites(selection, colours);
    const applied = applySlotWrites(writes);
    const [a, b] = selection as [number, number];
    setNote(
      applied.length === 0
        ? `Swap skipped: ${label(a)} or ${label(b)} is locked.`
        : `Swapped ${label(a)} ↔ ${label(b)}.`,
    );
  };

  const spread = () => {
    const lo = Math.min(...selection);
    const hi = Math.max(...selection);
    const applied = applySlotWrites(spreadSelectionWrites(selection, colours));
    setNote(
      `Spread ${label(lo)} → ${label(hi)}: ${applied.length} colour${applied.length === 1 ? '' : 's'} between.`,
    );
  };

  const copy = () => {
    const copied = copySlots(selection);
    setNote(
      copied.length === 1 ? `Copied ${label(copied[0]!.slot)}.` : `Copied ${copied.length} slots.`,
    );
  };

  const paste = async () => {
    const written = await pasteIntoSelection();
    if (written === null) setNote('Nothing to paste: copy slots first.');
    else if (written.length === 0) {
      setNote('Nothing pasted: no target, nothing chosen to paste, or the targets are locked.');
    } else {
      setNote(
        written.length === 1
          ? `Pasted onto ${label(written[0]!)}.`
          : `Pasted onto ${written.length} slots.`,
      );
    }
  };

  const importPalette = async () => {
    try {
      const file = await openFile(PALETTE_ACCEPT, 'Palette');
      if (!file) return;
      let palette: ParsedPalette;
      if (isPaletteImage(file.name)) {
        const image = await decodeTextureFile(file.bytes, file.name);
        palette = paletteFromRgba(image.pixels, 16);
        palette.name = file.name.replace(/\.[^.]+$/, '') || palette.name;
      } else {
        palette = parsePaletteFile(file.name, file.bytes);
      }
      const id = savePalette(palette.name, palette.colours);
      ui().setSelectedPalette(id);
      setNote(`Imported ${palette.colours.length} colours as “${palette.name}”.`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setNote(`Import failed: ${message}`);
      pushToast({ tone: 'error', message: 'The palette could not be imported', detail: message });
    }
  };

  /** The colours an export writes: the chosen palette, else the selection. */
  const exportColours = (): { name: string; colours: number[][] } => {
    if (selectedPalette === 'imported' && importedPalette) {
      return { name: 'Imported palette', colours: importedPalette.map((row) => row.slice(0, 3)) };
    }
    const palette = palettes.find((entry) => entry.id === selectedPalette);
    if (palette) return { name: palette.name, colours: palette.colours };
    const slots =
      selection.length > 0
        ? selection
        : MATERIAL_ROLES.flatMap((role) => (role.id === 'unassigned' ? [] : [...role.slots]));
    return {
      name: selection.length > 0 ? 'Selected slots' : 'Scene colours',
      colours: slots.map((slot) => [...colours.slots[slot]!.rgb]),
    };
  };

  const exportPalette = async (format: 'gpl' | 'hex') => {
    const { name, colours: list } = exportColours();
    const base = name.replace(/[^\w.-]+/g, '_');
    const text = format === 'gpl' ? writeGpl(name, list) : writeHexList(list);
    const saved = await saveFile(
      `${base}.${format === 'gpl' ? 'gpl' : 'txt'}`,
      new TextEncoder().encode(text),
      format === 'gpl' ? '.gpl' : '.txt',
      format === 'gpl' ? 'GIMP palette' : 'Hex colour list',
    );
    if (saved) setNote(`Exported ${list.length} colours to ${saved}.`);
  };

  const applyPalette = () => {
    const palette =
      selectedPalette === 'imported' && importedPalette
        ? importedPalette.map(
            (row) => [row[0] ?? 0, row[1] ?? 0, row[2] ?? 0] as [number, number, number],
          )
        : (palettes.find((entry) => entry.id === selectedPalette)?.colours ?? null);
    if (!palette) return;
    const ordered = [...selection].sort((a, b) => a - b);
    const count = Math.min(ordered.length, palette.length);
    const applied = applySlotWrites(
      ordered
        .slice(0, count)
        .map((slot, index) => ({ slot, rgb: [...palette[index]!] as [number, number, number] })),
    );
    setNote(`Applied ${applied.length} palette colour${applied.length === 1 ? '' : 's'}.`);
  };

  const status =
    note ??
    (selection.length === 0
      ? 'Click a slot. Shift extends the selection, Ctrl toggles it.'
      : selection.length === 1
        ? `Selected ${label(selection[0]!)}.`
        : `${selection.length} slots selected.`);

  return (
    <div data-testid="material-editor">
      <Body>
        <Column>
          <Row role="search">
            <TextField
              ariaLabel="Search slots"
              placeholder="Search slots…"
              width={150}
              value={filter}
              onChange={(text) => ui().setFilter(text)}
            />
            <SelectField<string>
              ariaLabel="Role"
              width={150}
              value={roleFilter}
              options={roleOptions}
              onChange={(value) => ui().setRoleFilter(value as RoleFilter)}
            />
          </Row>
          <Row>
            <Toggle
              label="Used only"
              checked={usedOnly}
              onChange={(value) => ui().setUsedOnly(value)}
            />
            <Toggle
              label="Show unassigned"
              checked={showUnassigned}
              onChange={(value) => ui().setShowUnassigned(value)}
            />
          </Row>
          <SlotList onNote={setNote} />
          <Row role="group" aria-label="Colour actions">
            <Button size="sm" disabled={selection.length === 0} onClick={copy}>
              Copy
            </Button>
            <Button
              size="sm"
              disabled={
                selection.length === 0 || (clipboard === null && !globalThis.navigator?.clipboard)
              }
              onClick={() => void paste()}
            >
              Paste
            </Button>
            <Button size="sm" disabled={selection.length !== 2} onClick={swap}>
              Swap
            </Button>
            <Button size="sm" disabled={selection.length < 2} onClick={spread}>
              Spread
            </Button>
            <Button
              size="sm"
              active={gradient}
              aria-pressed={gradient}
              disabled={selection.length < 2}
              onClick={() => setGradient((value) => !value)}
            >
              Gradient…
            </Button>
            <Button
              size="sm"
              disabled={selection.length === 0}
              onClick={() => {
                setLocked(selection, !allLocked);
                setNote(
                  allLocked
                    ? 'Unlocked.'
                    : `Locked ${selection.length} slot${selection.length === 1 ? '' : 's'}.`,
                );
              }}
            >
              {allLocked ? 'Unlock' : 'Lock'}
            </Button>
            <Button
              size="sm"
              disabled={selection.length === 0}
              onClick={() => setGroupName((value) => (value === null ? '' : null))}
            >
              Group…
            </Button>
          </Row>
          <Row role="group" aria-label="Paste options">
            <span>Paste:</span>
            <Toggle
              label="colour"
              checked={pasteParts.colour}
              onChange={(value) => ui().setPasteParts({ colour: value })}
            />
            <Toggle
              label="attributes"
              checked={pasteParts.attributes}
              onChange={(value) => ui().setPasteParts({ attributes: value })}
            />
            <Toggle
              label="texture"
              checked={pasteParts.texture}
              onChange={(value) => ui().setPasteParts({ texture: value })}
            />
          </Row>
          {groupName !== null ? (
            <Row>
              <TextField
                ariaLabel="Group name"
                placeholder="Group name"
                width={140}
                value={groupName}
                onChange={setGroupName}
              />
              <Button
                size="sm"
                onClick={() => {
                  createGroup(groupName, selection);
                  setNote(`Created group “${groupName.trim() || 'Group'}”.`);
                  setGroupName(null);
                }}
              >
                Create group
              </Button>
            </Row>
          ) : null}
          {groups.length > 0 ? (
            <Row role="group" aria-label="Groups">
              {groups.map((group) => (
                <Chip key={group.id}>
                  <Button
                    size="sm"
                    title="Select this group's slots"
                    onClick={() => {
                      ui().setSelection(group.slots);
                      ui().setRoleFilter(`group:${group.id}`);
                    }}
                  >
                    {group.name}
                  </Button>
                  <Button
                    size="sm"
                    square
                    aria-label={`Delete group ${group.name}`}
                    onClick={() => {
                      if (ui().roleFilter === `group:${group.id}`) ui().setRoleFilter('all');
                      deleteGroup(group.id);
                    }}
                  >
                    ✕
                  </Button>
                </Chip>
              ))}
            </Row>
          ) : null}
          {gradient && selection.length >= 2 ? (
            <GradientBar
              slots={selection}
              onApplied={(count) =>
                setNote(`Gradient wrote ${count} colour${count === 1 ? '' : 's'}.`)
              }
            />
          ) : null}
          <Status role="status" aria-label="Materials status" aria-live="polite">
            {status}
          </Status>
        </Column>
        <Column>
          <SlotInspector onNote={setNote} />
        </Column>
      </Body>
      <Footer>
        <Button size="sm" onClick={() => void importPalette()}>
          Import palette…
        </Button>
        <Button size="sm" onClick={() => void exportPalette('gpl')}>
          Export…
        </Button>
        <Button size="sm" onClick={() => void exportPalette('hex')}>
          Export hex…
        </Button>
        <SelectField<string>
          ariaLabel="Palette"
          width={150}
          value={selectedPalette ?? ''}
          options={paletteOptions}
          onChange={(value) => ui().setSelectedPalette(value === '' ? null : value)}
        />
        <Button
          size="sm"
          disabled={selectedPalette === null || selection.length === 0}
          title="Write the palette's colours to the selected slots in order"
          onClick={applyPalette}
        >
          Apply to selection
        </Button>
        {selectedPalette !== null && selectedPalette !== 'imported' ? (
          <Button
            size="sm"
            onClick={() => {
              deletePalette(selectedPalette);
              ui().setSelectedPalette(null);
            }}
          >
            Delete palette
          </Button>
        ) : null}
        <Spacer />
        <Button size="sm" disabled={!canUndo} onClick={() => useSceneStore.getState().undo()}>
          Undo
        </Button>
        <Button size="sm" disabled={!canRedo} onClick={() => useSceneStore.getState().redo()}>
          Redo
        </Button>
        <Button size="sm" onClick={() => ui().closePanel()}>
          Close
        </Button>
      </Footer>
    </div>
  );
}
