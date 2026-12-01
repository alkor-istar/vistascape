import { ColorInput as R95ColorInput } from 'react95';
import styled from 'styled-components';

const Wrap = styled.div`
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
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

/** Colour-map slot picker built on react95's `ColorInput`. */
export function ColorSlot({
  color,
  onChange,
  slot,
  disabled = false,
  ariaLabel,
  className,
}: ColorSlotProps) {
  return (
    <Wrap className={className}>
      <R95ColorInput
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
