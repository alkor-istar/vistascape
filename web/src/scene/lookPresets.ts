/**
 * Look presets (U7): bundled looks, user looks, `.vslook` files, and how a
 * look is applied to a document.
 *
 * A look sets a fixed subset of settings (`LOOK_SETTING_IDS`: lighting, sky,
 * haze, clouds, colouring lines, the HDR grade) and may write slot colours and
 * attribute bytes. Slot writes skip slots listed in `document.materials.locked`.
 *
 * Applying a look is one `store.update`, so it is one undo step. The same
 * recipe is what the transient override (`render/lookOverride.ts`) shows on a
 * copy (`documentWithLook`), so a hover previews exactly what a click commits.
 */
import lookData from './lookPresets.json';
import { migrateLookPreset, type LookPreset, type LookSlot, type SceneDocument } from './document';
import { ATTRIBUTE_KEYS, COLOR_SLOTS, type SceneSettings } from './schema.gen';
import { useSceneStore } from './store';

export type { LookPreset, LookSlot } from './document';

/** The settings a look may carry. Camera, terrain and image output are never part of one. */
export const LOOK_SETTING_IDS = [
  'sun_from_time',
  'sun_azimuth',
  'sun_declination',
  'auto_exposure',
  'exposure',
  'contrast',
  'shadows',
  'lighting_roughness',
  'sun_size',
  'sky',
  'horizon',
  'haze',
  'clouds',
  'cloud_coverage',
  'cloud_sharpness',
  'cloud_altitude',
  'cloud_edge_brightness',
  'cloud_size',
  'cloud_thickness',
  'cloud_density',
  'tree_line',
  'snow_line',
  'sky_model',
  'atmosphere',
  'exposure_ev',
  'tone_curve',
  'bloom',
  'shadow_softness',
  'water_clarity',
  'water_foam',
] as const satisfies readonly (keyof SceneSettings)[];

export type LookSettingId = (typeof LOOK_SETTING_IDS)[number];

const LOOK_SETTING_SET: ReadonlySet<string> = new Set(LOOK_SETTING_IDS);

/** The bundled looks. */
export const BUILTIN_LOOKS: readonly LookPreset[] = (
  lookData as { presets: unknown[] }
).presets.flatMap((raw) => {
  const preset = migrateLookPreset(raw);
  return preset ? [preset] : [];
});

export function builtinLook(id: string): LookPreset | undefined {
  return BUILTIN_LOOKS.find((look) => look.id === id);
}

/** The settings of a look restricted to the ones a look may carry. */
export function lookSettings(look: LookPreset): Partial<SceneSettings> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(look.settings)) {
    if (LOOK_SETTING_SET.has(key)) out[key] = value;
  }
  return out as Partial<SceneSettings>;
}

/**
 * Write a look onto a document draft: settings (a manual sun clears "sun from
 * time", like the Light screen), then slot colours and attributes except the
 * locked slots. Returns the slots written.
 */
export function applyLookToDraft(
  draft: SceneDocument,
  look: LookPreset,
  locked: ReadonlySet<number> = new Set(draft.materials?.locked ?? []),
): number[] {
  const settings = lookSettings(look);
  Object.assign(draft.settings, structuredClone(settings));
  const manualSun = 'sun_azimuth' in settings || 'sun_declination' in settings;
  if (manualSun && !('sun_from_time' in settings)) draft.settings.sun_from_time = 0;
  const written: number[] = [];
  for (const [key, change] of Object.entries(look.colours ?? {})) {
    const slot = Number(key);
    const entry = draft.colours.slots[slot];
    if (!entry || locked.has(slot)) continue;
    if (change.rgb) entry.rgb = [change.rgb[0], change.rgb[1], change.rgb[2]];
    for (const attribute of ATTRIBUTE_KEYS) {
      const value = change.attributes?.[attribute];
      if (value !== undefined) entry.attributes[attribute] = value;
    }
    written.push(slot);
  }
  return written;
}

/** Apply a look to the open scene as one undo step. */
export function applyLook(
  look: LookPreset,
  store: Pick<typeof useSceneStore, 'getState'> = useSceneStore,
): void {
  store.getState().update((draft) => {
    applyLookToDraft(draft, look);
    draft.looks = { ...draft.looks, active: look.id };
  });
}

