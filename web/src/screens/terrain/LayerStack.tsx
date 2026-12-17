import { useState, type KeyboardEvent } from 'react';
import styled from 'styled-components';

import { Button, NumberField, TextField, Toggle } from '@/app/ui';
import { useSceneStore } from '@/scene/store';
import {
  moveBlocker,
  moveLayer,
  removeBlocker,
  removeLayer,
  renameLayer,
  retuneLayer,
  setLayerEnabled,
} from '@/scene/terrainLayerActions';
import {
  layerRows,
  paramValue,
  rowDisabled,
  rowLabel,
  stretchPosition,
  tunableParams,
  type LayerLog,
  type LayerRow,
} from '@/scene/terrainLayers';
import { applySolo, setSolo, useTerrainRuntime } from '@/scene/terrainRuntime';

import { Note } from '../shared';

const List = styled.ol`
  margin: 0;
  padding: 0;
  list-style: none;
  font-size: 11px;
  color: ${({ theme }) => theme.canvasText};
  max-height: 220px;
  overflow: auto;
  border: 1px solid ${({ theme }) => theme.borderDarkest};
`;

const Item = styled.li<{ $barrier: boolean; $off: boolean; $solo: boolean }>`
  padding: 2px 4px;
  border-top: ${({ $barrier, theme }) =>
    $barrier ? `2px solid ${theme.borderDarkest}` : '1px solid transparent'};
  opacity: ${({ $off }) => ($off ? 0.55 : 1)};
  outline: ${({ $solo, theme }) => ($solo ? `1px dashed ${theme.borderDarkest}` : 'none')};
  &:focus-visible {
    outline: 1px dotted ${({ theme }) => theme.canvasText};
  }
`;

const Line = styled.div`
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
`;

const Name = styled.span`
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: text;
`;

const Handle = styled.span`
  cursor: grab;
  user-select: none;
  flex: none;
`;

const Params = styled.div`
  display: grid;
  grid-template-columns: auto 1fr;
  align-items: center;
  gap: 2px 8px;
  padding: 2px 0 2px 24px;
`;

const Actions = styled.div`
  display: flex;
  gap: 4px;
  align-items: center;
  flex-wrap: wrap;
`;

/** `document.terrain` as the layer rules read it. */
function useLayerLog(): LayerLog {
  const edits = useSceneStore((state) => state.document.terrain.edits);
  const stretch = useSceneStore((state) => state.document.terrain.stretch);
  return { edits, stretchAt: stretchPosition(stretch, edits.length) };
}

/**
 * The terrain edit log as a layer stack (newest on top, the source at the
 * bottom): switch an edit off, reorder (drag, or Alt+Up/Down on a row), rename
 * (double-click), re-tune its parameters, delete it, or solo the landscape up
 * to a layer. Every change is one undo step and replays only the tail of the
 * log from the cache (`scene/terrainLayerActions.ts`).
 */
