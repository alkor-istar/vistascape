import { useEffect } from 'react';
import styled from 'styled-components';

import { useFeatureSettings } from '@/app/featureSettings';
import { Button, Field, SelectField, Stack, Toggle } from '@/app/ui';
import {
  LANDSCAPE_SIZE_AUTOMATIC,
  LANDSCAPE_SIZE_FIXED,
  normalizeLandscapeSizeMode,
  type LandscapeSizeMode,
} from '@/scene/landscapeSize';
import { useSceneStore } from '@/scene/store';
import { GRID_SIZE_LABELS, GRID_SIZES, type GridSize, type TerrainEdit } from '@/scene/terrain';

import {
  applyStretchPreview,
  applyTerrainEdit,
  cancelStretchPreview,
  cancelTerrainGeneration,
  clearStretch,
  generateTerrain,
  previewStretch,
  setStretch,
  updateSource,
  useNonDestructiveStretch,
  useTerrainRuntime,
} from '@/scene/terrainRuntime';

import { Note, Pending } from './shared';
import { FeatureSizeButtons, GridHash, RoughnessField, SeedField } from './terrain/fields';

const Row = styled.div`
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
`;

const Progress = styled.div`
  height: 6px;
  border: 1px solid ${({ theme }) => theme.borderDark};
  background: ${({ theme }) => theme.material};
`;

const ProgressFill = styled.div<{ $value: number }>`
  height: 100%;
  width: ${({ $value }) => `${Math.round($value * 100)}%`};
  background: ${({ theme }) => theme.headerBackground};
`;

const SIZE_OPTIONS = (Object.keys(GRID_SIZES) as GridSize[])
  .filter((size) => size !== 'ohmygod')
  .map((size) => ({ value: size, label: GRID_SIZE_LABELS[size] }));

const SIZE_MODE_OPTIONS: readonly { value: LandscapeSizeMode; label: string }[] = [
  { value: LANDSCAPE_SIZE_AUTOMATIC, label: 'Automatic' },
  { value: LANDSCAPE_SIZE_FIXED, label: 'Fixed' },
];

/**
 * Creation screen: generate a fractal landscape and apply the two
 * generation-adjacent actions (Roughen, Stretch). The 3D surface detail group
 * lives on the Shading screen.
 *
 * The stored seed is shown next to the field (docs/architecture.md rule 11) and the
 * grid's sha256 is displayed so the landscape can be compared with the R6
 * golden grids by eye and by the parity test.
 */
