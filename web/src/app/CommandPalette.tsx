/**
 * The command palette (Ctrl+K): one search box over settings, commands,
 * screens, help anchors and colour slots (plus whatever providers add, see
 * `paletteEntries.ts`).
 *
 * Keys, all on the search box: Up/Down pick a result; Enter runs it (for a
 * setting with an inline editor it moves into the editor, where Enter commits
 * and closes); Alt+Enter jumps to the setting on its screen and focuses the
 * field; Escape closes (the shared `Dialog` owns that); Ctrl+K toggles.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { TextInput } from 'react95';
import styled, { css } from 'styled-components';

import { rank } from '@/app/fuzzy';
import {
  collectEntries,
  writeSetting,
  type PaletteEntry,
  type PaletteHost,
} from '@/app/paletteEntries';
import { loadRecent, recordRecent, type RecentMap } from '@/app/paletteRecent';
import { Dialog, isTouch, NumberField, SelectField, Toggle } from '@/app/ui';
import { toggleValue, type ParamEditor } from '@/app/paramEditor';
import { useSceneStore } from '@/scene/store';

const MAX_RESULTS = 60;

const Box = styled.div`
  display: grid;
  gap: 8px;
  min-width: 0;
`;

/** 16 px on touch: smaller text makes mobile browsers zoom the page on focus. */
const SearchInput = styled(TextInput)`
  ${(props) =>
    isTouch(props) &&
    css`
      font-size: 16px;
      min-height: 48px;
    `}
`;

const List = styled.ul`
  list-style: none;
  margin: 0;
  padding: 0;
  max-height: min(46vh, 360px);
  overflow-y: auto;
  ${(props) =>
    isTouch(props) &&
    css`
      max-height: none;
      flex: 1 1 auto;
    `}
  background: ${({ theme }) => theme.canvas};
  border: 2px solid ${({ theme }) => theme.borderDark};
  border-right-color: ${({ theme }) => theme.borderLightest};
  border-bottom-color: ${({ theme }) => theme.borderLightest};
`;

const Row = styled.li<{ $active: boolean }>`
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 3px 6px;
  font-size: 12px;
  cursor: default;
  ${(props) =>
    isTouch(props) &&
    css`
      min-height: 48px;
      align-items: center;
      font-size: 14px;
    `}
  color: ${({ theme, $active }) => ($active ? theme.canvasTextInvert : theme.canvasText)};
  background: ${({ theme, $active }) => ($active ? theme.hoverBackground : 'transparent')};
`;

const Kind = styled.span`
  flex: none;
  min-width: 52px;
  font-size: 10px;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  opacity: 0.7;
`;

const Title = styled.span`
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
`;

const Detail = styled.span`
  flex: none;
  max-width: 45%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11px;
  opacity: 0.75;
`;

const Empty = styled.p`
  margin: 0;
  padding: 10px;
  font-size: 12px;
  color: ${({ theme }) => theme.app.textMuted};
`;

const Info = styled.div`
  font-size: 11px;
  line-height: 1.4;
  min-height: 2.8em;
  color: ${({ theme }) => theme.app.textMuted};
`;

const EditorBar = styled.div`
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
`;

const Hint = styled.div`
  font-size: 10px;
  color: ${({ theme }) => theme.app.textMuted};
`;

interface SettingEditorProps {
  entry: PaletteEntry;
  editor: ParamEditor;
  onCommit: () => void;
}

/** The inline editor of the highlighted setting. */
function SettingEditor({ entry, editor, onCommit }: SettingEditorProps) {
  const id = entry.setting?.id;
  const value = useSceneStore((state) =>
    id === undefined ? undefined : state.document.settings[id],
  );
  if (id === undefined || typeof value !== 'number') return null;
  const label = `${entry.title} value`;
  if (editor.kind === 'toggle') {
    return (
      <Toggle
        checked={value !== 0}
        label={`${entry.title}: ${value !== 0 ? 'on' : 'off'}`}
        ariaLabel={label}
        onChange={(checked) => writeSetting(id, toggleValue(checked))}
      />
    );
  }
  if (editor.kind === 'select') {
    const options = editor.options.some((option) => option.value === value)
      ? editor.options
      : [...editor.options, { value, label: String(value) }];
    return (
      <SelectField<number>
        value={value}
        options={options}
        ariaLabel={label}
        width={220}
        onChange={(next) => writeSetting(id, next)}
      />
    );
  }
  return (
    <div
      onKeyDown={(event) => {
        // NumberField commits on Enter before this bubbles up.
        if (event.key === 'Enter') onCommit();
      }}
    >
      <NumberField
        value={value}
        {...(editor.min === undefined ? {} : { min: editor.min })}
        {...(editor.max === undefined ? {} : { max: editor.max })}
        step={editor.step}
        {...(editor.unit === undefined ? {} : { unit: editor.unit })}
        ariaLabel={label}
        width={96}
        onChange={(next) => writeSetting(id, next)}
      />
    </div>
  );
}

export interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  host: PaletteHost;
}

function PaletteBody({ onClose, host }: Omit<CommandPaletteProps, 'open'>) {
  const listId = useId();
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [entries, setEntries] = useState<readonly PaletteEntry[] | null>(null);
  const [recent, setRecent] = useState<RecentMap>(() => loadRecent());
  const inputRef = useRef<HTMLInputElement | null>(null);
  const editorRef = useRef<HTMLDivElement | null>(null);
  const activeRef = useRef<HTMLLIElement | null>(null);

  useEffect(() => {
    let live = true;
    void collectEntries().then((collected) => {
      if (live) setEntries(collected);
    });
    inputRef.current?.focus();
    return () => {
      live = false;
    };
  }, []);

  const results = useMemo(() => {
    const usable = (entries ?? []).filter((entry) => entry.enabled?.(host) !== false);
    return rank(usable, query, { recent, limit: MAX_RESULTS });
  }, [entries, host, query, recent]);

  const current = results[Math.min(active, Math.max(0, results.length - 1))];
  const activeIndex = current ? results.indexOf(current) : -1;

  useEffect(() => {
    activeRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [activeIndex, results]);

  const run = useCallback(
    (entry: PaletteEntry, jump: boolean) => {
      setRecent(recordRecent(entry.id));
      onClose();
      entry.run(host, { jump });
    },
    [host, onClose],
  );

  const focusEditor = () => {
    const field = editorRef.current?.querySelector<HTMLElement>('input, select, [role="combobox"]');
    if (!field) return false;
    field.focus();
    if (field instanceof HTMLInputElement && field.type !== 'checkbox') field.select();
    return true;
  };

  const editor = current?.setting?.editor ?? null;

  return (
    <Box>
      <SearchInput
        ref={inputRef}
        role="combobox"
        aria-label="Search settings, commands and screens"
        aria-expanded
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={current ? `${listId}-${activeIndex}` : undefined}
        placeholder="Search settings, commands, screens, colours…"
        value={query}
        autoComplete="off"
        spellCheck={false}
        fullWidth
        onChange={(event) => {
          setQuery(event.currentTarget.value);
          setActive(0);
        }}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            if (results.length === 0) return;
            const step = event.key === 'ArrowDown' ? 1 : -1;
            setActive((activeIndex + step + results.length) % results.length);
          } else if (event.key === 'Enter') {
            event.preventDefault();
            if (!current) return;
            if (event.altKey) run(current, true);
            else if (editor && focusEditor()) return;
            else run(current, false);
          } else if (event.key.toLowerCase() === 'k' && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            onClose();
          }
        }}
      />
      {entries === null ? (
        <Empty>Loading…</Empty>
      ) : results.length === 0 ? (
        <Empty>No matches.</Empty>
      ) : (
        <List id={listId} role="listbox" aria-label="Results">
          {results.map((entry, index) => (
            <Row
              key={entry.id}
              id={`${listId}-${index}`}
              role="option"
              aria-selected={index === activeIndex}
              $active={index === activeIndex}
              ref={index === activeIndex ? activeRef : undefined}
              data-kind={entry.kind}
              onMouseMove={() => {
                if (index !== activeIndex) setActive(index);
              }}
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => run(entry, event.altKey)}
            >
              <Kind>{entry.kind}</Kind>
              <Title>{entry.title}</Title>
              {entry.shortcut ? <Detail>{entry.shortcut}</Detail> : null}
              {entry.detail ? <Detail>{entry.detail}</Detail> : null}
            </Row>
          ))}
        </List>
      )}
      <Info aria-live="polite">{current?.description ?? ''}</Info>
      {current && editor ? (
        <EditorBar ref={editorRef} data-testid="palette-editor">
          <span>Set</span>
          <SettingEditor entry={current} editor={editor} onCommit={onClose} />
        </EditorBar>
      ) : null}
      <Hint>
        ↑↓ choose · Enter {editor ? 'edit the value' : 'run'} · Alt+Enter go to the screen · Esc
        close
      </Hint>
    </Box>
  );
}

/** Mount the body only while open, so each opening starts with a clean search. */
export function CommandPalette({ open, onClose, host }: CommandPaletteProps) {
  return (
    <Dialog open={open} title="Command palette" placement="top" width={560} onClose={onClose}>
      {open ? <PaletteBody onClose={onClose} host={host} /> : null}
    </Dialog>
  );
}
