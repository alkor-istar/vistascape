/**
 * The water tools' prompts (D7 §6, D2 §3.2): "Desired lake level:" (default:
 * the clicked cell's height) before a lake, "Accept lake?" / "Accept river?"
 * after either tool, and — on the sea-level path — "Erase old
 * Rivers/Lakes/Seas?" (only when there is old water) then "Accept Sea?". No to
 * any confirmation leaves the landscape and the history untouched.
 * `scene/waterTools.ts` asks; this dialog answers while a topo map or the Water
 * screen is mounted.
 */
import { useEffect, useState, useSyncExternalStore } from 'react';

import { Button, Dialog, Field, NumberField, Stack } from '@/app/ui';
import {
  answerWaterToolPrompt,
  getWaterToolPrompt,
  isWaterToolPromptHost,
  nextWaterToolPromptHost,
  registerWaterToolPromptHost,
  subscribeWaterTools,
} from '@/scene/waterTools';

export function WaterToolPrompts() {
  const [host] = useState(nextWaterToolPromptHost);
  useEffect(() => registerWaterToolPromptHost(host), [host]);
  const prompt = useSyncExternalStore(subscribeWaterTools, getWaterToolPrompt, getWaterToolPrompt);
  // Re-renders when the host list changes (another map mounted or went away).
  const isHost = useSyncExternalStore(
    subscribeWaterTools,
    () => isWaterToolPromptHost(host),
    () => false,
  );

  if (!prompt || !isHost) return null;
  if (prompt.kind === 'lake-level') {
    return <LakeLevelDialog key={prompt.serial} defaultLevel={prompt.defaultLevel} />;
  }
  if (prompt.kind === 'erase-old') {
    return (
      <ConfirmDialog
        key={prompt.serial}
        title="Sea level"
        question="Erase old Rivers/Lakes/Seas?"
      />
    );
  }
  if (prompt.kind === 'accept-sea') {
    return <ConfirmDialog key={prompt.serial} title="Set sea level" question="Accept Sea?" />;
  }
  const noun = prompt.tool === 'lake' ? 'lake' : 'river';
  return (
    <ConfirmDialog
      key={prompt.serial}
      title={prompt.tool === 'lake' ? 'Create lake' : 'Create river'}
      question={`Accept ${noun}?`}
    />
  );
}

/** A Yes/No confirmation (the renderer's  dialogs). */
function ConfirmDialog({ title, question }: { title: string; question: string }) {
  return (
    <Dialog
      open
      title={title}
      onClose={() => answerWaterToolPrompt(false)}
      footer={
        <>
          <Button primary onClick={() => answerWaterToolPrompt(true)}>
            Yes
          </Button>
          <Button onClick={() => answerWaterToolPrompt(false)}>No</Button>
        </>
      }
    >
      <Stack gap={6}>
        <span>{question}</span>
      </Stack>
    </Dialog>
  );
}

/** "Desired lake level:" — one per prompt (keyed), starting at its default. */
function LakeLevelDialog({ defaultLevel }: { defaultLevel: number }) {
  const [level, setLevel] = useState(defaultLevel);
  return (
    <Dialog
      open
      title="Create lake"
      onClose={() => answerWaterToolPrompt(null)}
      footer={
        <>
          <Button primary onClick={() => answerWaterToolPrompt(level)}>
            OK
          </Button>
          <Button onClick={() => answerWaterToolPrompt(null)}>Cancel</Button>
        </>
      }
    >
      <Field label="Desired lake level:">
        <NumberField
          value={level}
          step={1}
          unit="m"
          width={100}
          ariaLabel="Desired lake level"
          onChange={(next) => setLevel(Math.trunc(next))}
        />
      </Field>
    </Dialog>
  );
}
