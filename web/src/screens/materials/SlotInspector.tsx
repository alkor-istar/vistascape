/**
 * The Materials panel's inspector: the picker for the selected slot (or
 * relative offsets for several), the five attribute sliders with descriptions,
 * the texture block and the shader features that read the slot.
 *
 * It owns no document state: every change goes through
 * `screens/colours/materialEdits.ts`.
 */
import { useMemo, useRef, useState, type FormEvent } from 'react';
import styled from 'styled-components';

import { useFeatureSettings } from '@/app/featureSettings';
import { applySampledColour } from '@/app/materialPicking';
import { Button, ColourPicker, NumberField, SliderField, TextField, pushToast } from '@/app/ui';
import { currentFeatures } from '@/render/features';
import type { Rgb8 } from '@/scene/colourSpace';
import { featuresForSlot } from '@/scene/materialFeatures';
import { allowsDeformation, roleById, roleOf, textureGroupFor } from '@/scene/materialRoles';
import { useMaterialUi } from '@/scene/materialUiState';
import type { AttributeKey } from '@/scene/schema.gen';
import { selectDocument, useSceneStore } from '@/scene/store';
import { BundledGalleryDialog } from '@/screens/bundled/BundledGalleryDialog';
import {
  applyBundledTexture,
  chooseTextureFile,
  clearTexture,
  setTextureDeformation,
} from '@/screens/texture/textureFiles';
import { DEFAULT_DEFORMATION, textureGroup, textureRefOf } from '@/screens/texture/textureSlots';

import {
  lockedSlots,
  renameSlot,
  setAttributeOnSlots,
  setSlotAttribute,
  setSlotColour,
  shiftSlots,
  type OklchDelta,
} from '../colours/materialEdits';
import { MaterialPreview, usePatchMode } from './MaterialPreview';
import { TextureThumb } from './TextureThumb';
import { useSlotNames } from './useSlotNames';

const Root = styled.div`
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  font-size: 12px;
  color: ${({ theme }) => theme.canvasText};
`;

const Title = styled.div`
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  font-size: 14px;
  font-weight: bold;
`;

const Muted = styled.span`
  font-size: 11px;
  font-weight: normal;
  color: ${({ theme }) => theme.app.textMuted};
`;

const PreviewRow = styled.div`
  display: flex;
  align-items: flex-end;
  gap: 8px;
`;

const PreviewModes = styled.div`
  display: flex;
  flex-direction: column;
  gap: 4px;
`;

const Section = styled.div`
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding-top: 6px;
  border-top: 1px solid ${({ theme }) => theme.borderDark};
`;

const AttributeRow = styled.div`
  display: grid;
  grid-template-columns: 112px minmax(0, 1fr);
  align-items: center;
  gap: 6px;
`;

const Inline = styled.div`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
`;

const Chip = styled.span<{ $active: boolean }>`
  padding: 1px 6px;
  font-size: 11px;
  border: 1px solid ${({ theme }) => theme.borderDark};
  opacity: ${({ $active }) => ($active ? 1 : 0.5)};
  text-decoration: ${({ $active }) => ($active ? 'none' : 'line-through')};
`;

const RenameForm = styled.form`
  display: flex;
  align-items: center;
  gap: 4px;
`;

/** The five attribute bytes, described by what they do. */
export const ATTRIBUTE_ROWS: readonly { key: AttributeKey; label: string; help: string }[] = [
  {
    key: 'phong_intensity',
    label: 'Highlight strength',
    help: 'Phong highlight intensity (0–255)',
  },
  {
    key: 'phong_sharpness',
    label: 'Highlight sharpness',
    help: 'Phong highlight sharpness (0–255)',
  },
  {
    key: 'flare_intensity',
    label: 'Flare strength',
    help: 'Self-illumination flare intensity (0–255)',
  },
  { key: 'flare_radius', label: 'Flare radius', help: 'Flare radius (0–255)' },
  { key: 'roughness', label: 'Roughness', help: 'Surface detail roughness (0–255)' },
];

type EyeDropperCtor = new () => { open: () => Promise<{ sRGBHex: string }> };

/**
 * Relative OKLCH offsets for several slots. The offsets are applied to the
 * colours snapshotted when a drag starts (so repeated edits never drift) and
 * reset when it ends; the parent re-keys this on the selection.
 */
