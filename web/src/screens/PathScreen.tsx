/**
 * Path screen (docs/user-guide.md): the control nodes, the
 * vehicle presets and path settings, the `.SCR` import/export and the frame
 * scrubber that previews the expanded path in the 3D viewport.
 *
 * The document stores the path the way a `.V4S` does — 19 raw settings dwords
 * plus the node array (`scene/path.ts`) — and the kernel expands it into one
 * point per frame (`scene/pathRuntime.ts`, verified against all 809 reference
 * points). Editing a node or a setting therefore always goes through
 * `useSceneStore.update`: one store write is one undo step, and the expansion
 * follows by itself (debounced for drags).
 *
 * Scrubbing is the one exception: a frame's camera is transient UI state, not a
 * document edit. `render/previewCamera.ts` applies it to the preview's scene
 * for the next draw only, so scrubbing a 3000-frame path never touches the undo
 * history. The frame index is `uiState.pathFrame`, 0-based like the renderer's
 * "Frame 0 of M". The altitude display (`path/PathProfile.tsx`) shares it: it
 * scrubs the same frame and drags node altitudes as ordinary node edits.
 */
import { useEffect, useRef, useState } from 'react';
import styled, { css } from 'styled-components';

import {
  Button,
  Field,
  isTouch,
  NumberField,
  SelectField,
  SliderField,
  Stack,
  TOUCH_TARGET_PX,
  Toggle,
} from '@/app/ui';
import { openFile, saveFile, withExtension } from '@/io/fileAccess';
import { setPreviewCameraOverride } from '@/render/previewCamera';
import { clearTrackOverride, setTrackFrame } from '@/render/trackOverride';
import type { PathNode, PathState } from '@/scene/document';
import {
  pathSetting,
  setPathClosed,
  setPathSetting,
  setPathSpline,
  type PathSettingKey,
} from '@/scene/path';
import { pathFrameCamera } from '@/scene/pathGeometry';
import { usePathExpansion } from '@/scene/pathRuntime';
import { formatPathScript, importPathScript } from '@/scene/pathScript';
import { decodeScriptBytes } from '@/scene/script/parser';
import { selectPath, useSceneStore } from '@/scene/store';
import { useUiStore } from '@/scene/uiState';

import {
  LARGE_ANIMATION_FRAMES,
  LARGE_ANIMATION_HEIGHT,
  LARGE_ANIMATION_WIDTH,
} from './AnimationScreen';
import {
  addPathNodeAtCentre,
  editPathNode,
  insertPathNodeAfterSelected,
  removeSelectedPathNode,
} from './path/nodeEdits';
import { PathProfile } from './path/PathProfile';
import {
  PRESET_SETTING_KEYS,
  VEHICLE_PRESETS,
  applyVehiclePreset,
  findVehiclePreset,
} from './path/presets';
import { Group, GroupTitle, Note, Pending, Status, applySettings, errorMessage } from './shared';

const Row = styled.div`
  display: flex;
  gap: 6px;
  align-items: center;
  flex-wrap: wrap;
  min-width: 0;
`;

const WarningList = styled.ul`
  margin: 0;
  padding-left: 18px;
  font-size: 11px;
  line-height: 1.45;
  color: ${({ theme }) => theme.app.textMuted};
`;

const NodeList = styled.div`
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-height: 150px;
  overflow: auto;
`;

const NodeRow = styled.button<{ $selected: boolean }>`
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  gap: 6px;
  align-items: baseline;
  width: 100%;
  padding: 2px 5px;
  border: 1px solid ${({ theme }) => theme.borderDark};
  background: ${({ theme, $selected }) => ($selected ? theme.app.accent : theme.material)};
  color: ${({ theme, $selected }) => ($selected ? theme.app.accentText : theme.canvasText)};
  font-family: ui-monospace, 'SFMono-Regular', Menlo, Consolas, monospace;
  font-size: 11px;
  text-align: left;
  cursor: pointer;
  min-width: 0;
  ${(props) =>
    isTouch(props) &&
    css`
      min-height: ${TOUCH_TARGET_PX}px;
      align-items: center;
      font-size: 14px;
    `}
`;

const NodeCell = styled.span`
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
`;

