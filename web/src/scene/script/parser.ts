/**
 * `.SCR` parser (script-commands.md "File format").
 *
 *  - line 1 must be exactly `Vista Script File`;
 *  - line 2 is skipped by the renderer's runner;
 *  - later lines are cut at the first CR/LF, tabs become spaces;
 *  - the first word is the command (matched case-insensitively by the
 *    interpreter), the rest are whitespace-separated arguments — **no
 *    quoting**, so a path cannot contain spaces;
 *  - a line whose first character is a digit, `-` or `+` is a frame line:
 *    `X, Y, Z, Bank, Heading, Pitch` (commas required, exactly six values).
 *
 * The bundled `IQ/*.scr` presets end with a DOS EOF byte (0x1A) on its own
 * line; it is stripped, because the renderer's Quality menu runs those files
 * without a script error.
 */

export const SCRIPT_HEADER = 'Vista Script File';

/**
 * Decode `.SCR` bytes. The renderer format is byte-per-character (Latin-1),
 * and its paths can carry non-ASCII bytes (`C:\Caf\xe9.v4s`); decoding as
 * UTF-8 would replace them with U+FFFD. Both Run Script and the Path screen's
 * import use this one decoder.
 */
export function decodeScriptBytes(bytes: Uint8Array): string {
  return new TextDecoder('latin1').decode(bytes);
}

export type ScriptLine =
  | { kind: 'command'; line: number; name: string; args: string[] }
  | { kind: 'frame'; line: number; values: number[] }
  | { kind: 'comment'; line: number }
  | { kind: 'blank'; line: number }
  | { kind: 'invalid'; line: number; text: string; reason: string };

const FRAME_PATTERN =
  /^\s*([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s*,\s*([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s*,\s*([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s*,\s*([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s*,\s*([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s*,\s*([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s*$/;

/** Split a script into lines. Throws when the header line is wrong. */
export function parseScript(text: string): ScriptLine[] {
  const lines = stripDosEof(text).replace(/\r\n?/g, '\n').split('\n');
  const header = lines[0] ?? '';
  if (header !== SCRIPT_HEADER) {
    throw new Error(`not a Script: line 1 is ${JSON.stringify(header)}`);
  }
  const out: ScriptLine[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const lineNumber = index + 1;
    const raw = (lines[index] ?? '').replace(/\t/g, ' ');
    // Line 2 is skipped by the renderer's runner.
    if (lineNumber <= 2) {
      out.push({ kind: 'blank', line: lineNumber });
      continue;
    }
    const trimmed = raw.trim();
    if (trimmed === '') {
      out.push({ kind: 'blank', line: lineNumber });
      continue;
    }
    const first = trimmed[0]!;
    if (first >= '0' && first <= '9') {
      out.push(frameLine(lineNumber, trimmed));
      continue;
    }
    if (first === '-' || first === '+') {
      out.push(frameLine(lineNumber, trimmed));
      continue;
    }
    const words = trimmed.split(/\s+/);
    const name = words[0]!;
    if (name.toLowerCase() === 'rem' || name.startsWith(';')) {
      out.push({ kind: 'comment', line: lineNumber });
      continue;
    }
    out.push({ kind: 'command', line: lineNumber, name, args: words.slice(1) });
  }
  return out;
}

/** Drop the DOS end-of-file byte the bundled `IQ/*.scr` presets end with. */
function stripDosEof(text: string): string {
  return text.split(String.fromCharCode(0x1a)).join('');
}

function frameLine(line: number, text: string): ScriptLine {
  const match = FRAME_PATTERN.exec(text);
  if (!match) {
    return {
      kind: 'invalid',
      line,
      text,
      reason: 'frame line needs six comma-separated numbers (X, Y, Z, Bank, Heading, Pitch)',
    };
  }
  return { kind: 'frame', line, values: match.slice(1, 7).map(Number) };
}

/**
 * Expand the placeholders `vp_render.py` uses: `{install}`, `{scenes}` and
 * `{job}` (Windows paths in the reference scripts).
 */
export function expandPlaceholders(text: string, values: Readonly<Record<string, string>>): string {
  return text.replace(/\{(install|scenes|job)\}/g, (match, key: string) => values[key] ?? match);
}
