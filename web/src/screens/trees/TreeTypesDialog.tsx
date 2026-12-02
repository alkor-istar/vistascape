/**
 * The Tree Control Panel (docs/user-guide.md "Tree selection dialog").
 *
 * The renderer's 4 × 4 grid of Palm / Oak / Cactus / Pine buttons per zone,
 * with a density field per zone, a size field and a leaves button per species,
 * and the two derived means. A zone's mask is written through `setZoneMask`,
 * which also rebuilds that zone's type list (docs/architecture.md rule 4); a Leaves click
 * applies at once (q8). The four sizes and four densities, and therefore the
 * two means, are the dialog's own draft: editing a mean rescales its four
 * values with `rescaleToMean` immediately in the dialog, and OK writes them to
 * the document — one undo step per changed group, as the renderer changes the
 * size/density globals only on OK (q8).
 */
import { Fragment, useState } from 'react';
import styled from 'styled-components';

import { Button, Dialog, NumberField, Toggle } from '@/app/ui';
import { selectSettings, useSceneStore } from '@/scene/store';

import {
  TREE_SPECIES,
  TREE_ZONES,
  hasSpecies,
  rescaleToMean,
  setZoneMask,
  toggleSpecies,
  treeMeansOf,
} from './treeTypes';

const Grid = styled.div`
  display: grid;
  grid-template-columns: 72px repeat(4, minmax(80px, 1fr)) 100px;
  gap: 4px;
  align-items: center;
  min-width: 0;
`;

/**
 * Centers the density field in its column so it sits directly under the
 * Density header. A plain wrapper div, not `styled(NumberField)`: the app's
 * StyleSheetManager strips non-HTML props (ariaLabel, unitWidth, …) from
 * styled wrappers, and those props must reach NumberField itself.
 */
const CenteredCell = styled.div`
  display: flex;
  justify-content: center;
`;

const MeansRow = styled.div`
  grid-column: 1 / -1;
  display: flex;
  align-items: center;
  gap: 8px;
`;

const Head = styled.span`
  font-size: 16px;
  font-weight: bold;
  color: ${({ theme }) => theme.canvasText};
  text-align: center;
`;

const Label = styled.span`
  font-size: 16px;
  color: ${({ theme }) => theme.canvasText};
  white-space: nowrap;
`;

const Section = styled.span`
  grid-column: 1 / -1;
  margin-top: 6px;
  font-size: 16px;
  font-weight: bold;
  color: ${({ theme }) => theme.canvasText};
`;

const Note = styled.p`
  margin: 6px 0 0;
  font-size: 16px;
  line-height: 1.45;
  color: ${({ theme }) => theme.app.textMuted};
`;

type Four = [number, number, number, number];

function copyFour(values: readonly number[]): Four {
  return [values[0] ?? 0, values[1] ?? 0, values[2] ?? 0, values[3] ?? 0];
}

function sameFour(a: readonly number[], b: readonly number[]): boolean {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3];
}

export interface TreeTypesDialogProps {
  open: boolean;
  onClose: () => void;
}

/**
 * Mounted only while open, so every opening starts from the document's current
 * sizes and densities (the draft is discarded on close without OK).
 */
export function TreeTypesDialog({ open, onClose }: TreeTypesDialogProps) {
  if (!open) return null;
  return <TreeTypesDialogBody onClose={onClose} />;
}

function TreeTypesDialogBody({ onClose }: { onClose: () => void }) {
  const settings = useSceneStore(selectSettings);
  const [sizes, setSizes] = useState<Four>(() => copyFour(settings.tree_size));
  const [densities, setDensities] = useState<Four>(() => copyFour(settings.tree_density));
  const [meanDensity, meanSize] = treeMeansOf(densities, sizes);

  /** OK: commit the changed groups, one update (one undo step) each. */
  const commit = (): void => {
    const store = useSceneStore.getState();
    const current = store.document.settings;
    if (!sameFour(sizes, current.tree_size)) {
      store.update((draft) => {
        draft.settings.tree_size = [...sizes];
      });
    }
    if (!sameFour(densities, current.tree_density)) {
      store.update((draft) => {
        draft.settings.tree_density = [...densities];
      });
    }
    onClose();
  };

  return (
    <Dialog
      open
      title="Tree Control Panel"
      onClose={onClose}
      width={560}
      footer={
        <Button aria-label="OK" onClick={commit}>
          OK
        </Button>
      }
    >
      <Grid role="group" aria-label="Tree types per zone">
        <span />
        {TREE_SPECIES.map((species) => (
          <Head key={species.id}>{species.label}</Head>
        ))}
        <Head>Density</Head>

        {TREE_ZONES.map((zone) => {
          const mask = settings.tree_zone_types[zone - 1] ?? 0;
          return (
            <Fragment key={zone}>
              <Label>Zone {zone}</Label>
              {TREE_SPECIES.map((species) => {
                const on = hasSpecies(mask, species.bit);
                return (
                  <Button
                    key={species.id}
                    size="sm"
                    active={on}
                    aria-pressed={on}
                    aria-label={`Zone ${zone} ${species.label}`}
                    onClick={() => setZoneMask(zone, toggleSpecies(mask, species.bit, !on))}
                  >
                    {species.label}
                  </Button>
                );
              })}
              <CenteredCell>
                <NumberField
                  value={densities[zone - 1] ?? 0}
                  min={0}
                  step={1}
                  width={48}
                  fontSize={16}
                  unitWidth={0}
                  ariaLabel={`Zone ${zone} density`}
                  onChange={(value) =>
                    setDensities((current) => {
                      const next = copyFour(current);
                      next[zone - 1] = Math.max(0, Math.round(value));
                      return next;
                    })
                  }
                />
              </CenteredCell>
            </Fragment>
          );
        })}

        <Section>Size (m)</Section>
        <span />
        {TREE_SPECIES.map((species, index) => (
          <NumberField
            key={species.id}
            value={sizes[index] ?? 0}
            min={1}
            step={1}
            width={60}
            fontSize={16}
            ariaLabel={`${species.label} size`}
            onChange={(value) =>
              setSizes((current) => {
                const next = copyFour(current);
                next[index] = Math.max(1, Math.round(value));
                return next;
              })
            }
          />
        ))}
        <span />

        <Section>Leaves (3D trees)</Section>
        <span />
        {TREE_SPECIES.map((species, index) => (
          <Toggle
            key={species.id}
            label={settings.tree_leaves[index] ? 'On' : 'Off'}
            checked={settings.tree_leaves[index] !== 0}
            ariaLabel={`${species.label} leaves`}
            onChange={(checked) =>
              useSceneStore.getState().update((draft) => {
                draft.settings.tree_leaves[index] = checked ? 1 : 0;
              })
            }
          />
        ))}
        <span />

        <Section>Means</Section>
        <MeansRow>
          <Label>Mean size</Label>
          <NumberField
            value={meanSize}
            min={1}
            step={1}
            width={72}
            fontSize={16}
            ariaLabel="Mean size"
            onChange={(value) => setSizes(rescaleToMean(sizes, Math.max(1, Math.round(value))))}
          />
          <Label>Mean density</Label>
          <NumberField
            value={meanDensity}
            min={0}
            step={1}
            fontSize={16}
            width={72}
            ariaLabel="Mean density"
            onChange={(value) =>
              setDensities(rescaleToMean(densities, Math.max(0, Math.round(value))))
            }
          />
        </MeansRow>
      </Grid>
    </Dialog>
  );
}
