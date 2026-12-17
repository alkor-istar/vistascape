/**
 * The material-slot frame of a final render.
 *
 * The slot attachment holds one byte per drawn pixel: the colour slot of the
 * surface that won the depth test. A final render with `keepSlots` returns it
 * at output size, so a tool can ask "which material is under this pixel"
 * (the material editor's eyedropper, slot picking on a finished render).
 *
 * Slots are labels, not colours: they are never averaged. The output pixel
 * takes the source sample nearest its centre, which is the centre sample of
 * its `factor × factor` supersample block.
 */
import type { RenderTile } from './tiles';

/** Collects the nearest-sample slot byte of every output pixel, tile by tile. */
export class SlotFrame {
  readonly width: number;
  readonly height: number;
  /** Top-down slot bytes, `width × height`. */
  readonly output: Uint8Array;

  private readonly factor: number;
  private readonly sourceWidth: number;
  private readonly sourceHeight: number;
  private readonly centre: number;

  constructor(width: number, height: number, factor: number) {
    this.width = width;
    this.height = height;
    this.factor = Math.max(1, Math.round(factor));
    this.sourceWidth = width * this.factor;
    this.sourceHeight = height * this.factor;
    this.centre = Math.floor(this.factor / 2);
    this.output = new Uint8Array(width * height);
  }

  /**
   * Add one tile's slot bytes (one per pixel, bottom-up rows as `readPixels`
   * returns them). Tiles may arrive in any order.
   */
  addTile(tile: RenderTile, sources: Uint8Array): void {
    const { factor, centre } = this;
    const rows = Math.max(0, Math.min(tile.height, this.sourceHeight - tile.y));
    const columns = Math.max(0, Math.min(tile.width, this.sourceWidth - tile.x));
    for (let row = 0; row < rows; row += 1) {
      // Bottom-up source row `tile.y + row` is top-down row `sourceHeight - 1 - …`.
      const sourceY = this.sourceHeight - 1 - (tile.y + row);
      if (sourceY % factor !== centre) continue;
      const outY = (sourceY - centre) / factor;
      for (let col = 0; col < columns; col += 1) {
        const sourceX = tile.x + col;
        if (sourceX % factor !== centre) continue;
        this.output[outY * this.width + (sourceX - centre) / factor] =
          sources[row * tile.width + col]!;
      }
    }
  }
}
