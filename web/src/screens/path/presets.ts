/**
 * The Path screen's vehicle presets.
 *
 * The renderer's "Vehicle type" is a press-drag-release popup with six presets
 * and Custom (docs/user-guide.md, G2 findings): Glider, Jet, Cruise Missile,
 * Helicopter, Dune Buggy, Motorcycle. Each preset writes the same settings
 * dwords — surface type (2 air / 3 ground), bank coefficient, node
 * height, smoothness, pitch on, extra pitch 0, the two flag dwords at block
 * `+0x1c` and `+0x24` both set to 1, and the raw word at block `+0x3c` (index
 * 14 of `settingsWords`; it has no reader on the evaluation path, but the
 * expected presets write it, so VistaScape keeps it for byte parity). Speed,
 * clearance, closed loop and "avoid terrain" (`+0x04`) are left alone: no
 * preset touches them (; the GUI's Dune Buggy save keeps dword 1 =
 * 0), so applying a preset never switches on the air avoid-terrain pass.
 *
 * Values: docs/user-guide.md "G2 findings"; docs/architecture.md rule 2
 * for the offsets. Applying a preset is one store update (`applyVehiclePreset`
 * returns the whole new `PathState`).
 */
import type { PathState } from '@/scene/document';
import { setPathSettings } from '@/scene/path';
import type { PathSettingKey } from '@/scene/path';

/**
 * `settingsWords` index of the block's `+0x3c` dword (word 0 is `+0x04`).
 * `scene/path.ts` leaves it raw because no evaluation code reads it.
 */
export const PATH_PRESET_WORD = (0x3c - 4) / 4;

/**
 * `settingsWords` indices of the two flag dwords every preset sets to 1: block
 * `+0x1c` and `+0x24` (word index `(offset - 4) / 4`). They have no reader on
 * the evaluation path, so `scene/path.ts` leaves them raw; the renderer's
 * preset handler writes both regardless of the previous contents,
 * and a GUI save confirms it (the test notes:
 * `+0x1c = +0x24 = 1`).
 */
export const PATH_PRESET_FLAG_WORDS = [(0x1c - 4) / 4, (0x24 - 4) / 4] as const;

export type VehiclePresetId =
  'glider' | 'jet' | 'cruise-missile' | 'helicopter' | 'dune-buggy' | 'motorcycle';

export interface VehiclePreset {
  id: VehiclePresetId;
  label: string;
  /** Settings `type` word: 2 = air, 3 = ground. */
  type: number;
  /** Bank coefficient (Dune Buggy is the only negative one). */
  bank: number;
  /** Air-vehicle node height (written by the presets, no reader). */
  nodeHeight: number;
  /** The raw `+0x3c` word the preset writes. */
  word3c: number;
  /** Smoothness. */
  smooth: number;
}

/** The six presets in the renderer popup's order. */
export const VEHICLE_PRESETS: readonly VehiclePreset[] = [
  { id: 'glider', label: 'Glider', type: 2, bank: 5, nodeHeight: 140, word3c: 7, smooth: 60 },
  { id: 'jet', label: 'Jet', type: 2, bank: 10, nodeHeight: 100, word3c: 15, smooth: 20 },
  {
    id: 'cruise-missile',
    label: 'Cruise Missile',
    type: 2,
    bank: 20,
    nodeHeight: 70,
    word3c: 7,
    smooth: 20,
  },
  {
    id: 'helicopter',
    label: 'Helicopter',
    type: 2,
    bank: 20,
    nodeHeight: 100,
    word3c: 15,
    smooth: 20,
  },
  {
    id: 'dune-buggy',
    label: 'Dune Buggy',
    type: 3,
    bank: -2,
    nodeHeight: 50,
    word3c: 10,
    smooth: 20,
  },
  {
    id: 'motorcycle',
    label: 'Motorcycle',
    type: 3,
    bank: 15,
    nodeHeight: 50,
    word3c: 10,
    smooth: 15,
  },
];

/** The preset with `id`, or null for `custom` / an unknown id. */
export function findVehiclePreset(id: string): VehiclePreset | null {
  return VEHICLE_PRESETS.find((preset) => preset.id === id) ?? null;
}

/**
 * Apply a preset: one new `PathState` with all of the preset's words. Speed,
 * clearance, the closed loop and "avoid terrain" are deliberately not touched
 * ( writes none of them; the GUI's Dune Buggy save keeps dword 1 =
 * 0), and the two flag dwords at `+0x1c`/`+0x24` are both set to 1 like the
 * original.
 */
export function applyVehiclePreset(path: PathState, preset: VehiclePreset): PathState {
  const next = setPathSettings(path, {
    type: preset.type,
    bank: preset.bank,
    nodeHeight: preset.nodeHeight,
    smooth: preset.smooth,
    pitchOn: 1,
    extraPitch: 0,
  });
  const words = [...next.settingsWords];
  for (const index of PATH_PRESET_FLAG_WORDS) words[index] = 1;
  words[PATH_PRESET_WORD] = preset.word3c;
  return { settingsWords: words, nodes: next.nodes };
}

/**
 * The settings a preset owns: editing one of them means the vehicle is no
 * longer exactly that preset, so the screen switches its dropdown to Custom.
 */
export const PRESET_SETTING_KEYS = [
  'type',
  'bank',
  'nodeHeight',
  'smooth',
  'pitchOn',
  'extraPitch',
] as const satisfies readonly PathSettingKey[];
