/**
 * Generate the scene schema from the parameter catalog:
 *
 *  - `src/scene/schema.gen.ts`      — runtime types, defaults and field rows the
 *    document/codec/worker/script interpreter need.
 *  - `src/scene/schema.meta.gen.ts` — the colour-slot labels the editor loads
 *    lazily.
 *  - the "Port settings" section of `docs/parameters.md` (between the
 *    `BEGIN/END GENERATED port-settings` markers) — every `PORT_SETTINGS` row,
 *    by group.
 *
 * Sources:
 *  - `docs/parameters.json`              — the scene schema
 *  - `src/scene/script/commandTable.json` — the `.SCR` command names
 *
 * Regenerate with `npm run gen`.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { format, resolveConfig } from 'prettier';

const WEB_ROOT = fileURLToPath(new URL('..', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const OUT_FILE = fileURLToPath(new URL('../src/scene/schema.gen.ts', import.meta.url));
const META_OUT_FILE = fileURLToPath(new URL('../src/scene/schema.meta.gen.ts', import.meta.url));
const PALETTE_OUT_FILE = fileURLToPath(
  new URL('../src/scene/schema.palette.gen.ts', import.meta.url),
);
const PARAMETERS_DOC = fileURLToPath(new URL('../../docs/parameters.md', import.meta.url));

/** What animating a setting costs per frame (see {@link CatalogParameter.animate}). */
export const ANIMATE_CLASSES = ['uniform', 'shade', 'colour', 'trees'] as const;
export type AnimateClass = (typeof ANIMATE_CLASSES)[number];

/** A row of `docs/parameters.json`. */
export interface CatalogParameter {
  id: string;
  label: string;
  group: string;
  /** Screen id (`screens/index.ts`) a *setting* row is edited on; the palette jumps there. */
  screen?: string;
  /**
   * Keyframe cost class (usability plan U8): `uniform` costs nothing per frame,
   * `shade` / `colour` / `trees` re-derive a kernel map per frame, absent means
   * the setting cannot be animated.
   */
  animate?: AnimateClass;
  kind: 'setting' | 'derived' | 'constant' | 'ui' | 'format' | 'unused' | 'dropped';
  unit: string | null;
  range: string | null;
  effect: string;
  notes: string | null;
  script: string[];
  v4s: { key: string; offset: string; type: string }[] | null;
  default: unknown;
}

/** A row of `docs/parameters.json` → `colors`. */
export interface CatalogColor {
  slot: string;
  name: string;
  /** Colors dialog page; null for slots with no button. */
  page: string | null;
  button: string | null;
  script: string[];
  default: number[];
  default_attributes: Record<string, number>;
}

/** A row of `src/scene/script/commandTable.json`. */
export interface CatalogCommand {
  names: string[];
  truncatesToInt: boolean;
}

export interface ParametersJson {
  parameters: CatalogParameter[];
  colors: CatalogColor[];
  actions: Record<string, string>;
}

interface Inputs {
  parameters: ParametersJson;
  commands: CatalogCommand[];
}

/** The catalogue group of the Enhanced-only realism settings. */
export const ENHANCED_REALISM_GROUP = 'Enhanced realism';

/**
 * What every {@link ENHANCED_REALISM_GROUP} row's `notes` starts with, as the
 * `smooth_shading` row does ("Enhanced features only: the renderer ignores the
 * setting when Enhanced is off.").
 */
export const ENHANCED_ONLY_NOTE = 'Enhanced features only';

/**
 * Groups the application adds after the legacy catalog's own groups, in
 * display order. A `PORT_SETTINGS` row names either a catalog group (from
 * `docs/parameters.json`) or one of these; `checkPortSettings` refuses
 * anything else. A group with no rows yet is simply not shown.
 */
export const PORT_GROUPS: readonly { name: string; intro: string }[] = [
  {
    name: ENHANCED_REALISM_GROUP,
    intro:
      'Settings of the Enhanced realism features (erosion, sky, lighting, materials, water, vegetation, clouds). Classic rendering ignores them, and a `.V4S` export does not write them.',
  },
];

/**
 * Settings the application adds that the legacy catalog has no row for.
 *
 * They are part of the scene document but have no `.V4S` header field, script
 * command or legacy screen control, so they appear only in `SceneSettings`,
 * `SCENE_DEFAULTS`, `SETTING_ROWS` and the generated "Port settings" section of
 * `docs/parameters.md`.
 *
 * ## Adding a setting
 *
 * Append a row: `kind: 'setting'`, `v4s: null`, `script: []`, a `default`
 * (number, string or array of those), and a `group`. An Enhanced realism
 * feature uses `group: ENHANCED_REALISM_GROUP` and a `notes` that starts with
 * {@link ENHANCED_ONLY_NOTE}. Then run `npm run gen`: `migrateDocument` fills
 * the new key from `SCENE_DEFAULTS` in older documents, and `.V4S` round-trips
 * are unaffected.
 */
