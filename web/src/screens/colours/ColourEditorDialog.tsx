/**
 * The colour editor: the 50 named slots grouped by
 * role (sky, ground, cliffs, water, trees, houses/roads) plus an "all 256"
 * advanced view for imported schemes. Each slot edits its RGB and the five
 * attribute bytes (Phong intensity/sharpness, flare intensity/radius,
 * roughness) that the specular term reads.
 *
 * The renderer opens this as the Colors dialog from the Light and Terrain
 * screens (`features/light.md`, `features/terrain.md`); here it is one modal
 * shared by both.
 */
import { useEffect, useState } from 'react';
import styled from 'styled-components';

import { Button, ColorSlot, Dialog, NumberField, Toggle } from '@/app/ui';
import { type AttributeKey } from '@/scene/schema.gen';
import { loadSchemaCatalog } from '@/scene/schemaCatalog';
import type { ColorSlotMeta } from '@/scene/schema.meta.gen';
import { useSceneStore, selectColours } from '@/scene/store';

import { actionWrites, type SlotAction } from './slotActions';

/** The Colors dialog pages (docs/parameters.md "Colours"). */
export const COLOUR_PAGES = [
  { id: 'sky', label: 'Sky & light' },
  { id: 'ground', label: 'Ground' },
  { id: 'cliff', label: 'Cliffs' },
  { id: 'water', label: 'Water' },
  { id: 'tree', label: 'Trees' },
  { id: 'house', label: 'Houses & roads' },
  { id: 'other', label: 'Other' },
] as const;

export type ColourPage = (typeof COLOUR_PAGES)[number]['id'] | 'all';

const PageRow = styled.div`
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-bottom: 8px;
`;

const List = styled.div`
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 52vh;
  overflow: auto;
  padding-right: 4px;
`;

const Actions = styled.div`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  margin-bottom: 8px;
`;

const Status = styled.span`
  flex: 1 1 180px;
  min-width: 0;
  font-size: 10px;
  line-height: 1.3;
  color: ${({ theme }) => theme.app.textMuted};
`;

const Row = styled.div<{ $selected?: boolean }>`
  display: grid;
  grid-template-columns: 92px minmax(0, 1fr);
  gap: 6px;
  align-items: start;
  padding: 2px 4px 4px;
  border-bottom: 1px solid ${({ theme }) => theme.borderDark};
  background: ${({ theme, $selected }) => ($selected ? theme.app.panelBackground : 'transparent')};
`;

const Name = styled.div`
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  font-size: 11px;
  line-height: 1.3;
  color: ${({ theme }) => theme.canvasText};
  overflow: hidden;
  text-overflow: ellipsis;
`;

const Attributes = styled.div`
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 3px;
  margin-top: 3px;
`;

const Attr = styled.label`
  display: flex;
  flex-direction: column;
  gap: 1px;
  font-size: 9px;
  color: ${({ theme }) => theme.app.textMuted};
`;

const ATTRIBUTES: { key: AttributeKey; label: string; help: string }[] = [
  { key: 'phong_intensity', label: 'Ph-i', help: 'Phong hilite intensity (0–255)' },
  { key: 'phong_sharpness', label: 'Ph-s', help: 'Phong hilight sharpness (0–255)' },
  { key: 'flare_intensity', label: 'Fl-i', help: 'Flare intensity (0–255)' },
  { key: 'flare_radius', label: 'Fl-r', help: 'Flare radius (0–255)' },
  { key: 'roughness', label: 'Rough', help: 'Surface roughness (0–255)' },
];

function hex(rgb: readonly [number, number, number]): string {
  const channel = (value: number) =>
    Math.max(0, Math.min(255, Math.round(value)))
      .toString(16)
      .padStart(2, '0');
  return `#${channel(rgb[0])}${channel(rgb[1])}${channel(rgb[2])}`;
}

function parseHex(value: string): [number, number, number] {
  const text = value.replace('#', '');
  return [
    Number.parseInt(text.slice(0, 2), 16) || 0,
    Number.parseInt(text.slice(2, 4), 16) || 0,
    Number.parseInt(text.slice(4, 6), 16) || 0,
  ];
}

const NAMES = (slots: readonly ColorSlotMeta[] | null): Map<number, string> =>
  new Map((slots ?? []).map((row) => [row.slot, row.name]));

