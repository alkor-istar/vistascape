/**
 * The `.SCR` command table and its setters.
 *
 * Every command in `commandTable.json` is classified as
 *
 *  - **setter**  — writes the scene document (a catalog *setting* row, a colour
 *    slot, or the tree zone state);
 *  - **hook**    — an action the host implements (`LoadLandscape`,
 *    `Render`, `Save*`, terrain operations, cloud generation); the interpreter
 *    calls the host's hook and reports a warning when there is none;
 *  - **session** — per-run state the interpreter itself handles (`AutoSaveOn`/
 *    `AutoSaveOff`, driven by the run's `output` and never written to the
 *    document);
 *  - **ignored** — a dropped feature or session-only state, accepted and
 *    skipped with a warning;
 *  - **unknown** — not in the table at all; the renderer shows a script error.
 *
 * the command coverage check reports the classification for every command a
 * the render fixtures case uses, and `tests/unit/script.test.ts` fails on an unknown one.
 */
import {
  applyCameraPosition,
  applyHeadingPitch,
  applyTargetPosition,
  focalMmToFactor,
  fovToFocal,
  textureDetail,
  treeMeans,
} from '../derived';
import { zoneList, type SceneDocument } from '../document';
import { scriptSeed } from '../terrain';
import { setTotalVerticalScale } from '../verticalScale';
import {
  COMMAND_TO_COLOR_SLOT,
  COMMAND_TO_PARAMETER,
  SCRIPT_COMMANDS,
  SETTING_ROWS,
  type SceneSettings,
} from '../schema.gen';

export type CommandKind = 'setter' | 'hook' | 'session' | 'ignored' | 'unknown';

export interface CommandInfo {
  /** Canonical spelling (the first name in the dispatcher table). */
  canonical: string;
  /** Every accepted spelling, so a hook can be registered under any alias. */
  names: readonly string[];
  kind: CommandKind;
  /** Catalog parameter a setter writes. */
  parameter?: string;
  /** Why a command is a hook, ignored or unknown. */
  reason?: string;
  /** The renderer truncates the numeric arguments with an `(int)` cast. */
  truncatesToInt: boolean;
}

/** A setter mutates the document draft. */
export type Setter = (draft: SceneDocument, args: string[]) => void;

// --- argument helpers ------------------------------------------------------

function number(args: string[], index: number): number {
  const value = Number(args[index]);
  return Number.isFinite(value) ? value : 0;
}

function integer(args: string[], index: number): number {
  return Math.trunc(number(args, index));
}

function setSetting(draft: SceneDocument, id: keyof SceneSettings, value: unknown): void {
  (draft.settings as unknown as Record<string, unknown>)[id] = value;
}

function setSettingElement(
  draft: SceneDocument,
  id: keyof SceneSettings,
  index: number,
  value: number,
): void {
  const settings = draft.settings as unknown as Record<string, number[]>;
  const current = settings[id as string];
  if (!current) return;
  current[index] = value;
}

// --- explicit setters ------------------------------------------------------

const SETTERS = new Map<string, Setter>();

function setter(names: readonly string[], apply: Setter): void {
  for (const name of names) SETTERS.set(name.toLowerCase(), apply);
}

/** `XOn`/`XOff` pairs that write a 0/1 setting. */
function onOff(
  on: readonly string[],
  off: readonly string[],
  id: keyof SceneSettings,
  onValue = 1,
  offValue = 0,
): void {
  setter(on, (draft) => setSetting(draft, id, onValue));
  setter(off, (draft) => setSetting(draft, id, offValue));
}

// The terrain polygon size is a *one-of-four zero-argument* command: the value
// is the digit in the name (`PolygonSize1/2/4/8`), not an argument. The generic
// setter read the missing argument as 0, so a script that selected polygon size
// 1 left `polygon_size = 0` — inert for the terrain sweep, but the tree shade
// stamp is gated on `polygon_size == 1` and silently vanished (R6's bbox case).
setter(['PolygonSize1'], (draft) => setSetting(draft, 'polygon_size', 1));
setter(['PolygonSize2'], (draft) => setSetting(draft, 'polygon_size', 2));
setter(['PolygonSize4'], (draft) => setSetting(draft, 'polygon_size', 4));
setter(['PolygonSize8'], (draft) => setSetting(draft, 'polygon_size', 8));