export const PORT_SETTINGS: readonly CatalogParameter[] = [
  {
    id: 'image_supersample',
    label: 'Supersampling',
    group: 'Image and output',
    screen: 'image',
    kind: 'setting',
    unit: null,
    range: '1 / 2 / 4',
    effect:
      'Final-render supersampling factor: the image is rendered at width×factor by height×factor and box-downsampled back. 1 = off.',
    notes: null,
    script: [],
    v4s: null,
    default: 1,
  },
  {
    id: 'smooth_shading',
    label: 'Smooth shading',
    group: 'Texture and quality',
    screen: 'terrain',
    kind: 'setting',
    unit: null,
    range: '0/1',
    effect:
      "Shades the terrain from smooth per-vertex normals (the displaced mesh's averaged facets) instead of the flat per-facet shading, at every subdivision level.",
    notes: 'Enhanced features only: the renderer ignores the flag when Enhanced is off.',
    script: [],
    v4s: null,
    default: 0,
  },
  {
    id: 'background_placement',
    label: 'Background placement',
    group: 'Image and output',
    screen: 'image',
    kind: 'setting',
    unit: 'px, px, ×, ×',
    range: 'x/y -8192…8192 px; scale 0.05…100',
    effect:
      'Background overlay placement [x, y, scaleX, scaleY]: x/y are the image top-left corner in output pixels (0, 0 = the render top-left), scaleX/scaleY scale the image so 1.00 spans the full output width/height. The image is sampled nearest-neighbour, never tiled.',
    notes:
      'Port addition: the renderer copies the image 1:1 from the top-left; the port scales it to the image size. The letterboxed preview frames the overlay against the image size too, so preview placement matches the render.',
    script: [],
    v4s: null,
    default: [0, 0, 1, 1],
  },
  {
    id: 'foreground_placement',
    label: 'Foreground placement',
    group: 'Image and output',
    screen: 'image',
    kind: 'setting',
    unit: 'px, px, ×, ×',
    range: 'x/y -8192…8192 px; scale 0.05…100',
    effect:
      'Foreground overlay placement [x, y, scaleX, scaleY]: x/y are the image top-left corner in output pixels (0, 0 = the render top-left), scaleX/scaleY scale the image so 1.00 spans the full output width/height. The image is sampled nearest-neighbour, never tiled.',
    notes:
      'Port addition: the renderer copies the image 1:1 from the top-left; the port scales it to the image size. The letterboxed preview frames the overlay against the image size too, so preview placement matches the render.',
    script: [],
    v4s: null,
    default: [0, 0, 1, 1],
  },
  {
    id: 'sun_from_time',
    label: 'Sun from date and time',
    group: ENHANCED_REALISM_GROUP,
    screen: 'light',
    kind: 'setting',
    unit: null,
    range: '0/1',
    effect:
      'When on, `sun_azimuth` and `sun_declination` are computed from the date, time, time zone and location below, and rewritten together whenever one of them changes. A sun below the horizon is clamped to declination 0.',
    notes:
      'Enhanced features only: the stored sun angles are what Classic rendering and a `.V4S` export use, so they see the computed sun.',
    script: [],
    v4s: null,
    default: 0,
  },
  {
    id: 'sun_datetime',
    label: 'Sun date and time',
    group: ENHANCED_REALISM_GROUP,
    screen: 'light',
    kind: 'setting',
    unit: 'Y, M, D, h, m',
    range: 'year 1800…2200; local civil time',
    effect: 'Local date and time [year, month, day, hour, minute] of the computed sun.',
    notes:
      'Enhanced features only: the stored sun angles are what Classic rendering and a `.V4S` export use, so they see the computed sun.',
    script: [],
    v4s: null,
    default: [2026, 6, 21, 12, 0],
  },
  {
    id: 'utc_offset_h',
    label: 'UTC offset',
    group: ENHANCED_REALISM_GROUP,
    screen: 'light',
    kind: 'setting',
    unit: 'h',
    range: '-12…14',
    effect:
      'Time-zone offset of the local time, in hours east of UTC (fractions allowed, e.g. 5.5). Daylight saving is part of the offset.',
    notes:
      'Enhanced features only: the stored sun angles are what Classic rendering and a `.V4S` export use, so they see the computed sun.',
    script: [],
    v4s: null,
    default: 0,
  },
  {
    id: 'geo_location',
    label: 'Geographic location',
    group: ENHANCED_REALISM_GROUP,
    screen: 'light',
    kind: 'setting',
    unit: 'deg, deg',
    range: 'latitude -90…90 (north positive); longitude -180…180 (east positive)',
    effect: 'Observer [latitude, longitude] for the computed sun.',
    notes:
      'Enhanced features only: the stored sun angles are what Classic rendering and a `.V4S` export use, so they see the computed sun.',
    script: [],
    v4s: null,
    default: [40, 0],
  },
  {
    id: 'sky_model',
    label: 'Sky model',
    group: ENHANCED_REALISM_GROUP,
    screen: 'sky',
    kind: 'setting',
    unit: null,
    range: '0 = slot sky, 1 = physical',
    effect:
      'Which model colours the sky dome, the aerial perspective and the sun. 0 keeps the colour-slot sky; 1 uses the physically based atmosphere (Rayleigh, Mie and ozone, with multiple scattering), which also reddens the sun light near the horizon. The haze colour slot tints the aerosol (Mie) scattering.',
    notes:
      'Enhanced features only: Classic rendering, and Enhanced with the physical-sky feature off, always use the slot sky.',
    script: [],
    v4s: null,
    default: 0,
  },
  {
    id: 'atmosphere',
    label: 'Atmosphere',
    group: ENHANCED_REALISM_GROUP,
    screen: 'sky',
    kind: 'setting',
    unit: 'scale, density, g, scale, albedo',
    range: 'Rayleigh 0…10; aerosol 0…50; Mie g -0.99…0.99; ozone 0…10; albedo 0…1',
    effect:
      'Physical sky atmosphere [Rayleigh scale, aerosol (Mie) density, Mie anisotropy g, ozone scale, ground albedo]. 1, 1, 0.8, 1, 0.3 is a clear Earth sky; raise the aerosol density for haze, lower the Rayleigh scale for a paler sky.',
    notes: 'Enhanced features only: used when the sky model is physical.',
    script: [],
    v4s: null,
    default: [1, 1, 0.8, 1, 0.3],
  },
  {
    id: 'exposure_ev',
    label: 'Exposure (EV)',
    group: ENHANCED_REALISM_GROUP,
    screen: 'light',
    animate: 'uniform',
    kind: 'setting',
    unit: 'EV',
    range: '-6…+6',
    effect:
      'Exposure offset of the HDR pipeline, in stops: the linear frame is scaled by 2^EV before the tone curve. It adds to the Exposure / Auto exposure gain, which still applies; 0 leaves the picture as lit.',
    notes:
      'Enhanced features only: read by the HDR resolve pass; Classic rendering and the tone-mapped fallback (no half-float render targets) ignore it.',
    script: [],
    v4s: null,
    default: 0,
  },
  {
    id: 'tone_curve',
    label: 'Tone curve',
    group: ENHANCED_REALISM_GROUP,
    screen: 'light',
    animate: 'uniform',
    kind: 'setting',
    unit: null,
    range: '0 = knee / 1 = AgX / 2 = ACES',
    effect:
      "The HDR pipeline's tone curve, applied to linear light after the exposure: 0 the soft highlight knee (linear up to 0.92, white at 2.0), 1 AgX (a filmic curve that desaturates bright highlights toward white), 2 ACES (the Hill fit of the ACES film look, more contrast and saturation).",
    notes:
      'Enhanced features only: read by the HDR resolve pass; Classic rendering and the tone-mapped fallback (no half-float render targets) ignore it.',
    script: [],
    v4s: null,
    default: 1,
  },
  {
    id: 'bloom',
    label: 'Bloom',
    group: ENHANCED_REALISM_GROUP,
    screen: 'light',
    animate: 'uniform',
    kind: 'setting',
    unit: 'fraction, linear level, spread',
    range: 'intensity 0…1; threshold 0…16; radius 0…8',
    effect:
      'HDR bloom [intensity, threshold, radius]: intensity is the fraction of the blurred light mixed into the picture (0 turns bloom off; 0.04 is a subtle lens glow); threshold is the exposed linear level below which light does not bloom (0 lets all light bloom, which keeps the total brightness unchanged); radius weights the wide halo against the tight glow (0 tight, 1 balanced, larger wider). Colour slots with a flare intensity glow into the bloom while Flare effects is on.',
    notes:
      'Enhanced features only: read by the HDR resolve pass; replaces the per-slot flare pass there. Classic rendering and the tone-mapped fallback (no half-float render targets) ignore it.',
    script: [],
    v4s: null,
    default: [0.04, 0, 1],
  },
  {
    id: 'progressive_samples',
    label: 'Progressive passes',
    group: ENHANCED_REALISM_GROUP,
    screen: 'image',
    kind: 'setting',
    unit: 'passes',
    range: '1…256',
    effect:
      'Progressive final render: each tile is drawn this many times with a different sub-pixel offset, lens point (Depth of field) and point on the sun disc (soft shadow edges), and the passes are averaged in linear light. 1 is the ordinary render; 8–16 smooths edges, 32 or more is needed for a strong depth of field. The render takes about this many times as long.',
    notes:
      'Enhanced features only: needs the HDR pipeline (half-float render targets); Classic rendering, the preview and the tone-mapped fallback ignore it. The device quality tier caps the count (16 low, 64 mid, 256 high). Complements Supersampling: the passes jitter within each supersampled pixel.',
    script: [],
    v4s: null,
    default: 1,
  },
  {
    id: 'dof',
    label: 'Depth of field',
    group: ENHANCED_REALISM_GROUP,
    screen: 'image',
    animate: 'uniform',
    kind: 'setting',
    unit: 'm, m',
    range: 'aperture 0…1000 m; focus distance ≥ 1 m',
    effect:
      'Thin-lens depth of field [aperture, focus distance]: aperture is the lens diameter in metres (0 is a pinhole, everything sharp; a few metres blur the foreground of a landscape, tens of metres give a miniature look); focus distance is how far along the view axis the plane in focus lies.',
    notes:
      'Enhanced features only: applied by the progressive passes, so it needs Progressive passes above 1 (the blur is the average of the passes). Classic rendering and the preview ignore it.',
    script: [],
    v4s: null,
    default: [0, 1000],
  },
  {
    id: 'surface_smoothness',
    label: 'Surface smoothness',
    group: ENHANCED_REALISM_GROUP,
    screen: 'terrain',
    kind: 'setting',
    unit: null,
    range: '0…1 each',
    effect:
      'Smooth terrain surface [smoothness, peak sharpness, steep-face damping]: smoothness blends the linear sub-cell surface (0) with a monotone bicubic through the grid heights (1); peak sharpness rounds peaks and ridges (0) or keeps a sharp crest at the grid sample (1); steep-face damping scales down the subdivision z kicks on faces steeper than 30° (full at 55°).',
    notes:
      'Enhanced features only: the renderer ignores the setting when Enhanced is off. Every grid height is kept exactly and the surface never rises above or dips below the corners of its cell. Smooth shading is implied while the surface is on.',
    script: [],
    v4s: null,
    default: [1, 0.5, 0.5],
  },
  {
    id: 'water_clarity',
    label: 'Water clarity',
    group: ENHANCED_REALISM_GROUP,
    screen: 'water',
    animate: 'uniform',
    kind: 'setting',
    unit: 'm',
    range: '0.5…100',
    effect:
      'How deep you can see into the sea: the Beer–Lambert absorption is scaled so that light going down and back up through this depth keeps 1/e of its strength (averaged over red, green and blue). The water colour slot sets the tint: channels it is dark in are absorbed faster, and the beach colour shows through as the bottom in the shallows. The depth comes from the terrain below the sea level; lakes made by the water tools have no recorded depth and use the water colour.',
    notes:
      'Enhanced features only: used by the water-shading feature; Classic rendering and a `.V4S` export ignore it.',
    script: [],
    v4s: null,
    default: 8,
  },
  {
    id: 'water_foam',
    label: 'Water foam',
    group: ENHANCED_REALISM_GROUP,
    screen: 'water',
    animate: 'uniform',
    kind: 'setting',
    unit: null,
    range: '0…1',
    effect:
      'Amount of white foam along the shoreline, where the water is less than about 2 m deep. With FFT waves the foam gathers on the wave crests. 0 turns the foam off.',
    notes:
      'Enhanced features only: used by the water-shading feature; Classic rendering and a `.V4S` export ignore it.',
    script: [],
    v4s: null,
    default: 0.5,
  },
  {
    id: 'wave_spectrum',
    label: 'Wave spectrum',
    group: ENHANCED_REALISM_GROUP,
    screen: 'water',
    animate: 'uniform',
    kind: 'setting',
    unit: '×, ×, m/s, km',
    range: 'amplitude 0…10; choppiness 0…3; wind 0.5…40 m/s; fetch 1…1000 km',
    effect:
      'FFT ocean waves [amplitude, choppiness, wind speed, fetch]: a JONSWAP wind-sea spectrum for the wind speed and the distance it has blown over open water (fetch), scaled by the amplitude. Choppiness sharpens the crests (0 = rounded swell). The waves come from the Wave direction like the classic waves, animate with the wave phase, and tile every 256 m. The Waves switch turns them off with the classic waves.',
    notes:
      'Enhanced features only: used by the FFT-waves feature; Classic rendering and a `.V4S` export ignore it. The random phases come from the random seed.',
    script: [],
    v4s: null,
    default: [1, 1, 8, 50],
  },
  {
    id: 'tree_ecology',
    label: 'Tree ecology',
    group: ENHANCED_REALISM_GROUP,
    screen: 'tree',
    kind: 'setting',
    unit: '×, deg, ×',
    range: 'moisture weight 0…1; max slope 1…90 deg; aspect bias -1…1',
    effect:
      'Ecological tree placement [moisture weight, max slope, aspect bias]: each forest cell keeps its tree with a probability scaled by how suitable the ground is. Moisture weight thins trees on dry ground (ridges, convex slopes) using the terrain analysis wetness, 0 ignores it; trees thin out on slopes steeper than half the max slope and vanish at it (90 turns the slope term off); a positive aspect bias favours north-facing slopes (thins the south-facing ones), a negative one the reverse. Trees also thin toward the top of the forest band. The density settings still set the overall number of trees, scaled by the mean suitability.',
    notes:
      'Enhanced features only: used by ecological placement, which needs Poisson tree placement; Classic placement and a `.V4S` export ignore it. Placement is deterministic for a given random seed.',
    script: [],
    v4s: null,
    default: [0.6, 40, 0.2],
  },
  {
    id: 'wind',
    label: 'Wind',
    group: ENHANCED_REALISM_GROUP,
    screen: 'tree',
    animate: 'uniform',
    kind: 'setting',
    unit: 'm/s, deg, ×',
    range: 'speed 0…40 m/s; direction 0…360 deg; gust 0…1',
    effect:
      'Wind that sways the trees [speed, direction, gust]: the crown bends downwind with the square of the height up the tree and oscillates with a per-tree phase; gust adds slow gusts that travel across the landscape. Direction is where the wind blows toward, counter-clockwise from north like the sun azimuth. 0 speed keeps the trees still. Still renders show the trees at time 0; animation frames advance the time by one frame each.',
    notes:
      'Enhanced features only: used by the tree-wind feature; Classic rendering and a `.V4S` export ignore it.',
    script: [],
    v4s: null,
    default: [4, 45, 0.3],
  },
  {
    id: 'shadow_softness',
    label: 'Shadow softness',
    group: ENHANCED_REALISM_GROUP,
    screen: 'light',
    animate: 'uniform',
    kind: 'setting',
    unit: '×',
    range: '0…8',
    effect:
      'Width of the soft edge (penumbra) of the sun shadows, as a multiple of the real sun disc (0.27° radius). A shadow sharpens where the caster is close to the ground and widens further away from it. 0 gives hard-edged shadows; the far-field shadow past the shadow maps is softened by the same amount.',
    notes:
      'Enhanced features only: used by the cascaded-shadows feature; Classic rendering and a `.V4S` export ignore it.',
    script: [],
    v4s: null,
    default: 1,
  },
  {
    id: 'material_rules',
    label: 'Material rules',
    group: ENHANCED_REALISM_GROUP,
    screen: 'terrain',
    kind: 'setting',
    unit: '°, elevation, °, ×, 1/m, index, index, m, °, ×, ×, ×, slot',
    range:
      'cliff blend 0…45°; snow blend ≥ 0; snow max slope 0…90°; sediment 0…1; concavity > 0; wetness 0…30; deposition > 0; sediment max slope 0…90°; wet darkening 0…1; height blend 0…1; normal strength 0…4; sediment slot 0…255',
    effect:
      "Material splatting rules, 13 numbers: [cliff blend, snow blend, snow max slope, sediment amount, sediment concavity, wetness low, wetness high, deposition full, sediment max slope, wet darkening, height blend, normal strength, sediment slot]. The terrain blends up to four colour slots instead of picking one: the zone band, the cliff slot (fading in over ±cliff blend degrees around the cliff angle), the snow band (over ±snow blend around the snow line, fading out on slopes steeper than snow max slope; 90 keeps snow on any slope) and the sediment slot, which collects in concave ground (mean curvature reaching the concavity value), wet ground (wetness index from wetness low to wetness high) and erosion deposits (deposition full metres), fading out on slopes steeper than sediment max slope. Wet ground darkens by up to wet darkening. Height blend sharpens the boundaries with the textures' relief (0 = smooth linear blend); normal strength scales the textures' relief normals (0 = flat). With both blends at 0 and sediment 0 the layers reproduce the Classic slot choice.",
    notes:
      'Enhanced features only: used by the material-splatting feature; Classic rendering and a `.V4S` export ignore it. Sediment, wetness and deposition need the terrain analysis (computed automatically while the feature is on).',
    script: [],
    v4s: null,
    default: [4, 15, 90, 0.6, 0.004, 10, 16, 0.5, 25, 0.25, 0.2, 0.6, 38],
  },
  {
    id: 'cloud_thickness',
    label: 'Cloud thickness',
    group: ENHANCED_REALISM_GROUP,
    screen: 'sky',
    animate: 'uniform',
    kind: 'setting',
    unit: 'm',
    range: '0…10000',
    effect:
      'Depth of the volumetric cloud layer above the Cloud altitude, in metres. The clouds are ray-marched through this slab: the cloud pattern (with Cloud coverage and Cloud edge sharpness, exactly as the flat layer uses them) says where clouds are, a tiling 3D noise shapes them, and they are lit by the sun (with forward scattering and self-shadowing) and the sky. Thicker cover grows taller. The clouds also cast soft shadows on the terrain. 0 draws the flat cloud layer instead.',
    notes:
      'Enhanced features only: used by the volumetric-clouds feature; Classic rendering and a `.V4S` export ignore it and draw the flat layer.',
    script: [],
    v4s: null,
    default: 1500,
  },
  {
    id: 'cloud_density',
    label: 'Cloud density',
    group: ENHANCED_REALISM_GROUP,
    screen: 'sky',
    animate: 'uniform',
    kind: 'setting',
    unit: '×',
    range: '0.05…10',
    effect:
      'Optical density of the volumetric clouds: scales the extinction (1 = 0.02 per metre in a cloud core, a fair-weather cumulus). Lower values give wispy, translucent clouds and paler shadows; higher values dense, dark-bottomed clouds.',
    notes:
      'Enhanced features only: used by the volumetric-clouds feature; Classic rendering and a `.V4S` export ignore it.',
    script: [],
    v4s: null,
    default: 1,
  },
];