const ACTION_LABELS: Record<SlotAction, string> = {
  copy: 'Copy',
  swap: 'Swap',
  spread: 'Spread',
};

export interface ColourEditorDialogProps {
  open: boolean;
  onClose: () => void;
  /** Page to show first (the screen's own colour group). */
  initialPage?: ColourPage;
}

export function ColourEditorDialog({
  open,
  onClose,
  initialPage = 'sky',
}: ColourEditorDialogProps) {
  const colours = useSceneStore(selectColours);
  const [page, setPage] = useState<ColourPage>(initialPage);
  const [all, setAll] = useState(initialPage === 'all');
  // Copy/Swap/Spread: the picked slot, the armed action (source = `picked`),
  // and a line of feedback. Kept across a page switch — the renderer copies
  // across pages — and cleared when the dialog reopens.
  const [picked, setPicked] = useState<number | null>(null);
  const [armed, setArmed] = useState<SlotAction | null>(null);
  const [note, setNote] = useState<string | null>(null);
  // The dialog stays mounted, so `useState(initialPage)` alone only applies on
  // the first open: re-apply the caller's page every time it opens (or the
  // caller switches page while it is open). Adjusting state during render is
  // React's documented pattern for "reset on prop change".
  const [shown, setShown] = useState<{ open: boolean; initialPage: ColourPage }>({
    open,
    initialPage,
  });
  if (shown.open !== open || shown.initialPage !== initialPage) {
    setShown({ open, initialPage });
    if (open) {
      setPage(initialPage);
      setAll(initialPage === 'all');
      setPicked(null);
      setArmed(null);
      setNote(null);
    }
  }

  const [catalog, setCatalog] = useState<readonly ColorSlotMeta[] | null>(null);
  // The catalog metadata is a separate (lazy) chunk: fetch it when the dialog
  // opens, then label the slots. Until it arrives the list shows a placeholder
  // rather than unnamed rows.
  useEffect(() => {
    if (!open || catalog !== null) return undefined;
    let live = true;
    void loadSchemaCatalog().then((loaded) => {
      if (live) setCatalog(loaded.colors);
    });
    return () => {
      live = false;
    };
  }, [open, catalog]);

  const loading = catalog === null;
  const names = NAMES(catalog);
  const rows =
    catalog === null
      ? []
      : page === 'all'
        ? Array.from({ length: 256 }, (_, slot) => ({
            slot,
            name: names.get(slot) ?? `slot ${slot}`,
          }))
        : catalog
            .filter((row) => (row.page ?? 'other') === page)
            .map((row) => ({ slot: row.slot, name: row.name }));

  const setRgb = (slot: number, value: string): void => {
    const rgb = parseHex(value);
    useSceneStore.getState().update(
      (draft) => {
        const entry = draft.colours.slots[slot];
        if (entry) entry.rgb = rgb;
      },
      { coalesce: `colour-${slot}` },
    );
  };

  const setAttribute = (slot: number, key: AttributeKey, value: number): void => {
    useSceneStore.getState().update(
      (draft) => {
        const entry = draft.colours.slots[slot];
        if (entry) entry.attributes[key] = Math.max(0, Math.min(255, Math.round(value)));
      },
      { coalesce: `attribute-${slot}-${key}` },
    );
  };

  const slotLabel = (slot: number): string => `${names.get(slot) ?? `slot ${slot}`} (#${slot})`;

  /** Press an action: arm it with the picked slot as the source, or disarm it. */
  const arm = (action: SlotAction): void => {
    if (picked === null) return;
    setNote(null);
    setArmed(armed === action ? null : action);
  };

  const cancelAction = (): void => {
    setArmed(null);
    setNote(null);
  };

  /**
   * Pick a slot: without an armed action it becomes the selected source; with
   * one it is the second slot and the action is applied as a single undo step.
   */
  const pick = (slot: number): void => {
    setNote(null);
    if (armed === null || picked === null) {
      setPicked(slot);
      return;
    }
    const sourceSlot = picked;
    const source = colours.slots[sourceSlot];
    const target = colours.slots[slot];
    if (!source || !target) {
      setArmed(null);
      return;
    }
    if (sourceSlot === slot) {
      setNote(`${ACTION_LABELS[armed]} needs a second, different colour.`);
      return;
    }
    const action = armed;
    const writes = actionWrites(action, sourceSlot, source.rgb, slot, target.rgb);
    useSceneStore.getState().update((draft) => {
      for (const write of writes) {
        const entry = draft.colours.slots[write.slot];
        if (entry) entry.rgb = write.rgb;
      }
    });
    setPicked(slot);
    setArmed(null);
    setNote(
      action === 'spread'
        ? `${ACTION_LABELS[action]} ${slotLabel(sourceSlot)} → ${slotLabel(slot)}: ` +
            `${writes.length} colour${writes.length === 1 ? '' : 's'} between.`
        : action === 'copy'
          ? `Copied ${slotLabel(sourceSlot)} → ${slotLabel(slot)}.`
          : `Swapped ${slotLabel(sourceSlot)} ↔ ${slotLabel(slot)}.`,
    );
  };

  const status =
    note ??
    (armed !== null && picked !== null
      ? `${ACTION_LABELS[armed]} from ${slotLabel(picked)} — pick the ` +
        `${armed === 'spread' ? 'other end' : 'destination'} colour.`
      : picked !== null
        ? `Selected ${slotLabel(picked)} — press Copy, Swap or Spread.`
        : 'Pick a colour with Select, then press Copy, Swap or Spread.');

  return (
    <Dialog
      open={open}
      title="Colors"
      onClose={onClose}
      width={520}
      footer={<Button onClick={onClose}>Close</Button>}
    >
      <PageRow role="group" aria-label="Colour pages">
        {COLOUR_PAGES.map((entry) => (
          <Button
            key={entry.id}
            size="sm"
            active={page === entry.id}
            onClick={() => {
              setPage(entry.id);
              setAll(false);
            }}
          >
            {entry.label}
          </Button>
        ))}
        <Toggle
          label="All 256 slots"
          checked={all}
          onChange={(checked) => {
            setAll(checked);
            if (checked) setPage('all');
            else setPage('sky');
          }}
        />
      </PageRow>
      <Actions role="group" aria-label="Colour actions">
        {(Object.keys(ACTION_LABELS) as SlotAction[]).map((action) => (
          <Button
            key={action}
            size="sm"
            active={armed === action}
            aria-pressed={armed === action}
            disabled={picked === null}
            title={
              action === 'copy'
                ? 'Copy from one colour to another: select the source, press Copy, select the destination.'
                : action === 'swap'
                  ? 'Swap two colours: select the first, press Swap, select the second.'
                  : 'Spread (interpolate) between two colours: select the first, press Spread, select the second.'
            }
            onClick={() => arm(action)}
          >
            {ACTION_LABELS[action]}
          </Button>
        ))}
        <Button size="sm" disabled={armed === null} onClick={cancelAction}>
          Cancel
        </Button>
        <Status role="status" aria-live="polite">
          {status}
        </Status>
      </Actions>
      <List role="list">
        {loading ? <div role="listitem">Loading colour catalog…</div> : null}
        {rows.map((row) => {
          const entry = colours.slots[row.slot];
          if (!entry) return null;
          return (
            <Row key={row.slot} role="listitem" $selected={picked === row.slot}>
              <Name>
                <span>{row.name}</span>
                <span>#{row.slot}</span>
                <Button
                  size="sm"
                  active={picked === row.slot}
                  aria-pressed={picked === row.slot}
                  aria-label={`Select colour ${row.name}`}
                  title="Select this colour for Copy, Swap or Spread"
                  onClick={() => pick(row.slot)}
                >
                  Select
                </Button>
              </Name>
              <div>
                <ColorSlot
                  color={hex(entry.rgb)}
                  slot={row.slot}
                  ariaLabel={`Colour ${row.name}`}
                  onChange={(value) => setRgb(row.slot, value)}
                />
                <Attributes>
                  {ATTRIBUTES.map((attribute) => (
                    <Attr key={attribute.key} title={attribute.help}>
                      <span>{attribute.label}</span>
                      <NumberField
                        value={entry.attributes[attribute.key]}
                        min={0}
                        max={255}
                        step={1}
                        width={44}
                        ariaLabel={`${row.name} ${attribute.label}`}
                        onChange={(value) => setAttribute(row.slot, attribute.key, value)}
                      />
                    </Attr>
                  ))}
                </Attributes>
              </div>
            </Row>
          );
        })}
      </List>
    </Dialog>
  );
}