function RelativeEdit({ selection }: { selection: readonly number[] }) {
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
  const endShift = () => {
    origin.current = null;
    setOffset({ l: 0, c: 0, h: 0 });
  };

  return (
    <Section role="group" aria-label="Relative colour change">
      <Muted>Offsets apply to every selected slot; locked slots stay.</Muted>
      <AttributeRow>
        <span>Lightness</span>
        <SliderField
          value={offset.l}
          min={-0.3}
          max={0.3}
          step={0.005}
          ariaLabel="Lightness offset"
          onChange={(value) => shift({ l: value }, 'L')}
          onChangeCommitted={endShift}
        />
      </AttributeRow>
      <AttributeRow>
        <span>Chroma</span>
        <SliderField
          value={offset.c}
          min={-0.15}
          max={0.15}
          step={0.005}
          ariaLabel="Chroma offset"
          onChange={(value) => shift({ c: value }, 'C')}
          onChangeCommitted={endShift}
        />
      </AttributeRow>
      <AttributeRow>
        <span>Hue</span>
        <SliderField
          value={offset.h}
          min={-180}
          max={180}
          step={1}
          unit="°"
          ariaLabel="Hue offset"
          onChange={(value) => shift({ h: value }, 'h')}
          onChangeCommitted={endShift}
        />
      </AttributeRow>
    </Section>
  );
}

export interface SlotInspectorProps {
  onNote?: (note: string) => void;
}

