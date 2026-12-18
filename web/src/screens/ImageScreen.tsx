/**
 * Image screen (docs/user-guide.md, docs/user-guide.md): the render
 * quality switches, the background/foreground overlays, the image size, the
 * supersampling factor and the display (redraw) options.
 *
 * The renderer's 8-bit palette block — palette colours, lock palette, load
 * palette, palettized display — is dropped with the rest of the palette
 * pipeline (port-plan §8.3): VistaScape renders true colour, so those controls
 * have nothing to act on. Pixel dithering is *not* a palette control: it is
 * the span writer's rounding dither before the 8-bit store, and applies to
 * 24-bit output too (`render/dither.ts`, docs/architecture.md rule 6b), so it is kept.
 *
 * Auto exposure is the Camera screen's `auto_exposure` flag, not a second one.
 * The overlays are `document.images` + the `background`/`foreground` enable
 * flags, loaded through `scene/imageAssets.ts` (which also owns the script
 * hooks and the bundled-image resolution). Each row takes its image either
 * from a file of the user's or from the bundled library, through the same
 * gallery the texture picker uses.
 */
import { useRef, useState } from 'react';
import styled from 'styled-components';
import { SquareX } from 'lucide-react';

import { isEnhancedToggleOn, useFeatureSettings } from '@/app/featureSettings';
import { Button, Field, NumberField, SelectField, Stack, Toggle } from '@/app/ui';
import { DOF_MAX_APERTURE, DOF_MIN_FOCUS, PROGRESSIVE_MAX_SAMPLES } from '@/render/progressive';
import { openFile } from '@/io/fileAccess';
import type { BundledTexture } from '@/scene/bundledAssets';
import {
  IMAGE_FILE_ACCEPT,
  loadBackgroundImage,
  loadBundledImage,
  loadForegroundImage,
  type ImageSide,
} from '@/scene/imageAssets';
import { selectSettings, useSceneStore } from '@/scene/store';

import { BundledGalleryDialog } from './bundled/BundledGalleryDialog';
import {
  FlagToggle,
  Group,
  GroupTitle,
  Note,
  Row,
  applySettings as apply,
  errorMessage,
  EnhancedSwitch,
} from './shared';

const OverlayRow = styled.div`
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
`;

const OverlayHead = styled.div`
  display: flex;
  flex-wrap: wrap;
  gap: 4px 6px;
  align-items: center;
  min-width: 0;
`;

const OverlayName = styled.span`
  font-size: 11px;
  color: ${({ theme }) => theme.app.textMuted};
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  direction: rtl;
  text-align: left;
`;

/** Holds the Antialiasing toggle so its hidden Shift gesture has a target. */
const ShiftTarget = styled.span`
  display: inline-flex;
  min-width: 0;
`;

/** The renderer's image-size dropdown (list the implementation), plus Custom. */
export const IMAGE_SIZE_PRESETS = [
  { id: '320x200', width: 320, height: 200 },
  { id: '320x240', width: 320, height: 240 },
  { id: '640x480', width: 640, height: 480 },
  { id: '800x600', width: 800, height: 600 },
  { id: '1024x768', width: 1024, height: 768 },
  { id: '1600x1200', width: 1600, height: 1200 },
  { id: '2048x1536', width: 2048, height: 1536 },
] as const;

/** The select's entry for a size the presets do not list. */
export const CUSTOM_IMAGE_SIZE = 'custom';

/** The size select's options: the presets, then Custom. */
export const IMAGE_SIZE_OPTIONS = [
  ...IMAGE_SIZE_PRESETS.map((preset) => ({
    value: preset.id as string,
    label: `${preset.width} × ${preset.height}`,
  })),
  { value: CUSTOM_IMAGE_SIZE, label: 'Custom' },
];

/** The preset id matching a size, or `custom`. */
export function imageSizePresetId(width: number, height: number): string {
  return (
    IMAGE_SIZE_PRESETS.find((preset) => preset.width === width && preset.height === height)?.id ??
    CUSTOM_IMAGE_SIZE
  );
}

/** An image size clamped to whole pixels in 1–8192. */
export function clampImageSize(width: number, height: number): [number, number] {
  return [
    Math.max(1, Math.min(8192, Math.round(width))),
    Math.max(1, Math.min(8192, Math.round(height))),
  ];
}

