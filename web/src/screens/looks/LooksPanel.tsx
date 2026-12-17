/**
 * The Looks panel (U7): look presets with thumbnails of the open scene, a
 * hover preview, one-click apply (one undo step) and before/after compare.
 *
 * Bundled looks come first, then the user's (kept in the browser, exportable
 * as `.vslook`). Hovering a card shows the look on the live preview through
 * the transient look override; nothing is written to the scene until a click.
 * Thumbnails are the open scene rendered under each look, drawn when the
 * browser is idle; with no landscape yet a colour swatch of the look's sky
 * stands in.
 */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import styled from 'styled-components';

import { CompareView } from '@/app/CompareView';
import {
  allLooks,
  applyLookWithBefore,
  compareClassicEnhanced,
  compareSnapshots,
  compareWithLook,
  deleteUserLook,
  ensureUserLooks,
  exportLooks,
  importLooksFromFile,
  isBuiltinLook,
  renameUserLook,
  saveCurrentLook,
  takeSnapshot,
  useLooksUi,
} from '@/app/looks';
import { createRenderThumbnailer, hasThumbnailScene, type Thumbnailer } from '@/app/lookThumbnails';
import { registerPaletteProvider, type PaletteEntry } from '@/app/paletteEntries';
import { finalRenderBusy } from '@/app/renderHook';
import { Button, FloatingPanel, TextField, pushToast } from '@/app/ui';
import { setLookOverride } from '@/render/lookOverride';
import type { LookPreset } from '@/scene/document';
import { applyLook, BUILTIN_LOOKS, lookChanges } from '@/scene/lookPresets';
import { selectDocument, useSceneStore } from '@/scene/store';
import { useTerrainRuntime } from '@/scene/terrainRuntime';

export const LOOKS_PANEL_ID = 'looks';

const Body = styled.div`
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
`;

const Grid = styled.div`
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
  gap: 8px;
`;

const Card = styled.button<{ $selected: boolean }>`
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 3px;
  text-align: left;
  font: inherit;
  color: inherit;
  cursor: pointer;
  background: ${({ theme }) => theme.material};
  border: 2px solid
    ${({ $selected, theme }) => ($selected ? theme.hoverBackground : theme.borderDark)};
  &:focus-visible {
    outline: 2px solid ${({ theme }) => theme.hoverBackground};
  }
`;

const Thumb = styled.div`
  position: relative;
  width: 100%;
  aspect-ratio: 16 / 9;
  background: ${({ theme }) => theme.canvas};
  overflow: hidden;
  img {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
`;

const Swatch = styled.div<{ $sky: string; $horizon: string }>`
  width: 100%;
  height: 100%;
  background: linear-gradient(${({ $sky }) => $sky}, ${({ $horizon }) => $horizon});
`;

const Name = styled.span`
  font-size: 12px;
  font-weight: bold;
`;

const Meta = styled.span`
  font-size: 11px;
  opacity: 0.75;
`;

const Row = styled.div`
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
`;

const Note = styled.p`
  margin: 0;
  font-size: 11px;
  opacity: 0.8;
`;

const rgbCss = (rgb: readonly number[] | undefined, fallback: string): string =>
  rgb ? `rgb(${rgb[0]}, ${rgb[1]}, ${rgb[2]})` : fallback;

let thumbnailer: Thumbnailer | null = null;
function getThumbnailer(): Thumbnailer {
  thumbnailer ??= createRenderThumbnailer();
  return thumbnailer;
}

const hoverOwner = {};

/** Palette entries for the looks (and the panel itself). */
export function lookPaletteEntries(userLooks: readonly LookPreset[]): PaletteEntry[] {
  const entries: PaletteEntry[] = [
    {
      id: 'looks:open',
      kind: 'screen',
      title: 'Looks panel',
      detail: 'Window',
      keywords: ['look', 'preset', 'lighting', 'golden hour', 'compare', 'before after'],
      run: (host) => host.runAction('window-looks'),
    },
  ];
  for (const look of allLooks(userLooks)) {
    entries.push({
      id: `look:${look.id}`,
      kind: 'look',
      title: `Look: ${look.label}`,
      detail: BUILTIN_LOOKS.some((builtin) => builtin.id === look.id) ? 'Built-in look' : 'My look',
      keywords: [look.label, 'look', 'preset', look.description ?? ''].filter(Boolean),
      description: look.description,
      run: () => applyLook(look),
    });
  }
  return entries;
}

