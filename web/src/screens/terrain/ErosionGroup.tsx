import { useState } from 'react';

import { Button, Field, NumberField, Stack } from '@/app/ui';
import { GRID_SIZES } from '@/scene/terrain';
import {
  cancelTerrainGeneration,
  hydraulicErodeTerrain,
  thermalErodeTerrain,
  useTerrainRuntime,
  type HydraulicErosionOptions,
  type ThermalErosionOptions,
} from '@/scene/terrainRuntime';

import { Note } from '../shared';
import { Fraction, Progress, ProgressFill, Row } from './RefineGroup';

/** The thermal controls' starting values: a moderate, scree-like relaxation. */
export const DEFAULT_THERMAL: ThermalErosionOptions = {
  iterations: 30,
  talusDeg: 33,
  rate: 0.5,
};

/**
 * The hydraulic controls' starting values: a gentle pass that cuts gullies
 * and fills small basins without levelling the landscape.
 */
export const DEFAULT_HYDRAULIC: HydraulicErosionOptions = {
  droplets: 0.25,
  inertia: 0.3,
  capacity: 2,
  strength: 0.1,
  deposition: 0.1,
  evaporation: 0.02,
  radius: 2,
};

/** The kernel's limits (`erosion.rs`). */
const MAX_DROPLETS = 4;
const MAX_CAPACITY = 64;
/** At and above this working size the UI suggests a lower droplet density. */
const LARGE_GRID = GRID_SIZES.mega;
/** The density the large-grid note suggests staying under. */
const LARGE_GRID_DROPLETS = 0.25;

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));

/**
 * Manipulation ▸ Erosion (Enhanced only).
 *
 * - **Thermal** (talus) erosion slides material down slopes steeper than the
 *   angle of repose.
 * - **Hydraulic** (droplet) erosion lets rain droplets run downhill, cutting
 *   gullies and depositing sediment; the droplets follow the scene seed.
 *
 * Each is one edit in the log; it runs on the kernel's generation lane, so it
 * shows progress and can be cancelled (which leaves the landscape unchanged).
 */
