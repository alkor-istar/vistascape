import styled from 'styled-components';

import { addKey, sameTarget } from '@/scene/trackEdits';
import { useSceneStore } from '@/scene/store';
import { useUiStore } from '@/scene/uiState';
import { trackCost } from '@/scene/tracks';

import { Tooltip } from './Tooltip';

/** The setting (and vector component) a field edits. */
export interface KeyableTarget {
  id: string;
  index?: number;
}

const Diamond = styled.button<{ $keyed: boolean }>`
  appearance: none;
  flex: none;
  width: 14px;
  height: 14px;
  padding: 0;
  border: 1px solid ${({ theme }) => theme.borderDark};
  background: ${({ theme, $keyed }) => ($keyed ? theme.app.accent : theme.material)};
  color: ${({ theme, $keyed }) => ($keyed ? theme.material : theme.materialText)};
  font-size: 9px;
  line-height: 1;
  cursor: pointer;
`;

/**
 * The "◆" key button next to an animatable field. It only shows while the
 * keyframe timeline is open (`trackEditorOpen`) and the setting has a cost
 * class in the catalogue. A click adds a key with the field's current value at
 * the timeline's current frame (the Path scrubber's frame, else 0).
 */
export function KeyButton({ target }: { target: KeyableTarget }) {
  const open = useUiStore((state) => state.trackEditorOpen);
  const frame = useUiStore((state) => state.pathFrame);
  const keyed = useSceneStore(
    (state) =>
      state.document.animation?.tracks.some((track) =>
        sameTarget(track.target, { kind: 'setting', ...target }),
      ) ?? false,
  );
  if (!open || trackCost({ kind: 'setting', ...target }) === null) return null;
  const label = `Add key for ${target.id}${target.index === undefined ? '' : ` [${target.index}]`}`;
  return (
    <Tooltip text={`${label} at the current frame`} enterDelay={400}>
      <Diamond
        type="button"
        $keyed={keyed}
        aria-label={label}
        data-testid="key-button"
        onClick={() => addKey({ kind: 'setting', ...target }, frame ?? 0)}
      >
        ◆
      </Diamond>
    </Tooltip>
  );
}
