/**
 * Path `.SCR` import/export.
 *
 * The renderer's *Path → Export path* button (`0x577`) writes a script with
 * two header lines and one **frame line** per expanded path point
 * (writer ; `e-export-open5-jet.scr` is a real export):
 *
 * ```
 * Vista Script File
 *   CameraX,   CameraY,   CameraZ,      Bank,   Heading,     Pitch,  (delta)
 *   3630.00,   2900.00,   1093.00,     10.32,    -81.19,      2.97,
 *   3661.82,   2904.93,   1094.67,      9.95,    -82.33,      3.13,  (32.24)
 * ```
 *
 * Exact rules, from the code's format strings and the artifact:
 *
 *  - line 1 is `Vista Script File`, line 2 the fixed column header above;
 *  - every frame value is `%9.2f` (right-aligned in 9 columns, two decimals),
 *    the six fields separated by `", "` (so each separator is a comma and one
 *    space and the line ends with `", "`);
 *  - bank, heading and pitch are wrapped into `(-180, 180]` before printing
 *    (the stored heading is `[0, 360)`; a bank of 359.93 prints as -0.07);
 *  - from the second line on, ` (%0.2f)` follows — a space, then the 3D
 *    distance from the previous frame in parentheses, no padding. The first
 *    line has no delta, which is why it ends with a bare `", "`;
 *  - lines end with CRLF and the file ends with a final CRLF.
 *
 * The values are float32 in the renderer (the point array's fields), so
 * [`formatPathScript`] rounds each input with `Math.fround` first; the delta
 * is the distance between those stored float32 positions.
 *
 * ## Import
 *
 * A path is a spline over control nodes, and the `.SCR` holds the *expanded*
 * frames: a spline cannot be inverted exactly. [`importPathScript`] therefore
 * makes an approximation — **one node per frame**, at the frame's position,
 * with the speed estimated from the median distance between frames (cm per
 * frame) and the default B-spline/air settings, no targets and no roll. The
 * camera follows the old positions closely but not exactly, and the frame's
 * bank/heading/pitch cannot be carried over: a path derives them from the
 * nodes. Every approximation is returned in `warnings` so the Path screen can
 * show it; nothing here touches the UI.
 */
import { DEFAULT_PATH_SETTINGS_WORDS, type PathNode, type PathState } from './document';
import { SCRIPT_HEADER } from './script/parser';
import { createPathNode, PATH_SETTING, PATH_SETTING_WORDS } from './path';

/** One camera key: a frame line's six values (metres and degrees). */
export interface PathFrame {
  x: number;
  y: number;
  z: number;
  /** Bank in degrees, any range; the export wraps it into (-180, 180]. */
  bank: number;
  /** Heading in degrees, any range; the export wraps it into (-180, 180]. */
  heading: number;
  /** Pitch in degrees. */
  pitch: number;
}

export interface FormatPathScriptOptions {
  /** Line ending; the renderer writes CRLF (the default). */
  lineEnding?: '\r\n' | '\n';
  /** Write the two header lines (default true). */
  header?: boolean;
}

/**
 * The fixed column header line. The renderer writes it as a literal string
 * ('s first `fputs`); note that the last label is only padded to 8
 * columns, unlike the six before it (the export's delta header is `%8s`).
 */
export const PATH_SCRIPT_COLUMNS =
  '  CameraX,   CameraY,   CameraZ,      Bank,   Heading,     Pitch,  (delta)';

/** `%9.2f` of a float32 value (the renderer prints its stored fields). */
function fixed9(value: number): string {
  const rounded = Math.fround(value);
  const text = Object.is(rounded, -0) ? '-0.00' : rounded.toFixed(2);
  return text.padStart(9, ' ');
}

/** Wrap an angle into `(-180, 180]`, as the export does in place. */
export function wrapDegrees(value: number): number {
  const angle = Math.fround(value);
  let wrapped = angle % 360;
  if (wrapped > 180) wrapped -= 360;
  if (wrapped <= -180) wrapped += 360;
  return Math.fround(wrapped);
}

/** One formatted frame line, delta column included (except for the first). */
function frameLine(frame: PathFrame, previous: PathFrame | null): string {
  const values = [
    fixed9(frame.x),
    fixed9(frame.y),
    fixed9(frame.z),
    fixed9(wrapDegrees(frame.bank)),
    fixed9(wrapDegrees(frame.heading)),
    fixed9(wrapDegrees(frame.pitch)),
  ].join(', ');
  let line = `${values}, `;
  if (previous) {
    const dx = Math.fround(frame.x) - Math.fround(previous.x);
    const dy = Math.fround(frame.y) - Math.fround(previous.y);
    const dz = Math.fround(frame.z) - Math.fround(previous.z);
    const delta = Math.sqrt(dx * dx + dy * dy + dz * dz);
    line += ` (${delta.toFixed(2)})`;
  }
  return line;
}