// Vertical scale. The renderer's `VerticalScale k` (case  → action
// ) rescales the stored rows by `k / fec`, where `fec` is the scale
// those rows already carry (a loader copies the file's header value into it),
// so `k` is the landscape's new **total** scale. VistaScape keeps the rows of an
// imported `.V4S` as baked at `importV4s.applied.verticalScale` and renders
// them times `settings.vertical_scale`, so the setting is `k` relative to that
// base (docs/formats/v4s.md, "Non-destructive vertical scale"). The export's
// header then records `applied · setting = k`, like the renderer's saver. A
// generated or height-imported landscape has no baked scale (base 1). A header
// value of 0 means 1.0 (dem.md). The Manipulation screen's Vertical scale field
// (`0x4c1`, the same action) goes through the same helper (scene/verticalScale.ts),
// which also divides out any legacy destructive `verticalScale` edits.
setter(['VerticalScale'], (draft, args) => {
  setTotalVerticalScale(draft, number(args, 0));
});

// Camera and lens.
setter(['CameraX'], (draft, args) => {
  const position = [...draft.settings.camera_position] as [number, number, number];
  position[0] = number(args, 0);
  Object.assign(draft.settings, applyCameraPosition(draft.settings, position));
});
setter(['CameraY'], (draft, args) => {
  const position = [...draft.settings.camera_position] as [number, number, number];
  position[1] = number(args, 0);
  Object.assign(draft.settings, applyCameraPosition(draft.settings, position));
});
setter(['CameraZ'], (draft, args) => {
  const position = [...draft.settings.camera_position] as [number, number, number];
  position[2] = number(args, 0);
  Object.assign(draft.settings, applyCameraPosition(draft.settings, position));
});
setter(['CameraXYZ'], (draft, args) => {
  Object.assign(
    draft.settings,
    applyCameraPosition(draft.settings, [number(args, 0), number(args, 1), number(args, 2)]),
  );
});
setter(['TargetX'], (draft, args) => {
  const position = [...draft.settings.target_position] as [number, number, number];
  position[0] = number(args, 0);
  Object.assign(draft.settings, applyTargetPosition(draft.settings, position));
});
setter(['TargetY'], (draft, args) => {
  const position = [...draft.settings.target_position] as [number, number, number];
  position[1] = number(args, 0);
  Object.assign(draft.settings, applyTargetPosition(draft.settings, position));
});
setter(['TargetZ'], (draft, args) => {
  const position = [...draft.settings.target_position] as [number, number, number];
  position[2] = number(args, 0);
  Object.assign(draft.settings, applyTargetPosition(draft.settings, position));
});
setter(['TargetXYZ'], (draft, args) => {
  Object.assign(
    draft.settings,
    applyTargetPosition(draft.settings, [number(args, 0), number(args, 1), number(args, 2)]),
  );
});
setter(['Heading'], (draft, args) => {
  Object.assign(draft.settings, applyHeadingPitch(draft.settings, { heading: number(args, 0) }));
});
setter(['Pitch'], (draft, args) => {
  Object.assign(draft.settings, applyHeadingPitch(draft.settings, { pitch: number(args, 0) }));
});
setter(['FocalLength'], (draft, args) => {
  // `FocalLength n` stores n/16 (the lens factor), not the millimetres.
  setSetting(draft, 'focal_length', focalMmToFactor(number(args, 0)));
});
setter(['FieldOfView'], (draft, args) => {
  setSetting(draft, 'focal_length', fovToFocal(number(args, 0)));
});

