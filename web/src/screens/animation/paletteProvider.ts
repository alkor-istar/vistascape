/**
 * Command-palette entries of the keyframe feature (usability plan U8): one
 * "Add key for <setting>" command per animatable setting (vector settings per
 * component). Running one adds a key with the setting's current value at the
 * current preview frame, then shows the Animation screen's timeline.
 */
import { registerPaletteProvider, type PaletteEntry } from '@/app/paletteEntries';
import { addKey } from '@/scene/trackEdits';
import { animateClassOf, settingComponents } from '@/scene/tracks';
import { useUiStore } from '@/scene/uiState';

/** The entries, from the lazy palette catalogue. */
export async function trackPaletteEntries(): Promise<PaletteEntry[]> {
  const { PALETTE_PARAMETERS } = await import('@/scene/schema.palette.gen');
  const entries: PaletteEntry[] = [];
  for (const row of PALETTE_PARAMETERS) {
    if (row.animate === null || animateClassOf(row.id) === null) continue;
    const count = settingComponents(row.id);
    for (let index = 0; index < Math.max(1, count); index += 1) {
      const vector = count > 1;
      const target = { kind: 'setting' as const, id: row.id, ...(vector ? { index } : {}) };
      entries.push({
        id: `add-key:${row.id}${vector ? `.${index}` : ''}`,
        kind: 'command',
        title: `Add key for ${row.label}${vector ? ` [${index}]` : ''}`,
        detail: `Keyframes · ${row.animate}`,
        keywords: ['keyframe', 'animate', 'track', row.id.replace(/_/g, ' '), row.group],
        run: (host) => {
          const frame = useUiStore.getState().pathFrame ?? 0;
          if (addKey(target, frame)) host.showScreen('animation');
        },
      });
    }
  }
  return entries;
}

/** Register the provider; returns the function that removes it. */
export function registerTrackPaletteProvider(): () => void {
  return registerPaletteProvider(trackPaletteEntries);
}
