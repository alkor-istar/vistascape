/**
 * The keyframe timeline (usability plan U8): one row per track with a key
 * diamond per key on a frame ruler shared with the path's frame count, a key
 * editor (frame, value, ease, delete), track presets and the cost class of
 * every track.
 *
 * Every change is one store `update` (`scene/trackEdits.ts`); dragging a key
 * coalesces. While the timeline is mounted, animatable fields elsewhere show a
 * "◆" key button (`trackEditorOpen`), and the preview shows the animated look
 * at the chosen frame through the transient `render/trackOverride.ts`.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import styled, { css } from 'styled-components';

import {
  Button,
  Field,
  isTouch,
  NumberField,
  SelectField,
  Stack,
  TOUCH_TARGET_PX,
  Toggle,
} from '@/app/ui';
import { clearTrackOverride, setTrackFrame } from '@/render/trackOverride';
import type { AnimationTrack, TrackEase, TrackTarget } from '@/scene/document';
import { ATTRIBUTE_KEYS, type AttributeKey } from '@/scene/schema.gen';
import { useSceneStore } from '@/scene/store';
import {
  addKey,
  addTracks,
  currentTargetValue,
  deleteKey,
  moveKey,
  removeTrack,
  setKeyEase,
  setKeyValue,
  setTrackEnabled,
  targetLabel,
} from '@/scene/trackEdits';
import { TRACK_PRESETS, presetTracks, type TrackPreset } from '@/scene/trackPresets';
import {
  COST_LABEL,
  animatableSettingIds,
  outOfRangeKeys,
  settingComponents,
  trackCost,
} from '@/scene/tracks';
import { useUiStore } from '@/scene/uiState';

import { Group, GroupTitle, Note, Row } from '../shared';

const TrackRow = styled.div`
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 2px 6px;
  align-items: center;
`;

const TrackTitle = styled.div`
  display: flex;
  gap: 6px;
  align-items: center;
  min-width: 0;
  font-size: 12px;
  color: ${({ theme }) => theme.canvasText};
`;

const Cost = styled.span`
  font-size: 10px;
  opacity: 0.7;
  white-space: nowrap;
`;

const Strip = styled.div`
  position: relative;
  grid-column: 1 / -1;
  height: 20px;
  border: 1px solid ${({ theme }) => theme.borderDark};
  background: ${({ theme }) => theme.canvas};
  touch-action: none;
`;

const Cursor = styled.div`
  position: absolute;
  top: 0;
  bottom: 0;
  width: 1px;
  background: ${({ theme }) => theme.app.accent};
  pointer-events: none;
`;

const Key = styled.button<{ $selected: boolean; $outside: boolean }>`
  appearance: none;
  position: absolute;
  top: 3px;
  width: 12px;
  height: 12px;
  margin-left: -6px;
  padding: 0;
  border: 1px solid ${({ theme }) => theme.borderDark};
  transform: rotate(45deg) scale(0.8);
  background: ${({ theme, $selected }) => ($selected ? theme.app.accent : theme.material)};
  opacity: ${({ $outside }) => ($outside ? 0.35 : 1)};
  cursor: ew-resize;
  ${(props) =>
    isTouch(props) &&
    css`
      /* The diamond stays small; a 48 px hit area surrounds it. */
      &::after {
        content: '';
        position: absolute;
        top: 50%;
        left: 50%;
        width: ${TOUCH_TARGET_PX / 0.8 / 1.4142}px;
        height: ${TOUCH_TARGET_PX / 0.8 / 1.4142}px;
        transform: translate(-50%, -50%);
      }
    `}
`;

const Ruler = styled.div`
  display: flex;
  justify-content: space-between;
  font-size: 10px;
  font-variant-numeric: tabular-nums;
  color: ${({ theme }) => theme.canvasText};
`;

interface Selection {
  trackId: string;
  index: number;
}

/** Owner of the timeline's own preview override. */
const timelineOwner: object = {};