/** Read the catalog files from the repo. */
export function readInputs(repoRoot = REPO_ROOT): Inputs {
  const parameters = JSON.parse(
    readFileSync(`${repoRoot}docs/parameters.json`, 'utf8'),
  ) as ParametersJson;
  const commands = JSON.parse(
    readFileSync(`${WEB_ROOT}src/scene/script/commandTable.json`, 'utf8'),
  ) as CatalogCommand[];
  return { parameters, commands };
}

// --- groups ----------------------------------------------------------------

/**
 * Every settings group in display order: the catalog's groups in the order
 * they first appear in `docs/parameters.json`, then {@link PORT_GROUPS}.
 */
export function settingGroups(parameters: ParametersJson): string[] {
  const groups: string[] = [];
  for (const row of parameters.parameters) {
    if (!groups.includes(row.group)) groups.push(row.group);
  }
  for (const group of PORT_GROUPS) {
    if (groups.includes(group.name)) {
      throw new Error(`port group "${group.name}" duplicates a catalog group`);
    }
    groups.push(group.name);
  }
  return groups;
}

/**
 * Validate the port rows against the catalog: unique new ids, setting rows
 * with no `.V4S` field or script command, a known group, and the Enhanced
 * note on every Enhanced realism row. Throws with the offending row id.
 */
