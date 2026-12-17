/**
 * Command-palette entries the Materials panel contributes: slots the user
 * named (the catalogue's 50 slots are already searchable) and user groups.
 */
import { registerPaletteProvider, type PaletteEntry } from '@/app/paletteEntries';
import { roleById, roleOf } from '@/scene/materialRoles';
import { useMaterialUi } from '@/scene/materialUiState';
import { useSceneStore } from '@/scene/store';

/** Entries for the current document's named slots and groups. */
export function materialPaletteEntries(): PaletteEntry[] {
  const materials = useSceneStore.getState().document.materials;
  const entries: PaletteEntry[] = [];
  for (const [key, name] of Object.entries(materials?.names ?? {})) {
    const slot = Number(key);
    entries.push({
      id: `material:${slot}`,
      kind: 'colour',
      title: `Colour: ${name}`,
      detail: `Materials · slot ${slot}`,
      keywords: [name, roleById(roleOf(slot)).label, `slot ${slot}`],
      run: (host) => host.openColourEditor('all', slot),
    });
  }
  for (const group of materials?.groups ?? []) {
    entries.push({
      id: `material-group:${group.id}`,
      kind: 'colour',
      title: `Colours: group ${group.name}`,
      detail: `Materials · ${group.slots.length} slots`,
      keywords: [group.name, 'group', 'materials'],
      run: (host) => {
        host.openColourEditor('all', group.slots[0]);
        useMaterialUi.getState().setSelection(group.slots);
        useMaterialUi.getState().setRoleFilter(`group:${group.id}`);
      },
    });
  }
  return entries;
}

/** Register the provider; returns the function that removes it. */
export function registerMaterialPaletteProvider(): () => void {
  return registerPaletteProvider(materialPaletteEntries);
}
