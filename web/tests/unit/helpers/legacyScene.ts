// @vitest-environment node
/**
 * Synthetic legacy scenes for the format and tool tests.
 *
 * Older tests read reference saves kept outside the published tree. Those
 * files are not available here, so the tests build the same shapes from a
 * document instead: a `.V4S` byte stream written by the real kernel, imported
 * back through the public codec.
 *
 * A scene is a small padded working grid plus whatever sections the caller
 * asks for (a colour map, the tree codes, the water overlay, the document's
 * own path/objects). The bytes are a genuine VP4 container, so a test can go
 * through `parseContainer`/`documentFromV4s` exactly as File ▸ Open does.
 */
import { MemoryBlobStore } from '@/io/blobStore';
import { createDefaultDocument, type SceneDocument } from '@/scene/document';
import type { TerrainGrid } from '@/scene/terrain';
import {
  containerBytesFromDocument,
  parseContainer,
  setTextureTableKernel,
  type ParsedV4s,
  type V4sExportOptions,
} from '@/scene/v4s';

import { loadKernel, type TestKernel } from './kernel';

/** Build a padded working grid from a height function over buffer cells. */
export function gridFrom(
  width: number,
  height: number,
  heightAt: (col: number, row: number) => number,
): TerrainGrid {
  const stride = width + 2;
  const data = new Int16Array(stride * (height + 2));
  for (let row = 0; row < height + 2; row += 1) {
    for (let col = 0; col < width + 2; col += 1) {
      data[row * stride + col] = heightAt(col, row);
    }
  }
  return { width, height, data };
}

export interface SyntheticSceneOptions {
  /** The working grid the file's elevation section carries. */
  grid: TerrainGrid;
  /** Edit the document before it is written (path, objects, settings, …). */
  mutate?: (document: SceneDocument) => void;
  /** The full colour map, one slot per buffer sample (`(h+2)·(w+2)`). */
  colorMap?: Uint8Array | null;
  /** The tree layer's auto codes, `(h+1)·(w+1)` bytes. */
  treeCodes?: Uint8Array | null;
  /** The runtime water overlay, one slot per buffer sample. */
  waterSlots?: Uint8Array | null;
  /** The generated cloud pattern, when the scene carries a `clouds` section. */
  cloudPattern?: Uint8Array | null;
  sections?: V4sExportOptions['sections'];
  embedTextures?: boolean;
}

export interface SyntheticScene {
  kernel: TestKernel;
  document: SceneDocument;
  blobs: MemoryBlobStore;
  grid: TerrainGrid;
  /** The written `.V4S` bytes. */
  bytes: Uint8Array;
  /** The same bytes parsed by the kernel, as File ▸ Open sees them. */
  parsed: ParsedV4s;
}

/** Build a `.V4S` from a document and a grid, then parse it back. */
export async function buildSyntheticScene(options: SyntheticSceneOptions): Promise<SyntheticScene> {
  const kernel = await loadKernel();
  // The document seeds bundled textures, so its objects section names them;
  // reading it back needs the real table codec (the app's worker client).
  setTextureTableKernel({
    parseTextureTable: async (data) => kernel.parseTextureTable(data),
    decodeTextureBlob: async (data, slot, sectionStart) =>
      kernel.decodeTextureBlob(data, slot, sectionStart),
    textureMips: async (data, width, height) => kernel.textureMips(data, width, height),
  });
  const document = createDefaultDocument();
  options.mutate?.(document);
  const blobs = new MemoryBlobStore();
  const container = await containerBytesFromDocument(document, blobs, {
    grid: options.grid,
    colorMap: options.colorMap,
    treeCodes: options.treeCodes,
    waterSlots: options.waterSlots,
    cloudPattern: options.cloudPattern,
    sections: options.sections,
    embedTextures: options.embedTextures,
  });
  const bytes = kernel.writeV4s(container);
  return {
    kernel,
    document,
    blobs,
    grid: options.grid,
    bytes,
    parsed: parseContainer(kernel.parseV4s(bytes)),
  };
}

/** A cell's buffer index in a padded working grid. */
export function at(grid: TerrainGrid, col: number, row: number): number {
  return row * (grid.width + 2) + col;
}
