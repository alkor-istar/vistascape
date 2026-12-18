/**
 * Animation screen (docs/user-guide.md, render/animation.md rules
 * 11–12): turn the expanded camera path into numbered frames or a video.
 *
 * The renderer's screen is a row of Create buttons that ask for a `.SCR`; the
 * port renders the document's path directly. The frame source is
 * `usePathExpansion` (one point per frame, `< 4` nodes → none), and the run is
 * `createAnimationExport` (frame loop + streaming writer). In Chromium the
 * destination is picked before the run and the container streams straight to
 * the file (`File System Access`); elsewhere the finished bytes go through
 * `saveFile` (download fallback).
 *
 * Store discipline: the frame rate, size and supersample are document settings
 * (coalesced edits, exactly like the Path/Image screens); the format, file base
 * name and frame range are screen-only local state. Nothing is written to the
 * document while a run is active — the loop's camera is the transient preview
 * override, so a 9999-frame render never grows the undo history.
 *
 * The run itself (handle, progress, preview, outcome) lives in the module-level
 * store `app/animationRun.ts`, not in this component: the right column mounts
 * only the active screen, so leaving the screen (another tab, closing the
 * narrow-layout drawer, resizing across the breakpoint) must not cancel the
 * export. A remounted screen reattaches to the running export's progress.
 *
 * No global `cancelFinalRender()` here: the export run owns its own cancel flag,
 * so the Animation screen's Cancel cannot be confused with Esc / right-click on
 * the viewport.
 */
import { useEffect, useMemo, useState } from 'react';
import styled, { css } from 'styled-components';

import {
  cancelAnimationRun,
  startAnimationRun,
  toggleAnimationPause,
  useAnimationRun,
} from '@/app/animationRun';
import { KeepOpenNote } from '@/app/KeepOpenNote';
import { useFinalRenderBusy } from '@/app/renderHook';
import {
  Button,
  Field,
  isTouch,
  NumberField,
  SelectField,
  Stack,
  TextField,
  TOUCH_TARGET_PX,
} from '@/app/ui';
import {
  ANIMATION_EXTENSION,
  animationMp4SizeError,
  sanitiseAnimationBase,
} from '@/io/animationWriters';
import { defaultAnimationFormat } from '@/io/animationWriters';
import type { AnimationFormat, AnimationFormatSupport } from '@/io/animationWriters';
import { isCoarsePointer } from '@/render/gpu/tierRuntime';
import { animationFormatSupport } from '@/render/animationExport';
import { usePathExpansion } from '@/scene/pathRuntime';
import { selectSettings, useSceneStore } from '@/scene/store';
import { estimateTrackCost, formatSeconds, COST_LABEL } from '@/scene/tracks';
import { useUiStore } from '@/scene/uiState';

import {
  IMAGE_SIZE_OPTIONS,
  IMAGE_SIZE_PRESETS,
  SUPERSAMPLE_OPTIONS,
  clampImageSize,
  imageSizePresetId,
} from './ImageScreen';
import { Timeline } from './animation/Timeline';
import { Group, GroupTitle, Note, Pending, Row, Status, applySettings as apply } from './shared';

/** The renderers' limits (render/animation.md rule 1). */
export const LARGE_ANIMATION_FRAMES = 2000;
export const LARGE_ANIMATION_WIDTH = 1920;
export const LARGE_ANIMATION_HEIGHT = 1080;

/** Frame-rate bounds (the schema allows 1–200). */
const MIN_ANIMATION_FRAME_RATE = 1;
const MAX_ANIMATION_FRAME_RATE = 120;

/** A hint that navigates to another screen (the Path tab) without a router. */
const LinkButton = styled.button`
  appearance: none;
  padding: 0;
  border: none;
  background: none;
  color: ${({ theme }) => theme.app.accent};
  font: inherit;
  text-decoration: underline;
  cursor: pointer;
  ${(props) =>
    isTouch(props) &&
    css`
      min-height: ${TOUCH_TARGET_PX}px;
    `}

  &:hover {
    text-decoration: none;
  }
`;

const Progress = styled.progress`
  width: 100%;
  height: 14px;
`;

const ProgressText = styled.div`
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: ${({ theme }) => theme.canvasText};
`;

const Preview = styled.img`
  max-width: min(240px, 100%);
  max-height: 160px;
  object-fit: contain;
  border: 1px solid ${({ theme }) => theme.borderDark};
  background: ${({ theme }) => theme.app.viewportSurround};
`;

export { formatAnimationBytes } from '@/app/animationRun';