// Sun and moon rotations take three floats.
setter(['SunRotation'], (draft, args) => {
  setSetting(draft, 'sun_rotation', [number(args, 0), number(args, 1), number(args, 2)]);
});
setter(['MoonRotation'], (draft, args) => {
  setSetting(draft, 'moon_rotation', [number(args, 0), number(args, 1), number(args, 2)]);
});
setter(['SunRotationSpeed'], (draft, args) => {
  setSetting(draft, 'sun_rotation_speed', [number(args, 0), number(args, 1), number(args, 2)]);
});
setter(['MoonRotationSpeed'], (draft, args) => {
  setSetting(draft, 'moon_rotation_speed', [number(args, 0), number(args, 1), number(args, 2)]);
});

// Terrain colouring, cliffs and strata.
setter(['CliffStrataOn'], (draft) => setSetting(draft, 'cliff_strata', 2));
setter(['CliffStrataOff'], (draft) => setSetting(draft, 'cliff_strata', 1));
setter(['Temporary'], (draft, args) => setSetting(draft, 'cliff_strata_warp', integer(args, 0)));

// Water: `WaveSpeed 0` becomes 1.
setter(['WaveSpeed'], (draft, args) => {
  const value = number(args, 0);
  setSetting(draft, 'wave_speed', value === 0 ? 1 : value);
});

// Clouds.
setter(['CloudDensity'], (draft, args) => {
  setSetting(draft, 'cloud_coverage', Math.min(100, Math.max(0, integer(args, 0))));
});
setter(['CloudHardness'], (draft, args) => {
  setSetting(draft, 'cloud_sharpness', Math.min(100, Math.max(0, integer(args, 0))));
});
setter(['CloudTextureOn'], (draft) => setSetting(draft, 'cloud_detail', [6, 11]));
setter(['CloudTextureOff'], (draft) => {
  const current = draft.settings.cloud_detail;
  setSetting(draft, 'cloud_detail', [0, current[1]]);
});

// Surface detail presets: mode (1 altitude / 2 shading) and level. A level
// command also writes the two Detail knobs it derives, so a later
// FrTextureSize/FrTextureDepth line is the one that wins (docs/architecture.md rule 6).
const TEXTURE_LEVELS: readonly [string, number, number][] = [
  ['AltitudeTextureOff', 1, 0],
  ['AltitudeTextureLow', 1, 1],
  ['AltitudeTextureMedium', 1, 2],
  ['AltitudeTextureHigh', 1, 3],
  ['AltitudeTextureUltra', 1, 4],
  ['ShadeTextureOff', 2, 0],
  ['ShadeTextureLow', 2, 1],
  ['ShadeTextureMedium', 2, 2],
  ['ShadeTextureHigh', 2, 3],
];
const setTextureLevel = (draft: SceneDocument, mode: number, level: number): void => {
  const [size, depth] = textureDetail(level);
  setSetting(draft, 'texture_mode_level', [mode, level]);
  setSetting(draft, 'fractal_texture_size', size);
  setSetting(draft, 'fractal_texture_depth', depth);
};
for (const [name, mode, level] of TEXTURE_LEVELS) {
  setter([name], (draft) => setTextureLevel(draft, mode, level));
}
setter(['TextureOff'], (draft) => setTextureLevel(draft, 0, 0));

