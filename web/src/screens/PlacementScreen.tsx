/**
 * Placement screen (docs/user-guide.md): the topo-map click tools
 * (camera, target, the four tree types, the four houses, the Road tool and the
 * Water/Beach paint tools), the Select tool with Delete, Erase all / Clear
 * roads, the House and Cliff colour pages and the shared "Stack direction"
 * dial.
 *
 * A tool arms `uiState.placement`, which the topo map turns into document
 * writes (`screens/topo/placement.ts`): one object per click, roads also
 * painted while the pointer drags. A click always places rotation 0 (the
 * expected fixed orientation); the selected-object field below edits it
 * afterwards (O8, the Enhanced-only rotation — trees are billboards and have
 * no drawn orientation).
 *
 * The renderer also hosts a Tree / House / Water "Textures" button per group;
 * those dialogs live on the Texture screen in VistaScape (`TextureScreen`), so
 * this screen only points at them instead of growing a second copy.
 */
import { useEffect, useState } from 'react';
import styled from 'styled-components';

import { Trash2 } from 'lucide-react';

import { Button, NumberField, PolarPicker, SelectField, Stack, useDensity } from '@/app/ui';
import { isModelType, modelIdOf, sameCell, type SceneObject } from '@/scene/document';
import {
  MAX_MODEL_SCALE,
  MIN_MODEL_SCALE,
  MODEL_CATALOG,
  clampModelScale,
  modelEntry,
  modelObjectType,
} from '@/scene/models';
import { clampElevation, houseCode, normalizeRotation } from '@/scene/houseLayer';
import { selectSettings, useSceneStore } from '@/scene/store';
import { useUiStore, type ObjectTool, type TopoSelection } from '@/scene/uiState';

import { useMaterialUi } from '@/scene/materialUiState';
import { Group, GroupTitle, Note, isTypingTarget } from './shared';
import { strataAngles, strataVector } from './terrain/strataDirection';
import { clearAllRoads, deleteSelection, eraseAllObjects } from './topo/placement';

const Row = styled.div`
  display: flex;
  gap: 6px;
  align-items: center;
  flex-wrap: wrap;
  min-width: 0;
`;

/** A small inline label in front of a field (the modal Field wrapper is too wide here). */
const FieldLabel = styled.span`
  font-size: 11px;
  color: ${({ theme }) => theme.canvasText};
`;

/** The four tree tools, in the renderer's Placement order. */
const TREE_TOOLS: readonly { tool: ObjectTool; label: string }[] = [
  { tool: 'palm', label: 'Palm' },
  { tool: 'oak', label: 'Oak' },
  { tool: 'cactus', label: 'Cactus' },
  { tool: 'pine', label: 'Pine' },
];

/** Placement-tool entries for the bundled models, listed after the houses. */
const MODEL_TOOLS: readonly { tool: ObjectTool; label: string }[] = MODEL_CATALOG.map((entry) => ({
  tool: modelObjectType(entry.id),
  label: entry.label,
}));

/** The four houses, the bundled models and the road tool. */
const HOUSE_TOOLS: readonly { tool: ObjectTool; label: string }[] = [
  { tool: 'house4', label: 'House4' },
  { tool: 'house3', label: 'House3' },
  { tool: 'house2', label: 'House2' },
  { tool: 'house1', label: 'House1' },
  ...MODEL_TOOLS,
  { tool: 'road', label: 'Road' },
];

/** The water/beach paint tools (the renderer's water block, O5). */
const WATER_TOOLS: readonly { tool: ObjectTool; label: string }[] = [
  { tool: 'water', label: 'Water' },
  { tool: 'beach', label: 'Beach' },
];

/** The ±15° snap of the selected object's rotation buttons (O8). */
const ROTATION_STEP = 15;

const OBJECT_LABELS: Record<SceneObject['type'], string> = {
  house1: 'House1',
  house2: 'House2',
  house3: 'House3',
  house4: 'House4',
  palm: 'Palm',
  oak: 'Oak',
  cactus: 'Cactus',
  pine: 'Pine',
};

/** The display name of a placed object type. */
function objectLabel(type: SceneObject['type']): string {
  if (isModelType(type)) return modelEntry(modelIdOf(type))?.label ?? modelIdOf(type);
  return OBJECT_LABELS[type] ?? type;
}

