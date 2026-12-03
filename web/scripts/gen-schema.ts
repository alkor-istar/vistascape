/**
 * Generate the scene schema from the parameter catalog:
 *
 *  - `src/scene/schema.gen.ts`      — runtime types, defaults and field rows the
 *    document/codec/worker/script interpreter need.
 *  - `src/scene/schema.meta.gen.ts` — the colour-slot labels the editor loads
 *    lazily.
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

/** A row of `docs/parameters.json`. */
export interface CatalogParameter {
  id: string;
  label: string;
  group: string;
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

/**
 * Settings the application adds that the legacy catalog has no row for.
 *
 * They are part of the scene document but have no `.V4S` header field, script
 * command or legacy screen control, so they appear only in `SceneSettings`,
 * `SCENE_DEFAULTS` and `SETTING_ROWS`.
 */
export const PORT_SETTINGS: readonly CatalogParameter[] = [
  {
    id: 'image_supersample',
    label: 'Supersampling',
    group: 'Image and output',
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
    default: ${tsValue(p.default)},
  }`;
}

// --- rendering -------------------------------------------------------------

/**
 * Render the runtime `schema.gen.ts` (unformatted; `generate` runs Prettier
 * over it). Everything here is needed by the document, codec, worker or script
 * interpreter; the human-readable catalog is in `renderMeta`.
 */
export function renderSchema({ parameters, commands }: Inputs): string {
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

/** One row of the parameter catalog. */
export interface ParameterRow {
  id: string;
  kind: 'setting' | 'derived' | 'constant' | 'ui' | 'format' | 'unused' | 'dropped';
  /** The \`.V4S\` header fields the row is stored in (empty for GUI-only rows). */
  v4s: readonly V4sFieldRef[];
  default: unknown;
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

/** The two generated modules, Prettier-formatted. */
export interface GeneratedFiles {
  schema: string;
  meta: string;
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
  };
}

async function main(argv: string[]): Promise<number> {
  const files = await generate();
  const outputs = [
    [OUT_FILE, files.schema],
    [META_OUT_FILE, files.meta],
  ] as const;
  if (argv.includes('--check')) {
    let stale = false;
    for (const [file, text] of outputs) {
      if (!existsSync(file) || readFileSync(file, 'utf8') !== text) {
        console.error(`stale: ${file} does not match docs/parameters.json — run npm run gen`);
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

export { WEB_ROOT, META_OUT_FILE, OUT_FILE };
