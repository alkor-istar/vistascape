/**
 * The Quality menu's presets.
 *
 * Each preset is a checked-in command list applied through the same setters
 * the `.SCR` interpreter uses, so the menu and a script cannot drift apart.
 * `User` is a no-op.
 */
import presetData from './qualityPresets.json';
import type { SceneDocument } from './document';
import { setterFor } from './script/commands';

export type QualityPresetId = 'low' | 'medium' | 'high' | 'ultra' | 'user';

export interface QualityPreset {
  id: QualityPresetId;
  /** Menu label. */
  label: string;
  /** Install-relative script the preset comes from. */
  script: string;
  /** The script's command lines, in order (header and comments dropped). */
  commands: readonly string[];
}

const data = presetData as unknown as {
  presets: { id: string; label: string; script: string; commands: string[] }[];
};

export const QUALITY_PRESETS: readonly QualityPreset[] = data.presets.map((preset) => ({
  id: preset.id as QualityPresetId,
  label: preset.label,
  script: preset.script,
  commands: preset.commands,
}));

export function qualityPreset(id: string): QualityPreset | undefined {
  return QUALITY_PRESETS.find((preset) => preset.id === id);
}

/**
 * Apply a preset to a document draft: one setter call per command line, the
 * same ones the interpreter would run. The caller wraps this in a single
 * `store.update`, so a preset is one undoable step.
 */
export function applyQualityPreset(draft: SceneDocument, preset: QualityPreset): void {
  for (const line of preset.commands) {
    const [name, ...args] = line.trim().split(/\s+/);
    if (!name) continue;
    setterFor(name)?.(draft, args);
  }
}
