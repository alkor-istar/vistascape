import styled from 'styled-components';

import { Button, Field, NumberField } from '@/app/ui';
import { FEATURE_SIZES, type FeatureSize } from '@/scene/terrain';

const Row = styled.div`
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
  min-width: 0;
`;

const Hash = styled.code`
  display: block;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  word-break: break-all;
  color: ${({ theme }) => theme.canvasText};
`;

export interface FeatureSizeButtonsProps {
  value: FeatureSize;
  onChange: (value: FeatureSize) => void;
  disabled?: boolean;
}

/** The renderer's feature-size radio group (buttons 0x4ce–0x4d1). */
export function FeatureSizeButtons({ value, onChange, disabled = false }: FeatureSizeButtonsProps) {
  return (
    <Row role="group" aria-label="Feature size">
      {FEATURE_SIZES.map((size) => (
        <Button
          key={size}
          size="sm"
          active={value === size}
          aria-pressed={value === size}
          disabled={disabled}
          data-testid={`feature-size-${size}`}
          onClick={() => onChange(size)}
          title={`Feature size ${size} (${size === 1 ? 'very small' : size === 8 ? 'very large' : 'medium'})`}
        >
          {size}
        </Button>
      ))}
    </Row>
  );
}

export interface RoughnessFieldProps {
  value: number;
  onChange: (value: number) => void;
  disabled?: boolean;
}

/** `fractal_dimension` / FractalRoughness (shared by Creation and Manipulation). */
export function RoughnessField({ value, onChange, disabled = false }: RoughnessFieldProps) {
  return (
    <Field
      label="Fractal roughness"
      inline
      help="Height of the fractal features (the renderer's fractal_dimension, default 100). Any int32 is stored — negatives and values above 1000 included; 2147483648 wraps to −2147483648."
    >
      <NumberField
        value={value}
        onChange={onChange}
        step={1}
        disabled={disabled}
        ariaLabel="Fractal roughness"
        width={72}
      />
    </Field>
  );
}

export interface SeedFieldProps {
  value: number;
  onChange: (value: number) => void;
  onRandomize: () => void;
  disabled?: boolean;
}

/**
 * Seed field plus Randomize and generate. The displayed value is the stored `random_seed`:
 * the renderer's field handler stores the typed integer exactly (`the implementation =
 * field int`), and only the `.SCR` text path rounds through a 32-bit float
 * (docs/architecture.md rule 11).
 */
export function SeedField({ value, onChange, onRandomize, disabled = false }: SeedFieldProps) {
  return (
    <Field
      label="Seed"
      inline
      help="Fractal seed, stored exactly as typed. Only .SCR RandomSeed/GenerateFractal round it through a 32-bit float."
    >
      <Row>
        <NumberField
          value={value}
          onChange={onChange}
          step={1}
          precision={0}
          disabled={disabled}
          ariaLabel="Seed"
          width={96}
        />
        <Button
          primary
          size="sm"
          onClick={onRandomize}
          disabled={disabled}
          title="Pick a new seed and generate the landscape"
          data-testid="generate"
        >
          Randomize and generate
        </Button>
      </Row>
    </Field>
  );
}

/** The grid hash display — the R6 golden value for the current landscape. */
export function GridHash({ hash, label = 'Grid sha256' }: { hash: string | null; label?: string }) {
  return (
    <Hash data-testid="grid-hash" data-hash={hash ?? ''} title={hash ?? 'No landscape yet'}>
      {label} {hash ?? '—'}
    </Hash>
  );
}
