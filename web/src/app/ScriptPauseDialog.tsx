/**
 * The script's `Pause` prompt: the renderer's modal "Continue or Stop
 * script?" (F10, script-commands.md "How a script runs").
 *
 * The run is *suspended* while this is open — the `Pause` hook's promise is the
 * run's next line — so the answer decides whether the rest of the script runs
 * at all. Continue is the default (Return in the renderer); closing the dialog
 * with Esc or ✕ counts as Continue, so a stray key never discards a run.
 *
 * The request and the resolver live in `useSceneFile` (`askScriptPause`); this
 * component only renders them.
 */
import styled from 'styled-components';

import { Button, Dialog } from '@/app/ui';
import type { ScriptPauseAnswer, ScriptPauseRequest } from '@/app/useSceneFile';

const Text = styled.p`
  margin: 0 0 8px;
  font-size: 12px;
  line-height: 1.5;
`;

export interface ScriptPauseDialogProps {
  request: ScriptPauseRequest | null;
  onAnswer: (answer: ScriptPauseAnswer) => void;
}

export function ScriptPauseDialog({ request, onAnswer }: ScriptPauseDialogProps) {
  return (
    <Dialog
      open={request !== null}
      title="Continue or Stop script?"
      onClose={() => onAnswer('continue')}
      width={400}
      footer={
        <>
          <Button onClick={() => onAnswer('stop')}>Stop</Button>
          <Button primary onClick={() => onAnswer('continue')}>
            Continue
          </Button>
        </>
      }
    >
      <Text>
        {request?.script ?? 'The script'} paused at line {request?.line ?? 0}. Continue with the
        next command, or stop the run here?
      </Text>
      <Text>
        The commands already run stay in the scene; each was its own undo step, and stopping keeps
        them.
      </Text>
    </Dialog>
  );
}
