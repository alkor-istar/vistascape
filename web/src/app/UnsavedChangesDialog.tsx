/**
 * The "unsaved changes" confirmation shared by every action that would drop
 * the open scene's edits: File ▸ New, File ▸ Exit / Alt-X and the loads that
 * replace the document (Open Landscape, Open Region, the Import leaves, and a
 * Run Script whose script loads a landscape). See docs/user-guide.md.
 *
 * Three answers, the same for every action:
 *
 * - **Save and …** runs File ▸ Save Landscape (the native `.vscape`
 *   download) and continues only once the scene is clean; a cancelled or
 *   failed save leaves the dialog open.
 * - **… without saving** continues and drops the edits.
 * - **Cancel** (or Esc / ✕ / an overlay click) does nothing.
 *
 * The request and its answers live in `useSceneFile` (`confirmUnsaved`); this
 * component only renders them.
 */
import styled from 'styled-components';

import { Button, Dialog } from '@/app/ui';

/** What the user was doing when the dialog asked. */
export type UnsavedAction = 'exit' | 'new' | 'open' | 'import' | 'region' | 'script';

export type UnsavedAnswer = 'save' | 'discard' | 'cancel';

/** An open confirmation. */
export interface UnsavedRequest {
  action: UnsavedAction;
  /** The open scene's name (null for an unnamed scene). */
  sceneName: string | null;
  /** The file about to be loaded or run (null for Exit). */
  target: string | null;
  /** True while Save runs: the buttons are disabled until it settles. */
  saving: boolean;
}

const Text = styled.p`
  margin: 0 0 8px;
  font-size: 12px;
  line-height: 1.5;
`;

interface Wording {
  title: string;
  /** Lower-case verb for "Save and <verb>" / "<Verb> without saving". */
  verb: string;
}

const WORDING: Readonly<Record<UnsavedAction, Wording>> = {
  exit: { title: 'Exit VistaScape', verb: 'exit' },
  new: { title: 'New Landscape', verb: 'start over' },
  open: { title: 'Open Landscape', verb: 'open' },
  import: { title: 'Import', verb: 'import' },
  region: { title: 'Open Region', verb: 'open' },
  script: { title: 'Run Script', verb: 'run' },
};

function capitalise(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export interface UnsavedChangesDialogProps {
  request: UnsavedRequest | null;
  onAnswer: (answer: UnsavedAnswer) => void;
}

export function UnsavedChangesDialog({ request, onAnswer }: UnsavedChangesDialogProps) {
  const wording = WORDING[request?.action ?? 'exit'];
  const saving = request?.saving ?? false;
  const scene = request?.sceneName ?? 'This landscape';
  const isExit = request?.action === 'exit';
  return (
    <Dialog
      open={request !== null}
      title={wording.title}
      onClose={() => {
        if (!saving) onAnswer('cancel');
      }}
      footer={
        <>
          <Button disabled={saving} onClick={() => onAnswer('cancel')}>
            Cancel
          </Button>
          <Button disabled={saving} onClick={() => onAnswer('discard')}>
            {capitalise(wording.verb)} without saving
          </Button>
          <Button primary disabled={saving} onClick={() => onAnswer('save')}>
            Save and {wording.verb}
          </Button>
        </>
      }
    >
      {isExit ? (
        <>
          <Text>
            {scene} has unsaved changes. Save and exit downloads it as a <code>.vscape</code> file
            (the native format, lossless); Exit without saving closes the session and keeps the
            changes only in this page, where Reopen returns to them.
          </Text>
          <Text>
            Exiting clears the session autosave, so a later visit will not reopen this scene
            unexpectedly.
          </Text>
        </>
      ) : (
        <>
          <Text>
            {scene} has unsaved changes, and {request?.target ?? 'this file'} will replace it.
          </Text>
          <Text>
            Save and {wording.verb} downloads the open scene as a <code>.vscape</code> file (the
            native format, lossless) first; {capitalise(wording.verb)} without saving drops the
            changes, which Undo cannot bring back. Cancel keeps the open scene as it is.
          </Text>
        </>
      )}
      {saving ? <Text>Saving…</Text> : null}
    </Dialog>
  );
}