export function checkPortSettings(
  parameters: ParametersJson,
  rows: readonly CatalogParameter[] = PORT_SETTINGS,
): void {
  const groups = new Set(settingGroups(parameters));
  const ids = new Set(parameters.parameters.map((row) => row.id));
  for (const row of rows) {
    const fail = (why: string): never => {
      throw new Error(`port setting ${row.id}: ${why}`);
    };
    if (ids.has(row.id)) fail('duplicates a catalog row or another port setting');
    ids.add(row.id);
    if (row.kind !== 'setting') fail(`kind must be 'setting' (got '${row.kind}')`);
    if (row.v4s !== null) fail('a port setting has no .V4S field (v4s: null)');
    if (row.script.length !== 0) fail('a port setting has no script command (script: [])');
    if (!groups.has(row.group)) {
      fail(`unknown group "${row.group}" (add it to PORT_GROUPS or use a catalog group)`);
    }
    if (row.group === ENHANCED_REALISM_GROUP && !row.notes?.startsWith(ENHANCED_ONLY_NOTE)) {
      fail(`notes must start with "${ENHANCED_ONLY_NOTE}"`);
    }
  }
}

// --- helpers ---------------------------------------------------------------

/** Escape a doc comment body so it cannot close the comment early. */
function doc(text: string): string {
  return text.replace(/\*\//g, '* /').replace(/\s+/g, ' ').trim();
}

/** TypeScript type of a catalog default value. */
function tsType(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'number') return 'number';
  if (typeof value === 'string') return 'string';
  if (Array.isArray(value)) return `[${value.map(tsType).join(', ')}]`;
  throw new Error(`unsupported default value ${JSON.stringify(value)}`);
}

