/**
 * Which inline editor the command palette shows for a setting, derived from
 * the catalogue's `range` text and the default's type.
 *
 * Only plain numeric settings get an editor: lists (positions, vectors, pairs)
 * and strings are edited on their screen, where the palette jumps instead.
 */

export interface SelectChoice {
  value: number;
  label: string;
}

export type ParamEditor =
  | { kind: 'toggle' }
  | { kind: 'select'; options: readonly SelectChoice[] }
  | { kind: 'number'; min?: number; max?: number; step: number; unit?: string };

/** The fields of a palette parameter the derivation reads. */
export interface ParamEditorInput {
  range: string | null;
  unit: string | null;
  defaultValue: unknown;
}

const NUMBER = String.raw`-?\d+(?:\.\d+)?`;

function normalise(range: string): string {
  return range.replace(/[−‒]/g, '-').trim();
}

/** `0 = slot sky, 1 = physical` -> options; null when the text is anything else. */
function labelledOptions(range: string): SelectChoice[] | null {
  const parts = range.split(/\s*,\s*/);
  if (parts.length < 2) return null;
  const options: SelectChoice[] = [];
  for (const part of parts) {
    const match = /^(-?\d+)\s*=\s*(.+)$/.exec(part);
    if (!match) return null;
    options.push({ value: Number(match[1]), label: match[2] ?? '' });
  }
  return options.sort((a, b) => a.value - b.value);
}

/** `1 / 2 / 4 / 8` -> options. */
function listedOptions(range: string): SelectChoice[] | null {
  const match = new RegExp(String.raw`^(${NUMBER}(?:\s*/\s*${NUMBER})+)(?:\s|$|;|\()`).exec(range);
  if (!match) return null;
  const values = (match[1] ?? '').split('/').map((part) => Number(part.trim()));
  if (values.length > 12 || values.some((value) => !Number.isFinite(value))) return null;
  return values.map((value) => ({ value, label: String(value) })).sort((a, b) => a.value - b.value);
}

/** The editor for a setting, or null when the palette cannot edit it inline. */
export function editorFor(input: ParamEditorInput): ParamEditor | null {
  const { defaultValue } = input;
  if (typeof defaultValue !== 'number' || !Number.isFinite(defaultValue)) return null;
  const range = normalise(input.range ?? '');
  const unit = input.unit && input.unit.length <= 4 ? input.unit : undefined;

  if (/^0\s*\/\s*1(?:\s|$|;|\()/.test(range)) return { kind: 'toggle' };
  const options = labelledOptions(range) ?? listedOptions(range);
  if (options && options.length >= 2) return { kind: 'select', options };

  // "0–100 (clamped)", "slider 0–255; …", "0…10000", "25–100".
  const bounds = new RegExp(
    String.raw`^(?:slider\s+)?(${NUMBER})\s*(?:–|…|\.\.|(?<=\d)-(?=\d))\s*(${NUMBER})`,
  ).exec(range);
  const decimals = /\d\.\d/.test(range) || !Number.isInteger(defaultValue) || /float/.test(range);
  const step = decimals ? 0.01 : 1;
  const editor: ParamEditor = { kind: 'number', step, ...(unit ? { unit } : {}) };
  if (bounds) {
    const low = Number(bounds[1]);
    const high = Number(bounds[2]);
    if (Number.isFinite(low) && Number.isFinite(high) && low < high) {
      editor.min = low;
      editor.max = high;
    }
  }
  return editor;
}

/** The value a toggle writes for a checked state. */
export function toggleValue(checked: boolean): 0 | 1 {
  return checked ? 1 : 0;
}
