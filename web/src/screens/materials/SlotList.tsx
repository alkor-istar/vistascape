/**
 * The Materials panel's slot list: the 256 colour slots grouped by role, one
 * row per slot (swatch, texture thumbnail, name and id, usage bar, lock).
 * Virtualised: only the rows in view are mounted, so a 256-row list stays as
 * cheap as a ten-row one.
 *
 * Click selects, Shift extends over the visible rows, Ctrl/Cmd toggles.
 * With the list focused: arrows move (Shift extends), Ctrl+A selects all
 * visible, Ctrl+C / Ctrl+V copy and paste, Delete clears the selection's
 * textures. Rows can be dragged onto another row to paste onto it.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import styled from 'styled-components';

import type { Density } from '@/app/theme';
import { pushToast, useDensity } from '@/app/ui';
import { useColorMaps } from '@/scene/colorMaps';
import { useMaterialUi } from '@/scene/materialUiState';
import { MATERIAL_ROLES, roleOf, type RoleId } from '@/scene/materialRoles';
import { slotUsage, usageFraction } from '@/scene/materialUsage';
import { selectDocument, useSceneStore } from '@/scene/store';
import { clearTexture } from '@/screens/texture/textureFiles';
import { textureRefOf } from '@/screens/texture/textureSlots';

import {
  clipboardFromDocument,
  copySlots,
  lockedSlots,
  pasteIntoSelection,
  pasteSlots,
} from '../colours/materialEdits';
import { MaterialPreview } from './MaterialPreview';
import { TextureThumb } from './TextureThumb';
import { useSlotNames } from './useSlotNames';

export const ROW_HEIGHT = 28;
/** Row height at touch density: a full 48 px target. */
export const TOUCH_ROW_HEIGHT = 48;

/** The slot list's row height for a density. */
export const rowHeightFor = (density: Density): number =>
  density === 'touch' ? TOUCH_ROW_HEIGHT : ROW_HEIGHT;
const FALLBACK_HEIGHT = 320;
const OVERSCAN = 6;

const Viewport = styled.div`
  position: relative;
  height: 320px;
  overflow-y: auto;
  border: 2px solid ${({ theme }) => theme.borderDark};
  background: ${({ theme }) => theme.canvas};
  &:focus-visible {
    outline: 2px solid ${({ theme }) => theme.hoverBackground};
    outline-offset: -2px;
  }
`;

const Spacer = styled.div`
  position: relative;
  width: 100%;
`;

const RowBase = styled.div<{ $rowHeight: number }>`
  position: absolute;
  left: 0;
  right: 0;
  height: ${({ $rowHeight }) => $rowHeight}px;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 0 6px;
  font-size: 12px;
  color: ${({ theme }) => theme.canvasText};
`;

const SlotRow = styled(RowBase)<{ $selected: boolean; $dim: boolean }>`
  cursor: pointer;
  user-select: none;
  background: ${({ theme, $selected }) => ($selected ? theme.hoverBackground : 'transparent')};
  color: ${({ theme, $selected }) => ($selected ? theme.canvasTextInvert : theme.canvasText)};
  opacity: ${({ $dim }) => ($dim ? 0.55 : 1)};
`;

const HeaderRow = styled(RowBase)`
  background: ${({ theme }) => theme.material};
  font-weight: bold;
  /* An inset line, so the row keeps its full height (a 48 px Fold at touch density). */
  box-shadow: inset 0 -1px 0 ${({ theme }) => theme.borderDark};
`;

const Fold = styled.button`
  all: unset;
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  height: 100%;
  cursor: pointer;
`;

const Name = styled.span`
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
`;

const Id = styled.span`
  flex: none;
  font-family: ui-monospace, 'SFMono-Regular', Menlo, Consolas, monospace;
  font-size: 10px;
  opacity: 0.8;
`;

const UsageTrack = styled.span`
  flex: none;
  width: 36px;
  height: 6px;
  border: 1px solid ${({ theme }) => theme.borderDark};
`;