/** Literal for a catalog default value. */
function tsValue(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '0';
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(tsValue).join(', ')}]`;
  throw new Error(`unsupported default value ${JSON.stringify(value)}`);
}

function v4sFields(p: CatalogParameter): string {
  if (!p.v4s || p.v4s.length === 0) return '[]';
  const items = p.v4s.map(
    (f) =>
      `{ key: ${JSON.stringify(f.key)}, offset: ${JSON.stringify(f.offset)}, type: ${JSON.stringify(
        f.type,
      )} }`,
  );
  return `[${items.join(', ')}]`;
}

/** The runtime fields of a catalog row (what the codec and scripts need). */
function runtimeRow(p: CatalogParameter): string {
  return `{
    id: ${JSON.stringify(p.id)},
    kind: ${JSON.stringify(p.kind)},
    v4s: ${v4sFields(p)},
    ${p.animate ? `animate: ${JSON.stringify(p.animate)},\n    ` : ''}default: ${tsValue(p.default)},
  }`;
}

// --- rendering -------------------------------------------------------------

/**
 * Render the runtime `schema.gen.ts` (unformatted; `generate` runs Prettier
 * over it). Everything here is needed by the document, codec, worker or script
 * interpreter; the human-readable catalog is in `renderMeta`.
 */
export function renderSchema({ parameters, commands }: Inputs): string {
  checkPortSettings(parameters);
  const settings = [...parameters.parameters.filter((p) => p.kind === 'setting'), ...PORT_SETTINGS];
  const derived = parameters.parameters.filter((p) => p.kind === 'derived');
  const out: string[] = [];

  out.push(`/**
 * Scene runtime schema — GENERATED by \`web/scripts/gen-schema.ts\`.
 *
 * Do not edit: run \`npm run gen\`.
 *
 * Rows of kind *setting* are the scene model (\`SceneSettings\`); *derived* rows
 * are recomputed by \`scene/derived.ts\`; *ui*, *format*, *unused* and *dropped*
 * rows are only needed to round-trip a file and live in the document's
 * \`importV4s\` block.
 */

