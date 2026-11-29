/**
 * Text rows behind Help ▸ About … (S1). Kept pure so the Facts dialog and the
 * unit tests read the same values; `HelpDialogs` supplies them from the scene
 * store, the terrain runtime and the App state.
 */

export interface HelpRow {
  label: string;
  value: string;
}

/** Trim a metre value to two decimals without trailing zeros. */
function metres(value: number): string {
  return String(Math.round(value * 100) / 100);
}

export interface LandscapeFacts {
  fileName: string | null;
  width: number;
  height: number;
  /** Derived cell spacing in metres (the terrain runtime's, edit log included). */
  spacingX: number;
  spacingY: number;
  source: 'generated' | 'imported';
  /** The generator seed, for a generated landscape. */
  seed?: number;
  /** The derived grid's elevation range, or null before a grid exists. */
  range: { min: number; max: number } | null;
}

/** About Landscape: size, spacing, elevation range and where it came from. */
export function landscapeRows(facts: LandscapeFacts): HelpRow[] {
  const source =
    facts.source === 'generated'
      ? facts.seed === undefined
        ? 'Generated (fractal)'
        : `Generated (fractal, seed ${facts.seed})`
      : 'Imported file';
  return [
    { label: 'File', value: facts.fileName ?? 'Untitled (default scene)' },
    { label: 'Grid', value: `${facts.width} × ${facts.height} samples` },
    { label: 'Spacing', value: `${metres(facts.spacingX)} × ${metres(facts.spacingY)} m` },
    {
      label: 'Elevation range',
      value: facts.range
        ? `${metres(facts.range.min)} … ${metres(facts.range.max)} m`
        : 'not generated yet',
    },
    { label: 'Source', value: source },
  ];
}

export interface ImageFacts {
  width: number;
  height: number;
  /** PNG, JPEG, PCX, … (the Image window's picture). */
  format: string;
  /** "Final render" or the loaded file's name. */
  source: string;
}

/** About Image: the last render's (or loaded picture's) size and format. */
export function imageRows(facts: ImageFacts): HelpRow[] {
  return [
    { label: 'Size', value: `${facts.width} × ${facts.height} px` },
    { label: 'Format', value: facts.format },
    { label: 'Source', value: facts.source },
    { label: 'Frame', value: '1 (still image)' },
  ];
}

export interface AppFacts {
  /** VistaScape's package version (web/package.json). */
  version: string;
  /** The Rust/WASM kernel's version, once the worker reports it. */
  kernelVersion: string | null;
  /** Vite's mode: "development", "production" or "test". */
  mode: string;
}

/** About VistaScape: name, version, engine and build line. */
export function appRows(facts: AppFacts): HelpRow[] {
  return [
    { label: 'Application', value: 'VistaScape' },
    { label: 'Version', value: facts.version },
    { label: 'UI', value: 'React 18 + react95 widgets' },
    {
      label: 'Engine',
      value:
        'WebGL2 renderer · Rust/WASM kernel' +
        (facts.kernelVersion ? ` (${facts.kernelVersion})` : ''),
    },
    { label: 'Build', value: `web build · ${facts.mode}` },
  ];
}

/** The Image menu's format label for a loaded file (jpg → JPEG). */
export function imageFormatFromName(name: string): string {
  const extension = name.slice(name.lastIndexOf('.') + 1).toUpperCase();
  if (!extension || extension === name.toUpperCase()) return 'PNG';
  return extension === 'JPG' ? 'JPEG' : extension;
}
