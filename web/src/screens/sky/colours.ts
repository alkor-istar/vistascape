/**
 * The sky page's colour slots and the dome's gradient presets
 * (docs/parameters.md §Colours, docs/architecture.md rules 2–4).
 *
 * The presets are a shortcut over the same five slots the colour editor
 * edits — sky (0x21), sky haze (0x19), haze (0x1a), horizon (0x20) and clouds
 * (0x4c) — written as one undoable step. They never touch anything else.
 */
import { useSceneStore } from '@/scene/store';

/** The sky page's slots (`docs/parameters.md` §Colours). */
export const SKY_COLOUR_SLOTS = {
  skyHaze: 0x19,
  haze: 0x1a,
  horizon: 0x20,
  sky: 0x21,
  clouds: 0x4c,
} as const;

export type Rgb = readonly [number, number, number];

function channel(value: number): string {
  return Math.max(0, Math.min(255, Math.round(value)))
    .toString(16)
    .padStart(2, '0');
}

/** `#rrggbb` for a slot colour (`ColorSlot`'s format). */
export function rgbToHex(rgb: Rgb): string {
  return `#${channel(rgb[0])}${channel(rgb[1])}${channel(rgb[2])}`;
}

/** The RGB of a `#rrggbb` string. */
export function hexToRgb(value: string): [number, number, number] {
  const text = value.replace('#', '');
  return [
    Number.parseInt(text.slice(0, 2), 16) || 0,
    Number.parseInt(text.slice(2, 4), 16) || 0,
    Number.parseInt(text.slice(4, 6), 16) || 0,
  ];
}

/** Write one slot's RGB, coalescing a run of edits in the same swatch. */
export function setSlotColour(slot: number, rgb: Rgb): void {
  useSceneStore.getState().update(
    (draft) => {
      const entry = draft.colours.slots[slot];
      if (entry) entry.rgb = [rgb[0], rgb[1], rgb[2]];
    },
    { coalesce: `colour-${slot}` },
  );
}

export interface SkyGradientPreset {
  id: string;
  label: string;
  sky: Rgb;
  skyHaze: Rgb;
  haze: Rgb;
  horizon: Rgb;
  clouds: Rgb;
}

/**
 * The dome gradients the Sky attributes dialog offers, from the zenith down.
 * "Daylight" is the startup palette; "Night" uses the sky-haze colour the
 * expected Stars and moon switch installs.
 */
export const SKY_GRADIENT_PRESETS: readonly SkyGradientPreset[] = [
  {
    id: 'daylight',
    label: 'Daylight',
    sky: [64, 128, 192],
    skyHaze: [152, 152, 152],
    haze: [152, 152, 152],
    horizon: [48, 112, 16],
    clouds: [208, 208, 208],
  },
  {
    id: 'sunrise',
    label: 'Sunrise',
    sky: [88, 120, 190],
    skyHaze: [232, 168, 120],
    haze: [224, 176, 136],
    horizon: [72, 96, 48],
    clouds: [248, 216, 192],
  },
  {
    id: 'dusk',
    label: 'Dusk',
    sky: [40, 44, 96],
    skyHaze: [200, 120, 96],
    haze: [168, 120, 104],
    horizon: [40, 44, 32],
    clouds: [176, 144, 152],
  },
  {
    id: 'night',
    label: 'Night',
    sky: [8, 10, 32],
    skyHaze: [16, 16, 24],
    haze: [24, 28, 48],
    horizon: [12, 16, 24],
    clouds: [72, 80, 104],
  },
  {
    id: 'overcast',
    label: 'Overcast',
    sky: [144, 152, 164],
    skyHaze: [176, 180, 188],
    haze: [168, 172, 180],
    horizon: [96, 104, 96],
    clouds: [216, 220, 224],
  },
];

/** Apply a preset to the five sky slots as one undoable step. */
export function applySkyGradient(preset: SkyGradientPreset): void {
  useSceneStore.getState().update((draft) => {
    const slots = draft.colours.slots;
    const write = (slot: number, rgb: Rgb): void => {
      const entry = slots[slot];
      if (entry) entry.rgb = [rgb[0], rgb[1], rgb[2]];
    };
    write(SKY_COLOUR_SLOTS.sky, preset.sky);
    write(SKY_COLOUR_SLOTS.skyHaze, preset.skyHaze);
    write(SKY_COLOUR_SLOTS.haze, preset.haze);
    write(SKY_COLOUR_SLOTS.horizon, preset.horizon);
    write(SKY_COLOUR_SLOTS.clouds, preset.clouds);
  });
}
