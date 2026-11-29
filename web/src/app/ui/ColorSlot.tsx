import { useId } from 'react';
import styled from 'styled-components';

const Wrap = styled.div`
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
`;

const Swatch = styled.span<{ $color: string }>`
  width: 22px;
  height: 18px;
  flex: none;
  background: ${({ $color }) => $color};
  border-top: 1px solid ${({ theme }) => theme.borderDarkest};
  border-left: 1px solid ${({ theme }) => theme.borderDarkest};
  border-right: 1px solid ${({ theme }) => theme.borderLightest};
  border-bottom: 1px solid ${({ theme }) => theme.borderLightest};
`;

const Picker = styled.input`
  width: 22px;
  height: 20px;
  padding: 0;
  border: none;
  background: none;
  cursor: pointer;

  &::-webkit-color-swatch-wrapper {
    padding: 0;
  }
  &::-webkit-color-swatch {
    border: 1px solid ${({ theme }) => theme.borderDark};
  }
`;

const Hex = styled.span`
  font-family: ui-monospace, 'SFMono-Regular', Menlo, Consolas, monospace;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  text-transform: uppercase;
  color: ${({ theme }) => theme.canvasText};
`;

export interface ColorSlotProps {
  /** `#rrggbb`. */
  color: string;
  onChange: (color: string) => void;
  /** Palette slot index, shown when the slot is part of the colour map. */
  slot?: number;
  disabled?: boolean;
  ariaLabel?: string;
  className?: string;
}

/** Colour-map slot swatch with a native colour picker. */
export function ColorSlot({
  color,
  onChange,
  slot,
  disabled = false,
  ariaLabel,
  className,
}: ColorSlotProps) {
  const id = useId();
  return (
    <Wrap className={className}>
      <Swatch $color={color} data-testid="color-swatch" aria-hidden />
      <Picker
        id={id}
        type="color"
        value={color}
        disabled={disabled}
        aria-label={ariaLabel ?? (slot === undefined ? 'Colour' : `Colour slot ${slot}`)}
        onChange={(event) => onChange(event.currentTarget.value)}
      />
      <Hex>{color}</Hex>
      {slot !== undefined ? <Hex as="span">#{slot}</Hex> : null}
    </Wrap>
  );
}