/**
 * The exact `.SCR` text the renderer's *Export path* writes for `points`
 * (byte-identical for the G2 artifact; see `tests/unit/path-script.test.ts`).
 */
export function formatPathScript(
  points: readonly PathFrame[],
  options: FormatPathScriptOptions = {},
): string {
  const eol = options.lineEnding ?? '\r\n';
  const lines: string[] = [];
  if (options.header !== false) {
    lines.push(SCRIPT_HEADER, PATH_SCRIPT_COLUMNS);
  }
  let previous: PathFrame | null = null;
  for (const point of points) {
    lines.push(frameLine(point, previous));
    previous = point;
  }
  return lines.map((line) => `${line}${eol}`).join('');
}

/** One parsed script line, for the Path screen's warnings panel. */
export type PathScriptLineKind = 'header' | 'columns' | 'frame' | 'comment' | 'blank' | 'invalid';

export interface PathScriptLine {
  kind: PathScriptLineKind;
  /** 1-based line number, as an editor shows it. */
  line: number;
  /** The line as read (without its terminator). */
  text: string;
  /** The parsed values for a `frame` line. */
  frame?: PathFrame;
  /** Why a line was rejected, for an `invalid` line. */
  reason?: string;
}

export interface ParsedPathScript {
  /** The frame lines, in file order. */
  points: PathFrame[];
  /** Every line with its classification. */
  lines: PathScriptLine[];
  /** Problems the caller should show: bad header, skipped lines, … */
  warnings: string[];
}

