import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent,
  type ReactNode,
} from 'react';
import styled from 'styled-components';

import {
  hsvToRgb,
  oklchToRgb8,
  parseHex,
  rgbToHex,
  rgbToHsv,
  rgbToOklch,
  type Rgb8,
} from '@/scene/colourSpace';

import { NumberField } from './NumberField';
import { SliderField } from './SliderField';
import { TextField } from './TextField';

const Root = styled.div`
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
`;

const Surfaces = styled.div`
  display: flex;
  gap: 8px;
  align-items: stretch;
`;

interface DragSurfaceProps {
  onDrag: (event: PointerEvent<HTMLDivElement>) => void;
  disabled?: boolean;
  className?: string;
  style?: CSSProperties;
  role?: string;
  'data-testid'?: string;
  children?: ReactNode;
}

/** A surface that reports pointer positions while the primary button is held (pointer capture). */
function DragSurface({ onDrag, disabled, children, ...rest }: DragSurfaceProps) {
  return (
    <div
      {...rest}
      onPointerDown={(event) => {
        if (disabled || event.button !== 0) return;
        event.currentTarget.setPointerCapture?.(event.pointerId);
        onDrag(event);
      }}
      onPointerMove={(event) => {
        if (event.currentTarget.hasPointerCapture?.(event.pointerId)) onDrag(event);
      }}
      onPointerUp={(event) => event.currentTarget.releasePointerCapture?.(event.pointerId)}
    >
      {children}
    </div>
  );
}

const Square = styled(DragSurface)`
  position: relative;
  flex: 1 1 120px;
  min-width: 96px;
  height: 120px;
  cursor: crosshair;
  touch-action: none;
  border: 2px solid ${({ theme }) => theme.borderDark};
`;

const Strip = styled(DragSurface)`
  position: relative;
  flex: none;
  width: 22px;
  cursor: ns-resize;
  touch-action: none;
  border: 2px solid ${({ theme }) => theme.borderDark};
  background: linear-gradient(
    to bottom,
    #f00 0%,
    #ff0 17%,
    #0f0 33%,
    #0ff 50%,
    #00f 67%,
    #f0f 83%,
    #f00 100%
  );
`;

const Marker = styled.span`
  position: absolute;
  width: 10px;
  height: 10px;
  margin: -5px 0 0 -5px;
  border-radius: 50%;
  border: 2px solid #fff;
  box-shadow: 0 0 0 1px #000;
  pointer-events: none;
`;

const HueMarker = styled.span`
  position: absolute;
  left: -3px;
  right: -3px;
  height: 4px;
  margin-top: -2px;
  border: 1px solid #000;
  background: #fff;
  pointer-events: none;
`;

const Row = styled.div`
  display: grid;
  grid-template-columns: 16px minmax(0, 1fr);
  align-items: center;
  gap: 6px;
  font-size: 11px;
  color: ${({ theme }) => theme.canvasText};
`;

const Fields = styled.div`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
`;

const Warn = styled.span`
  font-size: 11px;
  color: ${({ theme }) => theme.app.textMuted};
`;

const Swatches = styled.div`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 3px;
  font-size: 10px;
  color: ${({ theme }) => theme.app.textMuted};
`;

const Swatch = styled.button`
  width: 16px;
  height: 16px;
  padding: 0;
  cursor: pointer;
  border: 1px solid ${({ theme }) => theme.borderDark};
`;

export interface ColourPickerProps {
  /** The colour shown, as 8-bit sRGB. */
  value: readonly [number, number, number];
  /** Every edit, absolute and already rounded to 8 bits. */
  onChange: (rgb: Rgb8) => void;
  /** Recently used colours, newest first. */
  recent?: readonly (readonly number[])[];
  /** A palette strip (a saved palette, an import). */
  swatches?: readonly (readonly number[])[];
  swatchesLabel?: string;
  disabled?: boolean;
  /** Extra buttons next to the fields (the eyedropper and slot pick). */
  actions?: ReactNode;
  /** Prefix for the accessible names, e.g. the slot name. */
  label?: string;
}

const sameRgb = (a: readonly number[], b: readonly number[]) =>
  a[0] === b[0] && a[1] === b[1] && a[2] === b[2];

/**
 * Colour picker: an HSV square with a hue strip, OKLCH lightness/chroma/hue
 * sliders with a gamut warning, hex and RGB fields, recent colours and a
 * palette strip. Stateless about the colour itself: it emits rounded 8-bit
 * sRGB and shows whatever `value` says. It keeps the hue and saturation of
 * the last HSV drag while the colour is grey or black (where they are lost),
 * and the sliders hold the chroma you set while the colour is clipped.
 */