/** One \`.V4S\` header field a parameter is stored in. */
export interface V4sFieldRef {
  key: string;
  offset: string;
  type: string;
}

/** Keyframe cost class of a setting (usability plan U8); absent: not animatable. */
export type AnimateClass = 'uniform' | 'shade' | 'colour' | 'trees';

/** One row of the parameter catalog. */
export interface ParameterRow {
  id: string;
  kind: 'setting' | 'derived' | 'constant' | 'ui' | 'format' | 'unused' | 'dropped';
  /** The \`.V4S\` header fields the row is stored in (empty for GUI-only rows). */
  v4s: readonly V4sFieldRef[];
  default: unknown;
  /** What keyframing a setting costs per frame; absent when it cannot be animated. */
  animate?: AnimateClass;
}

/** A row of kind *setting*: part of the scene document. */
export interface SettingRow extends ParameterRow {
  kind: 'setting';
}
`);

  // The settings interface.
  out.push(`/**
 * Every scene setting, keyed by catalog id. Units are in the doc comments;
 * defaults are in {@link SCENE_DEFAULTS}.
 */
export interface SceneSettings {`);
  for (const p of settings) {
    const unit = p.unit ? ` (${p.unit})` : '';
    out.push(`  /** ${doc(`${p.label}${unit} — ${p.effect}${p.notes ? ` ${p.notes}` : ''}`)} */`);
    out.push(`  ${p.id}: ${tsType(p.default)};`);
  }
  out.push('}\n');

  // Defaults.
  out.push('/** The compiled-in default scene (docs/parameters.md "Conventions"). */');
  out.push('export const SCENE_DEFAULTS: SceneSettings = {');
  for (const p of settings) {
    out.push(`  ${p.id}: ${tsValue(p.default)},`);
  }
  out.push('};\n');

  // Setting rows, keyed by settings key.
  out.push('/** Runtime metadata for every setting (V4S fields, default). */');
  out.push('export const SETTING_ROWS: { readonly [K in keyof SceneSettings]: SettingRow } = {');
  for (const p of settings) {
    out.push(`  ${p.id}: ${runtimeRow(p)},`);
  }
  out.push('};\n');

  // Derived rows.
  out.push('/** Rows of kind *derived*: recomputed by `scene/derived.ts`, never stored. */');
  out.push('export const DERIVED_ROWS: readonly ParameterRow[] = [');
  for (const p of derived) {
    out.push(`  ${runtimeRow(p)},`);
  }
  out.push('];\n');

  // Every catalog row (the SCR interpreter and the UI use the non-setting rows).
  out.push('/** Every catalog row, including the rows that only round-trip a file. */');
  out.push('export const PARAMETER_ROWS: readonly ParameterRow[] = [');
  for (const p of parameters.parameters) {
    out.push(`  ${runtimeRow(p)},`);
  }
  out.push('];\n');

  // Colours.
  out.push(`/** Runtime data of one material colour slot (docs/parameters.md "Colours"). */
export interface ColorSlotRow {
  /** Slot index in the 256-entry colour table (the Colors dialog button id). */
  slot: number;
  default: readonly [number, number, number];
  defaultAttributes: ColorAttributes;
}

/** The five attribute bytes of a colour slot (the Colors dialog Attributes page). */
export interface ColorAttributes {
  phong_intensity: number;
  phong_sharpness: number;
  flare_intensity: number;
  flare_radius: number;
  roughness: number;
}
`);
  const attributeKeys = Object.keys(parameters.colors[0]?.default_attributes ?? {});
  out.push(`/** Attribute byte order in the \`.V4S\` attributes section. */
export const ATTRIBUTE_KEYS = [${attributeKeys.map((k) => JSON.stringify(k)).join(', ')}] as const;

export type AttributeKey = (typeof ATTRIBUTE_KEYS)[number];
`);
  out.push('/** The runtime data of the 50 named colour slots, in slot order. */');
  out.push('export const COLOR_SLOTS: readonly ColorSlotRow[] = [');
  for (const c of parameters.colors) {
    const attrs = attributeKeys.map((k) => `${k}: ${c.default_attributes[k] ?? 0}`).join(', ');
    out.push(`  {
    slot: ${Number.parseInt(c.slot, 16)},
    default: [${c.default.join(', ')}],
    defaultAttributes: { ${attrs} },
  },`);
  }
  out.push('];\n');

  // Script command table.
  out.push(`/** One \`.SCR\` command. */
export interface ScriptCommandRow {
  /** Every accepted spelling. */
  names: readonly string[];
  /** Arguments truncated to integers. */
  truncatesToInt: boolean;
}
`);
  out.push('/** The script command table. */');
  out.push('export const SCRIPT_COMMANDS: readonly ScriptCommandRow[] = [');
  for (const c of commands) {
    out.push(`  {
    names: [${c.names.map((n) => JSON.stringify(n)).join(', ')}],
    truncatesToInt: ${c.truncatesToInt ? 'true' : 'false'},
  },`);
  }
  out.push('];\n');

  // Command → parameter id, from the catalog's script columns.
  // A few commands are listed by two rows (RedrawRate belongs to both
  // `screen_redraw` and `redraw_rate`); the later row wins.
  const commandToParameter = new Map<string, string>();
  for (const p of parameters.parameters) {
    for (const command of p.script) {
      if (command.startsWith('(')) continue; // "(frame line)"
      commandToParameter.set(command, p.id);
    }
  }
  out.push(`/**
 * Script command → catalog parameter id, from the catalog's \`Script\` column.
 * The SCR interpreter uses it for the plain setters; commands that are actions
 * rather than parameters are not listed here.
 */
export const COMMAND_TO_PARAMETER: { readonly [command: string]: string } = {`);
  for (const [command, id] of commandToParameter) {
    out.push(`  ${JSON.stringify(command)}: ${JSON.stringify(id)},`);
  }
  out.push('};\n');

  // Colour command → slot.
  const colorCommands: [string, number][] = [];
  for (const c of parameters.colors) {
    for (const command of c.script) colorCommands.push([command, Number.parseInt(c.slot, 16)]);
  }
  out.push('/** `SetColor*` command → colour slot index. */');
  out.push('export const COMMAND_TO_COLOR_SLOT: { readonly [command: string]: number } = {');
  for (const [command, slot] of colorCommands) {
    out.push(`  ${JSON.stringify(command)}: ${slot},`);
  }
  out.push('};\n');

  return out.join('\n');
}

/**
 * Render the lazy metadata module `schema.meta.gen.ts` (unformatted;
 * `generate` runs Prettier over it). Nothing in the document, codec, worker or
 * script interpreter imports it: `scene/schemaCatalog.ts` loads it on demand
 * for the editors.
 */
export function renderMeta({ parameters }: Inputs): string {
  const out: string[] = [];

  out.push(`/**
 * Colour-slot metadata — GENERATED by \`web/scripts/gen-schema.ts\`.
 *
 * Do not edit: run \`npm run gen\`. Loaded lazily by \`scene/schemaCatalog.ts\`.
 */

/** The human-readable fields of one materially named colour slot. */
export interface ColorSlotMeta {
  /** Slot index in the 256-entry colour table. */
  slot: number;
  name: string;
  /** Editor page; null for slots with no button. */
  page: string | null;
  button: string | null;
  script: readonly string[];
}
`);

  out.push('/** The 50 named colour slots, in slot order. */');
  out.push('export const COLOR_SLOT_META: readonly ColorSlotMeta[] = [');
  for (const c of parameters.colors) {
    out.push(`  {
    slot: ${Number.parseInt(c.slot, 16)},
    name: ${JSON.stringify(c.name)},
    page: ${c.page == null ? 'null' : JSON.stringify(c.page)},
    button: ${c.button == null ? 'null' : JSON.stringify(c.button)},
    script: [${c.script.map((s) => JSON.stringify(s)).join(', ')}],
  },`);
  }
  out.push('];\n');

  return out.join('\n');
}

/**
 * The screen ids of `screens/index.ts` (`ScreenId`). A test keeps this list in
 * step with `screenDefinitions`, so a renamed screen fails there, not silently.
 */
export const SCREEN_IDS: readonly string[] = [
  'topo',
  'preview',
  'camera',
  'light',
  'sky',
  'terrain',
  'water',
  'tree',
  'texture',
  'manipulation',
  'creation',
  'placement',
  'image',
  'vr-control',
  'path',
  'animation',
  'display',
  'render',
];

/** Every setting row (catalog plus port) the command palette lists. */
export function paletteSettings({ parameters }: Pick<Inputs, 'parameters'>): CatalogParameter[] {
  return [...parameters.parameters.filter((p) => p.kind === 'setting'), ...PORT_SETTINGS];
}

/** Throws unless every setting names a valid screen (`gen:check` fails on it). */
export function checkSettingScreens(rows: readonly CatalogParameter[]): void {
  for (const row of rows) {
    if (row.kind !== 'setting') continue;
    if (!row.screen)
      throw new Error(`setting ${row.id}: missing "screen" (the screen it is edited on)`);
    if (!SCREEN_IDS.includes(row.screen)) {
      throw new Error(`setting ${row.id}: unknown screen "${row.screen}"`);
    }
    if (
      row.animate !== undefined &&
      !(ANIMATE_CLASSES as readonly string[]).includes(row.animate)
    ) {
      throw new Error(`setting ${row.id}: unknown animate class "${row.animate}"`);
    }
  }
}

/**
 * Render the lazy command-palette catalogue `schema.palette.gen.ts`
 * (unformatted). Only `app/paletteCatalog.ts` imports it, on first open.
 */
export function renderPalette(inputs: Inputs): string {
  const rows = paletteSettings(inputs);
  checkSettingScreens(rows);
  const out: string[] = [];
  out.push(`/**
 * Command-palette catalogue — GENERATED by \`web/scripts/gen-schema.ts\`.
 *
 * Do not edit: run \`npm run gen\`. Loaded lazily by \`app/paletteCatalog.ts\`.
 */

/** One searchable setting. */
export interface PaletteParameter {
  /** Settings key (\`SceneSettings\`). */
  id: string;
  label: string;
  group: string;
  effect: string;
  unit: string | null;
  range: string | null;
  kind: 'setting';
  /** Screen id the setting is edited on. */
  screen: string;
  /** Keyframe cost class, or null when the setting cannot be animated. */
  animate: 'uniform' | 'shade' | 'colour' | 'trees' | null;
  /** Script command spellings. */
  script: readonly string[];
}
`);
  out.push('/** Every setting, catalogue rows first. */');
  out.push('export const PALETTE_PARAMETERS: readonly PaletteParameter[] = [');
  for (const p of rows) {
    out.push(`  {
    id: ${JSON.stringify(p.id)},
    label: ${JSON.stringify(p.label)},
    group: ${JSON.stringify(p.group)},
    effect: ${JSON.stringify(p.effect)},
    unit: ${p.unit == null ? 'null' : JSON.stringify(p.unit)},
    range: ${p.range == null ? 'null' : JSON.stringify(p.range)},
    kind: 'setting',
    screen: ${JSON.stringify(p.screen)},
    animate: ${p.animate ? JSON.stringify(p.animate) : 'null'},
    script: [${p.script
      .filter((c) => !c.startsWith('('))
      .map((c) => JSON.stringify(c))
      .join(', ')}],
  },`);
  }
  out.push('];\n');
  return out.join('\n');
}

/** Markers around the generated section of `docs/parameters.md`. */
export const PORT_DOC_BEGIN =
  '<!-- BEGIN GENERATED port-settings: edit PORT_SETTINGS in web/scripts/gen-schema.ts, then run npm run gen -->';
export const PORT_DOC_END = '<!-- END GENERATED port-settings -->';

/** A markdown table cell: no pipes or line breaks. */
function cell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
}

/** A default value as the catalogue tables show it. */
function docValue(value: unknown): string {
  if (Array.isArray(value)) return value.map(docValue).join(', ');
  return String(value);
}

/**
 * The generated "Port settings" section of `docs/parameters.md` (markers
 * included): every port row, grouped in {@link settingGroups} order. Groups
 * with no port rows are left out.
 */
export function renderPortSettingsDoc(
  { parameters }: Pick<Inputs, 'parameters'>,
  rows: readonly CatalogParameter[] = PORT_SETTINGS,
): string {
  checkPortSettings(parameters, rows);
  const out: string[] = [PORT_DOC_BEGIN, '## Port settings', ''];
  out.push(
    'Settings the app adds that the legacy catalogue has no row for. They are saved in `.vscape` scenes only: they have no `.V4S` header field and no script command, so a `.V4S` export does not write them and an import starts from these defaults.',
  );
  for (const group of settingGroups(parameters)) {
    const inGroup = rows.filter((row) => row.group === group);
    if (inGroup.length === 0) continue;
    out.push('', `### ${group}`, '');
    const intro = PORT_GROUPS.find((entry) => entry.name === group)?.intro;
    if (intro) out.push(intro, '');
    out.push('| Parameter | Range | Default | Meaning |', '| --- | --- | --- | --- |');
    for (const row of inGroup) {
      const unit = row.unit ? ` (${cell(row.unit)})` : '';
      const meaning = row.notes ? `${row.effect} ${row.notes}` : row.effect;
      out.push(
        `| **${cell(row.label)}**${unit}<br>\`${row.id}\` | ${cell(row.range ?? '—')} | ${cell(
          docValue(row.default),
        )} | ${cell(meaning)} |`,
      );
    }
  }
  out.push(PORT_DOC_END);
  return out.join('\n');
}