/** The three redraw policies (display.md: 0 on completion, 1 each polygon, 2 periodic). */
const SCREEN_REDRAW_OPTIONS = [
  { value: 0, label: 'View on completion' },
  { value: 1, label: 'View as drawn' },
  { value: 2, label: 'Periodically redraw' },
] as const;

export const SUPERSAMPLE_OPTIONS = [
  { value: 1, label: '1× (off)' },
  { value: 2, label: '2×' },
  { value: 4, label: '4×' },
] as const;

/** `pixel_dither_mode`: 1 ordered 4×4, 2 random (the renderer's default). */
const DITHER_MODE_OPTIONS = [
  { value: 2, label: 'Random' },
  { value: 1, label: 'Ordered 4×4' },
] as const;

export function ImageScreen() {
  const settings = useSceneStore(selectSettings);
  const features = useFeatureSettings();
  const images = useSceneStore((state) => state.document.images);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The overlay whose bundled gallery is open, or null. */
  const [choosing, setChoosing] = useState<ImageSide | null>(null);
  /**
   * Shift state of the last pointer/key press on the Antialiasing toggle: the
   * expected hidden type is a Shift+click (the implementation → GetAsyncKeyState), not
   * a separate control, so it is read from the gesture that fired the change.
   */
  const shiftAntialias = useRef(false);

  const [width, height] = settings.image_size;
  const [ditherAmount, ditherMode] = settings.pixel_dither;
  const presetId = imageSizePresetId(width, height);

  const choosePreset = (id: string): void => {
    const preset = IMAGE_SIZE_PRESETS.find((entry) => entry.id === id);
    if (!preset) return;
    apply({ image_size: [preset.width, preset.height] });
  };

  const setSize = (nextWidth: number, nextHeight: number): void => {
    apply({ image_size: clampImageSize(nextWidth, nextHeight) });
  };

  /** Load one overlay from a picked file; the loader also sets its enable flag. */
  const chooseOverlay = async (side: ImageSide): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const file = await openFile(
        IMAGE_FILE_ACCEPT,
        side === 'background' ? 'Background image' : 'Foreground image',
      );
      if (!file) return;
      await (side === 'background' ? loadBackgroundImage : loadForegroundImage)(file);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  /**
   * Load one overlay from the bundled library; the loader also sets its enable
   * flag, exactly as a picked file does.
   */
  const chooseBundledOverlay = async (side: ImageSide, file: BundledTexture): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await loadBundledImage(side, file.file);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  /** Drop the overlay and switch it off (the renderer's BackgroundOff/ForegroundOff). */
  const clearOverlay = (side: ImageSide): void => {
    useSceneStore.getState().update((draft) => {
      draft.images[side] = null;
      if (side === 'background') draft.settings.background = 0;
      else draft.settings.foreground = 0;
    });
  };

  /**
   * One overlay's placement fields: X/Y in output pixels from the render's
   * top-left, Scale X/Y where 1.00 spans the full output width/height. The
   * preview is letterboxed to the image size's aspect and frames the overlay
   * against the image size too, so preview placement matches the render.
   * Stored as the
   * `[x, y, scaleX, scaleY]` tuple `background_placement` /
   * `foreground_placement`; the scale fields step 0.05 at 2 digits.
   */
  const placementRow = (side: ImageSide, label: string) => {
    const placement =
      side === 'background' ? settings.background_placement : settings.foreground_placement;
    const setPlacement = (index: 0 | 1 | 2 | 3, value: number): void => {
      const next = [...placement] as [number, number, number, number];
      next[index] = value;
      apply(
        side === 'background' ? { background_placement: next } : { foreground_placement: next },
      );
    };
    const [x, y, scaleX, scaleY] = placement;
    return (
      <Row>
        <Field
          label="X"
          help={`${label} image's left edge in output pixels, 0 = the render's left edge.`}
        >
          <NumberField
            value={x}
            min={-8192}
            max={8192}
            step={1}
            unit="px"
            ariaLabel={`${label} X`}
            onChange={(value) => setPlacement(0, Math.round(value))}
          />
        </Field>
        <Field
          label="Y"
          help={`${label} image's top edge in output pixels, 0 = the render's top edge.`}
        >
          <NumberField
            value={y}
            min={-8192}
            max={8192}
            step={1}
            unit="px"
            ariaLabel={`${label} Y`}
            onChange={(value) => setPlacement(1, Math.round(value))}
          />
        </Field>
        <Field
          label="Scale X"
          help={`${label} image width: 1.00 spans the full output-frame width.`}
        >
          <NumberField
            value={scaleX}
            min={0.05}
            max={100}
            step={0.05}
            precision={2}
            ariaLabel={`${label} scale X`}
            onChange={(value) => setPlacement(2, value)}
          />
        </Field>
        <Field
          label="Scale Y"
          help={`${label} image height: 1.00 spans the full output-frame height.`}
        >
          <NumberField
            value={scaleY}
            min={0.05}
            max={100}
            step={0.05}
            precision={2}
            ariaLabel={`${label} scale Y`}
            onChange={(value) => setPlacement(3, value)}
          />
        </Field>
      </Row>
    );
  };

  const overlayRow = (side: ImageSide, label: string) => {
    const ref = images[side];
    return (
      <OverlayRow>
        <OverlayHead>
          <span style={{ fontSize: 11 }}>{label}</span>
          <Button
            size="sm"
            aria-label={`Select ${side}`}
            disabled={busy}
            onClick={() => void chooseOverlay(side)}
          >
            Select…
          </Button>
          <Button
            size="sm"
            aria-label={`Bundled ${side}`}
            disabled={busy}
            onClick={() => {
              setError(null);
              setChoosing(side);
            }}
          >
            Bundled…
          </Button>
          <Button
            size="sm"
            aria-label={`Clear ${side}`}
            disabled={busy || !ref}
            onClick={() => clearOverlay(side)}
          >
            <SquareX size={16} aria-hidden />
          </Button>
        </OverlayHead>
        <OverlayName data-testid={`${side}-name`} title={ref?.name ?? undefined}>
          {ref ? ref.name : '(none)'}
        </OverlayName>
        {placementRow(side, label)}
      </OverlayRow>
    );
  };

  return (
    <>
      <Stack gap={8}>
        <Note>
          Render quality, the overlay images and the size the final render is produced at. Every
          change is live and undoable.
        </Note>

        <Group>
          <GroupTitle>Quality</GroupTitle>
          <Field
            label="Auto exposure"
            help="Scale the exposure to the scene's brightness. Shared with the Camera screen."
          >
            <FlagToggle
              value={settings.auto_exposure}
              dataParam="auto_exposure"
              onChange={(value) => apply({ auto_exposure: value })}
            />
          </Field>
          <Field
            label="Phong hilites"
            help="Specular highlights from each colour's Phong attributes."
          >
            <FlagToggle value={settings.phong} onChange={(value) => apply({ phong: value })} />
          </Field>
          <Field
            label="Flare effects"
            help="Self-illuminating objects (per-colour flare attributes)."
          >
            <FlagToggle value={settings.flare} onChange={(value) => apply({ flare: value })} />
          </Field>
          <Field
            label="Antialiasing"
            help="Full 2×2 supersampling of the final render, reduced back by the 2×2 box. Shift+click the toggle for the renderer's hidden Antialias type: it turns on the 4×4 Gaussian reduce instead (saved as antialiasing = 2 in the scene). The live preview stays 1×."
          >
            <ShiftTarget
              title="Shift+click: the renderer's hidden Antialias type. A normal click turns Linear on/off; Shift+click turns the Gaussian on (scene value 2) or off. The Gaussian is a 4×4 kernel."
              onPointerDownCapture={(event) => {
                shiftAntialias.current = event.shiftKey;
              }}
              onKeyDownCapture={(event) => {
                shiftAntialias.current = event.shiftKey;
              }}
            >
              <Toggle
                label={settings.antialiasing ? 'On' : 'Off'}
                checked={settings.antialiasing !== 0}
                onChange={(checked) =>
                  apply({ antialiasing: checked ? (shiftAntialias.current ? 2 : 1) : 0 })
                }
              />
            </ShiftTarget>
          </Field>
          <Field
            label="Gaussian antialiasing"
            help="The renderer's hidden Antialias type as an explicit switch (the same as Shift+click on Antialiasing, which touch screens lack): the 4×4 Gaussian reduce instead of the 2×2 box. Turning it on also turns Antialiasing on."
          >
            <Toggle
              label={settings.antialiasing === 2 ? 'On' : 'Off'}
              checked={settings.antialiasing === 2}
              onChange={(checked) => apply({ antialiasing: checked ? 2 : 1 })}
            />
          </Field>
          <Field
            label="Pixel dithering"
            help="Rounding dither applied to the colour before the 8-bit store (24-bit output too), at the drawn resolution before the antialiasing reduce. 0 = off, 100 = the renderer's default."
          >
            <NumberField
              value={ditherAmount}
              min={0}
              max={255}
              step={1}
              ariaLabel="Pixel dithering"
              onChange={(value) =>
                apply({
                  pixel_dither: [Math.max(0, Math.min(255, Math.round(value))), ditherMode],
                })
              }
            />
          </Field>
          <Field label="Dither pattern" help="Ordered 4×4 matrix or the random 256-entry table.">
            <SelectField
              value={ditherMode}
              options={DITHER_MODE_OPTIONS}
              ariaLabel="Dither pattern"
              onChange={(value) => apply({ pixel_dither: [ditherAmount, value] })}
            />
          </Field>
        </Group>

        <Group>
          <GroupTitle>Background and foreground</GroupTitle>
          <Note>
            The background is drawn before the scene and the foreground over it. Each is placed by
            its X/Y (output pixels of the image size from the render's top-left, 0 = the top-left
            corner) and scaled by Scale X/Y, where 1.00 spans the full image-size width/height. The
            preview is letterboxed to the image size's aspect ratio and frames the overlay against
            the image size too, so the preview shows exactly where the final render puts it. At the
            default 0, 0, 1.00, 1.00 the image fits the entire output. The foreground is transparent
            where its alpha channel says so, or where it is pure black when it has no alpha channel.
            Each overlay comes from a file of your own or from the bundled library; loading either
            switches it on.
          </Note>
          {overlayRow('background', 'Background')}
          {overlayRow('foreground', 'Foreground')}
          {error ? <Note role="alert">{error}</Note> : null}
        </Group>

        <Group>
          <GroupTitle>Image size</GroupTitle>
          <Field
            label="Image size"
            help="The size the final render is produced at. Editing a width or height switches the list to Custom."
          >
            <SelectField
              value={presetId}
              options={IMAGE_SIZE_OPTIONS}
              ariaLabel="Image size"
              onChange={choosePreset}
            />
          </Field>
          <Row>
            <Field label="Image width" help="Rendered width in pixels (1–8192).">
              <NumberField
                value={width}
                min={1}
                max={8192}
                step={1}
                unit="px"
                ariaLabel="Image width"
                onChange={(value) => setSize(value, height)}
              />
            </Field>
            <Field label="Image height" help="Rendered height in pixels (1–8192).">
              <NumberField
                value={height}
                min={1}
                max={8192}
                step={1}
                unit="px"
                ariaLabel="Image height"
                onChange={(value) => setSize(width, value)}
              />
            </Field>
          </Row>
          <Field
            label="Supersampling"
            help="Raise the final-render factor above the antialiasing's 2×. The higher of the two wins; they are never multiplied. A port addition (the renderer has no such control); factors above 2 always use the 2×2 box reduce, since the Gaussian kernel is only defined for the renderer's 2×."
          >
            <SelectField
              value={settings.image_supersample}
              options={SUPERSAMPLE_OPTIONS}
              ariaLabel="Supersampling"
              onChange={(value) => apply({ image_supersample: value })}
            />
          </Field>
          <Note>
            Supersampling is a port addition (the renderer has no such control). It raises the
            Antialiasing factor if it is higher, but never multiplies it: 2× antialiasing with
            supersampling 1 renders at 2×, and supersampling 4 renders at 4×. A 4× (or higher) frame
            keeps the box reduce even when the hidden Gaussian type is on: the renderer's kernel is
            the 2× reduce.
          </Note>
          <Field
            label="JPEG quality"
            help="Quality used when the Image window saves a JPEG (1–100)."
          >
            <NumberField
              value={settings.jpeg_quality}
              dataParam="jpeg_quality"
              min={1}
              max={100}
              step={1}
              ariaLabel="JPEG quality"
              onChange={(value) => apply({ jpeg_quality: Math.round(value) })}
            />
          </Field>
        </Group>

        {/* Enhanced-only (File ▸ Settings…): the progressive final render's
            passes and the depth of field they integrate. Classic rendering and
            the preview ignore both settings. */}
        {features.enhanced ? (
          <Group>
            <GroupTitle>Progressive render</GroupTitle>
            <EnhancedSwitch id="progressiveRender" label="Progressive render" />
            {isEnhancedToggleOn(features, 'progressiveRender') ? (
              <>
                <Field
                  label="Progressive passes"
                  help="Draw each tile of the final render this many times with a slightly different pixel offset, lens point and sun point, and average them: smoother edges, depth of field and soft shadow edges. 1 is the ordinary render; the render takes about this many times as long. Enhanced features only."
                >
                  <NumberField
                    value={settings.progressive_samples}
                    dataParam="progressive_samples"
                    min={1}
                    max={PROGRESSIVE_MAX_SAMPLES}
                    step={1}
                    ariaLabel="Progressive passes"
                    onChange={(value) =>
                      apply({
                        progressive_samples: Math.min(
                          PROGRESSIVE_MAX_SAMPLES,
                          Math.max(1, Math.round(value)),
                        ),
                      })
                    }
                  />
                </Field>
                <EnhancedSwitch id="dof" label="Depth of field" />
                {isEnhancedToggleOn(features, 'dof') ? (
                  <Row>
                    <Field
                      label="Lens aperture"
                      help="Lens diameter in metres for the depth of field; 0 keeps everything sharp. Needs more than one progressive pass. Enhanced features only."
                    >
                      <NumberField
                        value={settings.dof[0]}
                        min={0}
                        max={DOF_MAX_APERTURE}
                        step={0.1}
                        unit="m"
                        ariaLabel="Lens aperture"
                        onChange={(value) =>
                          apply({
                            dof: [Math.min(DOF_MAX_APERTURE, Math.max(0, value)), settings.dof[1]],
                          })
                        }
                      />
                    </Field>
                    <Field
                      label="Focus distance"
                      help="How far ahead of the camera the sharp plane lies, in metres. Enhanced features only."
                    >
                      <NumberField
                        value={settings.dof[1]}
                        min={DOF_MIN_FOCUS}
                        step={10}
                        unit="m"
                        ariaLabel="Focus distance"
                        onChange={(value) =>
                          apply({ dof: [settings.dof[0], Math.max(DOF_MIN_FOCUS, value)] })
                        }
                      />
                    </Field>
                  </Row>
                ) : null}
                <Note>
                  Progressive passes need the HDR pipeline. Depth of field and the soft sun-disc
                  shadow edges come from the average of the passes: 16 passes is a light blur, 64 or
                  more a strong one.
                </Note>
              </>
            ) : null}
          </Group>
        ) : null}

        <Group>
          <GroupTitle>Display options</GroupTitle>
          <Field
            label="View while rendering"
            help="How the image updates during a render: only when it is complete (fastest), as each polygon is drawn (slowest), or periodically at the redraw interval."
          >
            <SelectField
              value={settings.screen_redraw}
              options={SCREEN_REDRAW_OPTIONS}
              ariaLabel="View while rendering"
              onChange={(value) => apply({ screen_redraw: value })}
            />
          </Field>
          <Field label="Redraw interval" help="Seconds between redraws in periodic mode.">
            <NumberField
              value={settings.redraw_rate}
              dataParam="redraw_rate"
              min={1}
              step={1}
              unit="s"
              ariaLabel="Redraw interval"
              onChange={(value) => apply({ redraw_rate: Math.round(value) })}
            />
          </Field>
          <Note>
            The palette controls of the renderer's Image screen — palette colours, lock palette,
            load palette, palettized display — are dropped (port-plan §8.3): VistaScape renders true
            colour.
          </Note>
        </Group>
      </Stack>

      {/* Keyed by side, so the gallery opens on that overlay's folder every time. */}
      {choosing ? (
        <BundledGalleryDialog
          key={choosing}
          open
          title={`Bundled ${choosing} images`}
          folder={choosing === 'background' ? 'BackGr' : 'ForeGr'}
          current={images[choosing]?.name ?? null}
          note="The overlay keeps its bundled name in the scene and draws placed by its X/Y and Scale X/Y settings (1.00 = the full frame); the pixels come from the bundled library. Loading one switches the overlay on."
          onPick={(file) => void chooseBundledOverlay(choosing, file)}
          onClose={() => setChoosing(null)}
        />
      ) : null}
    </>
  );
}