/** The Path screen's map tools, in the renderer's order (plus Select = none). */
const PATH_TOOL_BUTTONS = [
  { tool: 'add', label: 'Add' },
  { tool: 'move', label: 'Move' },
  { tool: 'remove', label: 'Remove' },
  { tool: 'none', label: 'Select' },
] as const;

/** Spline types: the renderer's two plus VistaScape's through-nodes extension. */
const SPLINE_OPTIONS: readonly { value: number; label: string }[] = [
  { value: 1, label: 'B-spline (classic)' },
  { value: 0, label: 'Bezier (classic)' },
  { value: 2, label: 'Catmull-Rom (through nodes, non-classic)' },
];

const SURFACE_OPTIONS: readonly { value: number; label: string }[] = [
  { value: 2, label: 'Air' },
  { value: 3, label: 'Ground' },
];

/** The settings a preset owns: a manual edit turns the dropdown to Custom. */
const PRESET_KEYS: ReadonlySet<string> = new Set(PRESET_SETTING_KEYS);

/** The selected node's metre fields: its position row, then its target row. */
const NODE_AXES = [
  { key: 'x', label: 'Node X', coalesce: 'x' },
  { key: 'y', label: 'Node Y', coalesce: 'y' },
  { key: 'z', label: 'Node Z', coalesce: 'z' },
] as const;

const TARGET_AXES = [
  { key: 'targetX', label: 'Target X', coalesce: 'target-x' },
  { key: 'targetY', label: 'Target Y', coalesce: 'target-y' },
  { key: 'targetZ', label: 'Target Z', coalesce: 'target-z' },
] as const;

/** `1234.5` → `'1235'`, so a node list row stays one line at any zoom. */
function compact(value: number): string {
  return Number.isFinite(value) ? String(Math.round(value)) : '0';
}

function nodePosition(node: PathNode): string {
  return `${compact(node.x)}, ${compact(node.y)}, ${compact(node.z)}`;
}

/** The renderer's target flag: 0 none, 1 set, 2 un-set (G2). */
function targetLabel(node: PathNode): string {
  if (node.targetState === 1) return 'target';
  if (node.targetState === 2) return 'unset';
  return 'no target';
}

/** cm/frame → m/s at `frameRate` (speed / 100 * frame rate). */
export function speedMetresPerSecond(speed: number, frameRate: number): number {
  return (speed / 100) * frameRate;
}

/** Owner token of the scrubber's keyframe override. */
const scrubOwner: object = {};

