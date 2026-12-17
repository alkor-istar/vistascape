/**
 * Keyframe tracks (usability plan U8): the pure evaluator.
 *
 * A track drives one setting (or one component of a vector setting) or one
 * slot colour channel over expanded-path frames. `evaluateTracks` turns the
 * document's tracks and a frame into an overlay (setting values and slot
 * colours); `withTrackValues` applies it to a copy of the document. Nothing is
 * written to the store, so a scrub or an export never touches the undo history.
 *
 * Cost classes come from the catalogue's `animate` field
 * (`docs/parameters.json`): `uniform` settings and colour slots cost nothing
 * per frame, the kernel classes (`shade`, `colour`, `trees`) re-derive a map
 * per frame through `setColorMapsOverride` (see `render/trackOverride.ts`).
 */
import type { AnimationTrack, SceneDocument, TrackEase, TrackKey, TrackTarget } from './document';
import { gradientAt } from './colourSpace';
import {
  ATTRIBUTE_KEYS,
  SCENE_DEFAULTS,
  SETTING_ROWS,
  type AnimateClass,
  type AttributeKey,
  type SceneSettings,
} from './schema.gen';

export type { AnimationTrack, TrackEase, TrackKey, TrackTarget } from './document';

/** The cost class of a track: a catalogue class, or `slot` for a colour slot (free). */
export type TrackCost = AnimateClass | 'slot';

/** The classes that re-derive a kernel map every frame. */
export const KERNEL_CLASSES: readonly AnimateClass[] = ['shade', 'colour', 'trees'];

/** Settings a keyframe may drive, with their class. */
export function animatableSettingIds(): (keyof SceneSettings)[] {
  return (Object.keys(SETTING_ROWS) as (keyof SceneSettings)[]).filter(
    (id) => SETTING_ROWS[id].animate !== undefined,
  );
}

/** The cost class of a setting, or null when it cannot be animated. */
export function animateClassOf(id: string): AnimateClass | null {
  const row = (SETTING_ROWS as Record<string, { animate?: AnimateClass } | undefined>)[id];
  return row?.animate ?? null;
}

/** Number of components of a setting (1 for a scalar), or 0 for an unknown id. */
export function settingComponents(id: string): number {
  if (!(id in SCENE_DEFAULTS)) return 0;
  const value = (SCENE_DEFAULTS as unknown as Record<string, unknown>)[id];
  if (Array.isArray(value)) return value.length;
  return typeof value === 'number' ? 1 : 0;
}

/** The cost class of a track target; null when the setting is not animatable. */
export function trackCost(target: TrackTarget): TrackCost | null {
  if (target.kind === 'colour') return 'slot';
  if (settingComponents(target.id) === 0) return null;
  const cost = animateClassOf(target.id);
  if (cost === null) return null;
  if (settingComponents(target.id) > 1 && target.index === undefined) return null;
  if (target.index !== undefined && target.index >= settingComponents(target.id)) return null;
  return cost;
}

export function isKernelCost(cost: TrackCost | null): boolean {
  return cost !== null && cost !== 'slot' && KERNEL_CLASSES.includes(cost);
}

/** Human label of a cost class (the Timeline shows it next to each track). */
export const COST_LABEL: Readonly<Record<TrackCost, string>> = {
  uniform: 'free',
  slot: 'free',
  shade: 'shade map per frame',
  colour: 'colour map per frame',
  trees: 'tree map per frame',
};

// --- limits -----------------------------------------------------------------

/** Value ranges applied when a track writes a setting (the catalogue's clamps). */
const SETTING_LIMITS: Readonly<Record<string, readonly [number, number]>> = {
  haze: [0, 1e6],
  exposure: [0, 255],
  contrast: [0, 255],
  sun_size: [0, 99],
  focal_length: [0.05, 100],
  cloud_density: [0, 10000],
  cloud_thickness: [0, 10000],
  exposure_ev: [-6, 6],
  bloom: [0, 16],
  water_clarity: [0.5, 100],
  water_foam: [0, 1],
  shadow_softness: [0, 10],
  tree_bend: [0, 100],
  wave_amplitude: [-1e6, 1e6],
  sun_declination: [-90, 90],
};

