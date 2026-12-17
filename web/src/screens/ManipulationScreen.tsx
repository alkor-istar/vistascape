import { useEffect, useState } from 'react';
import styled from 'styled-components';

import { isEnhancedToggleOn, useFeatureSettings } from '@/app/featureSettings';
import { Button, Field, NumberField, SelectField, Stack, Toggle } from '@/app/ui';
import type { Cell, TerrainEdit } from '@/scene/terrain';
import { addBrushCell, endBrushStroke } from '@/scene/terrainBrush';
import { useSceneStore } from '@/scene/store';
import { useUiStore, type TerrainBrush } from '@/scene/uiState';
import { setTotalVerticalScale, totalVerticalScale } from '@/scene/verticalScale';

import {
  applyStretchPreview,
  applyTerrainEdit,
  cancelStretchPreview,
  clearStretch,
  previewStretch,
  redoTerrainEdit,
  setBaseSpacing,
  setStretch,
  undoTerrainEdit,
  updateSource,
  updateValley,
  useNonDestructiveStretch,
  useTerrainRuntime,
} from '@/scene/terrainRuntime';

import { EnhancedSwitch, Note, Pending } from './shared';
import { FeatureSizeButtons, GridHash, RoughnessField } from './terrain/fields';
import { HeightmapPreview } from './terrain/HeightmapPreview';
import { LayerStack } from './terrain/LayerStack';
import { AnalysisGroup } from './terrain/AnalysisGroup';
import { ErosionGroup } from './terrain/ErosionGroup';
import { RefineGroup } from './terrain/RefineGroup';

const Row = styled.div`
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
  min-width: 0;
`;

const PreviewSlot = styled.div`
  height: 160px;
  border: 1px solid ${({ theme }) => theme.borderDarkest};
  overflow: hidden;
`;

const BRUSH_OPTIONS: { value: TerrainBrush; label: string }[] = [
  { value: 'none', label: 'No brush' },
  { value: 'raise', label: 'Raise' },
  { value: 'lower', label: 'Lower' },
  { value: 'smudge', label: 'Smudge' },
];

/**
 * Manipulation screen: the terrain tools as deterministic edits.
 *
 * Every button appends one entry to the edit log, so Undo/Redo move the grid
 * back and forth through cached states. The Vertical scale field is the
 * exception: it edits the render-time `vertical_scale` setting as a total
 * (scene/verticalScale.ts), so it rides the document's undo, not the edit log.
 * Raise/Lower/Smudge are *map modes* like the renderer's (T10): arming one in
 * `uiState` makes the topographic map take the click and drag (scene/terrainBrush.ts applies the stroke), and the
 * grayscale height map below is an optional inset that shares the same path.
 */