const UsageFill = styled.span`
  display: block;
  height: 100%;
  background: ${({ theme }) => theme.canvasText};
`;

const Empty = styled.p`
  margin: 0;
  padding: 10px;
  font-size: 12px;
  color: ${({ theme }) => theme.app.textMuted};
`;

type Item =
  | { kind: 'header'; role: RoleId; label: string; count: number; collapsed: boolean }
  | { kind: 'slot'; slot: number; role: RoleId };

/** True when `text` matches the slot's names, id (`#2b`, `43`) or role label. */
function matches(text: string, haystack: readonly string[]): boolean {
  const needle = text.trim().toLowerCase().replace(/^#/, '');
  if (needle === '') return true;
  return haystack.some((entry) => entry.toLowerCase().includes(needle));
}

export interface SlotListProps {
  /** Report a one-line result (copy, paste) to the panel's status line. */
  onNote?: (note: string) => void;
}

export function SlotList({ onNote }: SlotListProps) {
  const document = useSceneStore(selectDocument);
  const { catalogue, nameOf } = useSlotNames();
  const maps = useColorMaps().maps;
  const usage = useMemo(() => (maps ? slotUsage(maps.color) : null), [maps]);

  const selection = useMaterialUi((state) => state.selection);
  const filter = useMaterialUi((state) => state.filter);
  const roleFilter = useMaterialUi((state) => state.roleFilter);
  const usedOnly = useMaterialUi((state) => state.usedOnly);
  const showUnassigned = useMaterialUi((state) => state.showUnassigned);
  const collapsedRoles = useMaterialUi((state) => state.collapsedRoles);
  const scrollTo = useMaterialUi((state) => state.scrollTo);

  const locked = lockedSlots(document);
  const groups = document.materials?.groups;

  const items = useMemo<Item[]>(() => {
    const out: Item[] = [];
    const group = roleFilter.startsWith('group:')
      ? groups?.find((entry) => `group:${entry.id}` === roleFilter)
      : undefined;
    for (const role of MATERIAL_ROLES) {
      if (role.id === 'unassigned' && !showUnassigned) continue;
      if (roleFilter !== 'all' && !roleFilter.startsWith('group:') && roleFilter !== role.id) {
        continue;
      }
      const slots = role.slots.filter((slot) => {
        if (roleFilter.startsWith('group:') && !group?.slots.includes(slot)) return false;
        if (usedOnly && usage && (usage.counts[slot] ?? 0) === 0) return false;
        return matches(filter, [
          nameOf(slot),
          catalogue.get(slot) ?? '',
          `#${slot.toString(16)}`,
          String(slot),
          role.label,
        ]);
      });
      if (slots.length === 0) continue;
      // A search or a single-role filter shows its matches open.
      const collapsed =
        filter.trim() === '' && roleFilter === 'all' && collapsedRoles.includes(role.id);
      out.push({
        kind: 'header',
        role: role.id,
        label: role.label,
        count: slots.length,
        collapsed,
      });
      if (!collapsed) for (const slot of slots) out.push({ kind: 'slot', slot, role: role.id });
    }
    return out;
  }, [
    catalogue,
    collapsedRoles,
    filter,
    groups,
    nameOf,
    roleFilter,
    showUnassigned,
    usage,
    usedOnly,
  ]);

  const visibleSlots = useMemo(
    () => items.flatMap((item) => (item.kind === 'slot' ? [item.slot] : [])),
    [items],
  );

  // --- windowing -------------------------------------------------------------
  const rowHeight = rowHeightFor(useDensity());
  const viewportRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [height, setHeight] = useState(FALLBACK_HEIGHT);
  useEffect(() => {
    const element = viewportRef.current;
    if (!element) return undefined;
    const measure = () => setHeight(element.clientHeight || FALLBACK_HEIGHT);
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const first = Math.max(0, Math.floor(scrollTop / rowHeight) - OVERSCAN);
  const last = Math.min(items.length, Math.ceil((scrollTop + height) / rowHeight) + OVERSCAN);

  const scrollToIndex = useCallback(
    (index: number) => {
      const element = viewportRef.current;
      if (!element || index < 0) return;
      const top = index * rowHeight;
      const viewHeight = element.clientHeight || FALLBACK_HEIGHT;
      if (top < element.scrollTop) element.scrollTop = top;
      else if (top + rowHeight > element.scrollTop + viewHeight) {
        element.scrollTop = top + rowHeight - viewHeight;
      }
      setScrollTop(element.scrollTop);
    },
    [rowHeight],
  );

  // A caller asked for a slot (palette, slot pick): bring it into view.
  const lastScroll = useRef(0);
  useEffect(() => {
    if (!scrollTo || scrollTo.nonce === lastScroll.current) return;
    const index = items.findIndex((item) => item.kind === 'slot' && item.slot === scrollTo.slot);
    if (index < 0) return;
    lastScroll.current = scrollTo.nonce;
    scrollToIndex(index);
  }, [items, scrollTo, scrollToIndex]);

  // --- selection and commands ------------------------------------------------------
  /** The row the keyboard cursor is on (differs from the selection while extending). */
  const lastFocus = useRef<number | null>(null);
  const say = useCallback((note: string) => onNote?.(note), [onNote]);

  const copySelection = useCallback(() => {
    const copied = copySlots(selection);
    if (copied.length > 0) {
      say(`Copied ${copied.length} slot${copied.length === 1 ? '' : 's'}.`);
    }
  }, [say, selection]);

  const pasteSelection = useCallback(async () => {
    const written = await pasteIntoSelection();
    say(
      written === null
        ? 'Nothing to paste: copy slots first.'
        : written.length === 0
          ? 'Nothing pasted (no target, nothing chosen to paste, or the targets are locked).'
          : `Pasted onto ${written.length} slot${written.length === 1 ? '' : 's'}.`,
    );
  }, [say]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const ui = useMaterialUi.getState();
    const mod = event.ctrlKey || event.metaKey;
    if (mod && event.key.toLowerCase() === 'a') {
      event.preventDefault();
      ui.setSelection(visibleSlots, ui.anchor ?? visibleSlots[0] ?? null);
      return;
    }
    if (mod && event.key.toLowerCase() === 'c') {
      event.preventDefault();
      copySelection();
      return;
    }
    if (mod && event.key.toLowerCase() === 'v') {
      event.preventDefault();
      void pasteSelection();
      return;
    }
    if (event.key === 'Delete') {
      event.preventDefault();
      const textured = selection.filter((slot) => textureRefOf(document.textures, slot));
      for (const slot of textured) clearTexture(slot);
      if (textured.length > 0)
        say(`Cleared ${textured.length} texture${textured.length === 1 ? '' : 's'}.`);
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (visibleSlots.length === 0) return;
      const cursor =
        lastFocus.current !== null && visibleSlots.includes(lastFocus.current)
          ? lastFocus.current
          : (selection[selection.length - 1] ?? null);
      const index = cursor === null ? -1 : visibleSlots.indexOf(cursor);
      const next = Math.min(
        visibleSlots.length - 1,
        Math.max(0, index + (event.key === 'ArrowDown' ? 1 : -1)),
      );
      const slot = visibleSlots[next]!;
      lastFocus.current = slot;
      ui.selectSlot(slot, event.shiftKey ? 'extend' : 'replace', visibleSlots);
      scrollToIndex(items.findIndex((item) => item.kind === 'slot' && item.slot === slot));
    }
  };

  const onRowClick = (
    slot: number,
    event: { shiftKey: boolean; ctrlKey: boolean; metaKey: boolean },
  ) => {
    lastFocus.current = slot;
    useMaterialUi
      .getState()
      .selectSlot(
        slot,
        event.shiftKey ? 'extend' : event.ctrlKey || event.metaKey ? 'toggle' : 'replace',
        visibleSlots,
      );
  };

  const onDrop = (target: number, source: string) => {
    const slot = Number(source);
    if (!Number.isInteger(slot) || slot === target) return;
    const clip = clipboardFromDocument(useSceneStore.getState().document, [slot]);
    const written = pasteSlots(clip, [target], useMaterialUi.getState().pasteParts);
    if (written.length === 0) {
      pushToast({
        tone: 'info',
        message: 'Nothing was copied (locked target or nothing chosen to paste).',
      });
    } else {
      say(`Copied ${nameOf(slot)} onto ${nameOf(target)}.`);
    }
  };

  const total = items.length * rowHeight;

  return (
    <Viewport
      ref={viewportRef}
      role="listbox"
      aria-label="Colour slots"
      aria-multiselectable="true"
      aria-activedescendant={
        selection[0] === undefined ? undefined : `material-slot-${selection[0]}`
      }
      tabIndex={0}
      data-testid="slot-list"
      onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
      onKeyDown={onKeyDown}
    >
      {items.length === 0 ? (
        <Empty>
          {showUnassigned || roleFilter !== 'all' || filter !== ''
            ? 'No slots match.'
            : 'Loading slots…'}
        </Empty>
      ) : null}
      <Spacer style={{ height: total }}>
        {items.slice(first, last).map((item, offset) => {
          const index = first + offset;
          const top = index * rowHeight;
          if (item.kind === 'header') {
            return (
              <HeaderRow
                key={`h-${item.role}`}
                role="presentation"
                $rowHeight={rowHeight}
                style={{ top }}
              >
                <Fold
                  type="button"
                  aria-expanded={!item.collapsed}
                  onClick={() => useMaterialUi.getState().toggleRoleCollapsed(item.role)}
                >
                  <span aria-hidden>{item.collapsed ? '▸' : '▾'}</span>
                  <span>
                    {item.label} ({item.count})
                  </span>
                </Fold>
              </HeaderRow>
            );
          }
          const { slot } = item;
          const selected = selection.includes(slot);
          const texture = textureRefOf(document.textures, slot);
          const fraction = usageFraction(usage, slot);
          const isLocked = locked.has(slot);
          return (
            <SlotRow
              key={slot}
              id={`material-slot-${slot}`}
              role="option"
              aria-selected={selected}
              aria-label={`${nameOf(slot)} (#${slot})`}
              $selected={selected}
              $dim={usage !== null && fraction === 0 && roleOf(slot) !== 'unassigned'}
              $rowHeight={rowHeight}
              style={{ top }}
              draggable
              onClick={(event) => onRowClick(slot, event)}
              onDragStart={(event) => {
                event.dataTransfer.setData('text/x-vistascape-slot', String(slot));
                event.dataTransfer.effectAllowed = 'copy';
              }}
              onDragOver={(event) => {
                if (event.dataTransfer.types.includes('text/x-vistascape-slot')) {
                  event.preventDefault();
                }
              }}
              onDrop={(event) => {
                event.preventDefault();
                onDrop(slot, event.dataTransfer.getData('text/x-vistascape-slot'));
              }}
            >
              <MaterialPreview slot={slot} size={20} />
              <TextureThumb texture={texture} size={20} />
              <Name title={nameOf(slot)}>{nameOf(slot)}</Name>
              <Id>#{slot}</Id>
              <UsageTrack
                aria-hidden
                title={
                  usage ? `${(usage.counts[slot] ?? 0).toLocaleString()} samples` : 'Usage unknown'
                }
              >
                <UsageFill style={{ width: `${Math.round(fraction * 100)}%` }} />
              </UsageTrack>
              <span
                role="img"
                aria-label={isLocked ? 'Locked' : ''}
                title={isLocked ? 'Locked' : ''}
                style={{ width: 14 }}
              >
                {isLocked ? '🔒' : ''}
              </span>
            </SlotRow>
          );
        })}
      </Spacer>
    </Viewport>
  );
}