export function PathScreen() {
  const path = useSceneStore(selectPath);
  const frameRate = useSceneStore((state) => state.document.settings.frame_rate);
  const imageSize = useSceneStore((state) => state.document.settings.image_size);
  // The keyframe tracks: a scrub shows the animated look at that frame (U8).
  const animation = useSceneStore((state) => state.document.animation);
  const pathTool = useUiStore((state) => state.pathTool);
  const setPathTool = useUiStore((state) => state.setPathTool);
  const selectedNode = useUiStore((state) => state.selectedPathNode);
  const setSelectedPathNode = useUiStore((state) => state.setSelectedPathNode);
  const pathFrame = useUiStore((state) => state.pathFrame);
  const setPathFrame = useUiStore((state) => state.setPathFrame);
  const expansion = usePathExpansion();

  const [preset, setPreset] = useState('custom');
  const [playing, setPlaying] = useState(false);
  const [warnings, setWarnings] = useState<readonly string[] | null>(null);
  const warningsRef = useRef<HTMLDivElement | null>(null);
  const [ioError, setIoError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const nodes = path.nodes;
  const frames = expansion.points;
  const frameCount = frames.length;
  const node = selectedNode !== null ? nodes[selectedNode] : undefined;
  const speed = pathSetting(path, 'speed');
  const splineWord = pathSetting(path, 'spline');
  const spline = splineWord === 0 || splineWord === 2 ? splineWord : 1;
  const closed = pathSetting(path, 'closed') !== 0;
  const surface = pathSetting(path, 'type') === 3 ? 3 : 2;
  const pitchOn = pathSetting(path, 'pitchOn') !== 0;
  const avoid = pathSetting(path, 'avoid') !== 0;
  const bank = pathSetting(path, 'bank');
  const smooth = pathSetting(path, 'smooth');
  const nodeHeight = pathSetting(path, 'nodeHeight');
  const clearance = pathSetting(path, 'clearance');
  const extraPitch = pathSetting(path, 'extraPitch');
  const [imageWidth, imageHeight] = imageSize;

  /** The slider's value: 0 until a frame is picked, never past the end. */
  const requestedFrame =
    pathFrame !== null && Number.isFinite(pathFrame) ? Math.trunc(pathFrame) : 0;
  const displayFrame = frameCount === 0 ? 0 : Math.min(Math.max(0, requestedFrame), frameCount - 1);
  /** Play is only meaningful with frames; a stale `playing` must not show Stop. */
  const isPlaying = playing && frameCount > 0;

  // Above 2000 frames at an image size over 1080p the export gets a warning.
  const largeRenderWarning =
    frameCount > LARGE_ANIMATION_FRAMES &&
    (imageWidth > LARGE_ANIMATION_WIDTH || imageHeight > LARGE_ANIMATION_HEIGHT);

  /** One store update on the document path (one undo step). */
  const applyPath = (recipe: (current: PathState) => PathState, coalesce?: string): void => {
    useSceneStore.getState().update(
      (document) => {
        document.path = recipe(document.path);
      },
      coalesce === undefined ? undefined : { coalesce },
    );
  };

  /** Write one identified setting; a preset-owned field drops to Custom. */
  const setPathValue = (key: PathSettingKey, value: number, coalesce?: string): void => {
    if (PRESET_KEYS.has(key)) setPreset('custom');
    applyPath((current) => setPathSetting(current, key, value), coalesce);
  };

  const chooseVehicle = (id: string): void => {
    setPreset(id);
    const chosen = findVehiclePreset(id);
    if (chosen) applyPath((current) => applyVehiclePreset(current, chosen));
  };

  // A selection past the end is impossible to show: clamp it when nodes
  // disappear through undo, an import or the Remove button.
  useEffect(() => {
    if (selectedNode === null) return;
    if (selectedNode < nodes.length) return;
    setSelectedPathNode(nodes.length === 0 ? null : nodes.length - 1);
  }, [nodes.length, selectedNode, setSelectedPathNode]);

  // Scrub the preview camera without a document edit: the renderer's scene is
  // rebuilt from the document for the draw only (`render/previewCamera.ts`).
  useEffect(() => {
    if (
      pathFrame === null ||
      !Number.isFinite(pathFrame) ||
      pathFrame < 0 ||
      pathFrame >= frames.length
    ) {
      setPreviewCameraOverride(null);
      clearTrackOverride(scrubOwner);
      return;
    }
    setPreviewCameraOverride(pathFrameCamera(frames[pathFrame]!));
    setTrackFrame(useSceneStore.getState().document, pathFrame, scrubOwner);
  }, [frames, pathFrame, animation]);

  // Leaving the screen restores the scene camera and values, even mid-scrub.
  useEffect(
    () => () => {
      setPreviewCameraOverride(null);
      clearTrackOverride(scrubOwner);
    },
    [],
  );

  // The warnings sit in the Script group, under the Import button, but the
  // panel scrolls: `block: 'nearest'` brings them into view only when the
  // import pushed them below the fold. jsdom has no `scrollIntoView`.
  useEffect(() => {
    if (warnings === null || warnings.length === 0) return;
    warningsRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [warnings]);

  // Play: advance one frame per 1/frame_rate second and stop at the last.
  useEffect(() => {
    if (!playing || frameCount === 0) return;
    const interval = 1000 / Math.max(1, frameRate);
    const timer = setInterval(() => {
      const ui = useUiStore.getState();
      const next = (ui.pathFrame ?? 0) + 1;
      if (next >= frameCount) {
        setPlaying(false);
        return;
      }
      ui.setPathFrame(next);
    }, interval);
    return () => clearInterval(timer);
  }, [playing, frameCount, frameRate]);

  const stepFrame = (delta: -1 | 1): void => {
    if (frameCount === 0) return;
    setPathFrame(Math.min(frameCount - 1, Math.max(0, displayFrame + delta)));
  };

  const togglePlay = (): void => {
    if (isPlaying) {
      setPlaying(false);
      return;
    }
    if (frameCount === 0) return;
    // Starting at the end replays from the first frame.
    if (pathFrame === null || pathFrame >= frameCount - 1) setPathFrame(0);
    setPlaying(true);
  };

  /** Export the expanded frames exactly like the renderer's Export path. */
  const exportPath = async (): Promise<void> => {
    if (frameCount === 0) return;
    setIoError(null);
    setBusy(true);
    try {
      const script = formatPathScript(frames);
      const base = useSceneStore.getState().fileName ?? 'path';
      const name = withExtension(base, '.scr');
      await saveFile(name, new TextEncoder().encode(script), '.scr', 'Path script');
    } catch (caught) {
      setIoError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  /** Replace the document's path with an imported script's approximation. */
  const importPath = async (): Promise<void> => {
    setIoError(null);
    setWarnings(null);
    setBusy(true);
    try {
      const file = await openFile('.scr', 'Path script');
      if (!file) return;
      const imported = importPathScript(decodeScriptBytes(file.bytes));
      useSceneStore.getState().update((document) => {
        document.path = imported.path;
      });
      setSelectedPathNode(imported.path.nodes.length === 0 ? null : 0);
      setPathFrame(null);
      setPlaying(false);
      setPreset('custom');
      setWarnings(imported.warnings);
    } catch (caught) {
      setIoError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  /** One metre field of the selected node (`NODE_AXES` / `TARGET_AXES`). */
  const axisField = (axis: (typeof NODE_AXES | typeof TARGET_AXES)[number]) =>
    node && selectedNode !== null ? (
      <NumberField
        key={axis.key}
        value={node[axis.key]}
        step={1}
        precision={1}
        unit="m"
        ariaLabel={axis.label}
        onChange={(value) =>
          editPathNode(
            selectedNode,
            { [axis.key]: value },
            `path-node:${selectedNode}:${axis.coalesce}`,
          )
        }
      />
    ) : null;

  return (
    <>
      <Stack gap={8}>
        <Status data-testid="path-status">
          <strong>
            {nodes.length} node{nodes.length === 1 ? '' : 's'} · {frameCount} frame
            {frameCount === 1 ? '' : 's'}
          </strong>
          {expansion.pending ? <Pending data-testid="path-pending">updating…</Pending> : null}
        </Status>

        <Note>
          Control nodes define the camera path; the kernel expands them into one frame per point.
          Editing a node or a setting is undoable, and scrubbing the timeline is not.
        </Note>

        {expansion.error ? (
          <Note role="alert" data-testid="path-expansion-error">
            Path expansion failed: {expansion.error}
          </Note>
        ) : null}

        {nodes.length < 4 ? (
          <Note data-testid="path-too-few">
            {nodes.length === 0
              ? 'No control nodes yet — add at least 4: the camera starts at node 2 and ends at node n−1.'
              : `${nodes.length} of 4 nodes — a path expands once it has 4.`}
          </Note>
        ) : null}

        <Group>
          <GroupTitle>Map tools</GroupTitle>
          <Row role="group" aria-label="Path map tools">
            {PATH_TOOL_BUTTONS.map((entry) => (
              <Button
                key={entry.tool}
                size="sm"
                active={pathTool === entry.tool}
                aria-pressed={pathTool === entry.tool}
                data-testid={`path-tool-${entry.tool}`}
                onClick={() => setPathTool(entry.tool)}
              >
                {entry.label}
              </Button>
            ))}
          </Row>
          <Note>
            Add appends a node at the map centre; Move drags a node on the topographic map; Remove
            deletes the node under the click; Select leaves the map panning. The numeric fields and
            the node list below edit the same path.
          </Note>
        </Group>

        <Group>
          <GroupTitle>Vehicle and path settings</GroupTitle>
          <Field
            label="Vehicle preset"
            help="The renderer's vehicle popup: six presets fill surface, bank, node height, smoothness and pitch; speed, clearance, closed loop and avoid-terrain are left alone."
          >
            <SelectField
              value={preset}
              ariaLabel="Vehicle preset"
              options={[
                { value: 'custom', label: 'Custom' },
                ...VEHICLE_PRESETS.map((entry) => ({
                  value: entry.id as string,
                  label: entry.label,
                })),
              ]}
              onChange={chooseVehicle}
            />
          </Field>

          <Field
            label="Spline type"
            help="B-spline is the renderer's default and does not pass through the nodes; Bezier passes through nodes 2..n−1; Catmull-Rom is VistaScape's through-nodes mode (non-classic: the renderer reads it as a B-spline)."
          >
            <SelectField
              value={spline}
              ariaLabel="Spline type"
              options={[...SPLINE_OPTIONS]}
              onChange={(value) => applyPath((current) => setPathSpline(current, value))}
            />
          </Field>

          <Field
            label="Surface"
            help="Air paths follow the node altitudes; ground paths sit clearance metres above the terrain."
          >
            <SelectField
              value={surface}
              ariaLabel="Surface"
              options={[...SURFACE_OPTIONS]}
              onChange={(value) => setPathValue('type', value)}
            />
          </Field>

          <Field
            label="Closed loop"
            inline
            help="Joins the last node to the first; every node is visited."
          >
            <Toggle
              checked={closed}
              ariaLabel="Closed loop"
              label={closed ? 'On' : 'Off'}
              onChange={(checked) =>
                applyPath((current) => setPathClosed(current, checked ? 1 : 0))
              }
            />
          </Field>

          <Field
            label="Pitch from path"
            inline
            help="Derive each frame's pitch from the path's slope. Turning it off leaves pitch at the extra value."
          >
            <Toggle
              checked={pitchOn}
              ariaLabel="Pitch from path"
              label={pitchOn ? 'On' : 'Off'}
              onChange={(checked) => setPathValue('pitchOn', checked ? 1 : 0)}
            />
          </Field>

          <Field
            label="Extra pitch"
            inline
            help="Degrees added to every frame's pitch (the renderer's vehicle dialog)."
          >
            <NumberField
              value={extraPitch}
              step={1}
              unit="°"
              ariaLabel="Extra pitch"
              onChange={(value) => setPathValue('extraPitch', value, 'path-setting:extra-pitch')}
            />
          </Field>

          <Field
            label="Smoothness"
            inline
            help="Number of z-smoothing passes; the presets set 15–60."
          >
            <NumberField
              value={smooth}
              min={0}
              step={1}
              ariaLabel="Smoothness"
              onChange={(value) => setPathValue('smooth', value, 'path-setting:smooth')}
            />
          </Field>

          <Field
            label="Bank coefficient"
            inline
            help="Bank per turn: positive leans into the curve, negative leans out (Dune Buggy is −2). The renderer's range is −20..20."
          >
            <NumberField
              value={bank}
              min={-20}
              max={20}
              step={1}
              ariaLabel="Bank coefficient"
              onChange={(value) => setPathValue('bank', value, 'path-setting:bank')}
            />
          </Field>

          <Field
            label="Clearance"
            inline
            help="Metres above the 5-cell terrain max for a ground path, and the margin for the air path's avoid-terrain pass."
          >
            <NumberField
              value={clearance}
              min={0}
              step={1}
              unit="m"
              ariaLabel="Clearance"
              onChange={(value) => setPathValue('clearance', value, 'path-setting:clearance')}
            />
          </Field>

          <Field
            label="Node height"
            help="Air vehicle altitude. The renderer's presets and vehicle dialog write it, but no evaluation code reads it (100 and 500 give identical paths), so it has no effect on the expansion."
          >
            <NumberField
              value={nodeHeight}
              min={0}
              step={1}
              unit="m"
              ariaLabel="Node height"
              onChange={(value) => setPathValue('nodeHeight', value, 'path-setting:node-height')}
            />
          </Field>
          <Note data-testid="path-node-height-note">
            Node height is stored for compatibility but has no effect on the expanded path.
          </Note>

          <Field
            label="Avoid terrain (advanced)"
            inline
            help="The renderer has no GUI control for this byte: hand-edit the settings dword. It lifts an air path above the ground plus clearance."
          >
            <Toggle
              checked={avoid}
              ariaLabel="Avoid terrain"
              label={avoid ? 'On' : 'Off'}
              onChange={(checked) => setPathValue('avoid', checked ? 1 : 0)}
            />
          </Field>

          <Field
            label="Speed"
            inline
            help="Distance between frames in centimetres per frame (3000 = 30 m). The document keeps the renderer's unit; the m/s readout uses the frame rate."
          >
            <Row>
              <NumberField
                value={speed}
                min={1}
                max={9999}
                step={10}
                unit="cm/frame"
                ariaLabel="Speed"
                onChange={(value) => setPathValue('speed', Math.round(value), 'path-setting:speed')}
              />
              <Note data-testid="path-speed-mps">
                {speedMetresPerSecond(speed, frameRate).toFixed(1)} m/s at {frameRate} fps
              </Note>
            </Row>
          </Field>

          <Field
            label="Frame rate"
            inline
            help="Playback rate: the m/s readout and Play use it. It is a scene setting (not saved in the V4S)."
          >
            <NumberField
              value={frameRate}
              min={1}
              max={200}
              step={1}
              unit="fps"
              ariaLabel="Frame rate"
              onChange={(value) =>
                applySettings({ frame_rate: Math.round(value) }, 'path-frame-rate')
              }
            />
          </Field>
          <Note>
            Speed is limited to 1–9999 cm/frame (the renderer stops at 9999 expanded points). Above
            2000 frames the export is slow; at image sizes over 1080p the final render is slower
            still. VistaScape only warns.
          </Note>
          {largeRenderWarning ? (
            <Note role="alert" data-testid="path-frame-warning">
              {frameCount} frames at {imageWidth}×{imageHeight}: rendering and export at this size
              will be slow.
            </Note>
          ) : null}
        </Group>

        <Group>
          <GroupTitle>Control nodes</GroupTitle>
          <Row role="group" aria-label="Node actions">
            <Button size="sm" data-testid="path-add-node" onClick={() => addPathNodeAtCentre()}>
              Add node
            </Button>
            <Button
              size="sm"
              data-testid="path-insert-node"
              disabled={selectedNode === null}
              onClick={() => insertPathNodeAfterSelected()}
            >
              Insert after selected
            </Button>
            <Button
              size="sm"
              data-testid="path-remove-node"
              disabled={selectedNode === null}
              onClick={() => removeSelectedPathNode()}
            >
              Remove selected
            </Button>
          </Row>

          {nodes.length === 0 ? (
            <Note data-testid="path-nodes-empty">
              No control nodes yet. Add one here or arm the map&apos;s Add tool and click the
              topographic map.
            </Note>
          ) : (
            <NodeList role="listbox" aria-label="Path control nodes" data-testid="path-node-list">
              {nodes.map((entry, index) => (
                <NodeRow
                  key={index}
                  type="button"
                  role="option"
                  aria-selected={selectedNode === index}
                  $selected={selectedNode === index}
                  data-testid={`path-node-${index}`}
                  onClick={() => setSelectedPathNode(index)}
                >
                  <NodeCell>#{index}</NodeCell>
                  <NodeCell>{nodePosition(entry)}</NodeCell>
                  <NodeCell>
                    {targetLabel(entry)}
                    {entry.roll !== 0 ? ` · roll ${entry.roll}` : ''}
                  </NodeCell>
                </NodeRow>
              ))}
            </NodeList>
          )}

          {node && selectedNode !== null ? (
            <Stack gap={6} data-testid="path-node-editor">
              <Row role="group" aria-label="Node position">
                {NODE_AXES.map(axisField)}
              </Row>

              <Field
                label="Node speed"
                inline
                help="This node's own speed in cm/frame. The B-spline samples with it; the global speed only seeds new nodes."
              >
                <NumberField
                  value={node.speed}
                  min={1}
                  max={9999}
                  step={10}
                  unit="cm/frame"
                  ariaLabel="Node speed"
                  onChange={(value) =>
                    editPathNode(
                      selectedNode,
                      { speed: Math.round(value) },
                      `path-node:${selectedNode}:speed`,
                    )
                  }
                />
              </Field>

              <Row role="group" aria-label="Node target actions">
                <Button
                  size="sm"
                  data-testid="path-set-target"
                  onClick={() => editPathNode(selectedNode, { targetState: 1 })}
                >
                  Set target
                </Button>
                <Button
                  size="sm"
                  data-testid="path-unset-target"
                  onClick={() => editPathNode(selectedNode, { targetState: 2 })}
                >
                  Unset target
                </Button>
                <Note>Set writes 1, Unset writes 2; Unset keeps the target coordinates.</Note>
              </Row>

              {node.targetState === 1 ? (
                <Row role="group" aria-label="Node target position">
                  {TARGET_AXES.map(axisField)}
                </Row>
              ) : null}

              <Row role="group" aria-label="Node roll">
                <NumberField
                  value={node.roll}
                  step={1}
                  unit="frames"
                  ariaLabel="Roll frames"
                  onChange={(value) =>
                    editPathNode(
                      selectedNode,
                      { roll: Math.trunc(value) },
                      `path-node:${selectedNode}:roll`,
                    )
                  }
                />
                <Button
                  size="sm"
                  data-testid="path-remove-roll"
                  disabled={node.roll === 0}
                  onClick={() => editPathNode(selectedNode, { roll: 0, rollAux: 0 })}
                >
                  Remove roll
                </Button>
                <Note>One full 360° turn over this many frames; positive is clockwise.</Note>
              </Row>
            </Stack>
          ) : (
            <Note data-testid="path-node-hint">
              Select a node to edit its position, speed, target or roll.
            </Note>
          )}
        </Group>

        <Group>
          <GroupTitle>Script</GroupTitle>
          <Row role="group" aria-label="Path script">
            <Button
              size="sm"
              data-testid="path-export"
              disabled={frameCount === 0 || busy}
              onClick={() => void exportPath()}
            >
              Export path…
            </Button>
            <Button
              size="sm"
              data-testid="path-import"
              disabled={busy}
              onClick={() => void importPath()}
            >
              Import path…
            </Button>
          </Row>
          <Note>
            Export writes the renderer&apos;s frame-line `.SCR` (one line per expanded point).
            Import reads such a script back as control nodes — a spline cannot be inverted exactly,
            so it is an approximation; the warnings below say what changed.
          </Note>
          {ioError ? (
            <Note role="alert" data-testid="path-io-error">
              {ioError}
            </Note>
          ) : null}
          {warnings !== null ? (
            <div
              ref={warningsRef}
              role="status"
              aria-label="Path import result"
              data-testid="path-import-warnings"
            >
              {warnings.length > 0 ? (
                <>
                  <Note>Imported with these approximations:</Note>
                  <WarningList>
                    {warnings.map((warning, index) => (
                      <li key={index}>{warning}</li>
                    ))}
                  </WarningList>
                </>
              ) : (
                <Note>Imported exactly — no approximations.</Note>
              )}
              <Button size="sm" onClick={() => setWarnings(null)}>
                Dismiss
              </Button>
            </div>
          ) : null}
        </Group>

        <Group>
          <GroupTitle>Timeline</GroupTitle>
          <Row role="group" aria-label="Frame scrubber">
            <Button
              size="sm"
              aria-label="Previous frame"
              data-testid="path-frame-prev"
              disabled={frameCount === 0}
              onClick={() => stepFrame(-1)}
            >
              ‹
            </Button>
            <Button
              size="sm"
              aria-label="Next frame"
              data-testid="path-frame-next"
              disabled={frameCount === 0}
              onClick={() => stepFrame(1)}
            >
              ›
            </Button>
            <Button
              size="sm"
              data-testid="path-play"
              aria-pressed={isPlaying}
              disabled={frameCount === 0}
              onClick={togglePlay}
            >
              {isPlaying ? 'Stop' : 'Play'}
            </Button>
            <Button
              size="sm"
              data-testid="path-frame-clear"
              disabled={pathFrame === null}
              onClick={() => {
                setPlaying(false);
                setPathFrame(null);
              }}
            >
              Show scene camera
            </Button>
          </Row>
          <PathProfile points={frames} frame={displayFrame} onFrameChange={setPathFrame} />
          <SliderField
            value={displayFrame}
            min={0}
            max={Math.max(0, frameCount - 1)}
            step={1}
            ariaLabel="Path frame"
            disabled={frameCount === 0}
            onChange={(value) => setPathFrame(value)}
          />
          <Note data-testid="path-frame-label">
            Frame {displayFrame} of {frameCount}
          </Note>
          <Note>
            The altitude display shows the path (green, red where it is under the ground) over the
            terrain profile beneath it, 120 frames either side of the current one. Drag a node
            square up or down to change its altitude; click, drag or scroll the display to move
            through the frames. Scrubbing moves the 3D viewport and the topographic map&apos;s
            camera to that frame without editing the scene; Show scene camera (or leaving this
            screen) restores the document&apos;s camera. Play advances at the frame rate and stops
            on the last frame.
          </Note>
        </Group>
      </Stack>
    </>
  );
}