// Trees: flags, detail, sizes and densities.
setter(['Tree2D'], (draft) => setSetting(draft, 'tree_3d', 0));
setter(['Tree3D'], (draft) => setSetting(draft, 'tree_3d', 1));
setter(['TreeTextureOn'], (draft) => setSetting(draft, 'tree_texture', 2));
setter(['TreeTextureOff'], (draft) => setSetting(draft, 'tree_texture', 0));
const TREE_DETAILS: readonly [string, number][] = [
  ['TreeDetailLow', -1],
  ['TreeDetailMedium', 0],
  ['TreeDetailHigh', 1],
  ['TreeDetailUltra', 2],
];
for (const [name, detail] of TREE_DETAILS) {
  setter([name], (draft) => {
    setSetting(draft, 'tree_detail', detail);
    // The detail commands also switch to 3D trees.
    setSetting(draft, 'tree_3d', 1);
  });
}
setter(['TreeLeavesOn'], (draft) => setSetting(draft, 'tree_leaves', [1, 1, 1, 1]));
setter(['TreeLeavesOff'], (draft) => setSetting(draft, 'tree_leaves', [0, 0, 0, 0]));
setter(['TreeSize', 'MeanTreeSize'], (draft, args) => {
  const value = integer(args, 0);
  setSetting(draft, 'tree_size', [value, value, value, value]);
});
setter(['TreeDensity', 'MeanTreeDensity'], (draft, args) => {
  // Rescale all four so their mean becomes the requested value:
  // dᵢ ← (dᵢ·v + m/2) / m with m the current mean (parameters.md).
  const value = integer(args, 0);
  const current = draft.settings.tree_density;
  const mean = treeMeans(current, draft.settings.tree_size)[0] || 1;
  setSetting(
    draft,
    'tree_density',
    current.map((density) => Math.trunc((density * value + mean / 2) / mean)),
  );
});
const TREE_SPECIES: readonly [string, number][] = [
  ['Palm', 0],
  ['Oak', 1],
  ['Cactus', 2],
  ['Pine', 3],
];
for (const [species, index] of TREE_SPECIES) {
  setter([`Tree${species}Size`], (draft, args) =>
    setSettingElement(draft, 'tree_size', index, integer(args, 0)),
  );
}
for (let zone = 1; zone <= 4; zone += 1) {
  setter([`Tree${zone}Density`], (draft, args) =>
    setSettingElement(draft, 'tree_density', zone - 1, integer(args, 0)),
  );
}

/** Rebuild one zone's type list from its mask (docs/architecture.md rule 4). */
function rebuildZoneList(draft: SceneDocument, zone: number): void {
  const mask = draft.settings.tree_zone_types[zone - 1] ?? 0;
  const list = zoneList(mask);
  for (let slot = 0; slot < 4; slot += 1) {
    draft.trees.zoneLists[(zone - 1) * 4 + slot] = list[slot] ?? 0;
  }
}

/** The trees flag follows "any zone mask non-zero". */
function refreshTreesFlag(draft: SceneDocument): void {
  const any = draft.settings.tree_zone_types.some((mask) => mask !== 0);
  setSetting(draft, 'trees', any ? 1 : 0);
}

for (const [species, bit] of [
  ['Palm', 1],
  ['Oak', 2],
  ['Cactus', 4],
  ['Pine', 8],
] as const) {
  setter([`Tree${species}All`], (draft) => {
    setSetting(draft, 'tree_zone_types', [bit, bit, bit, bit]);
    for (let zone = 1; zone <= 4; zone += 1) rebuildZoneList(draft, zone);
    refreshTreesFlag(draft);
  });
  for (let zone = 1; zone <= 4; zone += 1) {
    setter([`Tree${zone}${species}On`], (draft) => {
      setSettingElement(
        draft,
        'tree_zone_types',
        zone - 1,
        (draft.settings.tree_zone_types[zone - 1] ?? 0) | bit,
      );
      rebuildZoneList(draft, zone);
      refreshTreesFlag(draft);
    });
    setter([`Tree${zone}${species}Off`], (draft) => {
      setSettingElement(
        draft,
        'tree_zone_types',
        zone - 1,
        (draft.settings.tree_zone_types[zone - 1] ?? 0) & ~bit,
      );
      rebuildZoneList(draft, zone);
      refreshTreesFlag(draft);
    });
  }
}
for (let zone = 1; zone <= 4; zone += 1) {
  const clear: Setter = (draft) => {
    setSettingElement(draft, 'tree_zone_types', zone - 1, 0);
    rebuildZoneList(draft, zone);
    refreshTreesFlag(draft);
  };
  setter([`Tree${zone}None`, `Tree${zone}Off`], clear);
}
setter(['TreeNone'], (draft) => {
  // Clears the masks and the flag but does NOT rebuild the lists (docs/architecture.md
  // rule 4): TreeNone + TreeOn still plants the previous types.
  setSetting(draft, 'tree_zone_types', [0, 0, 0, 0]);
  setSetting(draft, 'trees', 0);
});

