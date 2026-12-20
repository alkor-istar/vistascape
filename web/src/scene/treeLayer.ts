/**
 * The tree layer: the placement map and the per-tree instance records.
 *
 * The renderer bakes the tree codes into the colour map's high byte; VistaScape
 * keeps them as a separate layer (docs/architecture.md *Improvements*) so trees
 * can change without recolouring the terrain. The colour map is still the
 * placement input — only the under-tree slots `0x38..=0x3b` are eligible — so
 * the ground colour and the population stay coupled exactly as in the renderer.
 *
 * User-placed trees come from the document (`objects`, codes `0x3c..=0x3f`,
 * objects.md rule 1) and are handed to the kernel with the placement
 * parameters, so they share the auto trees' prologue, templates and stamp.
 *
 * The layer is derived state: `colorMaps.ts` computes it right after the colour
 * map (placement reads the slots) and before the shade map (the tree stamp
 * marks the shade map), and the renderer draws from it.
 */
import { currentFeatures, type FeatureFlags } from '@/render/features';

import type { SceneDocument, SceneObject } from './document';
import { houseCode } from './houseLayer';
import { effectiveGridSpacing, type TerrainGrid } from './terrain';

/**
 * The user-placed tree species in code order: `objects.md` rule 1's
 * `0x3c..=0x3f`, species = `code - 0x3c` (the sweep remaps by −0x1a and calls
 * the same tree emitter as the auto-planted `0x22..=0x25`).
 */
export const USER_TREE_SPECIES = ['palm', 'oak', 'cactus', 'pine'] as const;

/** First user-placed tree code (palm); the four are `0x3c..=0x3f`. */
export const USER_TREE_BASE = 0x3c;

/** First auto-planted tree code (palm); the four are `0x22..=0x25`. */
export const AUTO_TREE_BASE = 0x22;

/**
 * The auto-planted codes a loaded scene's colour map stores in its high bytes
 * (`0x22..=0x25`), one code per placement cell (`rows × cols`).
 *
 * The placement map's shape is the buffer's first `rows × cols` cells: the
 * same `(h+1) × (w+1)` region the placement pass walks (the last buffer row
 * and column have no `+1` corner). `data` is the `.V4S` colour map's raw
 * little-endian words, row-major, `stride × (rows + 1)` samples.
 *
 * A loaded VP4 scene draws these codes **verbatim** until an edit invalidates
 * its colour map (, open-questions-static §3): the renderer never
 * re-plants from the stored (post-cliff) slots, which loses the trees a cliff
 * overwrote and re-randomises a density below 256 (TR12). The user trees are
 * not taken from here — they are document objects (`objectsFromColormap`), so
 * deleting one removes it.
 */
export function storedAutoTreeCodes(
  data: Uint8Array,
  stride: number,
  rows: number,
  cols: number,
): Uint8Array {
  const codes = new Uint8Array(rows * cols);
  if (data.length < stride * (rows + 1) * 2) return codes;
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      const high = data[(row * stride + col) * 2 + 1]!;
      if (high >= AUTO_TREE_BASE && high <= AUTO_TREE_BASE + 3) {
        codes[row * cols + col] = high;
      }
    }
  }
  return codes;
}

/** The user tree code an object type places, or null for a house. */
export function userTreeCode(type: SceneObject['type']): number | null {
  const species = (USER_TREE_SPECIES as readonly string[]).indexOf(type);
  return species < 0 ? null : USER_TREE_BASE + species;
}

/** `document.objects`' trees as the kernel's `[col, row, code]` triples. */
export function userTrees(document: SceneDocument): [number, number, number][] {
  const out: [number, number, number][] = [];
  for (const object of document.objects) {
    const code = userTreeCode(object.type);
    if (code !== null) out.push([object.cell[0], object.cell[1], code]);
  }
  return out;
}

/**
 * `document.objects`' houses as `[col, row]` cells: a house owns the colour
 * map's high byte, so the auto pass skips its cell without a draw.
 */
export function houseBlockCells(document: SceneDocument): [number, number][] {
  const out: [number, number][] = [];
  for (const object of document.objects) {
    if (houseCode(object.type) !== null) out.push([object.cell[0], object.cell[1]]);
  }
  return out;
}