export function ColourPicker({
  value,
  onChange,
  recent = [],
  swatches,
  swatchesLabel = 'Palette',
  disabled = false,
  actions,
  label = 'Colour',
}: ColourPickerProps) {
  const [hsv, setHsv] = useState(() => rgbToHsv(value));
  const [lch, setLch] = useState(() => rgbToOklch(value));
  const [clipped, setClipped] = useState(false);
  const [hexDraft, setHexDraft] = useState<string | null>(null);
  // The colour this picker last emitted: a `value` equal to it is our own
  // echo, so the remembered hue/chroma stay; anything else is external.
  const emitted = useRef<readonly number[]>(value);

  useEffect(() => {
    if (sameRgb(emitted.current, value)) return;
    emitted.current = value;
    setHsv(rgbToHsv(value));
    setLch(rgbToOklch(value));
    setClipped(false);
    setHexDraft(null);
  }, [value]);

  const emit = useCallback(
    (rgb: Rgb8) => {
      emitted.current = rgb;
      onChange(rgb);
    },
    [onChange],
  );

  const fromHsv = (next: [number, number, number]) => {
    setHsv(next);
    const rgb = hsvToRgb(next);
    setLch(rgbToOklch(rgb));
    setClipped(false);
    setHexDraft(null);
    emit(rgb);
  };

  const fromLch = (next: { l: number; c: number; h: number }) => {
    setLch(next);
    const { rgb, clipped: wasClipped } = oklchToRgb8(next);
    setClipped(wasClipped);
    setHsv(rgbToHsv(rgb));
    setHexDraft(null);
    emit(rgb);
  };

  const fromRgb = (rgb: Rgb8) => {
    setHsv(rgbToHsv(rgb));
    setLch(rgbToOklch(rgb));
    setClipped(false);
    setHexDraft(null);
    emit(rgb);
  };

  const dragSquare = (event: PointerEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;
    const s = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
    const v = 1 - Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height));
    fromHsv([hsv[0], s, v]);
  };

  const dragStrip = (event: PointerEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.height === 0) return;
    const h = Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height)) * 360;
    fromHsv([h >= 360 ? 359.99 : h, hsv[1], hsv[2]]);
  };

  const pureHue = hsvToRgb([hsv[0], 1, 1]);
  const hex = rgbToHex(value);

  return (
    <Root>
      <Surfaces>
        <Square
          role="presentation"
          data-testid="colour-square"
          style={{
            background: `linear-gradient(to top, #000, transparent), linear-gradient(to right, #fff, ${rgbToHex(pureHue)})`,
          }}
          onDrag={dragSquare}
          disabled={disabled}
        >
          <Marker style={{ left: `${hsv[1] * 100}%`, top: `${(1 - hsv[2]) * 100}%` }} />
        </Square>
        <Strip role="presentation" data-testid="colour-hue" onDrag={dragStrip} disabled={disabled}>
          <HueMarker style={{ top: `${(hsv[0] / 360) * 100}%` }} />
        </Strip>
      </Surfaces>
      <Row>
        <span>L</span>
        <SliderField
          value={Math.round(lch.l * 100) / 100}
          min={0}
          max={1}
          step={0.01}
          disabled={disabled}
          ariaLabel={`${label} lightness`}
          onChange={(l) => fromLch({ ...lch, l })}
        />
      </Row>
      <Row>
        <span>C</span>
        <SliderField
          value={Math.round(lch.c * 1000) / 1000}
          min={0}
          max={0.4}
          step={0.005}
          disabled={disabled}
          ariaLabel={`${label} chroma`}
          onChange={(c) => fromLch({ ...lch, c })}
        />
      </Row>
      <Row>
        <span>h</span>
        <SliderField
          value={Math.round(lch.h)}
          min={0}
          max={360}
          step={1}
          unit="°"
          disabled={disabled}
          ariaLabel={`${label} hue`}
          onChange={(h) => fromLch({ ...lch, h })}
        />
      </Row>
      {clipped ? (
        <Warn role="status">Gamut: this chroma is outside sRGB and was reduced to fit.</Warn>
      ) : null}
      <Fields>
        <TextField
          width={78}
          ariaLabel={`${label} hex`}
          value={hexDraft ?? hex}
          disabled={disabled}
          onChange={(text) => {
            setHexDraft(text);
            const parsed = parseHex(text);
            if (parsed && /^#?[0-9a-f]{6}$/i.test(text.trim())) fromRgb(parsed);
          }}
        />
        {(['R', 'G', 'B'] as const).map((channel, index) => (
          <NumberField
            key={channel}
            value={value[index]!}
            min={0}
            max={255}
            step={1}
            width={34}
            height={26}
            fontSize={12}
            stepperWidth={16}
            inputPadding={3}
            disabled={disabled}
            ariaLabel={`${label} ${channel}`}
            onChange={(next) => {
              const rgb: Rgb8 = [value[0], value[1], value[2]];
              rgb[index] = next;
              fromRgb(rgb);
            }}
          />
        ))}
        {actions}
      </Fields>
      {recent.length > 0 ? (
        <Swatches aria-label="Recent colours" role="group">
          <span>Recent</span>
          {recent.map((colour) => (
            <Swatch
              key={rgbToHex(colour)}
              type="button"
              title={rgbToHex(colour)}
              aria-label={`Use ${rgbToHex(colour)}`}
              disabled={disabled}
              style={{ background: rgbToHex(colour) }}
              onClick={() => fromRgb([colour[0]!, colour[1]!, colour[2]!])}
            />
          ))}
        </Swatches>
      ) : null}
      {swatches && swatches.length > 0 ? (
        <Swatches aria-label={swatchesLabel} role="group">
          <span>{swatchesLabel}</span>
          {swatches.map((colour, index) => (
            <Swatch
              key={`${index}-${rgbToHex(colour)}`}
              type="button"
              title={rgbToHex(colour)}
              aria-label={`Use ${rgbToHex(colour)}`}
              disabled={disabled}
              style={{ background: rgbToHex(colour) }}
              onClick={() => fromRgb([colour[0]!, colour[1]!, colour[2]!])}
            />
          ))}
        </Swatches>
      ) : null}
    </Root>
  );
}