// Landscape size and image size presets.
const LANDSCAPE_SIZES: readonly [string, number][] = [
  ['LandscapeSizeSmall', 258],
  ['LandscapeSizeLarge', 514],
  ['LandscapeSizeHuge', 1026],
  ['LandscapeSizeMega', 2050],
  ['LandscapeSizeOhMyGod', 4098],
];
for (const [name, size] of LANDSCAPE_SIZES) {
  setter([name], (draft) => setSetting(draft, 'grid_size', [size, size]));
}
setter(['LandscapeSizeAuto'], (draft) => setSetting(draft, 'landscape_size_mode', 1));
setter(['ImageSize'], (draft, args) => {
  const width = integer(args, 0);
  const height = integer(args, 1);
  // The renderer rejects a side outside 16–8192.
  if (width < 16 || width > 8192 || height < 16 || height > 8192) return;
  setSetting(draft, 'image_size', [width, height]);
});
const GRAPHICS_MODES: readonly [string, number, number][] = [
  ['GrModeVga320x200', 320, 200],
  ['GrModeVesa640x400', 640, 400],
  ['GrModeVesa640x480', 640, 480],
  ['GrModeVesa800x600', 800, 600],
  ['GrModeVesa1024x768', 1024, 768],
  ['GrModeVesa1280x1024', 1280, 1024],
];
for (const [name, width, height] of GRAPHICS_MODES) {
  setter([name], (draft) => setSetting(draft, 'image_size', [width, height]));
}

// Display options.
setter(['EnableScreen'], (draft) => setSetting(draft, 'screen_redraw', 1));
setter(['DisableScreen'], (draft) => setSetting(draft, 'screen_redraw', 0));
setter(['RedrawRate'], (draft, args) => setSetting(draft, 'redraw_rate', integer(args, 0)));

// Pixel dithering: `PixelDither` keeps the current pattern; the Ordered /
// Random spellings also select the random mode. The setting is the
// [amount, mode] pair.
const setPixelDither = (draft: SceneDocument, args: string[], mode?: number): void => {
  const current = draft.settings.pixel_dither;
  setSetting(draft, 'pixel_dither', [integer(args, 0), mode ?? current[1]]);
};
setter(['PixelDither'], (draft, args) => setPixelDither(draft, args));
setter(['PixelDitherOrdered'], (draft, args) => setPixelDither(draft, args, 1));
setter(['PixelDitherRandom'], (draft, args) => setPixelDither(draft, args, 2));

// Flags.
onOff(['SkyOn'], ['SkyOff'], 'sky');
onOff(['HorizonOn'], ['HorizonOff'], 'horizon');
onOff(['CloudOn'], ['CloudOff'], 'clouds');
onOff(['ShadowsOn'], ['ShadowsOff'], 'shadows');
onOff(['ExaggerationOn', 'ExagerationOn'], ['ExaggerationOff', 'ExagerationOff'], 'exaggeration');
onOff(['EnableCliffs'], ['DisableCliffs'], 'cliffs');
onOff(['BlendOn'], ['BlendOff'], 'blend');
onOff(['GShadeOn'], ['GShadeOff'], 'gouraud');
onOff(['BackFaceCullingOn'], ['BackFaceCullingOff'], 'backface_culling');
onOff(['IslandModeOn'], ['IslandModeOff'], 'island_mode');
onOff(['TreeOn'], ['TreeOff'], 'trees');
// The Image screen's overlay images: the File commands load one,
// these only flip the flag (the generic setter would read the missing argument
// and store 0 for `…On`).
onOff(['BackgroundOn'], ['BackgroundOff'], 'background');
onOff(['ForegroundOn'], ['ForegroundOff'], 'foreground');

// Random seed: the `.SCR` argument is parsed as a 32-bit float and then
// truncated (render/docs/architecture.md rule 11), so 16777217 stores 16777216.
setter(['RandomSeed'], (draft, args) => {
  setSetting(draft, 'random_seed', scriptSeed(number(args, 0)));
});