/** Per-component limits of vector settings (`id` -> limits by index). */
const COMPONENT_LIMITS: Readonly<Record<string, readonly (readonly [number, number])[]>> = {
  bloom: [
    [0, 1],
    [0, 16],
    [0, 8],
  ],
  wind: [
    [0, 40],
    [0, 360],
    [0, 1],
  ],
  wave_spectrum: [
    [0, 10],
    [0, 3],
    [0.5, 40],
    [1, 1000],
  ],
  dof: [
    [0, 1000],
    [1, 1e9],
  ],
};

/** True when the legacy row stores whole numbers (an `i32` header field). */
function isIntegerSetting(id: string): boolean {
  const row = (SETTING_ROWS as Record<string, { v4s: readonly { type: string }[] } | undefined>)[
    id
  ];
  if (!row || row.v4s.length === 0) return false;
  return row.v4s.every((field) => /^[iu](8|16|32)$/.test(field.type));
}

/** Clamp (and round, for whole-number settings) a track value for a target. */
export function clampTrackValue(target: TrackTarget, value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (target.kind === 'colour') return Math.min(255, Math.max(0, Math.round(value)));
  const limits =
    (target.index !== undefined ? COMPONENT_LIMITS[target.id]?.[target.index] : undefined) ??
    SETTING_LIMITS[target.id];
  let out = limits ? Math.min(limits[1], Math.max(limits[0], value)) : value;
  if (isIntegerSetting(target.id)) out = Math.round(out);
  return out;
}

// --- interpolation ----------------------------------------------------------

/** Ease the segment position `t` in 0..1. */
export function applyEase(ease: TrackEase, t: number): number {
  if (ease === 'step') return 0;
  if (ease === 'smooth') return t * t * (3 - 2 * t);
  return t;
}

/** Keys sorted by frame (the document keeps them sorted; callers may not). */
function sortedKeys(keys: readonly TrackKey[]): readonly TrackKey[] {
  for (let index = 1; index < keys.length; index += 1) {
    if (keys[index]!.frame < keys[index - 1]!.frame) {
      return [...keys].sort((a, b) => a.frame - b.frame);
    }
  }
  return keys;
}

/**
 * The raw (unclamped) value of a key list at `frame`. A scalar interpolates
 * linearly with the previous key's ease; an RGB triple interpolates in OKLCH
 * (shortest hue, `colourSpace.gradientAt`) and rounds to the stored 8 bits.
 * Before the first key and after the last the end value holds.
 */
export function interpolateKeys(
  keys: readonly TrackKey[],
  frame: number,
): number | [number, number, number] | null {
  const list = sortedKeys(keys);
  const first = list[0];
  const last = list[list.length - 1];
  if (!first || !last) return null;
  const copy = (value: number | number[]): number | [number, number, number] =>
    typeof value === 'number' ? value : [value[0] ?? 0, value[1] ?? 0, value[2] ?? 0];
  if (frame <= first.frame) return copy(first.value);
  if (frame >= last.frame) return copy(last.value);
  let index = 1;
  while (index < list.length - 1 && list[index]!.frame <= frame) index += 1;
  const from = list[index - 1]!;
  const to = list[index]!;
  const span = to.frame - from.frame;
  const t = span <= 0 ? 0 : applyEase(from.ease, (frame - from.frame) / span);
  if (typeof from.value === 'number' && typeof to.value === 'number') {
    return from.value + (to.value - from.value) * t;
  }
  if (Array.isArray(from.value) && Array.isArray(to.value)) {
    if (t === 0) return copy(from.value);
    const rgb = (value: number[]): [number, number, number] => [
      value[0] ?? 0,
      value[1] ?? 0,
      value[2] ?? 0,
    ];
    return gradientAt(
      [
        { t: 0, rgb: rgb(from.value) },
        { t: 1, rgb: rgb(to.value) },
      ],
      t,
      'oklch',
    );
  }
  return null;
}

