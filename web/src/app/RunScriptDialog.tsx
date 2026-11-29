/**
 * File ▸ Run Script… — the script picker plus VistaScape's `-o` / `-t` output
 * option (F9).
 *
 * The renderer's Run Script was a bare file dialog: the script's frame output
 * came from the command line (`-o<base>`, `-t<targa|jpeg|bmp>`), and
 * `AutoSaveOn` without `-o` was forced off. A browser has no command line, so
 * this dialog carries the same two choices:
 *
 *  - **no frame output** — the script runs like `-o` absent (AutoSave stays
 *    off; `Save*` commands still save the last frame);
 *  - **ZIP archive** — every AutoSave frame becomes an entry named
 *    `<base>NNNNN.<ext>` in one downloaded ZIP;
 *  - **folder** — the same names written straight into a picked directory
 *    (File System Access), so a long run never holds the frames in memory.
 *
 * The script itself is picked here too; the dialog's Run handler is the click
 * that a folder picker needs for transient activation.
 */
import { useState } from 'react';
import styled from 'styled-components';

import { Button, Dialog, Field, SelectField, TextField } from '@/app/ui';
import type { RunScriptRequest } from '@/app/useSceneFile';
import { openFile, supportsDirectoryPicker, type OpenedFile } from '@/io/fileAccess';
import type { ScriptFrameFormat } from '@/scene/script/interpreter';

const Text = styled.p`
  margin: 0 0 8px;
  font-size: 12px;
  line-height: 1.5;
`;

const Fields = styled.div`
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 6px;
  margin-bottom: 8px;
`;

const ScriptRow = styled.div`
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
`;

const ScriptName = styled.span`
  min-width: 0;
  flex: 1 1 auto;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  color: ${({ theme }) => theme.app.textMuted};
`;

const Note = styled.p`
  margin: 0;
  font-size: 11px;
  line-height: 1.5;
  color: ${({ theme }) => theme.app.textMuted};
`;

/** The output modes: the dialog's `-o` choices. */
type OutputMode = 'none' | 'zip' | 'directory';

const OUTPUT_OPTIONS: readonly { value: OutputMode; label: string }[] = [
  { value: 'none', label: 'No frame output (AutoSave off)' },
  { value: 'zip', label: 'ZIP archive of frames' },
  ...(supportsDirectoryPicker()
    ? [{ value: 'directory' as const, label: 'Folder (one file per frame)' }]
    : []),
];

const FORMAT_OPTIONS: readonly { value: ScriptFrameFormat; label: string }[] = [
  { value: 'png', label: 'PNG' },
  { value: 'jpg', label: 'JPEG' },
  { value: 'bmp', label: 'BMP' },
  { value: 'tga', label: 'Targa' },
];

/** `scene.scr` → `scene`, the dialog's default frame base. */
function baseFromName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? name;
  return base.replace(/\.scr$/i, '');
}

export interface RunScriptDialogProps {
  open: boolean;
  onClose: () => void;
  onRun: (request: RunScriptRequest) => void;
}

/**
 * A mounted form per open: the wrapper returns null while closed, so opening
 * always starts from a fresh request (a cancelled dialog keeps nothing) and
 * no state-resetting effect is needed.
 */
export function RunScriptDialog({ open, onClose, onRun }: RunScriptDialogProps) {
  if (!open) return null;
  return <RunScriptForm onClose={onClose} onRun={onRun} />;
}

function RunScriptForm({ onClose, onRun }: Omit<RunScriptDialogProps, 'open'>) {
  const [file, setFile] = useState<OpenedFile | null>(null);
  const [mode, setMode] = useState<OutputMode>('none');
  const [base, setBase] = useState('frames');
  const [format, setFormat] = useState<ScriptFrameFormat>('png');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const chooseFile = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const picked = await openFile('.scr', 'Script');
      if (!picked) return;
      setFile(picked);
      setBase(baseFromName(picked.name));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  };

  const run = (): void => {
    if (!file) return;
    const output =
      mode === 'none' ? null : { mode, base: base.trim() || baseFromName(file.name), format };
    onRun({ file, output });
  };

  return (
    <Dialog
      open
      title="Run Script"
      onClose={onClose}
      width={440}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button primary disabled={!file || busy} onClick={run}>
            Run
          </Button>
        </>
      }
    >
      <Text>
        Run a VistaScape <code>.SCR</code> script against the open scene. The scene is edited with
        undoable steps unless the script loads a landscape.
      </Text>
      <Fields>
        <Field label="Script" inline>
          <ScriptRow>
            <ScriptName title={file?.name ?? undefined}>
              {file?.name ?? 'No script chosen'}
            </ScriptName>
            <Button onClick={() => void chooseFile()} disabled={busy}>
              Choose…
            </Button>
          </ScriptRow>
        </Field>
        <Field
          label="Frame output"
          help="The renderer's -o<base> and -t frame type. AutoSaveOn writes <base>NNNNN.<ext>; without a base the renderer forces AutoSave off."
        >
          <SelectField
            value={mode}
            options={OUTPUT_OPTIONS}
            onChange={setMode}
            ariaLabel="Frame output"
          />
        </Field>
        <Field
          label="Frame base"
          help="The <base> of <base>NNNNN.<ext>. Dots and folders are not guaranteed to survive the picker."
        >
          <TextField
            value={base}
            onChange={setBase}
            disabled={mode === 'none'}
            ariaLabel="Frame base"
          />
        </Field>
        <Field
          label="Frame format"
          help="The renderer's -ttt/-tj/-tb; PCX (8-bit) is out of scope."
        >
          <SelectField
            value={format}
            options={FORMAT_OPTIONS}
            onChange={setFormat}
            disabled={mode === 'none'}
            ariaLabel="Frame format"
          />
        </Field>
      </Fields>
      {error ? <Note role="alert">{error}</Note> : null}
      <Note>
        A script using <code>SaveTarga24</code>, <code>SaveBMP24</code> or <code>SaveJPG</code>{' '}
        saves the last rendered frame independently of this option. Save Targa follows the
        scene&apos;s sticky RLE choice.
      </Note>
    </Dialog>
  );
}