/** The label of the one-cell thing the Select tool found. */
function selectionLabel(selection: TopoSelection | null, objects: readonly SceneObject[]): string {
  if (!selection) return 'Nothing selected — pick Select and click a house, tree or road.';
  const [col, row] = selection.cell;
  if (selection.kind === 'road') return `Road at cell ${col}, ${row}`;
  const object = objects.find((entry) => sameCell(entry.cell, selection.cell));
  const name = object ? objectLabel(object.type) : 'Object';
  return `${name} at cell ${col}, ${row}`;
}

/** One mutually exclusive tool button: pressing the armed tool disarms it. */
function ToolButton({
  tool,
  label,
  testId,
}: {
  tool: ObjectTool | 'camera' | 'target' | 'select';
  label: string;
  testId: string;
}) {
  const placement = useUiStore((state) => state.placement);
  const togglePlacement = useUiStore((state) => state.togglePlacement);
  const armed = placement === tool;
  return (
    <Button
      size="sm"
      active={armed}
      aria-pressed={armed}
      data-testid={testId}
      onClick={() => togglePlacement(tool)}
    >
      {label}
    </Button>
  );
}

/** Select of house/road kinds plus one Place button that arms the chosen kind. */
function HouseToolPicker() {
  const placement = useUiStore((state) => state.placement);
  const setPlacement = useUiStore((state) => state.setPlacement);
  const [chosen, setChosen] = useState<ObjectTool>('house1');
  const armedKind = HOUSE_TOOLS.find((entry) => entry.tool === placement)?.tool;
  const value = armedKind ?? chosen;
  return (
    <Row role="group" aria-label="House, model and road tools">
      <SelectField<string>
        ariaLabel="House, model or road type"
        width={120}
        value={value}
        options={HOUSE_TOOLS.map((entry) => ({ value: entry.tool, label: entry.label }))}
        onChange={(next) => {
          const tool = next as ObjectTool;
          setChosen(tool);
          // Changing the kind while placing keeps placing, with the new kind.
          if (armedKind) setPlacement(tool);
        }}
      />
      <Button
        size="sm"
        active={armedKind !== undefined}
        aria-pressed={armedKind !== undefined}
        data-testid="tool-place-house"
        onClick={() => setPlacement(armedKind ? 'none' : value)}
      >
        Place
      </Button>
    </Row>
  );
}

function objectToolButton(entry: { tool: ObjectTool; label: string }) {
  return (
    <ToolButton
      key={entry.tool}
      tool={entry.tool}
      label={entry.label}
      testId={`tool-${entry.tool}`}
    />
  );
}