// --- evaluation -------------------------------------------------------------

/** What the enabled tracks say at one frame. */
export interface TrackOverlay {
  /** Setting values (vector settings carry the whole vector, other components kept). */
  settings: Partial<SceneSettings>;
  /** Slot colour changes, by slot. */
  colours: Record<
    number,
    { rgb?: [number, number, number]; attributes?: Partial<Record<AttributeKey, number>> }
  >;
  /** Cost classes present among the contributing tracks. */
  classes: ReadonlySet<TrackCost>;
}

export function emptyOverlay(): TrackOverlay {
  return { settings: {}, colours: {}, classes: new Set() };
}

/** True when the overlay changes nothing. */
export function overlayIsEmpty(overlay: TrackOverlay): boolean {
  return Object.keys(overlay.settings).length === 0 && Object.keys(overlay.colours).length === 0;
}

/** Whether the document has at least one usable, enabled, non-empty track. */
export function hasActiveTracks(document: SceneDocument): boolean {
  return (document.animation?.tracks ?? []).some(
    (track) => track.enabled && track.keys.length > 0 && trackCost(track.target) !== null,
  );
}

/**
 * Evaluate every enabled track at `frame`. Later tracks win on the same
 * target. Vector settings start from the document's value so tracks on other
 * components keep working.
 */
export function evaluateTracks(document: SceneDocument, frame: number): TrackOverlay {
  const overlay = emptyOverlay();
  const classes = overlay.classes as Set<TrackCost>;
  const settingsOut = overlay.settings as Record<string, unknown>;
  for (const track of document.animation?.tracks ?? []) {
    if (!track.enabled || track.keys.length === 0) continue;
    const cost = trackCost(track.target);
    if (cost === null) continue;
    const value = interpolateKeys(track.keys, frame);
    if (value === null) continue;
    const target = track.target;
    if (target.kind === 'colour') {
      if (document.colours.slots[target.slot] === undefined) continue;
      const entry = (overlay.colours[target.slot] ??= {});
      if (target.channel === 'rgb') {
        if (typeof value === 'number') continue;
        entry.rgb = [
          clampTrackValue(target, value[0]),
          clampTrackValue(target, value[1]),
          clampTrackValue(target, value[2]),
        ];
      } else {
        if (typeof value !== 'number') continue;
        (entry.attributes ??= {})[target.channel] = clampTrackValue(target, value);
      }
      classes.add(cost);
      continue;
    }
    if (typeof value !== 'number') continue;
    const clamped = clampTrackValue(target, value);
    if (target.index === undefined) {
      settingsOut[target.id] = clamped;
    } else {
      const base = (settingsOut[target.id] ??
        (document.settings as unknown as Record<string, unknown>)[target.id]) as
        number[] | undefined;
      if (!Array.isArray(base)) continue;
      const next = [...base];
      next[target.index] = clamped;
      settingsOut[target.id] = next;
    }
    classes.add(cost);
  }
  return overlay;
}

/** The kernel-class settings of an overlay (what `setColorMapsOverride` must see). */
export function kernelSettings(
  document: SceneDocument,
  overlay: TrackOverlay,
): Partial<SceneSettings> {
  const out: Record<string, unknown> = {};
  for (const [id, value] of Object.entries(overlay.settings)) {
    const cost = animateClassOf(id);
    if (cost !== null && KERNEL_CLASSES.includes(cost)) out[id] = value;
  }
  if (('sun_azimuth' in out || 'sun_declination' in out) && document.settings.sun_from_time !== 0) {
    // A keyed sun angle is a manual direction: the Light screen's rule switches
    // "sun from date and time" off.
    out.sun_from_time = 0;
  }
  return out as Partial<SceneSettings>;
}

