/**
 * Tree types, zones and the derived means (docs/parameters.md §Trees,
 * docs/architecture.md rules 2–5).
 *
 * Two pieces of state describe the population and they are **not** the same
 * thing:
 *
 *  - the per-zone **mask** (`settings.tree_zone_types`, bit 1 palm / 2 oak /
 *    4 cactus / 8 pine) is what the screen and the script's
 *    `Tree<z><T>On/Off` edit;
 *  - the per-zone **type list** (`document.trees.zoneLists`, four slots per
 *    zone) is what the placement pass actually reads. It is rebuilt from the
 *    mask whenever a mask changes (`setZoneMask`), but *not* when the master
 *    Trees switch is toggled — that is the renderer's `TreeNone` + `TreeOn`
 *    quirk (docs/architecture.md rule 4), so the list stays real document state.
 */
import { zoneList } from '@/scene/document';
import { treeMeans } from '@/scene/derived';
import { useSceneStore } from '@/scene/store';

/** The four species, in the renderer's order (colour code − 0x22). */
export const TREE_SPECIES = [
  { id: 'palm', label: 'Palm', bit: 1, leafSlot: 0x22, barkSlot: 0x40 },
  { id: 'oak', label: 'Oak', bit: 2, leafSlot: 0x23, barkSlot: 0x41 },
  { id: 'cactus', label: 'Cactus', bit: 4, leafSlot: 0x24, barkSlot: 0x42 },
  { id: 'pine', label: 'Pine', bit: 8, leafSlot: 0x25, barkSlot: 0x43 },
] as const;

export type TreeSpecies = (typeof TREE_SPECIES)[number];
export type TreeSpeciesId = TreeSpecies['id'];

/** Zones 1–4 are elevation bands below the tree line, 1 lowest. */
export const TREE_ZONES = [1, 2, 3, 4] as const;

/** The 3D detail levels of the L / M / H / U buttons (`tree_detail`). */
export const TREE_DETAILS = [
  { id: 'low', label: 'L', value: -1, help: 'Low detail' },
  { id: 'medium', label: 'M', value: 0, help: 'Medium detail' },
  { id: 'high', label: 'H', value: 1, help: 'High detail' },
  { id: 'ultra', label: 'U', value: 2, help: 'Ultra detail' },
] as const;

/** True when `mask` grows the species whose bit is `bit`. */
export function hasSpecies(mask: number, bit: number): boolean {
  return (mask & bit) !== 0;
}

/** `mask` with `bit` set or cleared. */
export function toggleSpecies(mask: number, bit: number, on: boolean): number {
  return on ? mask | bit : mask & ~bit;
}

/**
 * The four values rescaled so their mean becomes `target`
 * (parameters.md `tree_density` / `tree_size`):
 * `vᵢ ← (vᵢ·target + m/2) / m` with `m` the current mean, integer arithmetic.
 * A zero mean is treated as 1, so an all-zero set stays zero instead of
 * dividing by zero (the script commands do the same).
 */
export function rescaleToMean(
  values: readonly number[],
  target: number,
): [number, number, number, number] {
  const mean = Math.trunc((values.reduce((sum, value) => sum + value, 0) + 2) / 4) || 1;
  const scaled = [0, 1, 2, 3].map((index) =>
    Math.trunc(((values[index] ?? 0) * target + mean / 2) / mean),
  );
  return [scaled[0]!, scaled[1]!, scaled[2]!, scaled[3]!];
}

/** The mean size and density the screen's average fields show. */
export function treeMeansOf(density: readonly number[], size: readonly number[]): [number, number] {
  return treeMeans(density, size);
}

/**
 * Write one zone's mask and rebuild that zone's type list from it, the way
 * `Tree<z><T>On/Off` does; the Trees flag follows "any mask non-zero".
 */
export function setZoneMask(zone: number, mask: number): void {
  useSceneStore.getState().update((draft) => {
    draft.settings.tree_zone_types[zone - 1] = mask;
    const list = zoneList(mask);
    for (let slot = 0; slot < 4; slot += 1) {
      draft.trees.zoneLists[(zone - 1) * 4 + slot] = list[slot] ?? 0;
    }
    draft.settings.trees = draft.settings.tree_zone_types.some((value) => value !== 0) ? 1 : 0;
  });
}