/**
 * Capture the open scene's look: every look setting plus the catalogue slots'
 * colours and attributes. Slots in `skip` (locked ones) are left out.
 */
export function captureLook(
  document: SceneDocument,
  id: string,
  label: string,
  skip: ReadonlySet<number> = new Set(),
): LookPreset {
  const settings: Record<string, unknown> = {};
  for (const key of LOOK_SETTING_IDS) settings[key] = structuredClone(document.settings[key]);
  const colours: Record<string, LookSlot> = {};
  for (const row of COLOR_SLOTS) {
    const entry = document.colours.slots[row.slot];
    if (!entry || skip.has(row.slot)) continue;
    colours[String(row.slot)] = {
      rgb: [entry.rgb[0], entry.rgb[1], entry.rgb[2]],
      attributes: { ...entry.attributes },
    };
  }
  return { id, label, settings: settings as Partial<SceneSettings>, colours };
}

/** A copy of the scene with the look applied (what the renderer previews). */
export function documentWithLook(document: SceneDocument, look: LookPreset): SceneDocument {
  const settings = lookSettings(look);
  const manualSun = 'sun_azimuth' in settings || 'sun_declination' in settings;
  const locked = new Set(document.materials?.locked ?? []);
  let colours = document.colours;
  const changes = Object.entries(look.colours ?? {}).filter(
    ([key]) => !locked.has(Number(key)) && document.colours.slots[Number(key)],
  );
  if (changes.length > 0) {
    const slots = document.colours.slots.slice();
    for (const [key, change] of changes) {
      const base = slots[Number(key)]!;
      slots[Number(key)] = {
        rgb: change.rgb ? [change.rgb[0], change.rgb[1], change.rgb[2]] : base.rgb,
        attributes: { ...base.attributes, ...change.attributes },
      };
    }
    colours = { ...document.colours, slots };
  }
  return {
    ...document,
    settings: {
      ...document.settings,
      ...structuredClone(settings),
      ...(manualSun && !('sun_from_time' in settings) ? { sun_from_time: 0 } : {}),
    },
    colours,
  };
}

/** The settings a look changes relative to a document. */
export function lookChanges(
  document: SceneDocument,
  look: LookPreset,
): { id: string; before: unknown; after: unknown }[] {
  const out: { id: string; before: unknown; after: unknown }[] = [];
  for (const [id, after] of Object.entries(lookSettings(look))) {
    const before = (document.settings as unknown as Record<string, unknown>)[id];
    if (JSON.stringify(before) !== JSON.stringify(after)) out.push({ id, before, after });
  }
  return out;
}

// --- .vslook files --------------------------------------------------------------

export const VSLOOK_FORMAT = 'vistascape-look/1';

/** The text of a `.vslook` file (JSON). */
export function serializeVsLook(looks: readonly LookPreset[]): string {
  return JSON.stringify({ format: VSLOOK_FORMAT, looks }, null, 2);
}

/** Parse a `.vslook` file. Throws a readable error for anything else. */
export function parseVsLook(text: string): LookPreset[] {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('This is not a look file (it is not valid JSON).');
  }
  const value = raw as { format?: unknown; looks?: unknown; look?: unknown } | null;
  if (!value || typeof value !== 'object' || value.format !== VSLOOK_FORMAT) {
    throw new Error('This is not a VistaScape look file.');
  }
  const entries: unknown[] = Array.isArray(value.looks)
    ? value.looks
    : value.look
      ? [value.look]
      : [];
  const looks = entries.flatMap((entry) => {
    const look = migrateLookPreset(entry);
    return look ? [look] : [];
  });
  if (looks.length === 0) throw new Error('The look file contains no usable looks.');
  return looks;
}

/** A unique id for a user look named `label` among `taken`. */
export function uniqueLookId(label: string, taken: ReadonlySet<string>): string {
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  const base = `user-${slug || 'look'}`;
  let id = base;
  for (let n = 2; taken.has(id); n += 1) id = `${base}-${n}`;
  return id;
}
