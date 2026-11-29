/**
 * File ▸ Export ▸ Ground Colors ▸ Ground Colors as TGA… (F2).
 *
 * The renderer's writer (, decoded 2026-11-26) traverses the colour
 * map's interior cells and writes one 24-bit pixel per cell: the colour-map
 * low byte selects a slot, and the slot's RGB becomes the pixel. The image is
 * exactly the grid's working size (`w × h`, no border), stored bottom row
 * first with descriptor 0 (bottom-left origin), and `targa_rle` chooses type
 * 10 RLE vs type 2 — the same sticky field a Shift+Save Targa answer or a
 * loaded scene sets.
 *
 * VistaScape's colour map is already the derived post-cliff map the renderer
 * uses (`scene/colorMaps.ts`), so this reuses it rather than recomputing
 * colours. PCX ground colours and "View as Ground Colors" stay excluded (F2);
 * see docs/formats/dem.md § Ground-colour TGA export.
 */
import { saveFile, withExtension, extensionOf } from '@/io/fileAccess';
import { encodeTga24 } from '@/io/imageEncode';
import { getColorMaps, whenColorMapsSettled } from '@/scene/colorMaps';
import { settleAppliedTerrain, getTerrainRuntime } from '@/scene/terrainRuntime';
import { useSceneStore } from '@/scene/store';

/** The scene file's stem (`yosemite.v4s` → `yosemite`). */
function sceneStem(): string {
  const fileName = useSceneStore.getState().fileName ?? 'landscape.v4s';
  const base = fileName.split(/[\\/]/).pop() ?? 'landscape.v4s';
  const extension = extensionOf(base);
  return extension ? base.slice(0, base.length - extension.length) : base;
}

/** A colour slot's RGB from the document's colour table (black when absent). */
export type GroundColourSlot = readonly [number, number, number];

/**
 * The ground-colour image: one RGBA pixel per colour-map cell, top-down with
 * the grid's north row first.
 *
 * The renderer's writer walks `row` and `col` from 0 to
 * `h`/`w` − 1 (the interior cells; the border sample row/column is not part of
 * the texture) and stores the image bottom row first. Building it top-down
 * here lets `encodeTga24` do the one origin flip, and keeps the mapping
 * testable without a renderer.
 */
export function groundColourRgba(
  width: number,
  height: number,
  colorMap: Uint8Array | null,
  slots: readonly (GroundColourSlot | { rgb: readonly number[] })[],
): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  const stride = width + 2;
  for (let row = 0; row < height; row += 1) {
    const sourceRow = height - 1 - row;
    for (let col = 0; col < width; col += 1) {
      const slot = colorMap ? (colorMap[sourceRow * stride + col] ?? 0) : 0;
      const entry = slots[slot];
      const rgb = entry ? ('rgb' in entry ? entry.rgb : entry) : ([0, 0, 0] as const);
      const at = (row * width + col) * 4;
      rgba[at] = rgb[0] ?? 0;
      rgba[at + 1] = rgb[1] ?? 0;
      rgba[at + 2] = rgb[2] ?? 0;
      rgba[at + 3] = 255;
    }
  }
  return rgba;
}

/**
 * Export the live ground colours as a 24-bit TGA. Returns the status-bar
 * message; a cancelled save is not an error.
 */
export async function exportGroundColoursTga(): Promise<string> {
  // An export writes the applied landscape, never an uncommitted preview.
  await settleAppliedTerrain();
  await whenColorMapsSettled();
  const grid = getTerrainRuntime().grid;
  if (!grid) return 'Nothing to export — generate a landscape first.';
  const maps = getColorMaps().maps;
  if (!maps || maps.grid !== grid) {
    return 'Ground Colors as TGA: need to calculate colors first!';
  }

  const width = grid.width;
  const height = grid.height;
  const rgba = groundColourRgba(
    width,
    height,
    maps.color,
    useSceneStore.getState().document.colours.slots,
  );

  const bytes = encodeTga24(
    { width, height, rgba },
    { rle: useSceneStore.getState().document.settings.targa_rle !== 0 },
  );
  const name = withExtension(`${sceneStem()}-ground-colours`, '.tga');
  const saved = await saveFile(name, bytes, '.tga', 'Targa ground colours');
  return saved
    ? `Exported ${saved} (${width} × ${height}, ${bytes.byteLength.toLocaleString()} bytes)`
    : 'Ground colours export cancelled';
}