export function LayerStack() {
  const log = useLayerLog();
  const session = useTerrainRuntime();
  const source = useSceneStore((state) => state.document.terrain.source);
  const [editing, setEditing] = useState<number | null>(null);
  const [draft, setDraft] = useState('');
  const [open, setOpen] = useState<Set<number>>(new Set());
  const [dragFrom, setDragFrom] = useState<number | null>(null);

  const rows = layerRows(log);
  const busy = session.status !== 'idle';
  const solo = session.solo;

  const finishRename = (index: number, commit: boolean): void => {
    setEditing(null);
    if (commit) renameLayer(index, draft);
  };

  const onKeyDown = (event: KeyboardEvent, index: number): void => {
    if (!event.altKey || busy) return;
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    // The list shows the newest row on top: Up moves a row towards the newer end.
    const to = event.key === 'ArrowUp' ? index + 1 : index - 1;
    event.preventDefault();
    if (moveBlocker(index, to) === null) moveLayer(index, to);
  };

  const soloRow = (row: LayerRow): number => row.end;
  const isSolo = (row: LayerRow): boolean => solo !== null && soloRow(row) === solo;

  return (
    <div data-testid="edit-list">
      <List aria-label="Terrain layers">
        {rows
          .map((row, index) => ({ row, index }))
          .reverse()
          .map(({ row, index }) => {
            const stretch = row.type === 'stretch';
            const label = rowLabel(log, row);
            const off = !stretch && rowDisabled(log, row);
            const removeReason = stretch || busy ? null : removeBlocker(index);
            const entry = stretch ? null : log.edits[row.start]!;
            const params = entry && row.end - row.start === 1 ? tunableParams(entry) : [];
            const shown = open.has(row.start);
            return (
              <Item
                key={`${entry?.id ?? `i${row.start}`}-${row.type}`}
                $barrier={row.class === 'barrier'}
                $off={off}
                $solo={isSolo(row)}
                data-testid={`layer-row-${index}`}
                tabIndex={0}
                draggable={!stretch && !busy}
                onKeyDown={(event) => onKeyDown(event, index)}
                onDragStart={() => setDragFrom(index)}
                onDragEnd={() => setDragFrom(null)}
                onDragOver={(event) => {
                  if (dragFrom !== null && moveBlocker(dragFrom, index) === null) {
                    event.preventDefault();
                  }
                }}
                onDrop={(event) => {
                  event.preventDefault();
                  if (dragFrom !== null) moveLayer(dragFrom, index);
                  setDragFrom(null);
                }}
              >
                <Line>
                  {stretch ? null : (
                    <Toggle
                      checked={!off}
                      onChange={(enabled) => setLayerEnabled(index, enabled)}
                      label=""
                      ariaLabel={`${label} enabled`}
                      disabled={busy || removeReason !== null}
                    />
                  )}
                  <Handle aria-hidden title="Drag to reorder (or Alt+Up / Alt+Down)">
                    {stretch ? '' : '::'}
                  </Handle>
                  {editing === index ? (
                    <span
                      style={{ flex: 1 }}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') finishRename(index, true);
                        if (event.key === 'Escape') {
                          event.stopPropagation();
                          finishRename(index, false);
                        }
                      }}
                      onBlur={() => finishRename(index, true)}
                    >
                      <TextField value={draft} onChange={setDraft} ariaLabel="Layer name" />
                    </span>
                  ) : (
                    <Name
                      title={removeReason ?? label}
                      onDoubleClick={() => {
                        if (stretch || busy) return;
                        setDraft(label);
                        setEditing(index);
                      }}
                    >
                      {label}
                    </Name>
                  )}
                  {params.length > 0 ? (
                    <Button
                      size="sm"
                      square
                      aria-expanded={shown}
                      aria-label={`Parameters of ${label}`}
                      onClick={() =>
                        setOpen((current) => {
                          const next = new Set(current);
                          if (!next.delete(row.start)) next.add(row.start);
                          return next;
                        })
                      }
                    >
                      {shown ? '-' : '+'}
                    </Button>
                  ) : null}
                  <Button
                    size="sm"
                    disabled={busy || index === rows.length - 1}
                    aria-label={`Solo up to ${label}`}
                    title="Show the landscape up to this layer"
                    onClick={() => setSolo(isSolo(row) ? null : soloRow(row))}
                  >
                    Solo
                  </Button>
                  {stretch ? null : (
                    <Button
                      size="sm"
                      square
                      disabled={busy || removeReason !== null}
                      aria-label={`Delete ${label}`}
                      title={removeReason ?? 'Delete this layer'}
                      onClick={() => removeLayer(index)}
                    >
                      x
                    </Button>
                  )}
                </Line>
                {shown && entry && params.length > 0 ? (
                  <Params>
                    {params.map((param) => (
                      <ParamField
                        key={param.key}
                        label={param.label}
                        value={paramValue(entry, param.key)}
                        min={param.min}
                        max={param.max}
                        step={param.step}
                        disabled={busy}
                        onChange={(value) => retuneLayer(row.start, param.key, value)}
                      />
                    ))}
                  </Params>
                ) : null}
              </Item>
            );
          })}
        <Item $barrier={false} $off={false} $solo={solo === 0} data-testid="layer-base">
          <Line>
            <Name>
              {source.kind === 'generated'
                ? `Source: generated (seed ${source.seed}, ${source.size})`
                : `Source: imported ${source.width}×${source.height}`}
            </Name>
            <Button
              size="sm"
              disabled={busy || rows.length === 0}
              aria-label="Solo the source"
              onClick={() => setSolo(solo === 0 ? null : 0)}
            >
              Solo
            </Button>
          </Line>
        </Item>
      </List>
      {solo !== null ? (
        <Actions>
          <Note data-testid="solo-note">Showing the landscape up to the highlighted layer.</Note>
          <Button size="sm" disabled={busy} onClick={() => applySolo()} data-testid="solo-apply">
            Apply
          </Button>
          <Button size="sm" disabled={busy} onClick={() => setSolo(null)} data-testid="solo-cancel">
            Cancel
          </Button>
        </Actions>
      ) : null}
    </div>
  );
}

interface ParamFieldProps {
  label: string;
  value: number;
  min?: number;
  max?: number;
  step: number;
  disabled: boolean;
  onChange: (value: number) => void;
}

function ParamField({ label, value, min, max, step, disabled, onChange }: ParamFieldProps) {
  return (
    <>
      <span>{label}</span>
      <NumberField
        value={value}
        onChange={onChange}
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        ariaLabel={label}
        width={64}
      />
    </>
  );
}