const COMMENT = /^(?:;|rem\b)/i;
const NUMBER = /[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/;
const DELTA_SUFFIX = /\s*\(\s*[-+]?\d*\.?\d+(?:[eE][-+]?\d+)?\s*\)\s*$/;

/** Split on commas or whitespace; drop empties (a trailing `", "`). */
function splitValues(text: string): string[] {
  return text
    .split(/[\s,]+/)
    .map((token) => token.trim())
    .filter((token) => token !== '');
}

/** Parse the six values of a frame line, or explain why it is not one. */
function parseFrame(text: string): { frame: PathFrame } | { reason: string } {
  // The delta column (the export's seventh field) is ignored, like `sscanf`
  // stopping after six conversions in the renderer.
  const body = text.replace(DELTA_SUFFIX, '');
  const tokens = splitValues(body);
  if (tokens.length !== 6) {
    return { reason: `expected 6 values, found ${tokens.length}` };
  }
  if (!tokens.every((token) => NUMBER.test(token) && Number.isFinite(Number(token)))) {
    return { reason: 'a value is not a number' };
  }
  const [x, y, z, bank, heading, pitch] = tokens.map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  return { frame: { x, y, z, bank, heading, pitch } };
}

/**
 * Read a path script: the *Export path* form (column header + delta column)
 * or plain frame lines (`X, Y, Z, Bank, Heading, Pitch`, as the animation
 * renderer writes them). LF and CRLF both work, as do comments (`;`/`Rem`),
 * blank lines and non-frame commands (skipped with a warning). A missing or
 * different first line is tolerated with a warning, so a hand-made list of
 * frame lines imports too.
 */
export function parsePathScript(text: string): ParsedPathScript {
  const clean = text
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .split(String.fromCharCode(0x1a))
    .join('\n');
  const raw = clean.split('\n');
  // A trailing newline leaves one empty entry; it is not a line of its own.
  while (raw.length > 0 && raw[raw.length - 1] === '') raw.pop();

  const lines: PathScriptLine[] = [];
  const points: PathFrame[] = [];
  const warnings: string[] = [];
  let sawHeader = false;

  raw.forEach((rawLine, index) => {
    const lineNumber = index + 1;
    const trimmed = rawLine.trim();
    if (trimmed === '') {
      lines.push({ kind: 'blank', line: lineNumber, text: rawLine });
      return;
    }
    if (!sawHeader && trimmed === SCRIPT_HEADER) {
      sawHeader = true;
      lines.push({ kind: 'header', line: lineNumber, text: rawLine });
      return;
    }
    if (/camerax/i.test(trimmed) && /pitch/i.test(trimmed) && !/^[-+]?\d/.test(trimmed)) {
      lines.push({ kind: 'columns', line: lineNumber, text: rawLine });
      return;
    }
    if (COMMENT.test(trimmed)) {
      lines.push({ kind: 'comment', line: lineNumber, text: rawLine });
      return;
    }
    const first = trimmed[0]!;
    const frameLike = (first >= '0' && first <= '9') || first === '-' || first === '+';
    if (!frameLike) {
      lines.push({
        kind: 'invalid',
        line: lineNumber,
        text: rawLine,
        reason: 'not a frame line (script commands are not part of a path export)',
      });
      warnings.push(`line ${lineNumber}: skipped ${JSON.stringify(trimmed)} — not a frame line`);
      return;
    }
    const parsed = parseFrame(trimmed);
    if ('reason' in parsed) {
      lines.push({ kind: 'invalid', line: lineNumber, text: rawLine, reason: parsed.reason });
      warnings.push(`line ${lineNumber}: ${parsed.reason} — skipped`);
      return;
    }
    lines.push({ kind: 'frame', line: lineNumber, text: rawLine, frame: parsed.frame });
    points.push(parsed.frame);
  });

  if (!sawHeader && points.length > 0) {
    warnings.push('line 1 is not "Vista Script File" — read the file as plain frame lines');
  }
  if (points.length === 0) warnings.push('the script has no frame lines');
  return { points, lines, warnings };
}

export interface ImportPathOptions {
  /**
   * Speed in cm per frame for the imported nodes. Omit to estimate it from the
   * median distance between frames.
   */
  speed?: number;
}

export interface ImportedPath {
  path: PathState;
  /** Everything the approximation changes, plus the parser's warnings. */
  warnings: string[];
}

/** Median of a non-empty list (the mean of the two middles for an even count). */
function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/** The default path settings block with the imported speed and spline type. */
function importedSettings(speed: number): number[] {
  const words = [...DEFAULT_PATH_SETTINGS_WORDS];
  words[PATH_SETTING.avoid] = 0;
  words[PATH_SETTING.closedRuntime] = 0;
  words[PATH_SETTING.spline] = 1; // B-spline: the default, and what most exports came from
  words[PATH_SETTING.closed] = 0;
  words[PATH_SETTING.type] = 2; // air
  words[PATH_SETTING.speed] = speed;
  return words.slice(0, PATH_SETTING_WORDS);
}

/**
 * Turn a path `.SCR` into document path nodes.
 *
 * **Approximation:** a path is a spline over control nodes; the script holds
 * the expanded frames, which cannot be inverted exactly. This makes one node
 * per frame (at the frame position), B-spline/air, no target and no roll. The
 * speed is the median 3D frame spacing in cm/frame (clamped to ≥ 100 and
 * rounded) unless `options.speed` is given; because the renderer's sampling
 * filter only stores a frame when it is at least `speed/100` m from the
 * previous one, the median over-estimates the renderer speed by roughly half
 * a filter step (≈5 % on the G2 export). The warnings say all of this.
 */
export function importPathScript(text: string, options: ImportPathOptions = {}): ImportedPath {
  const parsed = parsePathScript(text);
  const warnings = [...parsed.warnings];
  const points = parsed.points;

  const spacings: number[] = [];
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1]!;
    const b = points[i]!;
    spacings.push(Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z));
  }
  const medianMetres = median(spacings);
  const estimated = Math.max(100, Math.round(medianMetres * 100));
  const speed =
    options.speed !== undefined && Number.isFinite(options.speed)
      ? Math.max(1, Math.round(options.speed))
      : estimated;

  const nodes: PathNode[] = points.map((point) => createPathNode(point.x, point.y, point.z, speed));

  if (points.length > 0) {
    warnings.push(
      `Imported ${points.length} frame${points.length === 1 ? '' : 's'} as ${nodes.length} path node${
        nodes.length === 1 ? '' : 's'
      }: a path is a spline over control nodes, so one node per frame only approximates the renderer curve — the imported camera will not reproduce the old frames exactly.`,
    );
    warnings.push(
      'Settings set to B-spline, air, avoid-terrain off and an open loop: the script stores expanded frames, not the renderer path settings.',
    );
    warnings.push(
      'Frame bank, heading and pitch were not imported, and the script has no target or roll columns: a path derives them from the nodes, so add targets and rolls to rebuild the old framing and camera roll.',
    );
    if (options.speed === undefined) {
      warnings.push(
        `Speed estimated at ${speed} cm/frame from the median frame spacing (${medianMetres.toFixed(
          2,
        )} m). The renderer's sampling filter makes the median an over-estimate; set the speed explicitly for an exact frame count.`,
      );
    }
  } else {
    warnings.push('No frame lines to import: the path is empty.');
  }

  return { path: { settingsWords: importedSettings(speed), nodes }, warnings };
}