// Colours: `SetColor*` writes one slot; `SetColorUnderTree<n>` also copies the
// colour into tree <n> (parameters.md "Colours").
for (const [command, slot] of Object.entries(COMMAND_TO_COLOR_SLOT)) {
  setter([command], (draft, args) => {
    const rgb: [number, number, number] = [
      Math.min(255, Math.max(0, integer(args, 0))),
      Math.min(255, Math.max(0, integer(args, 1))),
      Math.min(255, Math.max(0, integer(args, 2))),
    ];
    const target = draft.colours.slots[slot];
    if (target) target.rgb = [...rgb];
    const underTree = /^SetColorUnderTree([1-4])$/.exec(command);
    if (underTree) {
      const tree = draft.colours.slots[0x22 + Number(underTree[1]) - 1];
      if (tree) tree.rgb = [...rgb];
    }
  });
}

// --- classification --------------------------------------------------------

const HOOK_REASONS: Readonly<Record<string, string>> = {
  LoadLandscape: 'loads a scene file',
  LoadDEM: 'alias of LoadLandscape',
  LoadBinaryDEM: 'imports raw int16 elevations (File ▸ Import ▸ Elevations)',
  LoadScheme: 'old Vista colour-map import',
  LoadCMap: 'alias of LoadScheme',
  NewPalette: '8-bit palette rebuild (out of scope, §8.3)',
  Render: 'renders the scene',
  RewriteImage: 'renders the scene',
  SaveTarga24: 'saves the rendered image',
  SaveTarga: 'saves the rendered image',
  SaveBMP24: 'saves the rendered image',
  SaveBMP: 'saves the rendered image',
  SaveJPG24: 'saves the rendered image',
  SaveJPG: 'saves the rendered image',
  SavePCX: 'saves the 8-bit image (out of scope, §8.3)',
  LoadTarga24: 'loads a background/foreground image',
  LoadTarga: 'loads a background/foreground image',
  LoadBMP24: 'loads a background/foreground image',
  LoadBMP: 'loads a background/foreground image',
  LoadJPG24: 'loads a background/foreground image',
  LoadJPG: 'loads a background/foreground image',
  BackgroundFile: 'loads a background image',
  ForegroundFile: 'loads a foreground image',
  CloudLoad: 'loads a .CLD cloud pattern',
  CloudRandom: 'generates a cloud pattern',
  CloudNumber: 'generates a cloud pattern',
  GenerateFractal: 'generates a fractal landscape',
  Fractalize: 'adds fractal detail',
  Stretch: 'stretches the landscape (valley parameters)',
  Smooth: 'terrain operation',
  Erode: 'terrain operation',
  Enlarge: 'enlarges a section of the landscape',
  SetAltitude: "sets one cell's height",
  MakeRiver: 'carves a river from a map cell',
  MakeLake: 'floods a lake from a map cell',
  SeaLevel: 'sinks the landscape grid',
  Exit: 'quits the app (the UI closes the script session)',
  Stop: 'stops the script',
  Pause: 'asks Continue/Stop (the UI shows a prompt)',
  Spawn: 'runs an external program (not available in a browser)',
};

const SESSION_REASONS: Readonly<Record<string, string>> = {
  AutoSaveOn: 'saves every rendered frame as <base>NNNNN.<ext> (needs -o)',
  AutoSaveOff: 'stops saving rendered frames',
};