export function SlotInspector({ onNote }: SlotInspectorProps) {
  const selection = useMaterialUi((state) => state.selection);
  const recent = useMaterialUi((state) => state.recentColours);
  const pickMode = useMaterialUi((state) => state.pickMode);
  const document = useSceneStore(selectDocument);
  const { nameOf, catalogue } = useSlotNames();
  const featureSettings = useFeatureSettings();
  const patchMode = usePatchMode((state) => state.mode);
  const setPatchMode = usePatchMode((state) => state.setMode);
  const [gallery, setGallery] = useState(false);
  const [busy, setBusy] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);

  const primary = selection[0];
  const many = selection.length > 1;
  const entry = primary === undefined ? undefined : document.colours.slots[primary];
  const locked = lockedSlots(document);

  const selectedPalette = useMaterialUi((state) => state.selectedPalette);
  const swatches = useMemo(() => {
    if (selectedPalette === 'imported') {
      return (document.importV4s as { palette?: number[][] } | null)?.palette ?? null;
    }
    return (
      document.materials?.palettes?.find((palette) => palette.id === selectedPalette)?.colours ??
      null
    );
  }, [document.importV4s, document.materials, selectedPalette]);

  const [nameDraft, setNameDraft] = useState<{ slot: number; text: string } | null>(null);

  if (primary === undefined || !entry) {
    return (
      <Root>
        <Muted>Select a slot to edit its colour, highlight, texture and shader features.</Muted>
      </Root>
    );
  }

  const role = roleById(roleOf(primary));
  const name = nameOf(primary);
  const ref = textureRefOf(document.textures, primary);
  const group = textureGroupFor(primary);
  const flags = currentFeatures();
  const features = featuresForSlot(primary, flags, {
    enhanced: featureSettings.enhanced,
    flare: document.settings.flare !== 0,
    textured: ref !== null,
  });

  const eyedrop = async () => {
    const Native = (globalThis as unknown as { EyeDropper?: EyeDropperCtor }).EyeDropper;
    if (Native) {
      try {
        const result = await new Native().open();
        const hex = result.sRGBHex.replace('#', '');
        const rgb: Rgb8 = [
          Number.parseInt(hex.slice(0, 2), 16),
          Number.parseInt(hex.slice(2, 4), 16),
          Number.parseInt(hex.slice(4, 6), 16),
        ];
        applySampledColour(rgb);
      } catch {
        // Cancelled with Escape.
      }
      return;
    }
    useMaterialUi.getState().setPickMode(pickMode === 'colour' ? null : 'colour');
  };

  const submitName = (event: FormEvent) => {
    event.preventDefault();
    const text = (nameDraft?.slot === primary ? nameDraft.text : name).trim();
    renameSlot(primary, text === catalogue.get(primary) ? '' : text);
    setNameDraft(null);
    onNote?.(text === '' ? 'Name reset.' : `Renamed slot ${primary} to ${text}.`);
  };

  const runTexture = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setFileError(null);
    try {
      await action();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setFileError(message);
      pushToast({ tone: 'error', message: 'The texture could not be loaded', detail: message });
    } finally {
      setBusy(false);
    }
  };

  const attributeValue = (key: AttributeKey): number => entry.attributes[key];
  const mixed = (key: AttributeKey): boolean =>
    many &&
    selection.some((slot) => document.colours.slots[slot]?.attributes[key] !== attributeValue(key));

  return (
    <Root>
      <Title>
        <span>
          {many ? `${selection.length} slots selected` : name}
          {many ? null : <Muted> #{primary}</Muted>}
        </span>
        <Muted>{many ? `from ${name}` : role.label}</Muted>
      </Title>
      {many ? null : (
        <PreviewRow role="group" aria-label="Slot preview">
          <MaterialPreview slot={primary} size={96} label={`Lit preview of ${name}`} />
          <PreviewModes>
            <Button
              size="sm"
              active={patchMode === 'classic'}
              aria-pressed={patchMode === 'classic'}
              title="Preview with the Classic renderer"
              onClick={() => setPatchMode('classic')}
            >
              Classic
            </Button>
            <Button
              size="sm"
              active={patchMode === 'enhanced'}
              aria-pressed={patchMode === 'enhanced'}
              title="Preview with the Enhanced renderer (tone mapping, slope blending, water reflection)"
              onClick={() => setPatchMode('enhanced')}
            >
              Enhanced
            </Button>
          </PreviewModes>
        </PreviewRow>
      )}
      {many ? null : (
        <RenameForm onSubmit={submitName} aria-label="Rename slot">
          <TextField
            ariaLabel="Slot name"
            width={150}
            value={nameDraft?.slot === primary ? nameDraft.text : name}
            onChange={(text) => setNameDraft({ slot: primary, text })}
          />
          <Button size="sm" type="submit">
            Name
          </Button>
        </RenameForm>
      )}

      {many ? (
        <RelativeEdit key={selection.join(',')} selection={selection} />
      ) : (
        <ColourPicker
          label={name}
          value={entry.rgb as [number, number, number]}
          recent={recent}
          swatches={swatches ?? undefined}
          swatchesLabel="Palette"
          onChange={(rgb) => {
            setSlotColour(primary, rgb);
            useMaterialUi.getState().pushRecentColour(rgb);
          }}
          actions={
            <>
              <Button
                size="sm"
                active={pickMode === 'colour'}
                aria-pressed={pickMode === 'colour'}
                title="Pick a colour from the screen or the 3D preview"
                onClick={() => void eyedrop()}
              >
                Eyedropper
              </Button>
              <Button
                size="sm"
                active={pickMode === 'slot'}
                aria-pressed={pickMode === 'slot'}
                title="Click the 3D preview to select the slot that painted that pixel"
                onClick={() =>
                  useMaterialUi.getState().setPickMode(pickMode === 'slot' ? null : 'slot')
                }
              >
                Pick slot
              </Button>
            </>
          }
        />
      )}

      <Section role="group" aria-label="Attributes">
        {ATTRIBUTE_ROWS.map((row) => (
          <AttributeRow key={row.key} title={row.help}>
            <span>
              {row.label}
              {mixed(row.key) ? <Muted> (mixed)</Muted> : null}
            </span>
            <SliderField
              value={attributeValue(row.key)}
              min={0}
              max={255}
              step={1}
              ariaLabel={`${row.label}`}
              onChange={(value) =>
                many
                  ? setAttributeOnSlots(selection, row.key, value)
                  : setSlotAttribute(primary, row.key, value)
              }
            />
          </AttributeRow>
        ))}
      </Section>

      {many ? null : (
        <Section role="group" aria-label="Texture">
          {group === null ? (
            <Muted>No texture map can be assigned to this slot.</Muted>
          ) : (
            <>
              <Inline>
                <TextureThumb texture={ref} size={36} />
                <span title={ref?.name}>{ref ? ref.name : '(no texture)'}</span>
              </Inline>
              <Inline>
                <Button size="sm" disabled={busy} onClick={() => setGallery(true)}>
                  Bundled…
                </Button>
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() => void runTexture(async () => chooseTextureFile(primary))}
                >
                  File…
                </Button>
                <Button size="sm" disabled={busy || !ref} onClick={() => clearTexture(primary)}>
                  Clear
                </Button>
                {allowsDeformation(primary) ? (
                  <>
                    <span>Deform</span>
                    <NumberField
                      value={ref?.deformation ?? DEFAULT_DEFORMATION}
                      step={1}
                      width={48}
                      height={26}
                      fontSize={12}
                      stepperWidth={16}
                      inputPadding={3}
                      disabled={!ref}
                      ariaLabel="Texture deformation"
                      onChange={(value) => setTextureDeformation(primary, value)}
                    />
                  </>
                ) : null}
              </Inline>
              {fileError ? <Muted role="alert">{fileError}</Muted> : null}
              <BundledGalleryDialog
                open={gallery}
                title={`Bundled textures — ${name}`}
                folder={textureGroup(group).folder}
                current={ref?.name ?? null}
                onPick={(texture) => {
                  applyBundledTexture(primary, texture);
                  setGallery(false);
                }}
                onClose={() => setGallery(false)}
              />
            </>
          )}
        </Section>
      )}

      <Section role="group" aria-label="Shader features">
        <Muted>Shader features reading this slot{locked.has(primary) ? ' (locked)' : ''}:</Muted>
        <Inline>
          {features.map((feature) => {
            const classicGrey = feature.needsEnhanced && !featureSettings.enhanced;
            return (
              <Chip
                key={feature.id}
                $active={feature.active}
                title={
                  classicGrey
                    ? `${feature.label}: needs Enhanced (File ▸ Settings)`
                    : feature.reads.length > 0
                      ? `${feature.label} reads ${feature.reads.join(', ').replace(/_/g, ' ')}`
                      : feature.label
                }
              >
                {feature.label} {feature.active ? '✓' : '–'}
                {classicGrey ? ' (Enhanced)' : ''}
              </Chip>
            );
          })}
        </Inline>
      </Section>
    </Root>
  );
}
