/**
 * The command palette's search index.
 *
 * An entry is self-contained: it carries its title, search keywords, an
 * optional inline editor (settings) and the `run` that Enter performs
 * (`jump: true` for Alt+Enter). The built-in kinds are settings, commands,
 * screens, help anchors and colour slots; script aliases (`Heading`,
 * `SetColorSky`) are keywords on those entries, so typing one finds its
 * target.
 *
 * Later features add result kinds without touching the palette UI by calling
 * {@link registerPaletteProvider}: the Materials panel (U1) contributes
 * slot entries, the look presets (U7) contribute "apply look" entries. A
 * provider returns entries (or a promise of them) each time the palette opens.
 */
import { COMMANDS, type Command } from '@/app/commands';
import { editorFor, type ParamEditor } from '@/app/paramEditor';
import type { Rankable } from '@/app/fuzzy';
import { applySunSettings } from '@/scene/sunActions';
import { useSceneStore } from '@/scene/store';
import { SCENE_DEFAULTS, type SceneSettings } from '@/scene/schema.gen';
import type { ColorSlotMeta } from '@/scene/schema.meta.gen';
import { loadSchemaCatalog } from '@/scene/schemaCatalog';
import type { PaletteParameter } from '@/scene/schema.palette.gen';
import { screenDefinitions, type ScreenId } from '@/screens';

/** The built-in kinds; a provider may use any other string. */
export type PaletteKind =
  'setting' | 'command' | 'screen' | 'help' | 'colour' | 'look' | (string & {});

/** The colour pages callers open the Materials panel on (mapped to role filters). */
export type ColourPageId =
  'sky' | 'ground' | 'cliff' | 'water' | 'tree' | 'house' | 'other' | 'all';

/** What an entry's `run` can ask of the app. */
export interface PaletteHost {
  /** The app's single action dispatcher (also behind the menu). */
  runAction: (id: string, modifiers?: { shiftKey?: boolean }) => void;
  /** Action ids that are disabled right now, with the reason. */
  disabledActions?: Readonly<Record<string, string>>;
  /** Show a screen: open its accordion section and, when asked, focus a field. */
  showScreen: (screen: ScreenId, options?: { param?: string }) => void;
  /** Open the Materials panel on a page's role, selecting `slot` when given. */
  openColourEditor: (page: ColourPageId, slot?: number) => void;
  /** Open a `docs/user-guide.md` section. */
  openGuide: (anchor: string) => void;
}

export interface PaletteEntry extends Rankable {
  kind: PaletteKind;
  /** Right-hand context: the menu path, the screen, the group. */
  detail?: string;
  shortcut?: string;
  /** One line of explanation shown under the active row. */
  description?: string;
  /** Present for settings: the inline editor and its target. */
  setting?: { id: keyof SceneSettings; screen: ScreenId; editor: ParamEditor | null };
  /** Whether the entry can run now (a disabled menu action, a placeholder). */
  enabled?: (host: PaletteHost) => boolean;
  /** Enter runs; Alt+Enter passes `jump: true`. */
  run: (host: PaletteHost, options: { jump: boolean }) => void;
}

// --- providers ---------------------------------------------------------------

export type PaletteProvider = () => readonly PaletteEntry[] | Promise<readonly PaletteEntry[]>;

const providers = new Set<PaletteProvider>();

/** Add a source of palette entries. Returns the function that removes it. */
export function registerPaletteProvider(provider: PaletteProvider): () => void {
  providers.add(provider);
  return () => {
    providers.delete(provider);
  };
}

// --- settings ----------------------------------------------------------------

/** The current value of a setting. */
export function readSetting(id: keyof SceneSettings): unknown {
  return useSceneStore.getState().document.settings[id];
}

/**
 * Write one setting through the store: one undo step, folded with the other
 * writes of the same setting within the coalescing window (a stepped field).
 * The sun angles go through the screens' setter, so a manual direction still
 * switches "Sun from date and time" off.
 */
export function writeSetting(id: keyof SceneSettings, value: number): void {
  if (id === 'sun_azimuth' || id === 'sun_declination') {
    applySunSettings({ [id]: value }, `palette-${id}`);
    return;
  }
  useSceneStore.getState().update(
    (draft) => {
      (draft.settings as unknown as Record<string, unknown>)[id] = value;
    },
    { coalesce: `palette-${id}` },
  );
}