/** The panel as the app mounts it: always mounted, so it feeds the command palette. */
export function LooksPanel() {
  const open = useLooksUi((state) => state.open);
  useEffect(
    () =>
      registerPaletteProvider(async () => {
        await ensureUserLooks();
        return lookPaletteEntries(useLooksUi.getState().userLooks);
      }),
    [],
  );
  return (
    <>
      <FloatingPanel
        id={LOOKS_PANEL_ID}
        open={open}
        title="Looks"
        width={460}
        defaultDock="right"
        onClose={() => useLooksUi.getState().closePanel()}
      >
        <LooksBody />
      </FloatingPanel>
      <ComparePanel />
    </>
  );
}

function ComparePanel() {
  const compare = useLooksUi((state) => state.compare);
  return (
    <FloatingPanel
      id="compare"
      open={compare !== null}
      title="Compare"
      width={520}
      defaultDock="float"
      defaultPosition={{ x: 40, y: 80 }}
      onClose={() => useLooksUi.getState().setCompare(null)}
    >
      {compare ? (
        <Body>
          <CompareView
            key={`${compare.before.url}|${compare.after.url}`}
            before={compare.before}
            after={compare.after}
          />
          <Note>Drag the handle, or focus it and use the arrow keys.</Note>
        </Body>
      ) : null}
    </FloatingPanel>
  );
}