const IGNORED_REASONS: Readonly<Record<string, string>> = {
  SetPriorityLow: 'process priority, meaningless in a browser',
  SetPriorityNormal: 'process priority, meaningless in a browser',
  BeepOn: 'session state, not part of the scene document',
  BeepOff: 'session state, not part of the scene document',
  PictureFile: 'no-op in the renderer',
  Enable8bit: '8-bit display mode is out of scope (port-plan §8.3)',
  Disable8bit: '8-bit display mode is out of scope (port-plan §8.3)',
  Enable24bit: '8-bit display mode is out of scope (port-plan §8.3)',
  Disable24bit: '8-bit display mode is out of scope (port-plan §8.3)',
  LockPalette: 'palette locking is out of scope (port-plan §8.3)',
  UnLockPalette: 'palette locking is out of scope (port-plan §8.3)',
  LockUnPalette: 'palette locking is out of scope (port-plan §8.3)',
  LensCenter: 'VR/stereo is out of scope (port-plan §8.3)',
  LensLeft: 'VR/stereo is out of scope (port-plan §8.3)',
  LensRight: 'VR/stereo is out of scope (port-plan §8.3)',
  LensForward: 'VR/stereo is out of scope (port-plan §8.3)',
  LensPort: 'VR/stereo is out of scope (port-plan §8.3)',
  LensStarboard: 'VR/stereo is out of scope (port-plan §8.3)',
  LoadStereoRedBlue: 'VR/stereo is out of scope (port-plan §8.3)',
  LoadStereoPair: 'VR/stereo is out of scope (port-plan §8.3)',
  LoadStereoGraphics: 'no-op in the renderer',
  LoadStereoCyber: 'no-op in the renderer',
  SunPosition: 'unimplemented in the renderer (script error)',
  SunSpeed: 'unimplemented in the renderer (script error)',
  MoonPosition: 'unimplemented in the renderer (script error)',
  MoonSpeed: 'unimplemented in the renderer (script error)',
  LoadPCX: 'unimplemented in the renderer (script error)',
};

const HOOK_NAMES = new Set(Object.keys(HOOK_REASONS).map((name) => name.toLowerCase()));
const SESSION_NAMES = new Map(
  Object.entries(SESSION_REASONS).map(([name, reason]) => [name.toLowerCase(), reason]),
);
const IGNORED_NAMES = new Map(
  Object.entries(IGNORED_REASONS).map(([name, reason]) => [name.toLowerCase(), reason]),
);

const TABLE = new Map<string, CommandInfo>();

for (const row of SCRIPT_COMMANDS) {
  const canonical = row.names[0] ?? '';
  for (const name of row.names) {
    const key = name.toLowerCase();
    const parameter = COMMAND_TO_PARAMETER[name];
    let kind: CommandKind = parameter ? 'setter' : 'unknown';
    let reason: string | undefined;
    if (IGNORED_NAMES.has(key)) {
      kind = 'ignored';
      reason = IGNORED_NAMES.get(key);
    }
    if (SESSION_NAMES.has(key)) {
      kind = 'session';
      reason = SESSION_NAMES.get(key);
    }
    if (HOOK_NAMES.has(key)) {
      kind = 'hook';
      reason = HOOK_REASONS[canonical] ?? HOOK_REASONS[name];
    }
    if (SETTERS.has(key)) kind = 'setter';
    TABLE.set(key, {
      canonical,
      names: row.names,
      kind,
      parameter,
      reason,
      truncatesToInt: row.truncatesToInt,
    });
  }
}

/** Classify a command word (case-insensitive). */
export function lookupCommand(name: string): CommandInfo | undefined {
  return TABLE.get(name.toLowerCase());
}

/** The hook for a command, looked up under every alias it has. */
export function hookFor<T>(
  hooks: Readonly<Record<string, T>> | undefined,
  info: CommandInfo,
): T | undefined {
  if (!hooks) return undefined;
  for (const name of info.names) {
    const hook = hooks[name];
    if (hook) return hook;
  }
  return hooks[info.canonical];
}

/** The setter for a command, if it has an explicit one. */
export function setterFor(name: string): Setter | undefined {
  return SETTERS.get(name.toLowerCase());
}

/**
 * The generic setter for a catalog parameter with a scalar default: assign the
 * first argument, truncated when the renderer truncates it.
 */
export function genericSetter(info: CommandInfo): Setter | undefined {
  if (!info.parameter) return undefined;
  const row = (SETTING_ROWS as Record<string, { default: unknown } | undefined>)[info.parameter];
  if (!row || typeof row.default !== 'number') return undefined;
  const id = info.parameter as keyof SceneSettings;
  return (draft, args) => {
    setSetting(draft, id, info.truncatesToInt ? integer(args, 0) : number(args, 0));
  };
}