export function ErosionGroup() {
  const session = useTerrainRuntime();
  const [thermal, setThermal] = useState<ThermalErosionOptions>(DEFAULT_THERMAL);
  const [hydraulic, setHydraulic] = useState<HydraulicErosionOptions>(DEFAULT_HYDRAULIC);
  const busy = session.status !== 'idle';
  const running = session.status === 'editing' && session.cancellable;
  const setT = (patch: Partial<ThermalErosionOptions>): void =>
    setThermal({ ...thermal, ...patch });
  const setH = (patch: Partial<HydraulicErosionOptions>): void =>
    setHydraulic({ ...hydraulic, ...patch });
  const grid = session.grid;
  const droplets = grid ? Math.floor(hydraulic.droplets * grid.width * grid.height) : 0;
  const large =
    grid !== null &&
    Math.max(grid.width, grid.height) >= LARGE_GRID &&
    hydraulic.droplets > LARGE_GRID_DROPLETS;

  return (
    <Stack gap={4} data-testid="erosion-group">
      <Field
        label="Talus angle"
        inline
        help="Thermal erosion: slopes steeper than this angle shed material downhill, building scree. Lower values flatten more. The landscape's outer edge row stays fixed."
      >
        <NumberField
          value={thermal.talusDeg}
          onChange={(talusDeg) => setT({ talusDeg: clamp(talusDeg, 1, 89) })}
          min={1}
          max={89}
          step={1}
          precision={0}
          unit="°"
          disabled={busy}
          ariaLabel="Talus angle"
          width={64}
        />
      </Field>
      <Field
        label="Iterations"
        inline
        help="Relaxation passes. More passes get closer to the talus angle and take longer."
      >
        <NumberField
          value={thermal.iterations}
          onChange={(iterations) => setT({ iterations: clamp(Math.round(iterations), 1, 2000) })}
          min={1}
          max={2000}
          step={1}
          precision={0}
          disabled={busy}
          ariaLabel="Thermal iterations"
          width={64}
        />
      </Field>
      <Fraction
        label="Strength"
        help="How much of the excess slope moves per pass. High values settle faster and look blunter."
        value={thermal.rate}
        onChange={(rate) => setT({ rate: Math.max(0.05, rate) })}
        disabled={busy}
      />
      <Row>
        <Button
          disabled={busy || !grid}
          onClick={() => thermalErodeTerrain(thermal)}
          data-testid="thermal-erode"
        >
          Thermal erosion
        </Button>
      </Row>

      <Field
        label="Droplets"
        inline
        help="Hydraulic erosion: rain droplets per landscape cell. Each runs downhill for up to 48 cells, picking up and dropping sediment. More droplets carve deeper and take longer; the scene's random seed decides where they fall."
      >
        <NumberField
          value={hydraulic.droplets}
          onChange={(value) => setH({ droplets: clamp(value, 0.01, MAX_DROPLETS) })}
          min={0.01}
          max={MAX_DROPLETS}
          step={0.05}
          precision={2}
          unit="/cell"
          disabled={busy}
          ariaLabel="Droplets per cell"
          width={64}
        />
      </Field>
      <Fraction
        label="Inertia"
        help="How much a droplet keeps its direction instead of turning straight downhill. Higher values give longer, smoother channels."
        value={hydraulic.inertia}
        onChange={(inertia) => setH({ inertia: Math.min(0.95, inertia) })}
        disabled={busy}
      />
      <Field
        label="Capacity"
        inline
        help="How much sediment a fast, full droplet can carry, relative to the drop it runs down. Higher values erode more before depositing."
      >
        <NumberField
          value={hydraulic.capacity}
          onChange={(capacity) => setH({ capacity: clamp(capacity, 0.1, MAX_CAPACITY) })}
          min={0.1}
          max={MAX_CAPACITY}
          step={0.5}
          precision={1}
          disabled={busy}
          ariaLabel="Sediment capacity"
          width={64}
        />
      </Field>
      <Fraction
        label="Erosion rate"
        help="The share of its spare capacity a droplet picks up per step."
        value={hydraulic.strength}
        onChange={(strength) => setH({ strength: Math.max(0.01, strength) })}
        disabled={busy}
      />
      <Fraction
        label="Deposition rate"
        help="The share of its excess sediment a slowing droplet drops per step. Higher values build sharper fans and fill basins faster."
        value={hydraulic.deposition}
        onChange={(deposition) => setH({ deposition })}
        disabled={busy}
      />
      <Fraction
        label="Evaporation"
        help="The share of its water a droplet loses per step. Higher values end the droplets sooner, so they deposit closer to where they eroded."
        value={hydraulic.evaporation}
        onChange={(evaporation) => setH({ evaporation: Math.min(0.5, evaporation) })}
        disabled={busy}
      />
      <Field
        label="Brush radius"
        inline
        help="How many cells around its path a droplet erodes. Larger radii give wider, softer valleys."
      >
        <NumberField
          value={hydraulic.radius}
          onChange={(radius) => setH({ radius: clamp(radius, 1, 8) })}
          min={1}
          max={8}
          step={0.5}
          precision={1}
          unit="cells"
          disabled={busy}
          ariaLabel="Erosion brush radius"
          width={64}
        />
      </Field>
      <Row>
        <Button
          disabled={busy || !grid}
          onClick={() => hydraulicErodeTerrain(hydraulic)}
          data-testid="hydraulic-erode"
        >
          Hydraulic erosion
        </Button>
        {grid ? (
          <Note data-testid="hydraulic-droplets">{`${droplets.toLocaleString('en-US')} droplets`}</Note>
        ) : null}
      </Row>
      {large ? (
        <Note data-testid="hydraulic-large">
          {`Large landscape: ${LARGE_GRID_DROPLETS} droplets per cell or fewer is usually plenty and much faster.`}
        </Note>
      ) : null}
      {running ? (
        <Row>
          <Button onClick={cancelTerrainGeneration} data-testid="erosion-cancel">
            Cancel
          </Button>
        </Row>
      ) : null}
      {running && session.progress !== null ? (
        <Progress
          role="progressbar"
          aria-label="Erosion progress"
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