/** The kernel's `TreeParams` (docs/parameters.md §Trees). */
export interface TreeParams {
  trees: number;
  tree_3d: number;
  tree_detail: number;
  tree_texture: number;
  tree_density: [number, number, number, number];
  tree_size: [number, number, number, number];
  tree_zone_types: [number, number, number, number];
  tree_leaves: [number, number, number, number];
  tree_bend: [number, number, number, number];
  /** 16 type slots: zone 1–4 × slot 0–3 (docs/architecture.md rule 4). */
  zone_lists: number[];
  grid_dx: number;
  grid_dy: number;
  /** The LOD's lens factor (`focal_mm/16`) and the Image size's larger dimension. */
  focal: number;
  maxdim: number;
  polygon_size: number;
  /** The non-destructive vertical scale (placement and the base read it). */
  vertical_scale: number;
  /**
   * The scene's random seed (the same value as `ColorMapParams.random_seed`):
   * the tree pass continues the colour pass's RNG stream.
   */
  random_seed: number;
  /** The document's user-placed trees, `[col, row, code]` with `0x3c..=0x3f`. */
  user_trees: [number, number, number][];
  /** The document's placed houses as `[col, row]` (they block auto-placement). */
  house_cells: [number, number][];
  /**
   * Enhanced Poisson-disk (blue-noise) placement (`POISSON_TREES`). When true
   * the kernel replaces the per-cell Bernoulli draw with deterministic
   * minimum-spacing selection at the same expected density; false is the
   * classic pass byte for byte.
   */
  poisson: boolean;
  /**
   * Enhanced ecological placement (`ECOLOGICAL_TREES`): the Poisson pass's
   * per-cell probability is scaled by the ground's suitability (moisture,
   * slope, aspect, altitude band; `kernel/src/trees/ecology.rs`). Only read
   * when `poisson` is on.
   */
  ecology: boolean;
  /** `tree_ecology`: `[moisture weight, max slope°, aspect bias]`. */
  tree_ecology: [number, number, number];
  /**
   * Enhanced visible branch bending (`TREE_BENDING`): the 3D templates' bend
   * split fires on shorter branches with a larger kink; false is the classic
   * split byte for byte.
   */
  enhanced_bend: boolean;
}

/**
 * Floats per instance: `x, y, z, scale, jitterA, jitterB, jitterC, tilt,
 * species, variant, col, row, variant3d` (the kernel's
 * `trees::INSTANCE_STRIDE`). `variant` is the 2D template variant (sixteen
 * values); `variant3d` is the 3D one (four, so an arm cactus keeps its half).
 *
 * The last three, the **un-jittered placement cell** and the 3D variant, are
 * CPU-side only: the GPU pack uploads the first 8 and the bucketing reads the
 * species/variants, but the RenderRange/bounding-box gate tests `col`/`row`
 * (terrain.md rule 4, R6).
 */
export const TREE_INSTANCE_STRIDE = 13;

/** One tree layer for one grid. */
export interface TreeLayer {
  grid: TerrainGrid;
  /**
   * `(h+1) * (w+1)` object codes: 0 = none, `0x22..=0x25` = an auto-planted
   * species, `0x3c..=0x3f` = a user-placed one.
   */
  codes: Uint8Array;
  /** `count * TREE_INSTANCE_STRIDE` floats. */
  instances: Float32Array;
  count: number;
}

/**
 * The kernel parameters for a document (and its grid, kept in the signature
 * because every caller has one; the LOD pair no longer reads the grid — TR11).
 *
 * `polygonSize` replaces the document's `settings.polygon_size` when given: the
 * animation frame loop forces 1 for every frame (docs/architecture.md rule
 * 11), and the derived maps must be built for the same value the frame is drawn
 * with. `colorMaps.ts` owns the transient override and passes it here; callers
 * that want the document's own value omit it.
 *
 * `features` defaults to the live Enhanced flags (`currentFeatures()`); a test
 * or preview can pass `resolveFeatures(true, { poissonTrees: true })` to force
 * the Poisson-disk path while the default flag is still pending.
 */
