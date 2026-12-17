import { useEffect, useMemo, useState } from 'react';

import { prettyName } from '@/scene/materialRoles';
import { loadSchemaCatalog } from '@/scene/schemaCatalog';
import { selectDocument, useSceneStore } from '@/scene/store';

export interface SlotNames {
  /** The catalogue names (lazy chunk); empty until loaded. */
  catalogue: ReadonlyMap<number, string>;
  loaded: boolean;
  /** The label of a slot: the user's name, the catalogue's, or `slot N`. */
  nameOf: (slot: number) => string;
}

/** Slot names for the panel: user names over the lazy catalogue. */
export function useSlotNames(): SlotNames {
  const [catalogue, setCatalogue] = useState<ReadonlyMap<number, string> | null>(null);
  const materials = useSceneStore(selectDocument).materials;
  useEffect(() => {
    let live = true;
    void loadSchemaCatalog().then((loaded) => {
      if (live) setCatalogue(new Map(loaded.colors.map((row) => [row.slot, row.name])));
    });
    return () => {
      live = false;
    };
  }, []);
  return useMemo(() => {
    const names = catalogue ?? new Map<number, string>();
    return {
      catalogue: names,
      loaded: catalogue !== null,
      nameOf: (slot: number) =>
        materials?.names?.[String(slot)] ?? names.get(slot) ?? `slot ${slot}`,
    };
  }, [catalogue, materials]);
}

export { prettyName };