/** Replace the generated section of `docs/parameters.md` text. */
export function withPortSettingsDoc(markdown: string, section: string): string {
  const begin = markdown.indexOf(PORT_DOC_BEGIN);
  const end = markdown.indexOf(PORT_DOC_END);
  if (begin < 0 || end < begin) {
    throw new Error('docs/parameters.md has no BEGIN/END GENERATED port-settings markers');
  }
  return markdown.slice(0, begin) + section + markdown.slice(end + PORT_DOC_END.length);
}

/** The generated files, Prettier-formatted where they are TypeScript. */
export interface GeneratedFiles {
  schema: string;
  meta: string;
  palette: string;
  /** The whole of `docs/parameters.md` with its generated section refreshed. */
  parametersDoc: string;
}

/** Render and Prettier-format both generated modules. */
export async function generate(repoRoot = REPO_ROOT): Promise<GeneratedFiles> {
  const inputs = readInputs(repoRoot);
  // Same config `npm run lint:prettier` checks the committed files against.
  const config = (await resolveConfig(OUT_FILE)) ?? {};
  const formatModule = (text: string, filepath: string): Promise<string> =>
    format(text, { ...config, parser: 'typescript', filepath });
  return {
    schema: await formatModule(renderSchema(inputs), OUT_FILE),
    meta: await formatModule(renderMeta(inputs), META_OUT_FILE),
    palette: await formatModule(renderPalette(inputs), PALETTE_OUT_FILE),
    parametersDoc: withPortSettingsDoc(
      readFileSync(`${repoRoot}docs/parameters.md`, 'utf8'),
      renderPortSettingsDoc(inputs),
    ),
  };
}

async function main(argv: string[]): Promise<number> {
  const files = await generate();
  const outputs = [
    [OUT_FILE, files.schema],
    [META_OUT_FILE, files.meta],
    [PALETTE_OUT_FILE, files.palette],
    [PARAMETERS_DOC, files.parametersDoc],
  ] as const;
  if (argv.includes('--check')) {
    let stale = false;
    for (const [file, text] of outputs) {
      if (!existsSync(file) || readFileSync(file, 'utf8') !== text) {
        console.error(`stale: ${file} does not match the catalog — run npm run gen`);
        stale = true;
      }
    }
    if (stale) return 1;
    for (const [file] of outputs) console.info(`ok   ${file}`);
    return 0;
  }
  for (const [file, text] of outputs) {
    writeFileSync(file, text);
    console.info(`wrote ${file}`);
  }
  return 0;
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((error: unknown) => {
      console.error(error);
      process.exit(1);
    });
}

export { WEB_ROOT, META_OUT_FILE, OUT_FILE, PARAMETERS_DOC };
