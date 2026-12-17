/**
 * The material quick-tweak toolbar: a thin strip docked to a viewport edge
 * with the selected slot, relative colour offsets, three attribute sliders,
 * the texture thumbnail and a button that opens the full Materials panel.
 *
 * It owns no state. The selection is `scene/materialUiState.ts`, every edit
 * goes through `screens/colours/materialEdits.ts`, and whether it is shown and
 * where it is docked are preferences (`app/materialToolbarPrefs.ts`).
 */
import { useMemo, useRef, useState, type ReactNode } from 'react';
import styled from 'styled-components';

import {
  cycleToolbarDock,
  setToolbarPrefs,
  useToolbarPrefs,
  type ToolbarDock,
} from '@/app/materialToolbarPrefs';
import { Button, SelectField, SliderField, type SelectOption } from '@/app/ui';
import { MATERIAL_ROLES, roleOf, textureGroupFor } from '@/scene/materialRoles';
import { useMaterialUi } from '@/scene/materialUiState';
import type { AttributeKey } from '@/scene/schema.gen';
import { selectDocument, useSceneStore } from '@/scene/store';
import { BundledGalleryDialog } from '@/screens/bundled/BundledGalleryDialog';
import { applyBundledTexture } from '@/screens/texture/textureFiles';
import { textureGroup, textureRefOf } from '@/screens/texture/textureSlots';

import { setAttributeOnSlots, shiftSlots, type OklchDelta } from '../colours/materialEdits';
import { TextureThumb } from './TextureThumb';
import { useSlotNames } from './useSlotNames';

const Bar = styled.div<{ $vertical: boolean }>`
  flex: none;
  display: flex;
  flex-direction: ${({ $vertical }) => ($vertical ? 'column' : 'row')};
  flex-wrap: ${({ $vertical }) => ($vertical ? 'nowrap' : 'wrap')};
  align-items: ${({ $vertical }) => ($vertical ? 'stretch' : 'center')};
  gap: 6px 10px;
  padding: 4px 6px;
  box-sizing: border-box;
  width: ${({ $vertical }) => ($vertical ? '200px' : 'auto')};
  overflow: auto;
  font-size: 12px;
  color: ${({ theme }) => theme.canvasText};
  background: ${({ theme }) => theme.material};
  border: 1px solid ${({ theme }) => theme.borderDark};
`;

const Group = styled.div<{ $vertical: boolean }>`
  display: flex;
  flex-direction: ${({ $vertical }) => ($vertical ? 'column' : 'row')};
  align-items: ${({ $vertical }) => ($vertical ? 'stretch' : 'center')};
  gap: 4px 8px;
`;

const Cell = styled.label`
  display: grid;
  grid-template-columns: 30px 110px;
  align-items: center;
  gap: 4px;
`;

const Swatch = styled.span`
  flex: none;
  width: 20px;
  height: 20px;
  border: 1px solid ${({ theme }) => theme.borderDark};
`;

const Row = styled.div`
  display: flex;
  align-items: center;
  gap: 4px;
`;

const Layout = styled.div<{ $dock: ToolbarDock }>`
  flex: 1 1 auto;
  display: flex;
  flex-direction: ${({ $dock }) =>
    $dock === 'top'
      ? 'column-reverse'
      : $dock === 'left'
        ? 'row-reverse'
        : $dock === 'right'
          ? 'row'
          : 'column'};
  min-width: 0;
  min-height: 0;
`;

/** Slots offered by the dropdown: the assigned roles, plus the current slot if unassigned. */
function slotOptions(
  current: number | undefined,
  nameOf: (slot: number) => string,
): SelectOption<number>[] {
  const out: SelectOption<number>[] = [{ label: '(no slot)', value: -1 }];
  for (const role of MATERIAL_ROLES) {
    if (role.id === 'unassigned') continue;
    for (const slot of role.slots) {
      out.push({ label: `${role.label}: ${nameOf(slot)} #${slot}`, value: slot });
    }
  }
  if (current !== undefined && roleOf(current) === 'unassigned') {
    out.push({ label: `${nameOf(current)} #${current}`, value: current });
  }
  return out;
}

const OFFSETS: readonly {
  key: keyof OklchDelta;
  label: string;
  title: string;
  min: number;
  max: number;
  step: number;
  unit?: string;
}[] = [
  { key: 'l', label: 'L', title: 'Lightness offset', min: -0.3, max: 0.3, step: 0.005 },
  { key: 'c', label: 'C', title: 'Chroma offset', min: -0.15, max: 0.15, step: 0.005 },
  { key: 'h', label: 'h', title: 'Hue offset', min: -180, max: 180, step: 1, unit: '°' },
];

/**
 * Relative colour offsets over the selection, applied to the colours
 * snapshotted when the drag starts (no drift) and reset on release.
 */
function ColourOffsets({
  selection,
  vertical,
}: {
  selection: readonly number[];
  vertical: boolean;
}) {
  const origin = useRef<Map<number, readonly number[]> | null>(null);
  const [offset, setOffset] = useState<OklchDelta>({ l: 0, c: 0, h: 0 });

  const shift = (next: Partial<OklchDelta>, control: string) => {
    const merged = { ...offset, ...next };
    setOffset(merged);
    origin.current ??= new Map(
      selection.map((slot) => [slot, useSceneStore.getState().document.colours.slots[slot]!.rgb]),
    );
    shiftSlots(origin.current, merged, control);
  };
  const end = () => {
    origin.current = null;
    setOffset({ l: 0, c: 0, h: 0 });
  };

  return (
    <Group $vertical={vertical} role="group" aria-label="Colour offsets">
      {OFFSETS.map((row) => (
        <Cell key={row.key} title={row.title}>
          <span>{row.label}</span>
          <SliderField
            value={offset[row.key]}
            min={row.min}
            max={row.max}
            step={row.step}
            unit={row.unit}
            ariaLabel={`Toolbar ${row.title.toLowerCase()}`}
            onChange={(value) => shift({ [row.key]: value }, row.label)}
            onChangeCommitted={end}
          />
        </Cell>
      ))}
    </Group>
  );
}