export function CreationScreen() {
  const session = useTerrainRuntime();
  const features = useFeatureSettings();
  const nonDestructive = useNonDestructiveStretch();
  const busy = session.status !== 'idle';
  // The OhMyGod tier is experimental and hidden whenever the setting is off
  // (File ▸ Settings…).
  const showOhMyGod = features.experimental;

  // Turning the setting off while OhMyGod is selected must not leave the hidden
  // tier in the draft (the size dropdown has no option for it): fall back to
  // Mega, the tier below it.
  useEffect(() => {
    if (!features.experimental && session.draft.size === 'ohmygod') {
      updateSource({ size: 'mega' });
    }
  }, [features.experimental, session.draft.size]);
  // A document setting, not a draft field: a loaded scene's mode shows here
  // and every change is one undoable step.
  const sizeMode = useSceneStore((store) =>
    normalizeLandscapeSizeMode(store.document.settings.landscape_size_mode),
  );

  /** `landscape_size_mode` (1 Automatic / 2 Fixed) as one undo step. */
  const setSizeMode = (mode: LandscapeSizeMode): void => {
    useSceneStore.getState().update((document) => {
      document.settings.landscape_size_mode = mode;
    });
  };

  /**
   * Picking a size also switches to Fixed, exactly like every size button in
   * the renderer's Landscape Size Panel (q1-landscape-size-mode). Only the
   * mode reaches the document, so a pick is still one undo step.
   */
  const pickSize = (size: GridSize): void => {
    updateSource({ size });
    setSizeMode(LANDSCAPE_SIZE_FIXED);
  };

  const fractalize = (): void => {
    const edit: TerrainEdit = {
      kind: 'fractalize',
      roughness: session.draft.roughness,
      divisor: session.draft.featureSize,
    };
    void applyTerrainEdit(edit);
  };

  // Stretch is a preview first: the grid, its hash and every derived map show
  // the stretched landscape while the document (and its undo history) stay
  // untouched. Apply commits exactly that grid as one `stretch` edit.
  const stretch = (): void => previewStretch(session.draft.featureSize);

  return (
    <>
      <Stack gap={8}>
        <Note>Fractal landscape creation — deterministic output from the seed.</Note>
        {session.status === 'generating' ? <Pending>generating…</Pending> : null}

        <Field label="Landscape size" help="Working samples per side; the buffer is two larger.">
          <SelectField<GridSize>
            value={session.draft.size}
            options={SIZE_OPTIONS}
            onChange={pickSize}
            disabled={busy}
            ariaLabel="Landscape size"
          />
          {showOhMyGod ? (
            <Toggle
              checked={session.draft.size === 'ohmygod'}
              onChange={(checked) => pickSize(checked ? 'ohmygod' : 'mega')}
              label="OhMyGod 4098² (experimental, ~34 MB)"
              disabled={busy}
            />
          ) : null}
        </Field>

        <Field
          label="Size mode"
          help="Automatic: a loaded landscape picks the grid size. Fixed: a larger file is rejected and a smaller one asks where to place it."
        >
          <SelectField<LandscapeSizeMode>
            value={sizeMode}
            options={SIZE_MODE_OPTIONS}
            onChange={setSizeMode}
            ariaLabel="Landscape size mode"
          />
        </Field>

        <SeedField
          value={session.draft.seed}
          onChange={(seed) => updateSource({ seed: seed | 0 })}
          onRandomize={() =>
            updateSource({ seed: Math.floor(Math.random() * 0x7fffffff) - 0x40000000 })
          }
          disabled={busy}
        />

        <Field label="Feature size" help="The renderer's fractal_divisor: 1 small … 8 large.">
          <FeatureSizeButtons
            value={session.draft.featureSize}
            onChange={(featureSize) => updateSource({ featureSize })}
            disabled={busy}
          />
        </Field>

        <RoughnessField
          value={session.draft.roughness}
          onChange={(roughness) => updateSource({ roughness: Math.trunc(roughness) | 0 })}
          disabled={busy}
        />

        <Toggle
          checked={session.draft.island}
          onChange={(island) => updateSource({ island })}
          label="Island mode"
          disabled={busy}
        />

        <Row>
          <Button
            primary
            onClick={() => void generateTerrain()}
            disabled={busy}
            data-testid="generate"
          >
            Generate
          </Button>
          {session.status === 'generating' ? (
            <Button onClick={cancelTerrainGeneration}>Cancel</Button>
          ) : null}
          <Button onClick={fractalize} disabled={busy || !session.grid} data-testid="fractalize">
            Roughen
          </Button>
          {nonDestructive ? (
            <>
              <Button
                onClick={() => setStretch(session.draft.featureSize)}
                disabled={busy || !session.grid}
                data-testid="stretch-set"
                title="Set the persistent Stretch parameter; it is applied at render time, never baked into the edit log"
              >
                {session.stretch ? 'Update stretch' : 'Stretch (non-destructive)'}
              </Button>
              {session.stretch ? (
                <Button onClick={() => clearStretch()} disabled={busy} data-testid="stretch-clear">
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
              onClick={stretch}
              disabled={busy || !session.grid}
              data-testid="stretch"
              title="Preview the stretch; the landscape is only changed when you apply it"
            >
              Stretch preview
            </Button>
          ) : (
            <>
              <Button
                primary
                onClick={() => applyStretchPreview()}
                disabled={busy}
                data-testid="stretch-apply"
              >
                Apply stretch
              </Button>
              <Button
                onClick={() => cancelStretchPreview()}
                disabled={busy}
                data-testid="stretch-cancel"
              >
                Cancel
              </Button>
            </>
          )}
        </Row>

        {nonDestructive && session.stretch ? (
          <Note data-testid="stretch-note">
            Non-destructive stretch (feature size {session.stretch.divisor}) — applied at render
            time to the derived grid; the edit log and Undo are untouched. This is the Enhanced
            path; Classic previews and bakes the stretch instead.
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
            Stretch preview (feature size {session.stretchPreview}) — the landscape, its hash and
            the colour/shade maps show the stretched result. Nothing is committed until Apply.
          </Note>
        ) : null}

        {session.status === 'generating' && session.progress !== null ? (
          <Progress
            role="progressbar"
            aria-valuenow={Math.round(session.progress * 100)}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <ProgressFill $value={session.progress} />
          </Progress>
        ) : null}

        <GridHash hash={session.hash} />
        <Note data-testid="creation-message">{session.message}</Note>
        {session.error ? <Note role="alert">{session.error}</Note> : null}

        {session.grid ? (
          <Note>
            {session.grid.width}×{session.grid.height} samples · {session.edits.length} edit
            {session.edits.length === 1 ? '' : 's'} · {session.spacing} m spacing
          </Note>
        ) : null}
      </Stack>
    </>
  );
}