export function treeParams(
  document: SceneDocument,
  _grid: TerrainGrid,
  polygonSize?: number,
  features: FeatureFlags = currentFeatures(),
): TreeParams {
  const settings = document.settings;
  const [gridDx, gridDy] = effectiveGridSpacing(document);
  return {
    trees: settings.trees,
    tree_3d: settings.tree_3d,
    tree_detail: settings.tree_detail,
    tree_texture: settings.tree_texture,
    tree_density: [...settings.tree_density] as TreeParams['tree_density'],
    tree_size: [...settings.tree_size] as TreeParams['tree_size'],
    tree_zone_types: [...settings.tree_zone_types] as TreeParams['tree_zone_types'],
    tree_leaves: [...settings.tree_leaves] as TreeParams['tree_leaves'],
    tree_bend: [...settings.tree_bend] as TreeParams['tree_bend'],
    zone_lists: [...document.trees.zoneLists],
    grid_dx: gridDx,
    grid_dy: gridDy,
    // The decoded pair (TR11, docs/architecture.md rule 5):  is the lens
    // **factor** (`focal_mm/16`, 2.0 at 32 mm) and  the **Image
    // size's larger dimension** (800 at 800×600). This is exactly the pair
    // `houseDraw` uses; the product is 1600 at the refs, not the pre-TR11
    // focal-in-mm × grid's 258 (8256). The layer itself (placement and the
    // instance records) never reads the lod, so `treeLayerKey` stays
    // independent of these; `treeTemplateKey` includes them because the 3D
    // templates' bend split does.
    focal: Math.max(1, settings.focal_length || 2),
    maxdim: Math.max(1, settings.image_size[0], settings.image_size[1]),
    polygon_size:
      polygonSize !== undefined && Number.isFinite(polygonSize)
        ? Math.trunc(polygonSize)
        : settings.polygon_size,
    vertical_scale: Number.isFinite(settings.vertical_scale) ? settings.vertical_scale : 1,
    // `colorParams`' `int()`: the seed the colour pass starts the stream with.
    random_seed: Number.isFinite(settings.random_seed) ? Math.trunc(settings.random_seed) : 0,
    user_trees: userTrees(document),
    house_cells: houseBlockCells(document),
    poisson: features.poissonTrees,
    // Ecology refines the Poisson pass only; without it the flag is inert, so
    // it is folded to false and stays out of the layer key.
    ecology: features.poissonTrees && features.ecologicalTrees,
    tree_ecology: ecologySetting(settings.tree_ecology),
    enhanced_bend: features.treeBending,
  };
}

/** `tree_ecology` with non-finite entries replaced by the defaults. */
function ecologySetting(value: readonly number[] | undefined): [number, number, number] {
  const fallback = [0.6, 40, 0.2] as const;
  return [0, 1, 2].map((index) => {
    const entry = value?.[index];
    return typeof entry === 'number' && Number.isFinite(entry) ? entry : fallback[index]!;
  }) as [number, number, number];
}

/**
 * What the tree *layer* (placement + the per-tree prologue) reads: the master
 * switch, the densities, the type lists, the sizes (the prologue's size
 * jitter), the cell spacing, the vertical scale (the slope test and the base),
 * the random seed (the stream placement continues), the user-placed trees, the
 * houses (they block their cells) and the Enhanced Poisson-disk switch (it
 * changes the placement pass). Lens, 3D switch, detail, bend, leaves, texture
 * and polygon size only change the templates, the draw or the stamp, so they
 * are not part of it.
 *
 * `objectsRevision` is the store's `revisions.objects`: a placement edit
 * rebuilds the layer even when the tree list comes out identical (a house
 * click), which keeps the layer and the document in step.
 */
export function treeLayerKey(params: TreeParams, objectsRevision: number): string {
  return JSON.stringify([
    params.trees,
    params.tree_density,
    params.tree_zone_types,
    params.zone_lists,
    params.tree_size,
    params.grid_dx,
    params.grid_dy,
    params.vertical_scale,
    params.random_seed,
    params.user_trees,
    params.house_cells,
    params.poisson,
    // Only an input while the ecological pass runs: flag-off keys are as before.
    ...(params.ecology ? [params.tree_ecology] : []),
    objectsRevision,
  ]);
}

/**
 * What the mesh templates read (`trees::templates`): the 3D switch, the sizes,
 * the bending, the leaves, the bend test's lens terms and `tree_texture` (which
 * adds the per-species billboard, docs/architecture.md rule 6).
 */
export function treeTemplateKey(params: TreeParams): string {
  return JSON.stringify([
    params.tree_3d,
    params.tree_texture,
    params.tree_size,
    params.tree_bend,
    params.enhanced_bend,
    params.tree_leaves,
    params.focal,
    params.maxdim,
  ]);
}

/**
 * What gates the tree shade stamp (`trees::stamp_shadow`).
 *
 * `polygon_size` is in the key because the stamp only exists at 1: a running
 * animation forces 1 (docs/architecture.md rule 11) while the document may
 * say 2, so the key must follow the *effective* value `treeParams` used, not the
 * document's, or the shade map would survive a change of gate.
 */
export function treeStampKey(params: TreeParams): string {
  return JSON.stringify([params.trees, params.polygon_size]);
}

/** An empty layer for a grid (trees off). */
export function emptyTreeLayer(grid: TerrainGrid): TreeLayer {
  return {
    grid,
    codes: new Uint8Array(0),
    instances: new Float32Array(0),
    count: 0,
  };
}
