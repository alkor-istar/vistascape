/**
 * Help menu dialogs (S1): Hints, About VistaScape, About Landscape and About
 * Image. One controlled component renders whichever dialog is open; each
 * dialog body is its own component, so the scene/terrain subscriptions only
 * exist while the dialog is up.
 */
import { useShallow } from 'zustand/react/shallow';
import styled from 'styled-components';

import packageJson from '../../package.json';

import { PORT_HINTS } from '@/app/helpContent';
import { appRows, imageRows, landscapeRows, type HelpRow, type ImageFacts } from '@/app/helpFacts';
import { displayShortcut, groupShortcuts, isMacPlatform } from '@/app/shortcuts';
import { Button, Dialog } from '@/app/ui';
import { selectSceneInfo, useSceneStore } from '@/scene/store';
import { useTerrainRuntime } from '@/scene/terrainRuntime';

export type HelpDialogId =
  'hints' | 'shortcuts' | 'about-vistascape' | 'about-landscape' | 'about-image';

const Facts = styled.dl`
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  gap: 4px 14px;
  margin: 0 0 4px;
  font-size: 12px;
  line-height: 1.45;

  dt {
    color: ${({ theme }) => theme.app.textMuted};
  }

  dd {
    margin: 0;
    overflow-wrap: anywhere;
  }
`;

const Hints = styled.ol`
  display: grid;
  gap: 8px;
  margin: 0;
  padding-left: 20px;
  font-size: 12px;
  line-height: 1.5;
`;

const Note = styled.p`
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
`;

const Scope = styled.section`
  margin: 0 0 10px;
`;

const ScopeTitle = styled.h3`
  margin: 0 0 3px;
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: ${({ theme }) => theme.app.textMuted};
`;

const Keys = styled.table`
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;

  th,
  td {
    padding: 2px 6px 2px 0;
    text-align: left;
    vertical-align: top;
    line-height: 1.4;
  }

  th {
    font-weight: 400;
    color: ${({ theme }) => theme.canvasText};
  }

  td {
    white-space: nowrap;
    font-family: ui-monospace, 'SFMono-Regular', Menlo, Consolas, monospace;
    color: ${({ theme }) => theme.app.textMuted};
  }
`;

function FactList({ rows }: { rows: readonly HelpRow[] }) {
  return (
    <Facts>
      {rows.map((row) => (
        <div key={row.label} style={{ display: 'contents' }}>
          <dt>{row.label}</dt>
          <dd>{row.value}</dd>
        </div>
      ))}
    </Facts>
  );
}

function Close({ onClose }: { onClose: () => void }) {
  return <Button onClick={onClose}>Close</Button>;
}

function HintsDialog({ onClose }: { onClose: () => void }) {
  return (
    <Dialog open title="Hints" onClose={onClose} footer={<Close onClose={onClose} />} width={520}>
      <Hints data-testid="help-hints">
        {PORT_HINTS.map((hint) => (
          <li key={hint}>{hint}</li>
        ))}
      </Hints>
    </Dialog>
  );
}

/**
 * Help ▸ Keyboard Shortcuts: a table generated from `app/shortcuts.ts`, so a
 * shortcut added to the registry appears here (and an accelerator in the menu)
 * without touching this component.
 */
function ShortcutsDialog({ onClose }: { onClose: () => void }) {
  const isMac = isMacPlatform();
  const groups = groupShortcuts();
  return (
    <Dialog
      open
      title="Keyboard Shortcuts"
      onClose={onClose}
      footer={<Close onClose={onClose} />}
      width={560}
    >
      <Note>
        Global keys work from the workspace and the 3D view. A text field keeps its own editing
        keys; Esc stops a running generation or render unless a field, dialog or menu owns it. The
        other groups are the keys their own panel handles while it has the focus.
      </Note>
      <div data-testid="help-shortcuts" style={{ marginTop: 10 }}>
        {groups.map((group) => (
          <Scope key={group.scope} aria-label={group.label} data-shortcut-scope={group.scope}>
            <ScopeTitle>{group.label}</ScopeTitle>
            <Keys aria-label={`${group.label} shortcuts`}>
              <tbody>
                {group.shortcuts.map((shortcut) => (
                  <tr key={shortcut.id} data-shortcut-id={shortcut.id}>
                    <th scope="row">{shortcut.label}</th>
                    <td>{displayShortcut(shortcut, isMac)}</td>
                  </tr>
                ))}
              </tbody>
            </Keys>
          </Scope>
        ))}
      </div>
    </Dialog>
  );
}

function AboutVistaScapeDialog({
  kernelVersion,
  onClose,
}: {
  kernelVersion: string | null;
  onClose: () => void;
}) {
  const rows = appRows({
    version: packageJson.version,
    kernelVersion,
    mode: import.meta.env.MODE,
  });
  return (
    <Dialog
      open
      title="About VistaScape"
      onClose={onClose}
      footer={<Close onClose={onClose} />}
      width={460}
    >
      <FactList rows={rows} />
      <Note>
        An independent browser landscape renderer. It can read and write legacy scene formats for
        compatibility. Not affiliated with or endorsed by the renderer software&apos;s authors.
      </Note>
    </Dialog>
  );
}

function AboutLandscapeDialog({ onClose }: { onClose: () => void }) {
  const info = useSceneStore(useShallow(selectSceneInfo));
  const terrain = useTerrainRuntime();
  const source = useSceneStore((state) => state.document.terrain.source);
  const rows = landscapeRows({
    fileName: info.fileName,
    width: info.width,
    height: info.height,
    spacingX: terrain.spacingX,
    spacingY: terrain.spacingY,
    source: info.source,
    seed: source.kind === 'generated' ? source.seed : undefined,
    range: terrain.grid ? { min: terrain.minElevation, max: terrain.maxElevation } : null,
  });
  return (
    <Dialog
      open
      title="About Landscape"
      onClose={onClose}
      footer={<Close onClose={onClose} />}
      width={460}
    >
      <FactList rows={rows} />
    </Dialog>
  );
}

function AboutImageDialog({ image, onClose }: { image: ImageFacts | null; onClose: () => void }) {
  return (
    <Dialog
      open
      title="About Image"
      onClose={onClose}
      footer={<Close onClose={onClose} />}
      width={400}
    >
      {image ? (
        <FactList rows={imageRows(image)} />
      ) : (
        <Note>
          No image yet — press Render, or load a picture from Image ▸ Load. The Image window shows
          the most recently rendered or loaded picture.
        </Note>
      )}
    </Dialog>
  );
}

export interface HelpDialogsProps {
  /** The open dialog, or null when the Help menu chose nothing. */
  id: HelpDialogId | null;
  onClose: () => void;
  /** The Image window's current picture, for About Image. */
  image: ImageFacts | null;
  kernelVersion?: string | null;
}

/** Renders the one open Help dialog; nothing when `id` is null. */
export function HelpDialogs({ id, onClose, image, kernelVersion = null }: HelpDialogsProps) {
  switch (id) {
    case 'hints':
      return <HintsDialog onClose={onClose} />;
    case 'shortcuts':
      return <ShortcutsDialog onClose={onClose} />;
    case 'about-vistascape':
      return <AboutVistaScapeDialog kernelVersion={kernelVersion} onClose={onClose} />;
    case 'about-landscape':
      return <AboutLandscapeDialog onClose={onClose} />;
    case 'about-image':
      return <AboutImageDialog image={image} onClose={onClose} />;
    default:
      return null;
  }
}