const ATTRIBUTES: readonly { key: AttributeKey; label: string; title: string }[] = [
  { key: 'phong_intensity', label: 'Hi', title: 'Highlight strength' },
  { key: 'phong_sharpness', label: 'Sh', title: 'Highlight sharpness' },
  { key: 'roughness', label: 'Rg', title: 'Roughness' },
];

export function MaterialToolbar() {
  const prefs = useToolbarPrefs();
  const selection = useMaterialUi((state) => state.selection);
  const pickMode = useMaterialUi((state) => state.pickMode);
  const document = useSceneStore(selectDocument);
  const { nameOf } = useSlotNames();
  const [gallery, setGallery] = useState(false);

  const vertical = prefs.dock === 'left' || prefs.dock === 'right';
  const primary = selection[0];
  const entry = primary === undefined ? undefined : document.colours.slots[primary];
  const options = useMemo(() => slotOptions(primary, nameOf), [primary, nameOf]);
  const ref = primary === undefined ? null : textureRefOf(document.textures, primary);
  const group = primary === undefined ? null : textureGroupFor(primary);

  return (
    <Bar $vertical={vertical} role="toolbar" aria-label="Material toolbar" data-dock={prefs.dock}>
      <Group $vertical={vertical}>
        <Row>
          <Button
            size="sm"
            active={pickMode === 'slot'}
            aria-pressed={pickMode === 'slot'}
            title="Click the 3D preview to select the slot that painted that pixel"
            onClick={() =>
              useMaterialUi.getState().setPickMode(pickMode === 'slot' ? null : 'slot')
            }
          >
            Pick
          </Button>
          <Swatch
            aria-hidden
            style={{ background: entry ? `rgb(${entry.rgb.join(',')})` : 'transparent' }}
          />
        </Row>
        <SelectField<number>
          ariaLabel="Toolbar slot"
          width={vertical ? '100%' : 210}
          value={primary ?? -1}
          options={options}
          onChange={(slot) => {
            if (slot >= 0) useMaterialUi.getState().setSelection([slot]);
          }}
        />
      </Group>

      {entry ? (
        <>
          <ColourOffsets key={selection.join(',')} selection={selection} vertical={vertical} />
          <Group $vertical={vertical} role="group" aria-label="Attributes">
            {ATTRIBUTES.map((row) => (
              <Cell key={row.key} title={row.title}>
                <span>{row.label}</span>
                <SliderField
                  value={entry.attributes[row.key]}
                  min={0}
                  max={255}
                  step={1}
                  ariaLabel={`Toolbar ${row.title.toLowerCase()}`}
                  onChange={(value) => setAttributeOnSlots(selection, row.key, value)}
                />
              </Cell>
            ))}
          </Group>
        </>
      ) : (
        <span>Pick a slot to tweak it.</span>
      )}

      <Group $vertical={vertical}>
        {primary !== undefined && group !== null ? (
          <>
            <Button
              size="sm"
              title={ref ? `Texture: ${ref.name} (click to change)` : 'Assign a bundled texture'}
              aria-label="Toolbar texture"
              onClick={() => setGallery(true)}
            >
              <TextureThumb texture={ref} size={20} />
            </Button>
            <BundledGalleryDialog
              open={gallery}
              title={`Bundled textures: ${nameOf(primary)}`}
              folder={textureGroup(group).folder}
              current={ref?.name ?? null}
              onPick={(texture) => {
                applyBundledTexture(primary, texture);
                setGallery(false);
              }}
              onClose={() => setGallery(false)}
            />
          </>
        ) : null}
        <Row>
          <Button
            size="sm"
            title="Open the Materials panel on this slot"
            aria-label="Open Materials panel"
            onClick={() =>
              useMaterialUi.getState().openPanel(primary === undefined ? {} : { slot: primary })
            }
          >
            Panel
          </Button>
          <Button
            size="sm"
            title={`Docked ${prefs.dock}; click to move to the next edge`}
            aria-label="Move toolbar to the next edge"
            onClick={cycleToolbarDock}
          >
            Dock
          </Button>
          <Button
            size="sm"
            title="Hide the toolbar (Window menu to show it again)"
            aria-label="Hide material toolbar"
            onClick={() => setToolbarPrefs({ visible: false })}
          >
            ✕
          </Button>
        </Row>
      </Group>
    </Bar>
  );
}

/**
 * Wraps the viewport slot and docks the toolbar to the chosen edge.
 */
export function MaterialToolbarFrame({ children }: { children: ReactNode }) {
  const prefs = useToolbarPrefs();
  // The wrapper stays mounted either way, so the viewport slot is not remounted.
  return (
    <Layout $dock={prefs.dock} data-testid="material-toolbar-frame">
      {children}
      {prefs.visible ? <MaterialToolbar /> : null}
    </Layout>
  );
}