export function PlacementScreen() {
  const settings = useSceneStore(selectSettings);
  const objects = useSceneStore((state) => state.document.objects);
  const roads = useSceneStore((state) => state.document.roads);
  const selection = useUiStore((state) => state.selection);
  const touch = useDensity() === 'touch';
  const angles = strataAngles(settings.strata_dir);
  const selectedObject =
    selection?.kind === 'object'
      ? objects.find((entry) => sameCell(entry.cell, selection.cell))
      : undefined;
  const selectedIsModel = selectedObject !== undefined && isModelType(selectedObject.type);
  const selectedIsHouse =
    selectedObject !== undefined && (houseCode(selectedObject.type) !== null || selectedIsModel);

  const openColours = (page: 'house' | 'cliff'): void => {
    useMaterialUi.getState().openPanel({ page });
  };

  /**
   * Write the selected object's rotation (O8). One store update, so it is one
   * undoable step; a run of arrow-key nudges coalesces like a slider drag.
   */
  const setRotation = (degrees: number): void => {
    if (!selection) return;
    const rotation = normalizeRotation(degrees);
    useSceneStore.getState().update(
      (draft) => {
        const object = draft.objects.find((entry) => sameCell(entry.cell, selection.cell));
        if (object) object.rotation = rotation;
      },
      { coalesce: `object-rotation:${selection.cell[0]},${selection.cell[1]}` },
    );
  };

  /** Write the selected house's vertical offset in metres (one undoable step per run). */
  const setElevation = (metres: number): void => {
    if (!selection) return;
    const elevation = clampElevation(metres);
    useSceneStore.getState().update(
      (draft) => {
        const object = draft.objects.find((entry) => sameCell(entry.cell, selection.cell));
        if (object) object.elevation = elevation;
      },
      { coalesce: `object-elevation:${selection.cell[0]},${selection.cell[1]}` },
    );
  };

  /** Write the selected model's size multiplier (one undoable step per run). */
  const setScale = (scale: number): void => {
    if (!selection) return;
    const value = clampModelScale(scale);
    useSceneStore.getState().update(
      (draft) => {
        const object = draft.objects.find((entry) => sameCell(entry.cell, selection.cell));
        if (object) object.scale = value;
      },
      { coalesce: `object-scale:${selection.cell[0]},${selection.cell[1]}` },
    );
  };

  // Delete/Backspace remove the selected cell and Esc disarms the tool — the
  // map itself has no keyboard, and both are screen-level actions (the renderer
  // has neither). A text field or an open dialog keeps its keys.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isTypingTarget(event.target)) return;
      if (globalThis.document.querySelector('[role="dialog"]')) return;
      if (event.key === 'Delete' || event.key === 'Backspace') {
        if (deleteSelection()) event.preventDefault();
        return;
      }
      if (event.key === 'Escape') {
        useUiStore.getState().setPlacement('none');
        useUiStore.getState().clearSelection();
      }
    };
    globalThis.document.addEventListener('keydown', onKeyDown);
    return () => globalThis.document.removeEventListener('keydown', onKeyDown);
  }, []);

  return (
    <>
      <Stack gap={8}>
        <Note>
          Arm a tool, then click the topographic map. A house or tree places one object per click on
          the cell under the cursor; the Road tool also paints one cell per pointer move while you
          drag, with no line fill. A Road click writes the whole colour-map word, so it erases the
          object or water/beach paint on its cell, while a house or tree placed on a road keeps the
          road under it. Water and Beach paint the terrain slot itself (water1 / beach, as the
          expected tools do), so they clear any object on the cell and survive Erase all. The tool{' '}
          {touch
            ? 'stays armed until you press it again. Select marks a cell and the Delete button removes it.'
            : 'stays armed until you press it again (or Esc). Select marks a cell and Delete removes it.'}{' '}
          Erase all clears every placed house, tree and road (the renderer's one button); Clear
          roads is a port convenience that clears only the roads.
        </Note>

        <Group>
          <GroupTitle>Camera</GroupTitle>
          <Row role="group" aria-label="Camera tools">
            <ToolButton tool="camera" label="Place camera" testId="tool-camera" />
            <ToolButton tool="target" label="Place target" testId="tool-target" />
          </Row>
        </Group>

        <Group>
          <GroupTitle>Trees</GroupTitle>
          <Row role="group" aria-label="Tree tools">
            {TREE_TOOLS.map(objectToolButton)}
          </Row>
        </Group>

        <Group>
          <GroupTitle>Houses, models and roads</GroupTitle>
          <HouseToolPicker />
          <Row role="group" aria-label="Selection">
            <ToolButton tool="select" label="Select" testId="tool-select" />
            <Button
              size="sm"
              data-testid="tool-delete"
              disabled={!selection}
              onClick={() => deleteSelection()}
            >
              {touch ? (
                <Trash2 size={18} aria-hidden style={{ verticalAlign: 'middle', marginRight: 4 }} />
              ) : null}
              Delete
            </Button>
          </Row>
          <Note data-testid="placement-selection">{selectionLabel(selection, objects)}</Note>
        </Group>

        <Group>
          <GroupTitle>Water and beach</GroupTitle>
          <Note>
            Paint the terrain's water and beach slots (water1 and beach, as the renderer&apos;s
            tools write `0x0033`/`0x0032`). Use the Water screen&apos;s sea level, lake and river
            tools to fill a body of water.
          </Note>
          <Row role="group" aria-label="Water and beach tools">
            {WATER_TOOLS.map(objectToolButton)}
          </Row>
        </Group>

        <Group>
          <GroupTitle>Selected object</GroupTitle>
          {selectedObject && selectedIsHouse ? (
            <>
              <Row>
                <FieldLabel>Rotation</FieldLabel>
                <NumberField
                  value={selectedObject.rotation}
                  min={0}
                  max={359}
                  step={1}
                  precision={0}
                  unit="°"
                  ariaLabel="Object rotation"
                  onChange={(value) => setRotation(value)}
                />
                <Button
                  size="sm"
                  data-testid="rotation-minus"
                  title="Turn the house 15° clockwise."
                  onClick={() => setRotation(selectedObject.rotation - ROTATION_STEP)}
                >
                  −15°
                </Button>
                <Button
                  size="sm"
                  data-testid="rotation-plus"
                  title="Turn the house 15° anticlockwise."
                  onClick={() => setRotation(selectedObject.rotation + ROTATION_STEP)}
                >
                  +15°
                </Button>
              </Row>
              <Row>
                <FieldLabel>Vertical offset</FieldLabel>
                <NumberField
                  value={selectedObject.elevation ?? 0}
                  min={-1000}
                  max={1000}
                  step={0.5}
                  precision={1}
                  unit="m"
                  ariaLabel="Object vertical offset"
                  onChange={(value) => setElevation(value)}
                />
                <Button
                  size="sm"
                  data-testid="elevation-reset"
                  disabled={(selectedObject.elevation ?? 0) === 0}
                  onClick={() => setElevation(0)}
                >
                  Reset
                </Button>
              </Row>
              {selectedIsModel ? (
                <Row>
                  <FieldLabel>Size</FieldLabel>
                  <NumberField
                    value={selectedObject.scale ?? 1}
                    min={MIN_MODEL_SCALE}
                    max={MAX_MODEL_SCALE}
                    step={0.1}
                    precision={2}
                    unit="×"
                    ariaLabel="Model size"
                    onChange={(value) => setScale(value)}
                  />
                  <Button
                    size="sm"
                    data-testid="scale-reset"
                    disabled={(selectedObject.scale ?? 1) === 1}
                    onClick={() => setScale(1)}
                  >
                    Reset
                  </Button>
                </Row>
              ) : null}
              <Note data-testid="placement-rotation-note">
                Degrees anticlockwise seen from above, 0 = the renderer&apos;s fixed orientation
                (0–359; arrow keys step 1°, Shift 10°, the buttons 15°). Enhanced only: the drawn
                box turns about its centre, while the footprint and the object shadow stamp stay on
                the unrotated cell — the renderer stamps one cell and VistaScape keeps that stamp.
              </Note>
            </>
          ) : selectedObject ? (
            <Note data-testid="placement-rotation-note">
              Trees are billboards with no drawn orientation, so a tree has no rotation (the stored
              field stays 0 and the sprite always faces the camera).
            </Note>
          ) : selection?.kind === 'road' ? (
            <Note data-testid="placement-rotation-note">
              A road is a terrain colour slot with no orientation, so it has no rotation.
            </Note>
          ) : (
            <Note data-testid="placement-rotation-note">
              Pick Select (or Move, to drag it) and click a house or model to set its rotation and
              vertical offset. The Road tool and the object tools always place rotation 0.
            </Note>
          )}
        </Group>

        <Group>
          <GroupTitle>Erase</GroupTitle>
          <Row>
            <Button
              size="sm"
              data-testid="tool-erase-all"
              disabled={objects.length === 0 && roads.length === 0}
              onClick={() => eraseAllObjects()}
            >
              Erase all
            </Button>
            <Button
              size="sm"
              data-testid="tool-clear-roads"
              disabled={roads.length === 0}
              onClick={() => clearAllRoads()}
            >
              Clear roads
            </Button>
          </Row>
        </Group>

        <Group>
          <GroupTitle>Colours</GroupTitle>
          <Row role="group" aria-label="Colour pages">
            <Button data-testid="house-colours" onClick={() => openColours('house')}>
              House colours…
            </Button>
            <Button data-testid="cliff-colours" onClick={() => openColours('cliff')}>
              Cliff colours…
            </Button>
          </Row>
        </Group>

        <Group>
          <GroupTitle>Stack direction</GroupTitle>
          <Note>
            The normal of the strata planes, shared with the Terrain screen; the dial&apos;s centre
            is horizontal layers (0, 0, 1).
          </Note>
          <Row>
            <PolarPicker
              declination={angles.declination}
              azimuth={angles.azimuth}
              ariaLabel="Placement stack direction"
              caption={`decl ${angles.declination}° / az ${angles.azimuth}°`}
              onChange={(declination, azimuth) =>
                useSceneStore.getState().update((draft) => {
                  draft.settings.strata_dir = strataVector(declination, azimuth);
                })
              }
            />
            <Note>{settings.strata_dir.map((value) => value.toFixed(3)).join(', ')}</Note>
          </Row>
        </Group>

        <Group>
          <GroupTitle>Textures</GroupTitle>
          <Note data-testid="placement-textures-note">
            House, tree and water textures are edited on the Texture screen (and the tree textures
            on the Tree screen), where VistaScape keeps the renderer&apos;s texture dialogs.
          </Note>
        </Group>
      </Stack>
    </>
  );
}