/** Every target the "Add track" menu offers (vector settings per component). */
export function animatableTargets(): { value: string; label: string; target: TrackTarget }[] {
  const out: { value: string; label: string; target: TrackTarget }[] = [];
  for (const id of animatableSettingIds()) {
    const count = settingComponents(id);
    if (count === 1) {
      out.push({ value: id, label: id, target: { kind: 'setting', id } });
    } else {
      for (let index = 0; index < count; index += 1) {
        out.push({
          value: `${id}.${index}`,
          label: `${id} [${index}]`,
          target: { kind: 'setting', id, index },
        });
      }
    }
  }
  return out;
}

const COLOUR_CHANNELS: { value: 'rgb' | AttributeKey; label: string }[] = [
  { value: 'rgb', label: 'RGB colour' },
  ...ATTRIBUTE_KEYS.map((key) => ({ value: key, label: key })),
];

const EASES: { value: TrackEase; label: string }[] = [
  { value: 'linear', label: 'Linear' },
  { value: 'smooth', label: 'Smooth' },
  { value: 'step', label: 'Step (hold)' },
];

export interface TimelineProps {
  /** Frames the path expands to (0 without a path). */
  frameCount: number;
}

export function Timeline({ frameCount }: TimelineProps) {
  const document = useSceneStore((state) => state.document);
  const tracks = document.animation?.tracks ?? [];
  const pathFrame = useUiStore((state) => state.pathFrame);
  const setPathFrame = useUiStore((state) => state.setPathFrame);
  const setTrackEditorOpen = useUiStore((state) => state.setTrackEditorOpen);
  const [selected, setSelected] = useState<Selection | null>(null);
  const [addId, setAddId] = useState('haze');
  const [slot, setSlot] = useState(0x21);
  const [channel, setChannel] = useState<'rgb' | AttributeKey>('rgb');
  const [presetId, setPresetId] = useState<TrackPreset['id']>('time-lapse');
  const [presetNote, setPresetNote] = useState<string | null>(null);
  const targets = useMemo(() => animatableTargets(), []);

  useEffect(() => {
    setTrackEditorOpen(true);
    return () => {
      setTrackEditorOpen(false);
      clearTrackOverride(timelineOwner);
    };
  }, [setTrackEditorOpen]);

  // The preview shows the animated look at the chosen frame.
  useEffect(() => {
    if (pathFrame === null) clearTrackOverride(timelineOwner);
    else setTrackFrame(document, pathFrame, timelineOwner);
  }, [document, pathFrame]);

  const lastFrame = Math.max(0, frameCount - 1);
  const maxKeyFrame = tracks.reduce(
    (max, track) => Math.max(max, ...track.keys.map((key) => key.frame), 0),
    0,
  );
  const span = Math.max(1, lastFrame, maxKeyFrame);
  const frame = pathFrame ?? 0;
  const percent = (value: number): string =>
    `${(Math.min(span, Math.max(0, value)) / span) * 100}%`;

  const selectedTrack = selected
    ? tracks.find((track) => track.id === selected.trackId)
    : undefined;
  const selectedKey = selectedTrack?.keys[selected?.index ?? -1];

  const frameFromPointer = (strip: HTMLElement, clientX: number): number => {
    const rect = strip.getBoundingClientRect();
    if (rect.width <= 0) return 0;
    return Math.round(Math.min(1, Math.max(0, (clientX - rect.left) / rect.width)) * span);
  };

  const dragRef = useRef<{ trackId: string; start: number; index: number } | null>(null);

  const addSelectedTrack = (): void => {
    const option = targets.find((entry) => entry.value === addId);
    if (option) addKey(option.target, frame);
  };

  const addColourTrack = (): void => {
    if (document.colours.slots[slot]) addKey({ kind: 'colour', slot, channel }, frame);
  };

  const applyPreset = (): void => {
    const frames = frameCount > 1 ? frameCount : 100;
    const built = presetTracks(presetId, document, frames);
    if (built.length === 0) {
      setPresetNote('The sun never rises on that date at this location: no tracks were added.');
      return;
    }
    const count = addTracks(built);
    setPresetNote(
      `Added ${count} track${count === 1 ? '' : 's'} over ${frames} frames${
        frameCount > 1 ? '' : ' (no path yet: 100 frames assumed)'
      }.`,
    );
  };

  const renderValueEditor = (track: AnimationTrack, index: number) => {
    const key = track.keys[index]!;
    if (Array.isArray(key.value)) {
      const rgb = key.value;
      return (
        <Row>
          {['R', 'G', 'B'].map((name, channelIndex) => (
            <Field key={name} label={name}>
              <NumberField
                value={rgb[channelIndex] ?? 0}
                min={0}
                max={255}
                step={1}
                ariaLabel={`Key ${name}`}
                onChange={(value) => {
                  const next = [...rgb];
                  next[channelIndex] = value;
                  setKeyValue(track.id, index, next);
                }}
              />
            </Field>
          ))}
        </Row>
      );
    }
    return (
      <Field label="Value">
        <NumberField
          value={key.value}
          step={track.target.kind === 'setting' && Number.isInteger(key.value) ? 1 : 0.1}
          ariaLabel="Key value"
          onChange={(value) => setKeyValue(track.id, index, value)}
        />
      </Field>
    );
  };

  return (
    <Group data-testid="timeline">
      <GroupTitle>Keyframes</GroupTitle>
      <Note>
        Any animatable parameter can have keys over the path's frames. Add a key with the ◆ button
        next to a field, or add a track below. Keys are stored in frames: if the path gets shorter,
        keys past its end are greyed and stay in the scene.
      </Note>

      <Field
        label="Preview frame"
        help="Shows the animated look at this frame in the preview (the Path screen's frame cursor)."
      >
        <NumberField
          value={frame}
          min={0}
          max={span}
          step={1}
          ariaLabel="Timeline frame"
          onChange={(value) => setPathFrame(Math.round(value))}
        />
      </Field>
      <Ruler aria-hidden="true">
        <span>0</span>
        <span>{Math.round(span / 2)}</span>
        <span>{span}</span>
      </Ruler>

      <Stack gap={6}>
        {tracks.length === 0 ? (
          <Note data-testid="timeline-empty">No tracks yet.</Note>
        ) : (
          tracks.map((track) => {
            const cost = trackCost(track.target);
            const outside = outOfRangeKeys(track, frameCount > 0 ? frameCount : span + 1);
            return (
              <TrackRow key={track.id} data-testid="timeline-track" data-track={track.id}>
                <TrackTitle>
                  <Toggle
                    checked={track.enabled}
                    label={targetLabel(track.target)}
                    ariaLabel={`Enable ${track.id}`}
                    onChange={(checked) => setTrackEnabled(track.id, checked)}
                  />
                  <Cost data-testid="timeline-cost">
                    {cost ? COST_LABEL[cost] : 'not animatable'}
                  </Cost>
                  {outside > 0 ? <Cost>{outside} key(s) past the path end</Cost> : null}
                </TrackTitle>
                <Button
                  aria-label={`Remove ${track.id}`}
                  onClick={() => {
                    if (selected?.trackId === track.id) setSelected(null);
                    removeTrack(track.id);
                  }}
                >
                  ×
                </Button>
                <Strip
                  onPointerDown={(event) => {
                    if (event.target === event.currentTarget) {
                      setPathFrame(frameFromPointer(event.currentTarget, event.clientX));
                    }
                  }}
                >
                  {pathFrame !== null ? <Cursor style={{ left: percent(frame) }} /> : null}
                  {track.keys.map((key, index) => (
                    <Key
                      key={index}
                      type="button"
                      data-testid="timeline-key"
                      aria-label={`${track.id} key at frame ${key.frame}`}
                      $selected={selected?.trackId === track.id && selected.index === index}
                      $outside={frameCount > 0 && key.frame > lastFrame}
                      style={{ left: percent(key.frame) }}
                      onClick={() => setSelected({ trackId: track.id, index })}
                      onPointerDown={(event) => {
                        event.stopPropagation();
                        dragRef.current = { trackId: track.id, start: index, index };
                        setSelected({ trackId: track.id, index });
                        event.currentTarget.setPointerCapture?.(event.pointerId);
                      }}
                      onPointerMove={(event) => {
                        const drag = dragRef.current;
                        const strip = event.currentTarget.parentElement;
                        if (!drag || !strip || drag.trackId !== track.id) return;
                        const next = moveKey(
                          track.id,
                          drag.index,
                          frameFromPointer(strip, event.clientX),
                          drag.start,
                        );
                        if (next !== null && next >= 0) {
                          drag.index = next;
                          setSelected({ trackId: track.id, index: next });
                        }
                      }}
                      onPointerUp={() => {
                        dragRef.current = null;
                      }}
                    />
                  ))}
                </Strip>
              </TrackRow>
            );
          })
        )}
      </Stack>

      {selectedTrack && selectedKey && selected ? (
        <Stack gap={4} data-testid="timeline-key-editor">
          <GroupTitle>
            {targetLabel(selectedTrack.target)}, key {selected.index + 1}
          </GroupTitle>
          <Row>
            <Field label="Frame">
              <NumberField
                value={selectedKey.frame}
                min={0}
                step={1}
                ariaLabel="Key frame"
                onChange={(value) => {
                  const next = moveKey(selectedTrack.id, selected.index, Math.round(value));
                  if (next !== null && next >= 0)
                    setSelected({ trackId: selected.trackId, index: next });
                }}
              />
            </Field>
            <Field label="Ease into next">
              <SelectField
                value={selectedKey.ease}
                options={EASES}
                ariaLabel="Key ease"
                onChange={(ease) => setKeyEase(selectedTrack.id, selected.index, ease)}
              />
            </Field>
          </Row>
          {renderValueEditor(selectedTrack, selected.index)}
          <Row>
            <Button
              onClick={() => {
                const current = currentTargetValue(document, selectedTrack.target);
                if (current !== null) setKeyValue(selectedTrack.id, selected.index, current);
              }}
            >
              Set to current value
            </Button>
            <Button
              onClick={() => {
                deleteKey(selectedTrack.id, selected.index);
                setSelected(null);
              }}
            >
              Delete key
            </Button>
          </Row>
        </Stack>
      ) : null}

      <GroupTitle>Add a track</GroupTitle>
      <Field
        label="Setting"
        help="Adds a key at the preview frame with the setting's current value."
      >
        <SelectField
          value={addId}
          options={targets.map(({ value, label }) => ({ value, label }))}
          ariaLabel="Track setting"
          onChange={setAddId}
        />
      </Field>
      <Button data-testid="timeline-add-track" onClick={addSelectedTrack}>
        Add key
      </Button>
      <Row>
        <Field label="Colour slot">
          <NumberField
            value={slot}
            min={0}
            max={255}
            step={1}
            ariaLabel="Track colour slot"
            onChange={(value) => setSlot(Math.round(value))}
          />
        </Field>
        <Field label="Channel">
          <SelectField
            value={channel}
            options={COLOUR_CHANNELS}
            ariaLabel="Track colour channel"
            onChange={setChannel}
          />
        </Field>
      </Row>
      <Button data-testid="timeline-add-colour" onClick={addColourTrack}>
        Add colour key
      </Button>

      <GroupTitle>Presets</GroupTitle>
      <Field label="Preset">
        <SelectField
          value={presetId}
          options={TRACK_PRESETS.map((preset) => ({ value: preset.id, label: preset.label }))}
          ariaLabel="Track preset"
          onChange={(value) => setPresetId(value)}
        />
      </Field>
      <Note>{TRACK_PRESETS.find((preset) => preset.id === presetId)?.description}</Note>
      <Button data-testid="timeline-apply-preset" onClick={applyPreset}>
        Add preset tracks
      </Button>
      {presetNote ? <Note data-testid="timeline-preset-note">{presetNote}</Note> : null}
    </Group>
  );
}