/** `etaMs` → `~12s left` (the renderer's "hh:mm:ss to go", rounded up). */
export function formatAnimationEta(etaMs: number): string {
  if (!Number.isFinite(etaMs) || etaMs <= 0) return '—';
  return `~${Math.ceil(etaMs / 1000)}s left`;
}

function clampFrame(value: number, last: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(Math.max(0, Math.trunc(value)), Math.max(0, last));
}

export function AnimationScreen() {
  const settings = useSceneStore(selectSettings);
  const animationTracks = useSceneStore((state) => state.document.animation);
  const expansion = usePathExpansion();
  const requestScreen = useUiStore((state) => state.requestScreen);

  const points = expansion.points;
  const frameCount = points.length;
  const lastFrame = Math.max(0, frameCount - 1);

  // Screen-only output settings: never part of the scene document.
  // `null` until the user picks: a phone or tablet then starts on MP4.
  const [pickedFormat, setFormat] = useState<AnimationFormat | null>(null);
  const [base, setBase] = useState('animation');
  const [startFrame, setStartFrame] = useState(0);
  /** `null` means "the last frame", so a path that grows keeps a full range. */
  const [endFrame, setEndFrame] = useState<number | null>(null);

  // Codec support is probed once; jsdom (no WebCodecs) answers false, not throws.
  const [support, setSupport] = useState<AnimationFormatSupport | null>(null);

  // The run outlives this screen (module-level store): no cancel on unmount.
  const {
    running,
    paused,
    progress,
    previewUrl,
    result,
    error,
    warning: runWarning,
  } = useAnimationRun();
  // A still render, a script `Render` or another export holds the single
  // final-render slot: starting an export would queue behind it (and sharing
  // the renderer while idle would be a bug), so the Start button waits (RV6).
  const finalRenderBusy = useFinalRenderBusy();

  useEffect(() => {
    let live = true;
    animationFormatSupport()
      .then((next) => {
        if (live) setSupport(next);
      })
      .catch(() => {
        if (live) setSupport({ webm: false, mp4: false });
      });
    return () => {
      live = false;
    };
  }, []);

  // A format that stopped being supported (or was picked before the probe
  // answered) falls back to the always-available PNG sequence. Derived, not an
  // effect: the fallback must not cause a cascading render.
  const format: AnimationFormat =
    pickedFormat ?? defaultAnimationFormat(support, isCoarsePointer());
  const activeFormat: AnimationFormat =
    support && format !== 'png-zip' && !support[format] ? 'png-zip' : format;

  const [width, height] = settings.image_size;
  const presetId = imageSizePresetId(width, height);

  const choosePreset = (id: string): void => {
    const preset = IMAGE_SIZE_PRESETS.find((entry) => entry.id === id);
    if (!preset) return;
    apply({ image_size: [preset.width, preset.height] }, 'animation-image-size');
  };

  const setSize = (nextWidth: number, nextHeight: number): void => {
    apply({ image_size: clampImageSize(nextWidth, nextHeight) }, 'animation-image-size');
  };

  const effectiveStart = frameCount === 0 ? 0 : clampFrame(startFrame, lastFrame);
  const effectiveEnd =
    frameCount === 0 ? 0 : endFrame === null ? lastFrame : clampFrame(endFrame, lastFrame);
  const rangeCount =
    frameCount === 0 || effectiveEnd < effectiveStart ? 0 : effectiveEnd - effectiveStart + 1;
  const rangeInvalid = frameCount > 0 && effectiveStart > effectiveEnd;

  const safeBase = sanitiseAnimationBase(base);
  const formatSupported = activeFormat === 'png-zip' ? true : (support?.[activeFormat] ?? true);
  // H.264 4:2:0 needs even dimensions; the writer throws the same sentence,
  // but a run must not start only to fail at the encoder.
  const mp4SizeError = activeFormat === 'mp4' ? animationMp4SizeError(width, height) : null;
  const canRender =
    frameCount > 0 &&
    rangeCount > 0 &&
    !rangeInvalid &&
    formatSupported &&
    mp4SizeError === null &&
    !running &&
    !finalRenderBusy;

  // Kernel-class keyframe tracks re-derive a map every frame: say so, with an
  // estimate, before the export starts (usability plan U8 risk).
  const trackCost = useMemo(
    () =>
      estimateTrackCost(
        { animation: animationTracks },
        rangeCount,
        settings.grid_size[0] * settings.grid_size[1],
      ),
    [animationTracks, rangeCount, settings.grid_size],
  );

  const largeRenderWarning =
    rangeCount > LARGE_ANIMATION_FRAMES &&
    (width > LARGE_ANIMATION_WIDTH || height > LARGE_ANIMATION_HEIGHT);

  const formatOptions = [
    { value: 'png-zip', label: 'PNG sequence (.zip)' },
    {
      value: 'webm',
      label: support && !support.webm ? 'WebM (VP9) — unavailable in this browser' : 'WebM (VP9)',
    },
    {
      value: 'mp4',
      label: support && !support.mp4 ? 'MP4 (H.264) — unavailable in this browser' : 'MP4 (H.264)',
    },
  ];

  const chooseFormat = (value: string): void => {
    if (value !== 'png-zip' && support && !support[value as 'webm' | 'mp4']) return;
    setFormat(value as AnimationFormat);
  };

  const start = (): void => {
    if (!canRender) return;
    startAnimationRun({
      points,
      width,
      height,
      supersample: settings.image_supersample,
      format: activeFormat,
      frameRate: settings.frame_rate,
      base: safeBase,
      startFrame: effectiveStart,
      endFrame: effectiveEnd,
    });
  };

  const percent = progress.total > 0 ? Math.round((progress.frame / progress.total) * 100) : 0;
  const etaLabel =
    paused && running
      ? 'paused'
      : progress.frame >= progress.total && progress.total > 0
        ? 'done'
        : formatAnimationEta(progress.etaMs);

  return (
    <>
      <Stack gap={8}>
        <Note>
          Render the expanded camera path as a numbered PNG sequence (zip) or a WebM/MP4 video. The
          path itself is edited on the Path screen; each expanded point is one frame.
        </Note>

        <Group>
          <GroupTitle>Frame source</GroupTitle>
          <Status data-testid="animation-frame-count">
            <strong>
              {frameCount} frame{frameCount === 1 ? '' : 's'} from the current path
            </strong>
            {expansion.pending ? (
              <Pending data-testid="animation-pending">updating…</Pending>
            ) : null}
          </Status>
          {expansion.error ? (
            <Note role="alert" data-testid="animation-expansion-error">
              Path expansion failed: {expansion.error}
            </Note>
          ) : null}
          {frameCount === 0 ? (
            <Note data-testid="animation-no-frames">
              The path has no frames: it needs at least 4 control nodes (the camera starts at node 2
              and ends at node n−1).{' '}
              <LinkButton type="button" onClick={() => requestScreen('path')}>
                Open the Path screen
              </LinkButton>{' '}
              to add them.
            </Note>
          ) : (
            <Note>
              The kernel expands the control nodes into one point per frame. Editing the path
              updates this count automatically.
            </Note>
          )}
        </Group>

        <Timeline frameCount={frameCount} />

        <Group>
          <GroupTitle>Frame range</GroupTitle>
          <Row>
            <Field label="Start frame" help="First expanded point to render (0-based).">
              <NumberField
                value={effectiveStart}
                min={0}
                max={lastFrame}
                step={1}
                ariaLabel="Start frame"
                disabled={frameCount === 0}
                onChange={(value) => setStartFrame(clampFrame(value, lastFrame))}
              />
            </Field>
            <Field label="End frame" help="Last expanded point to render (inclusive, 0-based).">
              <NumberField
                value={effectiveEnd}
                min={0}
                max={lastFrame}
                step={1}
                ariaLabel="End frame"
                disabled={frameCount === 0}
                onChange={(value) => setEndFrame(clampFrame(value, lastFrame))}
              />
            </Field>
          </Row>
          <Note data-testid="animation-range-count">
            {rangeCount} of {frameCount} frame{frameCount === 1 ? '' : 's'} selected
          </Note>
          {rangeInvalid ? (
            <Note role="alert" data-testid="animation-range-error">
              The start frame is after the end frame: select a non-empty range.
            </Note>
          ) : null}
          <Note>A path expands to at most 9,999 frames (the renderer's hard limit).</Note>
        </Group>

        <Group>
          <GroupTitle>Output</GroupTitle>
          <Field label="Frame rate" help="Playback rate of the video (and the frame timestamps).">
            <NumberField
              value={settings.frame_rate}
              dataParam="frame_rate"
              min={MIN_ANIMATION_FRAME_RATE}
              max={MAX_ANIMATION_FRAME_RATE}
              step={1}
              unit="fps"
              ariaLabel="Animation frame rate"
              onChange={(value) => apply({ frame_rate: Math.round(value) }, 'animation-frame-rate')}
            />
          </Field>
          <Field
            label="Size"
            help="Frame size. It is the document's image size, shared with the Image screen and the final render."
          >
            <SelectField
              value={presetId}
              options={IMAGE_SIZE_OPTIONS}
              ariaLabel="Animation size"
              onChange={choosePreset}
            />
          </Field>
          <Row>
            <Field label="Width" help="Frame width in pixels (1–8192).">
              <NumberField
                value={width}
                min={1}
                max={8192}
                step={1}
                unit="px"
                ariaLabel="Animation width"
                onChange={(value) => setSize(value, height)}
              />
            </Field>
            <Field label="Height" help="Frame height in pixels (1–8192).">
              <NumberField
                value={height}
                min={1}
                max={8192}
                step={1}
                unit="px"
                ariaLabel="Animation height"
                onChange={(value) => setSize(width, value)}
              />
            </Field>
          </Row>
          <Field
            label="Supersampling"
            help="Render each frame at this multiple of the size and box-downsample it back. A port addition."
          >
            <SelectField
              value={settings.image_supersample}
              options={SUPERSAMPLE_OPTIONS}
              ariaLabel="Animation supersampling"
              onChange={(value) => apply({ image_supersample: value }, 'animation-supersample')}
            />
          </Field>
          <Field
            label="Format"
            help="PNG frames are zipped with the renderer's 0-based numbering; WebM is VP9, MP4 is H.264 where WebCodecs provides an encoder."
          >
            <SelectField
              value={activeFormat}
              options={formatOptions}
              ariaLabel="Animation format"
              onChange={chooseFormat}
            />
          </Field>
          {support && !support.mp4 ? (
            <Note data-testid="animation-format-support">
              MP4 (H.264) is unavailable in this browser (no usable WebCodecs encoder); PNG and WebM
              remain.
            </Note>
          ) : null}
          {mp4SizeError ? (
            <Note role="alert" data-testid="animation-mp4-size-error">
              {mp4SizeError}. Choose an even width and height, or a PNG/WebM output.
            </Note>
          ) : null}
          <Field
            label="File name"
            help="Base name of the saved file. Characters other than letters, digits, - and _ become _."
          >
            <TextField
              value={base}
              ariaLabel="Animation file name"
              placeholder="animation"
              onChange={setBase}
            />
          </Field>
          <Note data-testid="animation-file-name">
            Saved as {safeBase}.{ANIMATION_EXTENSION[activeFormat]}
          </Note>
        </Group>

        {trackCost.classes.length > 0 ? (
          <Note role="alert" data-testid="animation-track-cost">
            Keyframe tracks on {trackCost.classes.map((cost) => COST_LABEL[cost]).join(', ')}{' '}
            rebuild those maps for every frame ({trackCost.kernelFrames} frames). Estimated extra
            time: about {formatSeconds(trackCost.extraSeconds)} on top of the render.
          </Note>
        ) : null}

        {largeRenderWarning ? (
          <Note role="alert" data-testid="animation-frame-warning">
            {rangeCount} frames at {width}×{height}: rendering and encoding at this size will be
            slow.
          </Note>
        ) : null}

        <Group>
          <GroupTitle>Render</GroupTitle>
          <Row role="group" aria-label="Animation run controls">
            <Button data-testid="animation-start" disabled={!canRender} onClick={start}>
              Render animation
            </Button>
            <Button
              data-testid="animation-pause"
              disabled={!running}
              onClick={toggleAnimationPause}
            >
              {paused ? 'Resume' : 'Pause'}
            </Button>
            <Button
              data-testid="animation-cancel"
              disabled={!running}
              onClick={() => cancelAnimationRun(true)}
            >
              Cancel
            </Button>
          </Row>

          {running || progress.frame > 0 || progress.total > 0 ? (
            <>
              <Progress
                data-testid="animation-progress"
                value={progress.frame}
                max={Math.max(1, progress.total)}
                aria-label="Animation progress"
              />
              <ProgressText data-testid="animation-progress-text">
                <span>
                  Frame {progress.frame} of {progress.total}
                </span>
                <span>{percent}%</span>
                <span>{progress.fps > 0 ? `${progress.fps.toFixed(2)} fps` : '— fps'}</span>
                <span data-testid="animation-eta">{etaLabel}</span>
              </ProgressText>
              {running ? <KeepOpenNote /> : null}
            </>
          ) : null}

          {previewUrl ? (
            <Preview
              data-testid="animation-preview"
              src={previewUrl}
              alt="Latest rendered animation frame"
            />
          ) : null}

          {error ? (
            <Note role="alert" data-testid="animation-error">
              {error}
            </Note>
          ) : null}
          {runWarning ? <Note data-testid="animation-run-warning">{runWarning}</Note> : null}
          {result ? <Note data-testid="animation-result">{result}</Note> : null}
          {!running && !result && !error ? (
            <Note>
              A run streams each frame into the output as it renders. Where the browser supports it,
              the destination file is chosen before the run starts and written directly; a cancelled
              run discards the partial file. Other browsers build the file in memory and download it
              at the end.
            </Note>
          ) : null}
        </Group>
      </Stack>
    </>
  );
}
