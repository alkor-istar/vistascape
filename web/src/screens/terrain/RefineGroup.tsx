import { useState } from 'react';
import styled from 'styled-components';

import { Button, Field, NumberField, SelectField, Stack } from '@/app/ui';
import { GRID_SIZES } from '@/scene/terrain';
import {
  cancelTerrainGeneration,
  refineTerrain,
  useTerrainRuntime,
  type RefineOptions,
} from '@/scene/terrainRuntime';

import { Note } from '../shared';

export const Row = styled.div`
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
  min-width: 0;
`;

export const Progress = styled.div`
  height: 6px;
  border: 1px solid ${({ theme }) => theme.borderDark};
  background: ${({ theme }) => theme.material};
`;

export const ProgressFill = styled.div<{ $value: number }>`
  height: 100%;
  width: ${({ $value }) => `${Math.round($value * 100)}%`};
  background: ${({ theme }) => theme.headerBackground};
`;

const FACTOR_OPTIONS: { value: 2 | 4; label: string }[] = [
  { value: 2, label: '×2' },
  { value: 4, label: '×4' },
];

/** The largest working size the kernel refines to (its `MAX_SIZE`). */
const MAX_REFINED = GRID_SIZES.ohmygod;

/** The controls' starting values: a smooth ×2 with gentle, decaying detail. */
export const DEFAULT_REFINE: RefineOptions = {
  factor: 2,
  smoothness: 1,
  peakSharpness: 0.5,
  detail: 0,
  decay: 0.5,
  steep: 0.8,
  ridged: 0.5,
};

export interface FractionProps {
  label: string;
  help: string;
  value: number;
  onChange: (value: number) => void;
  disabled: boolean;
}

export function Fraction({ label, help, value, onChange, disabled }: FractionProps) {
  return (
    <Field label={label} inline help={help}>
      <NumberField
        value={value}
        onChange={(next) => onChange(Math.min(1, Math.max(0, next)))}
        min={0}
        max={1}
        step={0.05}
        precision={2}
        disabled={disabled}
        ariaLabel={label}
        width={64}
      />
    </Field>
  );
}

/**
 * Manipulation ▸ Refine (Enhanced only): smooth ×2 / ×4 subdivision that keeps
 * every coarse height, with level- and slope-aware detail on the new samples.
 * One edit in the log; it runs on the kernel's generation lane, so it shows
 * progress and can be cancelled (which leaves the landscape unchanged).
 */
export function RefineGroup() {
  const session = useTerrainRuntime();
  const [options, setOptions] = useState<RefineOptions>(DEFAULT_REFINE);
  const busy = session.status !== 'idle';
  const set = (patch: Partial<RefineOptions>): void => setOptions({ ...options, ...patch });
  const grid = session.grid;
  const target = grid ? [grid.width * options.factor, grid.height * options.factor] : null;
  const tooLarge = target !== null && Math.max(target[0]!, target[1]!) > MAX_REFINED;
  const refining = session.status === 'editing' && session.cancellable;

  return (
    <Stack gap={4} data-testid="refine-group">
      <Field
        label="Refine"
        inline
        help="Smooth subdivision: every existing height is kept, the new samples follow a smooth, overshoot-free surface, plus optional detail. Generate coarse, refine, then erode."
      >
        <SelectField<2 | 4>
          value={options.factor}
          options={FACTOR_OPTIONS}
          onChange={(factor) => set({ factor })}
          disabled={busy}
          ariaLabel="Refine factor"
        />
      </Field>
      <Fraction
        label="Smoothness"
        help="0 keeps straight (linear) midpoints; 1 uses the smooth limited cubic."
        value={options.smoothness}
        onChange={(smoothness) => set({ smoothness })}
        disabled={busy}
      />
      <Fraction
        label="Peak sharpness"
        help="Peaks and ridges: 0 rounds them into domes, 1 keeps a knife edge at the existing samples."
        value={options.peakSharpness}
        onChange={(peakSharpness) => set({ peakSharpness })}
        disabled={busy}
      />
      <Field
        label="Detail"
        inline
        help="Height of the added detail at the current sample spacing; 0 adds none."
      >
        <NumberField
          value={options.detail}
          onChange={(detail) => set({ detail: Math.max(0, detail) })}
          min={0}
          max={500}
          step={1}
          precision={0}
          unit="m"
          disabled={busy}
          ariaLabel="Refine detail"
          width={64}
        />
      </Field>
      <Fraction
        label="Detail smoothness"
        help="0 adds the same slope at every level (rough); 1 halves it per level (smooth hillslopes)."
        value={options.decay}
        onChange={(decay) => set({ decay })}
        disabled={busy}
      />
      <Fraction
        label="Steep-face damping"
        help="How much less detail steep faces (30°–55°) get, so cliffs stay clean."
        value={options.steep}
        onChange={(steep) => set({ steep })}
        disabled={busy}
      />
      <Fraction
        label="Crest ridging"
        help="Ridged detail on convex crests, for sharp but continuous ridgelines."
        value={options.ridged}
        onChange={(ridged) => set({ ridged })}
        disabled={busy}
      />
      <Row>
        <Button
          disabled={busy || !grid || tooLarge}
          onClick={() => refineTerrain(options)}
          data-testid="refine"
        >
          Refine
        </Button>
        {refining ? (
          <Button onClick={cancelTerrainGeneration} data-testid="refine-cancel">
            Cancel
          </Button>
        ) : null}
        {target ? (
          <Note data-testid="refine-target">
            {tooLarge
              ? `${target[0]}×${target[1]} exceeds ${MAX_REFINED} samples`
              : `→ ${target[0]}×${target[1]} samples`}
          </Note>
        ) : null}
      </Row>
      {refining && session.progress !== null ? (
        <Progress
          role="progressbar"
          aria-label="Refine progress"
          aria-valuenow={Math.round(session.progress * 100)}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <ProgressFill $value={session.progress} />
        </Progress>
      ) : null}
    </Stack>
  );
}