function LooksBody() {
  const document = useSceneStore(selectDocument);
  const revisions = useSceneStore((state) => state.revisions);
  const userLooks = useLooksUi((state) => state.userLooks);
  const selected = useLooksUi((state) => state.selected);
  const busy = useLooksUi((state) => state.busy);
  const snapshotA = useLooksUi((state) => state.snapshotA);
  const snapshotB = useLooksUi((state) => state.snapshotB);
  const hasScene = useTerrainRuntime().grid !== null;
  const [name, setName] = useState('');
  const [renameTo, setRenameTo] = useState('');
  const looks = useMemo(() => allLooks(userLooks), [userLooks]);
  const queue = getThumbnailer();
  // Re-render when a thumbnail lands.
  const version = useRef(0);
  useSyncExternalStore(
    (listener) =>
      queue.subscribe(() => {
        version.current += 1;
        listener();
      }),
    () => version.current,
  );

  useEffect(() => {
    void ensureUserLooks();
  }, []);

  // Thumbnails follow the scene (revisions) and the list of looks, and stop with the panel.
  const sceneRevision = `${revisions.settings}.${revisions.colours}.${revisions.terrain}.${revisions.objects}.${revisions.trees}`;
  useEffect(() => {
    if (!hasScene || !hasThumbnailScene()) return;
    queue.request(looks);
  }, [queue, looks, sceneRevision, hasScene]);
  useEffect(
    () => () => {
      queue.cancel();
      setLookOverride(null, hoverOwner);
    },
    [queue],
  );

  const current = looks.find((look) => look.id === selected) ?? null;
  const builtin = current ? isBuiltinLook(current.id) : false;
  const hover = (look: LookPreset | null) => {
    // Thumbnails and queue jobs hold the render slot; the hover waits for them.
    if (look && finalRenderBusy()) return;
    setLookOverride(look ? { ...look } : null, hoverOwner);
  };
  const apply = (look: LookPreset) => {
    hover(null);
    void applyLookWithBefore(look);
  };
  const report = (message: string) => pushToast({ tone: 'info', message });
  const fail = (error: unknown) =>
    pushToast({ tone: 'error', message: error instanceof Error ? error.message : String(error) });

  return (
    <Body data-testid="looks-panel">
      <Grid role="list">
        {looks.map((look) => {
          const url = queue.get(look);
          const changes = lookChanges(document, look).length;
          return (
            <Card
              key={look.id}
              type="button"
              role="listitem"
              $selected={look.id === selected}
              aria-label={`Look ${look.label}`}
              title={look.description}
              data-look={look.id}
              onMouseEnter={() => hover(look)}
              onMouseLeave={() => hover(null)}
              onFocus={() => hover(look)}
              onBlur={() => hover(null)}
              onClick={() => {
                useLooksUi.getState().setSelected(look.id);
                apply(look);
              }}
            >
              <Thumb>
                {url ? (
                  <img src={url} alt="" />
                ) : (
                  <Swatch
                    $sky={rgbCss(look.colours?.['33']?.rgb, '#4a78c8')}
                    $horizon={rgbCss(look.colours?.['32']?.rgb, '#a8c4e8')}
                  />
                )}
              </Thumb>
              <Name>{look.label}</Name>
              <Meta>
                {isBuiltinLook(look.id) ? 'Built-in' : 'Mine'} · {changes} change
                {changes === 1 ? '' : 's'}
              </Meta>
            </Card>
          );
        })}
      </Grid>
      <Note>
        {hasScene
          ? 'Thumbnails show your scene. Hover to preview, click to apply (Ctrl+Z undoes it).'
          : 'No landscape yet: the swatches show each look’s sky. Create or open a landscape to see it.'}
      </Note>

      <Row>
        <Button
          size="sm"
          disabled={!current}
          onClick={() => current && apply(current)}
          aria-label="Apply selected look"
        >
          Apply
        </Button>
        <Button
          size="sm"
          disabled={!current || busy || !hasScene}
          onClick={() => current && void compareWithLook(current).catch(fail)}
        >
          Compare with current
        </Button>
        <Button
          size="sm"
          disabled={!current}
          onClick={() =>
            current &&
            void exportLooks([current], current.label)
              .then(() => report(`Exported ${current.label}`))
              .catch(fail)
          }
        >
          Export…
        </Button>
        <Button
          size="sm"
          onClick={() =>
            void importLooksFromFile()
              .then(
                (count) => count > 0 && report(`Imported ${count} look${count === 1 ? '' : 's'}`),
              )
              .catch(fail)
          }
        >
          Import…
        </Button>
        <Button
          size="sm"
          disabled={userLooks.length === 0}
          onClick={() => void exportLooks(userLooks, 'My looks').catch(fail)}
        >
          Export all mine…
        </Button>
      </Row>

      <Row>
        <TextField
          value={name}
          onChange={setName}
          placeholder="Name for the current look"
          ariaLabel="Look name"
          width={200}
        />
        <Button
          size="sm"
          disabled={name.trim() === ''}
          onClick={() =>
            void saveCurrentLook(name)
              .then((look) => {
                setName('');
                report(`Saved ${look.label}`);
              })
              .catch(fail)
          }
        >
          Save current look
        </Button>
      </Row>

      {current && !builtin ? (
        <Row>
          <TextField
            value={renameTo}
            onChange={setRenameTo}
            placeholder={current.label}
            ariaLabel="New look name"
            width={200}
          />
          <Button
            size="sm"
            disabled={renameTo.trim() === ''}
            onClick={() => {
              void renameUserLook(current.id, renameTo);
              setRenameTo('');
            }}
          >
            Rename
          </Button>
          <Button size="sm" onClick={() => void deleteUserLook(current.id)}>
            Delete
          </Button>
        </Row>
      ) : null}

      <Row>
        <Button
          size="sm"
          disabled={busy || !hasScene}
          onClick={() => void compareClassicEnhanced().catch(fail)}
        >
          Classic vs Enhanced
        </Button>
        <Button size="sm" disabled={!hasScene} onClick={() => void takeSnapshot('A').catch(fail)}>
          {snapshotA ? 'Retake A' : 'Snapshot A'}
        </Button>
        <Button size="sm" disabled={!hasScene} onClick={() => void takeSnapshot('B').catch(fail)}>
          {snapshotB ? 'Retake B' : 'Snapshot B'}
        </Button>
        <Button size="sm" disabled={!snapshotA || !snapshotB} onClick={compareSnapshots}>
          Compare A / B
        </Button>
      </Row>
      <Note>Applying a look also opens a before/after of the preview.</Note>
    </Body>
  );
}