export function settingEntry(row: PaletteParameter): PaletteEntry | null {
  const screen = row.screen as ScreenId;
  const definition = screenDefinitions[screen];
  if (!definition) return null;
  const id = row.id as keyof SceneSettings;
  const editor = editorFor({
    range: row.range,
    unit: row.unit,
    defaultValue: (SCENE_DEFAULTS as unknown as Record<string, unknown>)[row.id],
  });
  return {
    id: `setting:${row.id}`,
    kind: 'setting',
    title: row.label,
    detail: `${definition.label} · ${row.group}`,
    description: row.effect,
    keywords: [row.id.replace(/_/g, ' '), ...row.script, row.group, definition.label],
    setting: { id, screen, editor },
    run: (host) => host.showScreen(screen, { param: row.id }),
  };
}

// --- commands, screens, help -----------------------------------------------------

export function commandEntry(command: Command): PaletteEntry {
  const place = [command.group, ...command.path].join(' ▸ ');
  return {
    id: `command:${command.id}`,
    kind: 'command',
    title: command.label.replace(/…$/, ''),
    detail: place,
    ...(command.shortcut ? { shortcut: command.shortcut } : {}),
    keywords: [place, command.id.replace(/-/g, ' ')],
    enabled: (host) => command.enabled({ disabledActions: host.disabledActions }),
    run: (host) =>
      command.run({ runAction: host.runAction, disabledActions: host.disabledActions }),
  };
}

export function screenEntries(): PaletteEntry[] {
  const entries: PaletteEntry[] = [];
  for (const definition of Object.values(screenDefinitions)) {
    // Display and VR Control are dropped legacy screens; Render is a toolbar button.
    if (['display', 'vr-control', 'render'].includes(definition.id)) continue;
    entries.push({
      id: `screen:${definition.id}`,
      kind: 'screen',
      title: `Go to ${definition.label}`,
      detail: 'Screen',
      description: definition.description,
      keywords: [definition.label, `${definition.label} screen`],
      run: (host) => host.showScreen(definition.id),
    });
    entries.push({
      id: `help:${definition.id}`,
      kind: 'help',
      title: `Help: ${definition.label}`,
      detail: 'User guide',
      description: definition.description,
      keywords: [`guide ${definition.label}`, definition.guideAnchor.replace(/-/g, ' ')],
      run: (host) => host.openGuide(definition.guideAnchor),
    });
  }
  return entries;
}

// --- colour slots ---------------------------------------------------------------

const COLOUR_PAGE_IDS: readonly string[] = [
  'sky',
  'ground',
  'cliff',
  'water',
  'tree',
  'house',
  'other',
];

/** `sky_haze` -> `sky haze`. */
function slotLabel(name: string): string {
  return name.replace(/_/g, ' ');
}

export function colourEntry(meta: ColorSlotMeta): PaletteEntry {
  const page: ColourPageId =
    meta.page !== null && COLOUR_PAGE_IDS.includes(meta.page) ? (meta.page as ColourPageId) : 'all';
  const label = slotLabel(meta.name);
  return {
    id: `colour:${meta.slot}`,
    kind: 'colour',
    title: `Colour: ${label}`,
    detail: `Colours · slot ${meta.slot}`,
    keywords: [meta.name, ...(meta.button ? [meta.button] : []), ...meta.script, `colour ${page}`],
    run: (host) => host.openColourEditor(page, meta.slot),
  };
}

// --- assembly -----------------------------------------------------------------

/** The entries that need no lazy chunk: commands, screens and help anchors. */
export function staticEntries(): PaletteEntry[] {
  return [...COMMANDS.map(commandEntry), ...screenEntries()];
}

/**
 * Every entry: the static ones, the settings and colour slots from the lazy
 * catalogue chunks, then whatever the registered providers add. A provider
 * that throws is skipped, so one broken source cannot empty the palette.
 */
export async function collectEntries(): Promise<PaletteEntry[]> {
  const [paletteModule, catalog] = await Promise.all([
    import('@/scene/schema.palette.gen'),
    loadSchemaCatalog(),
  ]);
  const settings = paletteModule.PALETTE_PARAMETERS.map(settingEntry).filter(
    (entry): entry is PaletteEntry => entry !== null,
  );
  const entries = [...staticEntries(), ...settings, ...catalog.colors.map(colourEntry)];
  for (const provider of providers) {
    try {
      entries.push(...(await provider()));
    } catch {
      // Skip a failing provider.
    }
  }
  return entries;
}