/** The document with an overlay applied (everything else is shared). */
export function applyOverlay(document: SceneDocument, overlay: TrackOverlay): SceneDocument {
  if (overlayIsEmpty(overlay)) return document;
  let colours = document.colours;
  const changed = Object.entries(overlay.colours).filter(
    ([slot]) => document.colours.slots[Number(slot)],
  );
  if (changed.length > 0) {
    const slots = document.colours.slots.slice();
    for (const [key, change] of changed) {
      const base = slots[Number(key)]!;
      slots[Number(key)] = {
        rgb: change.rgb ? [change.rgb[0], change.rgb[1], change.rgb[2]] : base.rgb,
        attributes: { ...base.attributes, ...change.attributes },
      };
    }
    colours = { ...document.colours, slots };
  }
  const settings = { ...document.settings, ...structuredClone(overlay.settings) };
  if ('sun_azimuth' in overlay.settings || 'sun_declination' in overlay.settings) {
    settings.sun_from_time = 0;
  }
  return { ...document, settings, colours };
}

/** The document as it looks at `frame` (the same function the export and the scrubber use). */
export function withTrackValues(document: SceneDocument, frame: number): SceneDocument {
  return applyOverlay(document, evaluateTracks(document, frame));
}

// --- cost estimate ----------------------------------------------------------

/**
 * Rough seconds one kernel re-derivation of each class costs per million grid
 * cells. These are planning numbers for the pre-export warning, not
 * measurements: the shade map is a ray march, the colour map a per-cell pass,
 * the tree map a placement and shade-stamp pass.
 */
export const KERNEL_SECONDS_PER_MCELL: Readonly<Record<string, number>> = {
  colour: 0.15,
  shade: 0.3,
  trees: 0.5,
};

export interface TrackCostEstimate {
  /** Kernel classes in use, in `shade`, `colour`, `trees` order. */
  classes: AnimateClass[];
  /** Frames that re-derive maps (frames where a kernel value changes, upper bound: all). */
  kernelFrames: number;
  /** Extra seconds the kernel recomputes add to the export. */
  extraSeconds: number;
}

/**
 * The extra export time kernel-class tracks add: one recompute per class per
 * frame over the frames being rendered. Zero when only free tracks are active.
 */
export function estimateTrackCost(
  document: Pick<SceneDocument, 'animation'>,
  frames: number,
  gridCells: number,
): TrackCostEstimate {
  const used = new Set<AnimateClass>();
  for (const track of document.animation?.tracks ?? []) {
    if (!track.enabled || track.keys.length === 0) continue;
    const cost = trackCost(track.target);
    if (cost !== null && cost !== 'slot' && KERNEL_CLASSES.includes(cost)) used.add(cost);
  }
  const classes = KERNEL_CLASSES.filter((cost) => used.has(cost));
  if (classes.length === 0 || frames <= 0) return { classes, kernelFrames: 0, extraSeconds: 0 };
  const mcells = Math.max(0, gridCells) / 1e6;
  let perFrame = 0;
  for (const cost of classes) perFrame += (KERNEL_SECONDS_PER_MCELL[cost] ?? 0) * mcells;
  return { classes, kernelFrames: frames, extraSeconds: perFrame * frames };
}

/** `4 min 12 s`, `38 s` for the warning text. */
export function formatSeconds(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  if (total < 60) return `${total} s`;
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  if (minutes < 60) return `${minutes} min ${rest} s`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/** True for an attribute channel name. */
export function isAttributeChannel(value: string): value is AttributeKey {
  return (ATTRIBUTE_KEYS as readonly string[]).includes(value);
}

/** Tracks whose keys sit beyond `frameCount - 1` (shown greyed; kept, never deleted). */
export function outOfRangeKeys(track: AnimationTrack, frameCount: number): number {
  return track.keys.filter((key) => key.frame > Math.max(0, frameCount - 1)).length;
}