export function ManipulationScreen() {
  const session = useTerrainRuntime();
  const nonDestructive = useNonDestructiveStretch();
  const featureSettings = useFeatureSettings();
  const busy = session.status !== 'idle';
  const noGrid = busy || !session.grid;
  const brush = useUiStore((state) => state.brush);
  const setBrush = useUiStore((state) => state.setBrush);
  const [showHeightmap, setShowHeightmap] = useState(false);
  const [erodeIterations, setErodeIterations] = useState(1);
  const [sectionX, setSectionX] = useState(0);
  const [sectionY, setSectionY] = useState(0);
  const [heightOffset, setHeightOffset] = useState(-10);
  const [interpolate, setInterpolate] = useState(true);
  const [autoSize, setAutoSize] = useState(true);
  // The field shows and sets the *total* scale, like the renderer's `0x4c1`
  // (same action as script `VerticalScale`, ): a loaded Half Moon Bay
  // shows 2, and typing k makes the total k. It is the non-destructive
  // render-time setting (scene/verticalScale.ts), not an edit-log entry.
  const verticalScale = useSceneStore((state) => totalVerticalScale(state.document));
  const applyVerticalScale = (total: number): void => {
    useSceneStore.getState().update((draft) => setTotalVerticalScale(draft, total));
  };

  const apply = (edit: TerrainEdit): void => {
    void applyTerrainEdit(edit);
  };

  // Leaving the screen disarms its brush: the mode must not stay on the map
  // behind another screen's back (a later camera click would sculpt).
  useEffect(() => () => useUiStore.getState().setBrush('none'), []);

  const handleBrushCell = (cell: Cell): void => {
    // The stroke helper is the shared application path (and its own busy guard):
    // the topo map feeds the same function from `scene/terrainBrush.ts`.
    if (brush === 'none') return;
    addBrushCell(brush, cell);
  };

  return (
    <>
      <Stack gap={8}>
        <Note>
          Landscape manipulations — each action is one entry in the edit log (the vertical scale is
          a scene setting, and Stretch previews before it commits).
        </Note>
        {session.status === 'idle' ? null : <Pending>{session.status}</Pending>}

        <Field
          label="Vertical scale"
          inline
          help="The landscape's total vertical scale; takes effect on entry. Typing the current value changes nothing."
        >
          <NumberField
            value={verticalScale}
            onChange={applyVerticalScale}
            min={-16}
            max={16}
            step={0.25}
            precision={2}
            disabled={noGrid}
            ariaLabel="Vertical scale"
            width={72}
          />
        </Field>

        <Field
          label="Height offset"
          inline
          help="Adds this many metres to every height; use a negative value to lower the whole terrain. One edit-log entry."
        >
          <NumberField
            value={heightOffset}
            onChange={(value) => setHeightOffset(Math.trunc(value))}
            onApply={(metres) => apply({ kind: 'offset', metres: Math.trunc(metres) })}
            applyLabel="Apply offset"
            applyDisabled={noGrid || heightOffset === 0}
            min={-10000}
            max={10000}
            step={1}
            precision={0}
            unit="m"
            disabled={busy}
            ariaLabel="Height offset"
            width={72}
          />
        </Field>

        <Field
          label="Sample spacing"
          inline
          help="Metres per sample; Enlarge halves it, Shrink doubles it."
        >
          <Row>
            <NumberField
              value={session.baseSpacing}
              onChange={setBaseSpacing}
              min={1}
              max={1000}
              step={1}
              precision={0}
              unit="m"
              disabled={busy}
              ariaLabel="Sample spacing"
              width={72}
            />
          </Row>
        </Field>

        <RoughnessField
          value={session.draft.roughness}
          onChange={(roughness) => updateSource({ roughness: Math.trunc(roughness) | 0 })}
          disabled={busy}
        />

        <Field label="Feature size" help="Used by Roughen and Stretch.">
          <FeatureSizeButtons
            value={session.draft.featureSize}
            onChange={(featureSize) => updateSource({ featureSize })}
            disabled={busy}
          />
        </Field>

        <Row>
          <Button disabled={noGrid} onClick={() => apply({ kind: 'smooth' })}>
            Smooth
          </Button>
        </Row>

        <Field label="Erode" inline help="Erosion passes to run on the whole landscape.">
          <NumberField
            value={erodeIterations}
            onChange={setErodeIterations}
            onApply={(iterations) =>
              apply({ kind: 'erode', iterations: Math.max(1, Math.trunc(iterations)) })
            }
            applyLabel="Erode"
            applyDisabled={noGrid}
            min={1}
            max={100}
            step={1}
            precision={0}
            disabled={busy}
            ariaLabel="Erode iterations"
            width={48}
          />
        </Field>

        <Row>
          <Button
            disabled={noGrid}
            onClick={() =>
              apply({
                kind: 'fractalize',
                roughness: session.draft.roughness,
                divisor: session.draft.featureSize,
              })
            }
          >
            Roughen
          </Button>
          {nonDestructive ? (
            <>
              <Button
                disabled={noGrid}
                onClick={() => setStretch(session.draft.featureSize)}
                data-testid="stretch-set"
                title="Set the persistent Stretch parameter; it is applied at render time, never baked into the edit log"
              >
                {session.stretch ? 'Update stretch' : 'Stretch (non-destructive)'}
              </Button>
              {session.stretch ? (
                <Button disabled={busy} onClick={() => clearStretch()} data-testid="stretch-clear">
                  Clear stretch
                </Button>
              ) : null}
            </>
          ) : session.stretch ? (
            <Button
              onClick={() => clearStretch()}
              disabled={busy}
              data-testid="stretch-clear"
              title="A persistent stretch is set; clear it before using Classic Stretch"
            >
              Clear stretch
            </Button>
          ) : session.stretchPreview === null ? (
            <Button
              disabled={noGrid}
              onClick={() => previewStretch(session.draft.featureSize)}
              data-testid="stretch"
              title="Preview the stretch; the landscape is only changed when you apply it"
            >
              Stretch preview
            </Button>
          ) : (
            <>
              <Button
                primary
                disabled={busy}
                onClick={() => applyStretchPreview()}
                data-testid="stretch-apply"
              >
                Apply stretch
              </Button>
              <Button
                disabled={busy}
                onClick={() => cancelStretchPreview()}
                data-testid="stretch-cancel"
              >
                Cancel
              </Button>
            </>
          )}
          <Toggle
            checked={session.valley.effect}
            onChange={(effect) => updateValley({ effect })}
            label="Valley effect"
            disabled={busy}
          />
        </Row>

        {nonDestructive && session.stretch ? (
          <Note data-testid="stretch-note">
            Non-destructive stretch (feature size {session.stretch.divisor}) — applied at render
            time to the derived grid; the edit log and Undo are untouched. Change the Terrain
            screen's valley settings to exaggerate it live, or clear it to restore the base
            landscape.
          </Note>
        ) : null}

        {!nonDestructive && session.stretch ? (
          <Note data-testid="stretch-classic-note">
            This landscape carries a persistent stretch (feature size {session.stretch.divisor}),
            applied at render time. Clear it to use Classic Stretch.
          </Note>
        ) : null}

        {!nonDestructive && session.stretchPreview !== null ? (
          <Note data-testid="stretch-preview-note">
            Stretch preview (feature size {session.stretchPreview}) — the shown landscape and its
            colour/shade maps are the prospective result; the edit log and Undo are unchanged until
            Apply.
          </Note>
        ) : null}

        <Field
          label="Enlarge section"
          help="Magnifies a quarter-size window 2× into the whole grid."
        >
          <Row>
            <NumberField
              value={sectionX}
              onChange={(value) => setSectionX(Math.max(0, Math.trunc(value)))}
              min={0}
              max={2047}
              step={1}
              precision={0}
              disabled={noGrid}
              ariaLabel="Section X"
              width={56}
            />
            <NumberField
              value={sectionY}
              onChange={(value) => setSectionY(Math.max(0, Math.trunc(value)))}
              min={0}
              max={2047}
              step={1}
              precision={0}
              disabled={noGrid}
              ariaLabel="Section Y"
              width={56}
            />
            <Button
              size="sm"
              disabled={noGrid}
              onClick={() =>
                apply({ kind: 'enlargeSection', x: sectionX, y: sectionY, interpolate })
              }
            >
              Enlarge section
            </Button>
          </Row>
        </Field>

        <Row>
          <Button disabled={noGrid} onClick={() => apply({ kind: 'enlargeAll', interpolate })}>
            Enlarge all
          </Button>
          <Button disabled={noGrid} onClick={() => apply({ kind: 'shrink', autoSize })}>
            Shrink
          </Button>
          <Toggle
            checked={interpolate}
            onChange={setInterpolate}
            label="Interpolate"
            disabled={busy}
          />
          <Toggle checked={autoSize} onChange={setAutoSize} label="Auto size" disabled={busy} />
        </Row>

        <EnhancedSwitch id="refine" label="Refine" />
        {isEnhancedToggleOn(featureSettings, 'refine') ? <RefineGroup /> : null}
        <EnhancedSwitch id="erosion" label="Erosion" />
        {isEnhancedToggleOn(featureSettings, 'erosion') ? <ErosionGroup /> : null}
        <EnhancedSwitch id="terrainAux" label="Terrain analysis" />
        {isEnhancedToggleOn(featureSettings, 'terrainAux') ? <AnalysisGroup /> : null}
        <EnhancedSwitch id="terrainAo" label="Baked terrain AO" />

        <Field
          label="Brush"
          inline
          help="Raise/Lower/Smudge are map modes: arm one, then click or drag the topographic map."
        >
          <SelectField<TerrainBrush>
            value={brush}
            options={BRUSH_OPTIONS}
            onChange={setBrush}
            disabled={noGrid}
            ariaLabel="Brush"
          />
        </Field>
        <Note data-testid="brush-hint">
          {brush === 'none'
            ? 'No brush armed — the map pans and its usual click modes work.'
            : 'Brush armed: click or drag the topographic map. Esc disarms.'}
        </Note>
        <Toggle
          checked={showHeightmap}
          onChange={setShowHeightmap}
          label="Show height map"
          disabled={!session.grid}
        />

        {showHeightmap ? (
          <PreviewSlot>
            <HeightmapPreview
              onBrush={handleBrushCell}
              onStrokeEnd={endBrushStroke}
              brushArmed={brush !== 'none'}
            />
          </PreviewSlot>
        ) : null}

        <Row>
          <Button
            onClick={() => void undoTerrainEdit()}
            disabled={busy || !session.canUndo}
            data-testid="undo"
          >
            Undo
          </Button>
          <Button
            onClick={() => void redoTerrainEdit()}
            disabled={busy || !session.canRedo}
            data-testid="redo"
          >
            Redo
          </Button>
          <Note data-testid="edit-count">
            {session.edits.length} edit{session.edits.length === 1 ? '' : 's'}
            {session.edits.some((edit) => edit.disabled)
              ? ` (${session.edits.filter((edit) => edit.disabled).length} off)`
              : ''}
          </Note>
        </Row>

        <GridHash hash={session.hash} />
        <Note data-testid="manipulation-message">{session.message}</Note>
        {session.error ? <Note role="alert">{session.error}</Note> : null}

        {session.edits.length > 0 ? <LayerStack /> : null}
      </Stack>
    </>
  );
}
