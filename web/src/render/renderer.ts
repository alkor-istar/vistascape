/**
 * The WebGL2 renderer.
 *
 * Message-style API: the owner pushes a scene (`setScene`) and asks for frames
 * (`render` for the live preview, `renderImage` for a final render). The
 * renderer never reads the store — that keeps it testable and keeps the
 * render-on-demand logic in one place (`preview.ts`).
 *
 * What it draws: the full Classic path — the sky dome with horizon, stars,
 * sun/moon discs and the cloud layer, the terrain and water passes driven by
 * the kernel's colour/shade/wave maps, the ground texture arrays, 2D/3D tree
 * instances and objects, then the atmosphere overlay. Every pass carries the
 * Classic/Enhanced mode flag.
 */
import type { AtmosphereAssets } from '@/scene/atmosphereAssets';
import type { DerivedMaps } from '@/scene/colorMaps';
import type { SceneDocument } from '@/scene/document';
import type { ImageAsset, ImageAssets } from '@/scene/imageAssets';
import { activeEdits, effectiveGridSpacing, type TerrainGrid } from '@/scene/terrain';
import { HOUSE_INSTANCE_STRIDE, type HouseLayer } from '@/scene/houseLayer';
import { TREE_INSTANCE_STRIDE, type TreeLayer } from '@/scene/treeLayer';
import type { TextureAsset, TextureAssets } from '@/scene/textureAssets';
import { rawSeaLevel, settingVerticalScale } from '@/scene/verticalScale';
import type { WaveField } from '@/scene/waterField';
import { waveParams } from '@/scene/waterField';

import {
  aabbInFrustum,
  cameraFrame,
  frustumPlanes,
  integerFrame,
  viewProjection,
  withIntegerFrame,
  type CameraFrame,
  type Mat4,
  type Vec3,
} from './camera';
import { GpuDevice, type ContextLossInfo, type QualityTier } from './gpu/device';
import {
  anisotropyLimit,
  finalTileLimit,
  previewDetailBudget,
  textureArrayMaxEdge,
  treeInstanceCap,
} from './gpu/tier';
import { ProgramCache, type Program } from './gpu/program';
import { SlotFrame } from './slotFrame';
import { createRenderTarget, Texture2D, type RenderTarget } from './gpu/resources';
import { TEXTURE_CLASS_LIMIT, TextureArraySet } from './gpu/textures';
import { PER_FRAME_BINDING, UniformBlock, PER_FRAME_FIELDS } from './gpu/uniforms';
import type { BoundTextureArrays, TextureReliefLayers } from './gpu/textures';
import {
  disc,
  solidDiscTexture,
  hazeH,
  hazeWeight,
  horizonPlane,
  skyDome,
  starField,
  MOON_RADIUS_SCALE,
  SUN_RADIUS_SCALE,
  type AtmosphereInputs,
  type ColourMesh,
  type DiscMesh,
  type SlotColour,
  type StarField,
} from './atmosphere';
import { AERIAL_PARAMS } from './aerial';
import { DynamicColourMesh, type AlphaMesh } from './atmosphereMesh';
import {
  CloudLayerCache,
  TiledCloudLayerCache,
  cloudDrawPass,
  cloudFadeRange,
  type CloudInputs,
} from './clouds';
import { HeightTexture, diffGridRect } from './heightTexture';
import { skyAmbientUniform } from './skyAmbient';
import { atmosphereParams as skyAtmosphereParams } from './skyModel';
import {
  ANALYSIS_LAYERS,
  analysisViewUniform,
  HORIZON_LAYERS,
  TERRAIN_AUX_UNIT,
  TerrainAuxTexture,
  type AnalysisView,
  type TerrainAuxMaps,
} from './terrainAux';
import {
  FOREGROUND_BLACK_KEY,
  ImageQuad,
  compositeForeground,
  hasAlphaTransparency,
  imagePassFrame,
  imagePassScale,
  placementOf,
  type ImagePlacement,
} from './imageQuad';
import {
  exposureGain,
  hazeLit,
  lightCoefficients,
  referenceShade,
  sunVector,
  type Rgb,
} from './lighting';
import { DataTexture, FloatTexture, MapTexture } from './mapTexture';
import {
  cellVisibilityMask,
  chunkInRenderBox,
  chunkInRenderRange,
  type CellVisibilityMask,
} from './renderRange';
import {
  ATMOSPHERE_FRAGMENT,
  ATMOSPHERE_VERTEX,
  CLOUD_FRAGMENT,
  CLOUD_VERTEX,
  DISC_FRAGMENT,
  DISC_VERTEX,
  STAR_FRAGMENT,
  STAR_VERTEX,
} from './shaders/atmosphere';
import { TERRAIN_COLOR_FRAGMENT, TERRAIN_FRAGMENT, TERRAIN_VERTEX } from './shaders/terrain';
import { surfaceParams, type SurfaceParams } from './terrainSurface';
import {
  MATERIAL_PATCH_FRAGMENT,
  MATERIAL_PATCH_VERTEX,
  MaterialPatchTarget,
  patchKindOf,
  patchProgramDefines,
  setPatchUniforms,
  skyChip,
  type MaterialPatch,
  type PatchLighting,
} from './materialPatch';
import { materialRulesOf, splatUniforms } from './materialSplat';
import { HOUSE_FRAGMENT, HOUSE_VERTEX } from './shaders/houses';
import { IMAGE_FRAGMENT, IMAGE_VERTEX } from './shaders/image';
import { TREE_FRAGMENT, TREE_VERTEX } from './shaders/trees';
import { TREE_IMPOSTOR_FRAGMENT, TREE_IMPOSTOR_VERTEX } from './shaders/treeImpostors';
import { toneMapParams } from './shaders/toneMap';
import { decodeColour255 } from './shaders/outputEncoding';
import {
  BLOOM_DOWNSAMPLE_FRAGMENT,
  BLOOM_PREFILTER_FRAGMENT,
  BLOOM_UPSAMPLE_FRAGMENT,
  RESOLVE_FRAGMENT,
  RESOLVE_VERTEX,
} from './shaders/post';
import {
  PostChain,
  RESOLVE_DITHER_LEVELS,
  hdrSupported,
  resolveSettingsOf,
  withoutHdr,
  type BloomPrograms,
  type ResolveBloom,
} from './post';
import {
  BLOOM_MAX_GPU_FACTOR,
  BloomBaseBuilder,
  bloomFactor,
  bloomMips,
  bloomParamsOf,
  bloomPyramid,
  bloomSampleScale,
  flareGainTable,
  type BloomParams,
} from './bloom';
import {
  FloatFrameReducer,
  frameTileHalves,
  placeDisplayTile,
  type FloatFrame,
} from './floatFrame';
import {
  SampleAccumulator,
  accumulatePasses,
  jitterSunDirection,
  jitterViewProjection,
  progressiveParamsOf,
  progressiveSample,
  type ProgressiveParams,
} from './progressive';
import { SKY_ATLAS_UNIT } from './shaders/sky';
import {
  SkyAtlas,
  devicePlan,
  physicalSkyFrame,
  setSkyUniforms,
  skyFrameKey,
  type PhysicalSkyFrame,
} from './sky';
import {
  CHUNK_EDGES,
  CHUNK_QUADS,
  DetailMeshBuffer,
  TerrainMesh,
  chunkDistance,
  type FineStep,
  type LodStep,
} from './terrainMesh';
import { detailSubdivision, roughnessTable } from './detail';
import { waveAt, waveConstantsForGrid } from './wave';
import { edgeHeightDeviation, lodMorphBand, skirtDepthForEdge } from './terrainLod';
import {
  buildDetailMeshes,
  detailMeshKey,
  type DetailChunkRect,
  type DetailMeshKeyInputs,
} from './detailMesh';
import {
  PREVIEW_DETAIL_BATCH_CELLS,
  PREVIEW_DETAIL_BATCH_TRIANGLES,
  PreviewDetailBuilder,
  previewDetailKnobs,
} from './previewDetail';
import {
  antialiasFilterFor,
  downsampleFrame,
  tileFrustumPlanes,
  tileGrid,
  tileViewProjection,
  type AntialiasFilter,
  type RenderTile,
} from './tiles';
import { applyDither, type DitherOptions } from './dither';
import { FrameReducer } from './frameReduce';
import { applyFlare, flareTableFromSlots, type FlareTable } from './flare';
import { DEFAULT_FAR, sceneNearPlane } from './depthRange';
import { HouseRenderer } from './houses';
import { ModelRenderer, type ModelInstance } from './models';
import { MODEL_FRAGMENT, MODEL_SHADOW_VERTEX, MODEL_VERTEX } from './shaders/models';
import { clampModelScale, getModel, preloadModels } from '@/scene/models';
import { cellMaxAt } from '@/scene/terrainSampling';
import { isModelType, modelIdOf } from '@/scene/document';
import { clampElevation } from '@/scene/houseLayer';
import { TreeRenderer, type TreeBillboard, type TreeDrawParams } from './trees';
import { windUniform } from './treeWind';
import { IMPOSTOR_PREVIEW_PX, impostorLayout, TreeImpostorAtlas } from './treeImpostors';
import type { HouseDrawParams } from './houses';
import {
  CASCADE_BLEND_BAND,
  CASCADE_TREE_CASTERS,
  CascadedShadowMap,
  DEFAULT_CASCADE_DISTANCE,
  DEFAULT_SHADOW_RADIUS,
  MAX_CASCADES,
  MAX_CASCADE_DISTANCE,
  MAX_SHADOW_RADIUS,
  SHADOW_OBJECT_HEIGHT,
  SUN_ANGULAR_RADIUS_RAD,
  ShadowMap,
  cascadeLayout,
  clipShadowBounds,
  fitShadowCamera,
  fitShadowCascades,
  type ShadowCamera,
  type ShadowCascade,
  shadowMapSize,
  terrainShadowBounds,
} from './shadow';
import {
  HOUSE_SHADOW_VERTEX,
  SHADOW_DEPTH_FRAGMENT,
  TERRAIN_SHADOW_VERTEX,
  TREE_SHADOW_FRAGMENT,
  TREE_SHADOW_VERTEX,
} from './shaders/shadow';
import { currentFeatures, featureDefines, resolveFeatures, type FeatureFlags } from './features';
import {
  oceanBandSlack,
  prepareWaterSurface,
  setWaterUniforms,
  WaterSurfaceTexture,
} from './waterShading';
import { getOceanField } from '@/scene/oceanField';
import { CloudPass } from './cloudPass';
import {
  CLOUD_NOISE_METRES,
  CLOUD_NOISE_SIZE,
  CLOUD_SHADOW_SIZE,
  CloudShadowCache,
  cloudCoverageBytes,
  cloudFade,
  cloudFractalAmount,
  cloudMarchPlan,
  cloudSlab,
  type CloudField,
  type CloudMarchPlan,
  type CloudShadowFrame,
} from './volumetricClouds';
import {
  WATER_PLANE_Z,
  WaterReflectionTarget,
  chunkWaterLevel,
  hasWaterSurface,
  isBetterWaterPlane,
  mirrorCamera,
  mirrorViewProjection,
  reflectionScaleForTier,
  reflectionTargetSize,
  reflectionUvScale,
  reflectionUvTransform,
  reflectionViewport,
  waterPlaneBand,
  type ViewportRect,
  type WaterReflectionPass,
} from './waterReflection';

/**
 * How long the tiled render yields between tiles (ms). A frame is 16 ms and
 * the browser needs one or two more to route a queued key/pointer event, so
 * this is a comfortable window for the progress bar to paint and for Esc /
 * right click / Cancel to land before the next tile starts. (A tile's readback
 * no longer blocks the main thread — it is polled from the event loop — so a
 * cancel also lands *during* a tile; see `renderImageAsync`.)
 */
const TILE_YIELD_MS = 100;

/**
 * Yield one macrotask. The async readback polls on this: while a tile's copy is
 * queued on the GPU the main thread is otherwise idle, so each turn lets the
 * browser paint the progress bar and dispatch Esc / right click / Cancel. A
 * task boundary (not `requestAnimationFrame`) also works in a background tab,
 * where rAF is throttled.
 */
function nextTask(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * The default largest tile edge of a final render (frame pixels, after
 * supersampling).
 *
 * This is deliberately far below the device limit. The detail quadtree's leaf
 * test scales with the frame's long side, so a 2× antialiased frame is far
 * denser than its 1× twin (the 800×600 frame already builds 4,869,630
 * triangles, just under the 5 M budget). Building the whole 1600×1200 frame in
 * one pass therefore hit the cap and left large flat patches on
 * `3d_trees.v4s`; 800 px cuts it into four 800×600 tiles, measured
 * at 0.83–2.11 M triangles each, so every tile keeps the renderer's density.
 * Smaller tiles also keep each `readPixels` short, so Esc/Cancel can land
 * between them. The device limit still caps the edge when it is smaller (or
 * when `tileSize` / `tileLimit` ask for more).
 */
export const DEFAULT_FINAL_TILE_LIMIT = 800;

/**
 * A tile-edge override for the app's final renders, set only by the dev test
 * bridge (`?test=1`) so an end-to-end test can compare a tiled render with an
 * untiled one. Null in normal use.
 */
let finalTileOverride: number | null = null;

/** Set (or clear, with null) the test bridge's final-render tile edge. */
export function setFinalTileOverride(limit: number | null): void {
  finalTileOverride = limit !== null && limit > 0 ? Math.round(limit) : null;
}

/** The test bridge's final-render tile edge, or undefined for the default. */
export function finalTileSize(): number | undefined {
  return finalTileOverride ?? undefined;
}

/**
 * Stable ids for the objects a cache key names (a grid, a map set, a wave
 * field), so the key compares identity without holding the objects alive.
 */
const objectIds = new WeakMap<object, number>();
let nextObjectId = 1;

function objectId(value: object | null | undefined): number {
  if (!value) return 0;
  const existing = objectIds.get(value);
  if (existing !== undefined) return existing;
  const id = nextObjectId;
  nextObjectId += 1;
  objectIds.set(value, id);
  return id;
}

/** Classic reproduces the renderer; Enhanced is VistaScape's own look. */
export type RenderMode = 'classic' | 'enhanced';

/** What a single frame should be. */
export interface RenderRequest {
  width: number;
  height: number;
  /** The live preview (canvas) or a final render (offscreen). */
  target: 'preview' | 'final';
  /** Preview only: resolution scale for the dynamic-resolution fallback. */
  scale?: number;
  /** Preview only: allow the coarse LOD pass (final renders never do). */
  lod?: boolean;
  /** Preview only: what to clear to when the scene has no grid yet. */
  background?: readonly [number, number, number];
  mode?: RenderMode;
  /**
   * The Enhanced feature flags to compile into every program. When omitted the
   * defaults for `mode` are used (all off while a feature is still unimplemented).
   */
  features?: FeatureFlags;
  /**
   * Final render only: draw just this tile of the full frame into the bound
   * target, with the tile's own viewport and projection.
   */
  tile?: RenderTile;
  /**
   * Final render only: the factor the frame is being drawn at (2 with
   * antialiasing on, unless supersampling raises it; 1 when neither does). The
   * background overlay uses it to replicate its output-resolution pixels into
   * the drawn frame.
   */
  supersample?: number;
}

/** A usable wind time: finite seconds, else 0. */
function finiteWindTime(time: number | undefined): number {
  return typeof time === 'number' && Number.isFinite(time) ? time : 0;
}

/**
 * A program's define table: the pass's own defines (`CLASSIC`, `MESH`) plus the
 * frame's Enhanced feature flags. The feature names never collide with the
 * pass names; every feature appears, false ones as `0` (the `#if NAME`
 * convention).
 */
function programDefines(
  request: RenderRequest,
  base: Record<string, string | number | boolean> = {},
): Record<string, string | number | boolean> {
  const features = request.features ?? resolveFeatures((request.mode ?? 'classic') === 'enhanced');
  return { ...base, ...featureDefines(features) };
}

/** Options for a final render. */
export interface RenderImageOptions {
  /**
   * Supersampling factor (1 off, 2 or 4): the frame is rendered at
   * `size × supersample` and box-downsampled back (image_supersample). The
   * antialiasing setting raises the effective factor to at least 2 (see
   * `effectiveSupersample`); the two are never multiplied.
   */
  supersample?: number;
  /** Largest tile edge; defaults to `DEFAULT_FINAL_TILE_LIMIT` (device-capped). */
  tileSize?: number;
  /**
   * Called after each tile with `done / total`, then once with 1.
   * `isCancelled` is checked before each tile and on every turn while its
   * readback is pending.
   */
  onProgress?: (fraction: number) => void;
  /**
   * Checked before each tile and while a tile's readback is pending; true
   * stops the render and returns `cancelled`.
   */
  isCancelled?: () => boolean;
  /** Render into an RGBA16F target when the device can (default true). */
  halfFloat?: boolean;
  /**
   * Per-frame dither seed. Stills leave it at 0; the animation loop passes the
   * frame's point index so each frame gets its own (but reproducible) noise.
   */
  ditherSeed?: number;
  /**
   * The tree wind's time in seconds (Enhanced `treeWind`, render/treeWind.ts).
   * Stills leave it at 0; the animation loop passes the frame's time.
   */
  windTime?: number;
  /** Enhanced feature flags to compile into every program (all off when omitted). */
  features?: FeatureFlags;
  /**
   * Keep the HDR frame's linear radiance on the result (`RenderedImage.float`)
   * for a float export. Only an `HDR_PIPELINE` render has one; off by default,
   * so the 8 B per pixel buffer is released as soon as the frame is resolved.
   */
  keepFloat?: boolean;
  /**
   * Return the material-slot frame on the result (`RenderedImage.slots`):
   * one slot byte per output pixel, the nearest sample of the drawn frame.
   * Off by default (the slot attachment is otherwise read only for the flare
   * and bloom passes).
   */
  keepSlots?: boolean;
}

/** A finished final render, as top-down RGBA rows. */
export interface RenderedImage {
  width: number;
  height: number;
  /** Empty when `cancelled`. */
  rgba: Uint8Array;
  /** True when `isCancelled` stopped the render before the last tile. */
  cancelled: boolean;
  /**
   * The HDR frame (linear, scene-referred, before EV, bloom and the tone
   * curve), when the render took the float path and `keepFloat` asked for it.
   */
  float?: FloatFrame;
  /**
   * Top-down material-slot bytes, `width × height`, when `keepSlots` asked
   * for them. The foreground overlay is not part of it.
   */
  slots?: Uint8Array;
}

/** The float final path's setup (`floatFrame.ts`): flags and bloom inputs. */
interface FloatSetup {
  features: FeatureFlags;
  /** The bloom settings and box factor, or null when the frame has no bloom. */
  bloom: { params: BloomParams; factor: number; gains: Float32Array | null } | null;
  /** The progressive passes (`PROGRESSIVE_RENDER`), or null for one pass per tile. */
  progressive: ProgressiveParams | null;
}

/** The frame's fitted shadow camera and its sampling parameters. */
interface ShadowView {
  viewProj: Mat4;
  texel: number;
  bias: number;
  fit: [number, number, number];
  /**
   * Enhanced `cascadedShadows`: every cascade's matrix (16 floats each) and
   * fit (half size, half depth, texel, bias), and the lookup's
   * (count, tan penumbra angle, filter taps, blend band).
   */
  cascades?: {
    viewProj: Float32Array;
    fit: Float32Array;
    params: [number, number, number, number];
  };
}

/** What `planShadowPass` fitted: the single map's camera, or the cascades. */
interface ShadowPlan {
  fitted: ShadowCamera;
  size: number;
  cascades: ShadowCascade[] | null;
}

/** What `renderImage` decided to draw (see `Renderer.renderPlan`). */
interface RenderPlan {
  /** Output size (after downsampling). */
  width: number;
  height: number;
  /** Size actually drawn (the output size times the supersampling factor). */
  frameWidth: number;
  frameHeight: number;
  supersample: number;
  /** The reduce filter the scene's `antialiasing` and factor select. */
  filter: AntialiasFilter;
  /** Pixel dither for the supersampled frame, or null when it is off. */
  dither: DitherOptions | null;
  /** The foreground overlay, composited after the reduce (null when off). */
  foreground: ImageAsset | null;
  /** The foreground's placement on the output frame (`foreground_placement`). */
  foregroundPlacement: ImagePlacement;
  /** The per-slot flare table, or null when the pass is off. */
  flare: FlareTable | null;
  /** The slot frame collector when the render keeps slots, else null. */
  slotFrame: SlotFrame | null;
  tiles: RenderTile[];
}

/** Per-frame counters, for the status bar and the parity harness. */
export interface RenderStats {
  width: number;
  height: number;
  chunks: number;
  triangles: number;
  /** Trees drawn (instances) and the template triangles they cost. */
  trees: number;
  /** True when the frame was skipped (lost context or no grid). */
  empty: boolean;
}

/** Where the preview's adaptive detail mesh stands. */
export type PreviewDetailState = 'idle' | 'building' | 'ready' | 'failed';

/** The result of one `stepPreviewDetail` slice. */
export interface PreviewDetailReport {
  state: PreviewDetailState;
  /** Triangles in the uploaded mesh (0 while building or on failure). */
  triangles: number;
  /** True when this call ended the build (uploaded, rejected or superseded). */
  finished: boolean;
}

/** The colour slots the placeholder shading reads (schema.gen.ts). */
const SLOT_HORIZON = 32;
const SLOT_SKY = 33;
// The low band must *not* be `under_tree1` (slot 56): that is the same RGB as
// the sky's horizon slot (48,112,16), so a lit slope at the horizon vanishes
// into the sky and the skyline metric has no edge to find. `under_tree2` keeps
// the green and stays distinguishable.
const SLOT_GROUND_LOW = 57;
const SLOT_GROUND_MID = 39;
const SLOT_GROUND_HIGH = 42;
/** The light colour slots (parameters.md §Colours). */
const SLOT_SKY_HAZE = 0x19;
const SLOT_HAZE = 0x1a;
const SLOT_CLOUDS = 0x4c;
const SLOT_SUN = 0x4d;
const SLOT_AMBIENT = 0x4e;
const SLOT_MOON = 0x4f;

/** A frame's volumetric clouds (`Renderer.volumetricCloudFrame`). */
interface VolumetricCloudFrame {
  field: CloudField;
  target: RenderTarget;
  plan: CloudMarchPlan;
  shadow: CloudShadowFrame | null;
  /** The cloud colour slot, linear 0..1. */
  albedo: [number, number, number];
}

/** The scene snapshot the renderer draws. */
interface SceneSnapshot {
  document: SceneDocument;
  frame: CameraFrame;
  factor: number;
  viewProj: Mat4;
  planes: Float32Array;
  dx: number;
  dy: number;
  treeLine: number;
  snowLine: number;
  seaLevel: number;
  verticalScale: number;
  renderRange: number;
  bbox: readonly [number, number, number, number, number];
  /** The kernel maps for this grid, or null while they are being computed. */
  maps: DerivedMaps | null;
  /** Working-area elevation minimum (the haze altitude reference). */
  minElevation: number;
  /** Working-area elevation maximum (the leaf zone picker's top band). */
  maxElevation: number;
  /**
   * The elevation range the leaf zone picker, its band table and the valley
   * term read (/): the grid's own, except for an unedited
   * imported landscape the renderer's loader did not rescan
   * (`V4sImport.loaderRange`).
   */
  zoneRange: readonly [number, number];
  colours: {
    horizon: Vec3;
    sky: Vec3;
    groundLow: Vec3;
    groundMid: Vec3;
    groundHigh: Vec3;
  };
  /** The atmosphere inputs and per-pass switches (frame order rule 1). */
  atmosphere: AtmosphereInputs;
  /**
   * The shadow map's sun direction when it differs from the lighting's: a
   * progressive pass's point on the solar disc (`progressive.ts`). Absent
   * everywhere else, so the shadow fit uses `atmosphere.sunDir`.
   */
  shadowSunDir?: Vec3;
  /** The Enhanced physical sky (`sky_model` 1 with its kernel tables), or null. */
  sky: PhysicalSkyFrame | null;
  slots: {
    sky: SlotColour;
    horizon: SlotColour;
    sun: SlotColour;
    moon: SlotColour;
    clouds: SlotColour;
  };
  skyOn: boolean;
  horizonOn: boolean;
  starsMoon: boolean;
  cloudsOn: boolean;
  /** True when the camera is below the layer: clouds draw before terrain. */
  cloudsBeforeTerrain: boolean;
  sunSize: number;
  moonSize: number;
  sunRotation: Vec3;
  moonRotation: Vec3;
  moonPosition: Vec3;
  /** True when the waves displace the water corners. */
  wavesOn: boolean;
  /** The Image screen's overlays and their enable flags. */
  background: ImageAsset | null;
  foreground: ImageAsset | null;
  backgroundOn: boolean;
  foregroundOn: boolean;
  /** True when at least one colour slot resolved to a texture. */
  texturesOn: boolean;
  /**
   * The Image size's larger dimension: the ground-texture mip ratio's maxdim
   * (docs/architecture.md rule 4). The output size, not the supersampled frame, so
   * antialiasing does not move the mip level.
   */
  imageMaxdim: number;
  /** The tree layer and the template set. */
  trees: TreeLayer | null;
  treeTemplates: Float32Array | null;
  treeTemplateKey: string;
  treeDraw: {
    threeD: boolean;
    detail: number;
    sizes: [number, number, number, number];
    /**
     * The LOD's pair (/, rule 5): the **lens factor**
     * (`focal_mm/16`, not mm) and the Image size's **larger dimension** —
     * the same values as `houseDraw`. 1600 at the refs' 800×600, 32 mm.
     */
    focal: number;
    maxdim: number;
    /** Per species: the 2D billboard's texture, or null for the blade fan. */
    billboards: readonly (TreeBillboard | null)[];
  };
  /** The house layer and the template set. */
  houses: HouseLayer | null;
  houseTemplates: Float32Array | null;
  houseTemplateKey: string;
  /**
   * The house pass's LOD inputs (rule 6, /): the **lens
   * factor** (`focal_mm/16`, not mm) and the frame's **larger dimension**
   * (the Image size's maximum) — the values the measured roof LOD requires.
   */
  houseDraw: {
    focal: number;
    maxdim: number;
  };
}

/** The size-class sampler names, `uTex0..uTex{TEXTURE_CLASS_LIMIT - 1}`. */
const TEXTURE_CLASS_UNIFORMS = Array.from(
  { length: TEXTURE_CLASS_LIMIT },
  (_, index) => `uTex${index}`,
);

/** The tree texture slots, one per species (docs/architecture.md rule 2: `0x22 + sp`). */
const TREE_TEXTURE_SLOT = 0x22;
/**
 * Texture unit the tree pass binds the billboard's arrays at (the terrain's
 * own bind is at 7; the two passes do not share a draw).
 */
const TREE_TEXTURE_UNIT = 4;
/**
 * Texture unit the tree pass reads the colour-slot Phong attributes from (the
 * Enhanced Blinn-Phong hilite). The tree pass's arrays occupy 4..8, so 9 is
 * free; the house pass also uses 9, and the two share no draw.
 */
const TREE_ATTRIBUTES_UNIT = 9;
/**
 * Texture units the Enhanced impostor pass reads its atlas from (material,
 * normal + depth). The tree pass uses 2–9, 12 and the sky atlas's 14, so 10
 * and 11 are free.
 */
const IMPOSTOR_MATERIAL_UNIT = 10;
const IMPOSTOR_NORMAL_UNIT = 11;
/**
 * Texture units the house pass binds at: the four size-class arrays at 4..7
 * plus the slot index at 8 (the tree pass's units — the two passes share no
 * draw), and the colour-slot attributes at 9. The shade map is at 2 and the
 * colour table at 3, like the trees.
 */
const HOUSE_TEXTURE_UNIT = 4;
const HOUSE_ATTRIBUTES_UNIT = 9;
/**
 * Texture unit the lit passes sample the shadow map from. The terrain uses
 * 0–11 (heights 0, maps 1–3, attributes 4–5, wave 6, texture arrays 7–11) and
 * the object passes 2–9, so 12 is free in every pass that samples it.
 */
const SHADOW_TEXTURE_UNIT = 12;
/**
 * Texture unit the terrain pass samples the planar reflection from. The
 * terrain's own units are 0–11, so 13 is free (12 is the shadow map).
 */
const WATER_REFLECTION_TEXTURE_UNIT = 13;
/**
 * How far the wave normal shifts the reflection sample, in *world metres* per
 * unit of horizontal normal. The shader projects that offset through the real
 * view-projection, so the ripple is heading-independent and shrinks with
 * distance; small enough that the half-resolution image stays a reflection and
 * not a smear.
 */
const WATER_REFLECTION_DISTORTION = 6;

/**
 * Rule 6: the billboard replaces a species' blades only when `tree_texture` is
 * on *and* that species' 2D texture resolved — the renderer checks the
 * species' sprite-data flag ( + `code·0x194`), which is the texture
 * table's own "present" byte.
 */
function treeBillboards(
  treeTexture: number,
  textures: TextureAssets | null,
): readonly (TreeBillboard | null)[] {
  const out: (TreeBillboard | null)[] = [null, null, null, null];
  if (treeTexture === 0) return out;
  for (let species = 0; species < 4; species += 1) {
    const asset = textures?.textures.get(TREE_TEXTURE_SLOT + species);
    if (asset) out[species] = { width: asset.width, height: asset.height };
  }
  return out;
}

/**
 * The elevation range the leaf zone picker reads (`SceneSnapshot.zoneRange`):
 * the renderer's loader leaves the previous landscape's range in place for a
 * file with a settings block, and only a generate, a terrain edit or a sea
 * level rescans (`scene/colorInputs.ts`).
 */
function zoneRangeOf(
  document: SceneDocument,
  gridMin: number,
  gridMax: number,
): readonly [number, number] {
  const loader = document.importV4s?.loaderRange;
  // The loader's stale range describes the imported grid only while nothing
  // has touched it. The sea is world metres converted to a raw sink (W10): a
  // sub-raw level (`round(sea / vertical_scale) === 0`) skips the kernel pass,
  // so the grid is still the imported one.
  const untouchedBySea =
    rawSeaLevel(document.settings.sea_level, settingVerticalScale(document)) === 0;
  if (
    loader &&
    document.terrain.source.kind === 'imported' &&
    activeEdits(document.terrain.edits).length === 0 &&
    untouchedBySea
  ) {
    return loader;
  }
  return [gridMin, gridMax];
}

function slotColour(document: SceneDocument, slot: number): Vec3 {
  const rgb = document.colours.slots[slot]?.rgb ?? [0, 0, 0];
  return [rgb[0] / 255, rgb[1] / 255, rgb[2] / 255];
}

/** A colour slot as the atmosphere passes need it (RGB 0..255 + attributes). */
function slotMaterial(document: SceneDocument, slot: number): SlotColour {
  const entry = document.colours.slots[slot];
  const rgb = entry?.rgb ?? [0, 0, 0];
  return {
    rgb: [rgb[0], rgb[1], rgb[2]],
    phongIntensity: entry?.attributes.phong_intensity ?? 0,
    phongSharpness: entry?.attributes.phong_sharpness ?? 0,
  };
}

/** The atmosphere geometry for one set of inputs (rebuilt when they change). */
interface AtmosphereGeometry {
  /** Every input but the view orientation. */
  key: string;
  /** The camera frame the cloud cull used (clouds only depend on it). */
  viewKey: string;
  /**
   * True when `gpu.clouds` holds the Classic layer for `key` + `viewKey`. The
   * layer is built on demand by `ensureClassicClouds`, so a frame that takes
   * the Enhanced tiled path never pays for it.
   */
  cloudsFresh: boolean;
  dome: ColourMesh;
  horizon: ColourMesh;
  stars: StarField;
  sun: DiscMesh;
  moon: DiscMesh;
}

/** The atmosphere parameters that are not part of `AtmosphereInputs`. */
interface AtmosphereParams {
  skyOn: boolean;
  horizonOn: boolean;
  starsMoon: boolean;
  cloudsOn: boolean;
  cloudsBeforeTerrain: boolean;
  sunSize: number;
  moonSize: number;
  sunRotation: Vec3;
  moonRotation: Vec3;
  moonPosition: Vec3;
  cloudAltitude: number;
  cloudDetail: number;
  cloudDetailScale: number;
  polygonSize: number;
  spacing: [number, number];
  assets: AtmosphereAssets | null;
  /** The resolved texture table: the Sun/Moon slot maps. */
  textures: TextureAssets | null;
}

/**
 * The cloud mesh and camera for the atmosphere test bridge, published only in
 * test mode: copying the mesh into plain arrays costs more than building it.
 */
function publishAtmosphereDebug(
  atmosphere: AtmosphereInputs,
  params: AtmosphereParams,
  clouds: AlphaMesh,
): void {
  if (typeof window === 'undefined' || !('__VISTASCAPE_TEST__' in window)) return;
  (window as unknown as Record<string, unknown>).__ATMO_DEBUG__ = {
    camera: atmosphere.camera,
    frame: atmosphere.frame,
    factor: atmosphere.factor,
    imageSize: atmosphere.imageSize,
    spacing: params.spacing,
    altitude: params.cloudAltitude,
    minElevation: atmosphere.minElevation,
    maxElevation: atmosphere.maxElevation,
    detail: params.cloudDetail,
    detailScale: params.cloudDetailScale,
    viewProj: Array.from(
      viewProjection(
        atmosphere.camera,
        atmosphere.frame,
        atmosphere.factor,
        atmosphere.imageSize[0],
        atmosphere.imageSize[1],
      ),
    ),
    cloudVertices: clouds.triangles,
    positions: Array.from(clouds.positions),
    alphas: Array.from(clouds.alphas),
    colours: Array.from(clouds.colours),
  };
}

/** Every GL object the renderer owns; rebuilt wholesale after a context restore. */
interface GpuResources {
  programs: ProgramCache;
  uniforms: UniformBlock;
  heights: HeightTexture;
  colorMap: MapTexture;
  shadeMap: MapTexture;
  colorTable: DataTexture;
  attributes: DataTexture;
  strata: DataTexture;
  /** The wave height field, one float per buffer sample. */
  wave: FloatTexture;
  /**
   * Enhanced water (`waterShading` / `fftWaves`): the wave field plus the
   * water depth and the FFT tile, bound on the wave unit instead
   * (`waterShading.ts`).
   */
  waterSurface: WaterSurfaceTexture;
  /** The ground/water texture arrays and the slot index. */
  textures: TextureArraySet;
  /** The Materials panel's swatch framebuffer and meshes (`materialPatch.ts`). */
  materialPatch: MaterialPatchTarget;
  mesh: TerrainMesh;
  /** The adaptive final-render mesh (`detailMesh.ts`). */
  detailMesh: DetailMeshBuffer;
  /** The preview's bounded adaptive mesh (`previewDetail.ts`), a separate buffer. */
  previewDetailMesh: DetailMeshBuffer;
  dome: DynamicColourMesh;
  horizon: DynamicColourMesh;
  stars: DynamicColourMesh;
  sun: DynamicColourMesh;
  moon: DynamicColourMesh;
  /** The Sun/Moon slot maps (a 1×1 texel when the slot has none). */
  sunTexture: Texture2D;
  moonTexture: Texture2D;
  clouds: DynamicColourMesh;
  /** The Enhanced tiled cloud layer (built lazily when `CLOUD_DETAIL` is on). */
  tiledClouds: DynamicColourMesh;
  /** The Enhanced volumetric clouds' pass (`cloudPass.ts`). */
  cloudVolume: CloudPass;
  trees: TreeRenderer;
  /** The Enhanced far-tree impostor atlas (render/treeImpostors.ts). */
  treeImpostors: TreeImpostorAtlas;
  houses: HouseRenderer;
  /** The bundled glTF models (`scene/models.ts`). */
  models: ModelRenderer;
  /**
   * The direction-light depth maps (Enhanced `shadowMaps`): one per target
   * size, so switching between the preview and a final render never
   * reallocates a texture and each keeps its own cached contents.
   */
  shadow: ShadowMap;
  shadowFinal: ShadowMap;
  /** Enhanced `cascadedShadows`: the cascade arrays, one per target (shadow unit). */
  cascades: CascadedShadowMap;
  cascadesFinal: CascadedShadowMap;
  /** The Image screen's background/foreground overlays. */
  background: Texture2D;
  foreground: Texture2D;
  imageQuad: ImageQuad;
  /** The Enhanced `waterReflection` half-resolution colour+depth target. */
  waterReflection: WaterReflectionTarget;
  /** The `HDR_PIPELINE` float targets and resolve pass (`post.ts`). */
  post: PostChain;
  /** The Enhanced `physicalSky` LUT atlas (render/sky.ts). */
  sky: SkyAtlas;
  /** The Enhanced `terrainAux` analysis layers (render/terrainAux.ts). */
  terrainAux: TerrainAuxTexture;
}

function createResources(gl: WebGL2RenderingContext): GpuResources {
  return {
    programs: new ProgramCache(
      gl,
      { PerFrame: PER_FRAME_BINDING },
      { uSkyAtlas: SKY_ATLAS_UNIT, uTerrainAux: TERRAIN_AUX_UNIT },
    ),
    uniforms: new UniformBlock(gl, PER_FRAME_FIELDS, PER_FRAME_BINDING),
    heights: new HeightTexture(gl),
    terrainAux: new TerrainAuxTexture(gl),
    colorMap: new MapTexture(gl, 'r8'),
    shadeMap: new MapTexture(gl, 'r16'),
    colorTable: new DataTexture(gl, 'rgba8'),
    attributes: new DataTexture(gl, 'rgba8'),
    strata: new DataTexture(gl, 'r8ui'),
    wave: new FloatTexture(gl),
    waterSurface: new WaterSurfaceTexture(gl),
    textures: new TextureArraySet(gl),
    materialPatch: new MaterialPatchTarget(gl),
    mesh: new TerrainMesh(gl),
    detailMesh: new DetailMeshBuffer(gl),
    previewDetailMesh: new DetailMeshBuffer(gl),
    dome: new DynamicColourMesh(gl),
    horizon: new DynamicColourMesh(gl),
    stars: new DynamicColourMesh(gl),
    sun: new DynamicColourMesh(gl),
    moon: new DynamicColourMesh(gl),
    sunTexture: new Texture2D(gl),
    moonTexture: new Texture2D(gl),
    clouds: new DynamicColourMesh(gl, true),
    tiledClouds: new DynamicColourMesh(gl, true),
    cloudVolume: new CloudPass(gl),
    trees: new TreeRenderer(gl),
    treeImpostors: new TreeImpostorAtlas(gl),
    houses: new HouseRenderer(gl),
    models: new ModelRenderer(gl),
    shadow: new ShadowMap(gl),
    shadowFinal: new ShadowMap(gl),
    cascades: new CascadedShadowMap(gl),
    cascadesFinal: new CascadedShadowMap(gl),
    background: new Texture2D(gl),
    foreground: new Texture2D(gl),
    imageQuad: new ImageQuad(gl),
    waterReflection: new WaterReflectionTarget(gl),
    post: new PostChain(gl),
    sky: new SkyAtlas(gl),
  };
}

/**
 * The final render's supersampling factor (decision 9).
 *
 * The renderer's *Antialiasing* switch is a full 2×2 supersample of the frame
 * (Image screen 0x50c, /): on means 2× in both axes, off
 * means 1×. `image_supersample` is VistaScape's extra control and may raise the
 * factor further, but the two are **never multiplied** — the higher wins.
 * Values above 4 are clamped (the UI offers 1/2/4 and every extra step costs
 * another 4× the fragments per doubling).
 *
 * `antialiasing` is not a boolean in the `.V4S` (0x2d4 / global ):
 * 1 is the visible Linear toggle, 2 the hidden Gaussian type. Both are "on"
 * here; which reduce runs is `antialiasFilterFor`.
 */
export function effectiveSupersample(antialiasing: boolean, requestedSupersample: number): number {
  const requested = Number.isFinite(requestedSupersample) ? Math.round(requestedSupersample) : 1;
  const base = antialiasing ? 2 : 1;
  return Math.max(1, Math.min(4, Math.max(base, requested)));
}

/** `Renderer.saveGlState`'s snapshot. */
interface SavedGlState {
  framebuffer: WebGLFramebuffer | null;
  viewport: Int32Array | number[] | null;
  program: WebGLProgram | null;
  vao: WebGLVertexArrayObject | null;
  activeTexture: number;
  blend: boolean;
  scissor: boolean;
  cull: boolean;
  depthTest: boolean;
  depthMask: boolean;
  depthFunc: number;
  clearColour: Float32Array | number[] | null;
}

/** Lifecycle notifications for the renderer's owner (toasts, redraw requests). */
export interface RendererHooks {
  /** The context was lost; `info` says how often and whether the tier stepped down. */
  onLost?: (info: ContextLossInfo) => void;
  /** The context was restored and the renderer rebuilt its resources. */
  onRestored?: () => void;
  /** The quality tier changed while the context lives. */
  onTierChanged?: (tier: QualityTier, previous: QualityTier) => void;
}

export class Renderer {
  readonly device: GpuDevice;
  private readonly gl: WebGL2RenderingContext;
  /**
   * Null while the context is lost (or was lost at creation). A lost context
   * invalidates every GL object at once, so a restore builds a fresh set
   * rather than patching the old one.
   */
  private gpu: GpuResources | null = null;
  /**
   * Bumped on every context restore. The owner compares it to decide that the
   * scene must be pushed again (the restored renderer has no grid).
   */
  generation = 0;

  /**
   * Caps the tile edge of a final render, so the tiled path can be exercised
   * at small sizes (the renderer tests).
   * Null uses `DEFAULT_FINAL_TILE_LIMIT`, capped by the device's
   * `min(MAX_RENDERBUFFER_SIZE, MAX_TEXTURE_SIZE)`.
   */
  tileLimit: number | null = null;
  private scene: SceneSnapshot | null = null;
  private grid: TerrainGrid | null = null;
  private target: RenderTarget | null = null;
  private targetSize = { width: 0, height: 0 };
  /** The colour-format option the cached target was created with. */
  private targetHalfFloat = false;
  /**
   * True while a frame draws linear radiance (`HDR_PIPELINE` on a float
   * target): the haze colour is uploaded decoded and the water reflection
   * target is float too.
   */
  private frameHdr = false;
  /**
   * Enhanced `shAmbient`: the frame's sky irradiance SH (`uShAmbient`, 27
   * floats, render/skyAmbient.ts), or null when the flag is off.
   */
  private frameShAmbient: Float32Array | null = null;
  /** The preview's float frame target while an HDR preview frame draws. */
  private previewHdr: RenderTarget | null = null;
  /** The volumetric clouds of the frame being drawn (null: flat layer or none). */
  private cloudFrame: VolumetricCloudFrame | null = null;
  private readonly cloudShadows = new CloudShadowCache();
  /** The coverage bytes for the last pattern/table pair (by identity). */
  private cloudCoverage: { pattern: Uint8Array; table: Uint8Array; bytes: Uint8Array } | null =
    null;
  /** Cache keys for the chunk bounds (see `setScene`). */
  private boundsGrid: TerrainGrid | null = null;
  private boundsKey = '';
  /** Cache keys for the map/texture uploads. */
  private lastMaps: DerivedMaps | null = null;
  /**
   * The Enhanced water reflection's scene gate: whether the current colour map
   * contains a water slot, and the map set it was scanned from. A landscape
   * with no water never allocates the reflection target or draws the pass.
   */
  private waterPresent = false;
  private waterMaps: DerivedMaps | null = null;
  /**
   * Per terrain chunk: the mean grid height of its water-slot cells (NaN when
   * it has none). Scanned lazily from the colour map and heights for the
   * Enhanced reflection's plane choice (`waterPlaneInView`).
   */
  private chunkWater: Float32Array | null = null;
  private chunkWaterMaps: DerivedMaps | null = null;
  private chunkWaterGrid: TerrainGrid | null = null;
  private lastColours: SceneDocument['colours'] | null = null;
  private lastStrata: Uint8Array | null = null;
  /** The wave field last uploaded. */
  private lastWave: WaveField | null = null;
  /** The analysis layers pushed by `setTerrainAux`, and the set on the GPU. */
  private terrainAux: TerrainAuxMaps | null = null;
  private uploadedAux: TerrainAuxMaps | null = null;
  /** The preview's Analysis view (`setAnalysisView`). */
  private analysisView: AnalysisView = 'off';
  /** The ground maps' relief layers pushed by `setTextureRelief` (`MATERIAL_SPLAT`). */
  private textureRelief: TextureReliefLayers | null = null;
  /** The texture assets last uploaded. */
  private lastTextures: TextureAssets | null = null;
  /** The sun/moon slot map last uploaded per disc: asset id or solid colour. */
  private lastDiscTextureKeys: [string, string] = ['', ''];
  /** The overlay images last uploaded. */
  private lastImages: ImageAssets | null = null;
  private lastBackground: ImageAsset | null = null;
  private lastForeground: ImageAsset | null = null;
  private gridMinElevation = 0;
  private gridMaxElevation = 0;
  private minElevationGrid: TerrainGrid | null = null;
  /** The atmosphere geometry built for the last `setScene`. */
  private atmosphereGeometry: AtmosphereGeometry | null = null;
  /**
   * The geometry displaced by the last rebuild: a preview and a final render
   * that pick different feature flags alternate between two variants, and
   * this keeps the other one so the switch is an upload, not a rebuild.
   */
  private spareAtmosphereGeometry: AtmosphereGeometry | null = null;
  /** The non-input atmosphere switches, kept for a feature-flag rebuild. */
  private atmosphereParams: AtmosphereParams | null = null;
  /** The cloud cells built for the current camera position (CPU-only). */
  private readonly cloudCache = new CloudLayerCache();
  /** The Enhanced tiled layer's cells (CPU-only, reused across small moves). */
  private readonly tiledCloudCache = new TiledCloudLayerCache();
  /** The atmosphere inputs the last `buildAtmosphere` saw (for the lazy Classic clouds). */
  private cloudAtmosphere: AtmosphereInputs | null = null;
  /** The atmosphere assets the last `buildAtmosphere` used (for the tiled layer). */
  private cloudAssets: AtmosphereAssets | null = null;
  /** The key of the mesh currently uploaded to `gpu.tiledClouds`. */
  private tiledUploadKey = '';
  /** The radial fade distances of the uploaded tiled layer. */
  private tiledCloudFade: [number, number] = [0, 0];
  /** The tree and house template sets the GPU holds. */
  private lastTemplateKey = '';
  private lastHouseTemplateKey = '';
  /**
   * The per-cell RenderRange/bounding-box mask the tree pass gates with (R6),
   * and the key (camera, window, box, spacing, grid) it was built for. `null`
   * while neither is set, so the gate is inactive and existing frames stay
   * pixel-identical.
   */
  private cellMask: (CellVisibilityMask & { key: string }) | null = null;
  /** Scratch for the house pass's `uTexClassSize` upload. */
  private readonly houseClassSizes = new Float32Array(TEXTURE_CLASS_LIMIT * 2);
  /**
   * The frame's fitted shadow camera and its sampling parameters, or null when
   * the pass did not run (the flag off, Shadows 0, no grid, a refused depth
   * texture). The lit passes bind the sampler only when this is set.
   */
  private shadowView: ShadowView | null = null;
  /** The map `shadowView` was drawn into (preview and final have their own). */
  private activeShadow: ShadowMap | CascadedShadowMap | null = null;
  /**
   * What each map currently holds: the key of the inputs it was drawn from and
   * the view it produced. A static preview frame, or the next tile of a tiled
   * final render, finds its key unchanged and skips the whole depth pass.
   */
  private readonly shadowCache = new WeakMap<
    ShadowMap | CascadedShadowMap,
    { key: string; view: ShadowView }
  >();
  private readonly identities = new WeakMap<object, number>();
  private nextIdentity = 1;
  /** Set after a context loss; every draw is a no-op until restored. */
  private suspended = false;
  private disposed = false;
  /**
   * How many async final renders are in flight. While one is, `setScene` is
   * deferred (`pendingScene`), so the tiles of one frame all see the scene,
   * grid, GPU maps and atmosphere meshes the render started with.
   */
  private finalRenderDepth = 0;
  /** The tree wind's time for the frame being drawn (`RenderImageOptions.windTime`). */
  private windTime = 0;
  /** Tiles currently awaiting their GPU readback (see `readbackPending`). */
  private readbacksPending = 0;
  /** The latest `setScene` call made while a final render ran. */
  private pendingScene: Parameters<Renderer['setScene']> | null = null;

  // --- the preview's adaptive detail mesh ------------------------------------
  /**
   * The detail-mesh key of the last preview frame (`drawTerrain`) and the frame
   * size it was built for. `startPreviewDetail` builds for exactly this key, so
   * a build can never outlive the camera it was started for.
   */
  private previewDetailKey = '';
  /** The builder inputs `previewDetailKey` was derived from (null with no key). */
  private previewDetailInputs: DetailMeshKeyInputs | null = null;
  /** The in-progress build, or null when none runs. */
  private previewDetailBuilder: PreviewDetailBuilder | null = null;
  /** The key the running builder was started for. */
  private previewDetailBuildingKey = '';
  /** The key whose mesh the preview buffer holds. */
  private previewDetailReadyKey = '';
  /** A build the driver rejected; never retried for the same key. */
  private previewDetailFailedKey = '';

  /** The tier whose knobs the GPU resources were last configured for. */
  private appliedTier: QualityTier | null = null;

  private constructor(device: GpuDevice) {
    this.device = device;
    this.gl = device.gl;
    // A previous renderer on this canvas may have left the context lost (a
    // remount, or a driver reset): creating objects then fails, so wait for
    // the restore instead of throwing.
    if (this.gl.isContextLost()) this.suspended = true;
    else this.gpu = createResources(this.gl);
    this.syncTier();
  }

  /**
   * Configure the tier-dependent resources (texture array cap, anisotropy,
   * the preview detail mesh) for the device's current tier. Cheap when the
   * tier is unchanged; the preview calls it every frame, so a tier change
   * (Settings override, warm-up, context-loss step-down) lands between draws,
   * never in the middle of a tiled final render.
   */
  syncTier(): void {
    const gpu = this.gpu;
    const tier = this.device.qualityTier;
    if (!gpu || tier === this.appliedTier || this.finalRenderDepth > 0) return;
    this.appliedTier = tier;
    gpu.textures.setLimits(textureArrayMaxEdge(tier), anisotropyLimit(tier));
    // The preview's detail budget follows the tier: drop the mesh built for
    // the old one so the next idle build uses the new budget.
    this.cancelPreviewDetail();
    this.previewDetailKey = '';
    this.previewDetailInputs = null;
    this.previewDetailReadyKey = '';
    this.previewDetailFailedKey = '';
  }

  /** Context lost: every GL object is dead, drop them and stop drawing. */
  private handleLost(): void {
    this.suspended = true;
    this.gpu = null;
    this.resetSceneState();
  }

  /** Context restored: rebuild every GL object; the owner re-pushes the scene. */
  private handleRestored(): void {
    if (this.disposed) return;
    this.resetSceneState();
    this.appliedTier = null;
    try {
      this.gpu = createResources(this.gl);
      this.suspended = false;
      this.syncTier();
    } catch {
      // Lost again mid-rebuild: stay suspended until the next restore.
      this.gpu = null;
      this.suspended = true;
    }
    this.generation += 1;
  }

  /** Forget everything that refers to GL state, so the next `setScene` re-uploads. */
  private resetSceneState(): void {
    this.scene = null;
    this.grid = null;
    this.target = null;
    this.targetSize = { width: 0, height: 0 };
    this.targetHalfFloat = false;
    this.boundsGrid = null;
    this.boundsKey = '';
    this.lastMaps = null;
    this.lastColours = null;
    this.lastStrata = null;
    this.lastWave = null;
    this.uploadedAux = null;
    this.lastTextures = null;
    this.lastDiscTextureKeys = ['', ''];
    this.lastImages = null;
    this.lastBackground = null;
    this.lastForeground = null;
    this.minElevationGrid = null;
    this.atmosphereGeometry = null;
    this.spareAtmosphereGeometry = null;
    this.cloudAtmosphere = null;
    this.cloudAssets = null;
    this.tiledUploadKey = '';
    this.lastTemplateKey = '';
    this.lastHouseTemplateKey = '';
    this.shadowView = null;
    this.activeShadow = null;
    // The preview's detail mesh lives in the lost GPU context too.
    this.cancelPreviewDetail();
    this.previewDetailKey = '';
    this.previewDetailInputs = null;
    this.previewDetailReadyKey = '';
    this.previewDetailFailedKey = '';
  }

  /** Create the renderer on a canvas, or null when WebGL2 is unavailable. */
  static create(canvas: HTMLCanvasElement, hooks: RendererHooks = {}): Renderer | null {
    let renderer: Renderer | null = null;
    const device = GpuDevice.create(canvas, {
      onLost: (info) => {
        renderer?.handleLost();
        hooks.onLost?.(info);
      },
      onRestored: () => {
        renderer?.handleRestored();
        hooks.onRestored?.();
      },
      onTierChanged: (tier, previous) => hooks.onTierChanged?.(tier, previous),
    });
    if (!device) return null;
    renderer = new Renderer(device);
    return renderer;
  }

  /** True when the renderer can draw (context alive). */
  get available(): boolean {
    return !this.disposed && !this.suspended && this.gpu !== null;
  }

  /**
   * True while an async (tiled) final render is in flight. The preview must
   * not draw then, and `setScene` calls are held until it finishes.
   */
  get finalRenderActive(): boolean {
    return this.finalRenderDepth > 0;
  }

  /**
   * True while a tile's GPU readback is being polled (`awaitPixels`). The
   * read is non-blocking, so this is the window in which a cancel lands within
   * a task; the parity cancel-latency spec waits for it before pressing Esc.
   */
  get readbackPending(): boolean {
    return this.readbacksPending > 0;
  }

  /**
   * Push the scene. Cheap when nothing changed: the grid is only re-uploaded
   * when its reference differs, and then only the changed rectangle.
   *
   * While an async final render runs the call is deferred: the latest one is
   * applied when the render finishes, so a frame never mixes two scenes.
   */
  setScene(
    document: SceneDocument,
    grid: TerrainGrid | null,
    maps: DerivedMaps | null = null,
    assets: AtmosphereAssets | null = null,
    waveField: WaveField | null = null,
    textures: TextureAssets | null = null,
    images: ImageAssets | null = null,
  ): void {
    if (this.finalRenderDepth > 0) {
      this.pendingScene = [document, grid, maps, assets, waveField, textures, images];
      return;
    }
    this.applyScene(document, grid, maps, assets, waveField, textures, images);
  }

  private applyScene(
    document: SceneDocument,
    grid: TerrainGrid | null,
    maps: DerivedMaps | null = null,
    assets: AtmosphereAssets | null = null,
    waveField: WaveField | null = null,
    textures: TextureAssets | null = null,
    images: ImageAssets | null = null,
  ): void {
    const gpu = this.gpu;
    if (this.disposed || this.suspended || !gpu) return;
    const settings = document.settings;
    // Enlarge/Shrink change the *effective* spacing (terrain.md rule 8); the
    // document keeps the base, so every world-space consumer derives it here.
    const [dx, dy] = effectiveGridSpacing(document);
    const camera = settings.camera_position as Vec3;
    const target = settings.target_position as Vec3;
    const frame = cameraFrame(camera, target, settings.bank);
    const factor = Math.max(1e-6, settings.focal_length);
    const [width, height] = settings.image_size;

    if (grid !== this.grid) {
      if (grid) {
        const previous = this.grid;
        if (previous && previous.width === grid.width && previous.height === grid.height) {
          // Same shape: re-upload only the samples the edit changed.
          const rect = diffGridRect(previous, grid);
          if (rect) gpu.heights.uploadRegion(grid, rect);
        } else if (!gpu.heights.upload(grid, this.device.capabilities.maxArrayTextureLayers)) {
          // Too many tiles for this device: drop the grid rather than draw
          // garbage. The status bar reports it through the render stats.
          this.grid = null;
          this.scene = null;
          return;
        }
      }
      this.grid = grid;
      // The cell mask's corner heights come from this grid; a new grid object
      // (a randomize, an edit, an import) invalidates it even at equal shape.
      this.cellMask = null;
    }
    // The chunk bounds depend on the grid *and* on the non-destructive scale
    // parameters, so they are recomputed only when one of those changed — not
    // on every camera edit (which also bumps the store revision).
    if (grid) {
      // The derived grid already has the sea level applied, so only the
      // vertical scale is left to key on.
      const boundsKey = `${dx}|${dy}|${settings.vertical_scale}`;
      if (grid !== this.boundsGrid || boundsKey !== this.boundsKey) {
        gpu.mesh.setGrid(grid, dx, dy, settings.vertical_scale, 0);
        this.boundsGrid = grid;
        this.boundsKey = boundsKey;
      }
    } else {
      this.boundsGrid = null;
      this.boundsKey = '';
    }

    // The colour and shade maps belong to one grid; a map set for an older
    // grid is stale until the runtime catches up, so fall back to the
    // placeholder shading instead of drawing it on the new heights.
    const activeMaps = grid && maps && maps.grid === grid ? maps : null;
    if (activeMaps) {
      if (activeMaps !== this.lastMaps) {
        const maxLayers = this.device.capabilities.maxArrayTextureLayers;
        const { width: gw, height: gh } = grid!;
        gpu.colorMap.upload(gw, gh, activeMaps.color, gw + 2, maxLayers);
        gpu.shadeMap.upload(gw, gh, activeMaps.shade, gw + 2, maxLayers);
        if (activeMaps.strata !== this.lastStrata) {
          gpu.strata.upload(256, activeMaps.strata);
          this.lastStrata = activeMaps.strata;
        }
        this.lastMaps = activeMaps;
      }
    } else {
      this.lastMaps = null;
    }
    // Water presence is a property of the map set: the Enhanced reflection is
    // skipped entirely (no target, no second draw) when there is no water.
    if (activeMaps !== this.waterMaps) {
      this.waterPresent = activeMaps ? hasWaterSurface(activeMaps.color) : false;
      this.waterMaps = activeMaps;
    }
    // The wave field belongs to the grid too: a field for an older grid would
    // displace the new heights with the wrong samples.
    const activeWave = grid && waveField && waveField.grid === grid ? waveField : null;
    if (activeWave && activeWave !== this.lastWave) {
      gpu.wave.upload(grid!.width, grid!.height, activeWave.heights);
      this.lastWave = activeWave;
    } else if (!activeWave) {
      this.lastWave = null;
    }
    // The texture arrays follow the document's texture table: upload when
    // the resolved set changes, not per frame.
    if (textures !== this.lastTextures) {
      gpu.textures.upload(textures, document.textures);
      this.lastTextures = textures;
    }
    // The overlay images: re-upload when the resolved pixels
    // change, not per frame. A side that resolves to nothing keeps its old
    // texture; `backgroundOn`/`foregroundOn` and the asset gate the draw.
    if (images !== this.lastImages) {
      const background = images?.background ?? null;
      if (background && background !== this.lastBackground) {
        gpu.background.upload(
          background.width,
          background.height,
          background.pixels,
          this.gl.NEAREST,
        );
        this.lastBackground = background;
      }
      const foreground = images?.foreground ?? null;
      if (foreground && foreground !== this.lastForeground) {
        gpu.foreground.upload(
          foreground.width,
          foreground.height,
          foreground.pixels,
          this.gl.NEAREST,
        );
        this.lastForeground = foreground;
      }
      this.lastImages = images;
    }
    // The tree templates are GPU geometry: upload them when the kernel's set
    // changes (the tree parameters), not per frame.
    if (activeMaps?.treeTemplates && activeMaps.treeTemplateKey !== this.lastTemplateKey) {
      gpu.trees.setTemplates(activeMaps.treeTemplates, activeMaps.treeTemplateKey);
      this.lastTemplateKey = activeMaps.treeTemplateKey;
    }
    // The house templates are as constant as the tree ones (one unit house per
    // code, no parameters): upload on the key change only.
    if (activeMaps?.houseTemplates && activeMaps.houseTemplateKey !== this.lastHouseTemplateKey) {
      gpu.houses.setTemplates(activeMaps.houseTemplates, activeMaps.houseTemplateKey);
      this.lastHouseTemplateKey = activeMaps.houseTemplateKey;
    }
    if (document.colours !== this.lastColours) {
      this.uploadColourTable(document);
      this.lastColours = document.colours;
    }
    if (grid && grid !== this.minElevationGrid) {
      const range = workingElevationRange(grid);
      this.gridMinElevation = range[0];
      this.gridMaxElevation = range[1];
      this.minElevationGrid = grid;
    }

    const sunColour = slotRgb(document, SLOT_SUN);
    const ambientColour = slotRgb(document, SLOT_AMBIENT);
    const hazeColour = slotRgb(document, SLOT_HAZE);
    const skyHazeColour = slotRgb(document, SLOT_SKY_HAZE);
    const coefficients = lightCoefficients(sunColour, ambientColour, settings.contrast);
    const reference = referenceShade(
      settings.sun_declination,
      settings.contrast,
      settings.exaggeration !== 0,
    );
    const gain = exposureGain(settings.exposure, settings.auto_exposure !== 0, reference);
    const sunDir = sunVector(settings.sun_azimuth, settings.sun_declination);
    const classicHazeLit = hazeLit(hazeColour, coefficients.sun, coefficients.ambient);
    const classicSkyHazeLit = hazeLit(skyHazeColour, coefficients.sun, coefficients.ambient);
    // The Enhanced physical sky (sky_model 1, once its kernel tables exist).
    // Its lighting reddens the sun toward the horizon; `drawFrame` swaps the
    // two lightings when a request's flags differ from the settings'.
    const sky = physicalSkyFrame(settings, camera[2], assets?.skyTables, {
      sun: coefficients.sun,
      ambient: coefficients.ambient,
      hazeLit: classicHazeLit,
      skyHazeLit: classicSkyHazeLit,
      haze: hazeColour,
      skyHaze: skyHazeColour,
    });
    const physicalSky =
      sky !== null && currentFeatures().physicalSky && currentFeatures().aerialPerspective;
    const lighting = physicalSky ? sky.physical : sky?.classic;
    const atmosphere: AtmosphereInputs = {
      camera,
      minElevation: this.gridMinElevation,
      maxElevation: this.gridMaxElevation,
      hazeDensity: settings.haze,
      sunDir,
      sun: lighting?.sun ?? coefficients.sun,
      ambient: coefficients.ambient,
      hazeLit: lighting?.hazeLit ?? classicHazeLit,
      skyHazeLit: lighting?.skyHazeLit ?? classicSkyHazeLit,
      gain,
      reference,
      phong: settings.phong !== 0,
      antialiasing: settings.antialiasing !== 0,
      imageSize: [width, height],
      frame,
      factor,
      // The CPU-generated sky/horizon/cloud/disc colours follow the same
      // feature switch as the lit shaders; `drawFrame` re-syncs this when a
      // request's explicit flags differ from the current settings.
      aerialPerspective: currentFeatures().aerialPerspective,
      // Likewise the star field chooses the catalogue or the procedural table.
      starCatalogue: currentFeatures().starCatalogue,
      physicalSky,
    };
    const slots = {
      sky: slotMaterial(document, SLOT_SKY),
      horizon: slotMaterial(document, SLOT_HORIZON),
      sun: slotMaterial(document, SLOT_SUN),
      moon: slotMaterial(document, SLOT_MOON),
      clouds: slotMaterial(document, SLOT_CLOUDS),
    };
    const switches = {
      skyOn: settings.sky !== 0,
      horizonOn: settings.horizon !== 0,
      starsMoon: settings.stars_moon[1] !== 0,
      cloudsOn: settings.clouds !== 0,
      cloudsBeforeTerrain: settings.cloud_altitude > camera[2],
      sunSize: settings.sun_size,
      moonSize: settings.moon_size,
      sunRotation: settings.sun_rotation as Vec3,
      moonRotation: settings.moon_rotation as Vec3,
      moonPosition: settings.moon_pos as Vec3,
    };
    const treeSizes = settings.tree_size.map((size) => Math.max(1, size)) as [
      number,
      number,
      number,
      number,
    ];
    this.buildAtmosphere(atmosphere, slots, {
      ...switches,
      cloudAltitude: settings.cloud_altitude,
      cloudDetail: settings.cloud_detail[0],
      cloudDetailScale: settings.cloud_detail[1],
      polygonSize: settings.polygon_size,
      spacing: [dx, dy],
      assets,
      textures,
    });

    const near = sceneNearPlane({
      camera,
      factor,
      grid,
      dx,
      dy,
      verticalScale: settings.vertical_scale,
      waveHeight:
        settings.waves !== 0 && activeWave !== null
          ? (4 * Math.abs(settings.wave_amplitude) * Math.abs(settings.wave_length)) / 800
          : 0,
      trees: activeMaps?.trees
        ? {
            instances: activeMaps.trees.instances,
            count: activeMaps.trees.count,
            stride: TREE_INSTANCE_STRIDE,
            sizes: treeSizes,
          }
        : null,
      houses: activeMaps?.houses
        ? {
            instances: activeMaps.houses.instances,
            count: activeMaps.houses.count,
            stride: HOUSE_INSTANCE_STRIDE,
          }
        : null,
      horizonZ: settings.horizon !== 0 ? this.gridMinElevation : null,
      clouds:
        settings.clouds !== 0
          ? {
              altitude: settings.cloud_altitude,
              minElevation: this.gridMinElevation,
              spacingX: dx,
            }
          : null,
      starsOn: switches.starsMoon,
      skyOn: switches.skyOn,
    });
    const viewProj = viewProjection(camera, frame, factor, width, height, near, DEFAULT_FAR);
    this.scene = {
      document,
      frame,
      factor,
      // The M×M viewport supplies the aspect; the matrix only carries the
      // integer half-size / row-shift correction (`withIntegerFrame`, the
      // identity for even sizes). The near plane is derived from the scene
      // (`depthRange.ts`): as far out as nothing drawn can be closer, for the
      // depth buffer's precision.
      viewProj,
      planes: frustumPlanes(viewProj),
      dx,
      dy,
      treeLine: settings.tree_line,
      snowLine: settings.snow_line,
      seaLevel: settings.sea_level,
      verticalScale: settings.vertical_scale,
      renderRange: settings.render_range,
      bbox: settings.bbox as readonly [number, number, number, number, number],
      maps: activeMaps,
      minElevation: this.gridMinElevation,
      maxElevation: this.gridMaxElevation,
      zoneRange: zoneRangeOf(document, this.gridMinElevation, this.gridMaxElevation),
      colours: {
        horizon: slotColour(document, SLOT_HORIZON),
        sky: slotColour(document, SLOT_SKY),
        groundLow: slotColour(document, SLOT_GROUND_LOW),
        groundMid: slotColour(document, SLOT_GROUND_MID),
        groundHigh: slotColour(document, SLOT_GROUND_HIGH),
      },
      atmosphere,
      sky,
      slots,
      ...switches,
      wavesOn: settings.waves !== 0 && activeWave !== null,
      background: images?.background ?? null,
      foreground: images?.foreground ?? null,
      backgroundOn: settings.background !== 0,
      foregroundOn: settings.foreground !== 0,
      texturesOn: (textures?.textures.size ?? 0) > 0,
      imageMaxdim: Math.max(1, width, height),
      trees: activeMaps?.trees ?? null,
      treeTemplates: activeMaps?.treeTemplates ?? null,
      treeTemplateKey: activeMaps?.treeTemplateKey ?? '',
      treeDraw: {
        threeD: settings.tree_3d !== 0,
        detail: settings.tree_detail,
        sizes: treeSizes,
        // Rule 5's /, exactly the pair `houseDraw` uses
        // (TR11): the lens **factor** and the Image size's larger dimension.
        // The pre-TR11 pair was the focal in mm and the grid's buffer
        // dimension + 2 (32 × 258 = 8256, 5.16× larger than 2 × 800).
        focal: Math.max(1, settings.focal_length || 2),
        maxdim: Math.max(1, width, height),
        billboards: treeBillboards(settings.tree_texture, textures),
      },
      houses: activeMaps?.houses ?? null,
      houseTemplates: activeMaps?.houseTemplates ?? null,
      houseTemplateKey: activeMaps?.houseTemplateKey ?? '',
      // Rule 6's LOD pair: the **lens factor** and the frame's
      // **larger dimension** (the allocation's max, i.e. the Image size's max —
      // `maxdim = max(w, h)`). The measured roof
      // LOD turns over between 260 and 320 m with 2 × 800. This is the same
      // pair `treeDraw` uses (TR11); before it, the tree LOD read the focal in
      // mm × the grid's buffer size (docs/architecture.md).
      houseDraw: {
        focal: Math.max(1, settings.focal_length || 2),
        maxdim: Math.max(1, settings.image_size[0], settings.image_size[1]),
      },
    };
  }

  /** Draw one frame into the canvas. */
  render(request: RenderRequest): RenderStats {
    const width = Math.max(1, Math.round(request.width));
    const height = Math.max(1, Math.round(request.height));
    const stats = emptyStats(width, height);
    if (this.disposed || this.suspended || !this.gpu) return stats;
    // The context can be lost before its `webglcontextlost` event arrives
    // (the event is queued): skip the frame instead of compiling programs
    // against a dead context, which fails with an empty info log.
    if (this.gl.isContextLost()) return stats;
    if (request.target === 'preview') this.device.resize(width, height);
    // HDR_PIPELINE: the preview draws linear radiance into its own float
    // target and resolves it onto the canvas. Without a scene (the plain
    // clear) or a half-float target, the frame drops the flag instead and
    // tone-maps in the fragment shaders as before.
    const features =
      request.features ?? resolveFeatures((request.mode ?? 'classic') === 'enhanced');
    const hdrTarget =
      request.target === 'preview' &&
      this.scene !== null &&
      hdrSupported(features, this.device.capabilities.halfFloatRenderable)
        ? this.gpu.post.previewTarget(width, height)
        : null;
    const frameRequest: RenderRequest = {
      ...request,
      features: hdrTarget ? features : withoutHdr(features),
    };
    this.previewHdr = hdrTarget;
    try {
      if (hdrTarget) hdrTarget.bind();
      else this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, null);
      this.drawFrame(frameRequest, width, height, stats, this.scene);
      if (hdrTarget && this.scene) {
        this.resolvePreview(this.gpu, this.scene, frameRequest, hdrTarget, width, height);
      }
    } finally {
      this.previewHdr = null;
    }
    return stats;
  }

  /**
   * Resolve the preview's float frame onto the canvas (`post.ts`), then draw
   * the foreground overlay over the display pixels with a flag-off program:
   * the final render composites the foreground after the frame is finished,
   * so it must never pass through the tone curve.
   */
  private resolvePreview(
    gpu: GpuResources,
    scene: SceneSnapshot,
    request: RenderRequest,
    source: RenderTarget,
    width: number,
    height: number,
  ): void {
    const gl = this.gl;
    const bloom = this.previewBloom(gpu, scene, request, source);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, width, height);
    this.drawResolve(gpu, scene, request, source.color, { x: 0, y: 0 }, bloom);
    const display: RenderRequest = { ...request, features: withoutHdr(request.features!) };
    this.setFrameViewport(display, width, height);
    this.drawForeground(gpu, scene, display, width, height);
  }

  /**
   * The preview's bloom (`BLOOM`): the pyramid built on the GPU from the
   * float frame, or null when the flag is off or the intensity is 0.
   */
  private previewBloom(
    gpu: GpuResources,
    scene: SceneSnapshot,
    request: RenderRequest,
    source: RenderTarget,
  ): ResolveBloom | null {
    if (!request.features?.bloom) return null;
    const settings = scene.document.settings;
    const params = bloomParamsOf(settings.bloom);
    if (params.intensity <= 0) return null;
    const factor = Math.min(BLOOM_MAX_GPU_FACTOR, bloomFactor(source.width, source.height));
    const glow = settings.flare !== 0 && flareGainTable(scene.document.colours.slots) !== null;
    const { exposure } = resolveSettingsOf(settings);
    const result = gpu.post.bloom(
      this.bloomPrograms(gpu),
      { kind: 'frame', target: source, factor, attributes: glow ? gpu.attributes.texture : null },
      {
        exposure,
        threshold: params.threshold,
        radius: params.radius,
        mips: bloomMips(this.device.qualityTier),
      },
    );
    return {
      texture: result.texture,
      intensity: params.intensity,
      scale: bloomSampleScale(result.base, 1, factor),
    };
  }

  /** The bloom pyramid's programs (no feature defines: they read none). */
  private bloomPrograms(gpu: GpuResources): BloomPrograms {
    return {
      prefilter: gpu.programs.get('bloom-prefilter', RESOLVE_VERTEX, BLOOM_PREFILTER_FRAGMENT),
      downsample: gpu.programs.get('bloom-down', RESOLVE_VERTEX, BLOOM_DOWNSAMPLE_FRAGMENT),
      upsample: gpu.programs.get('bloom-up', RESOLVE_VERTEX, BLOOM_UPSAMPLE_FRAGMENT),
    };
  }

  /**
   * One resolve draw from `source` into the bound framebuffer and viewport.
   * The program compiles `BLOOM` exactly when a bloom is passed, so a frame
   * without one keeps the R3a resolve.
   */
  private drawResolve(
    gpu: GpuResources,
    scene: SceneSnapshot,
    request: RenderRequest,
    source: WebGLTexture,
    origin: { x: number; y: number },
    bloom: ResolveBloom | null = null,
  ): void {
    const features =
      request.features ?? resolveFeatures((request.mode ?? 'classic') === 'enhanced');
    const program = gpu.programs.get(
      'resolve',
      RESOLVE_VERTEX,
      RESOLVE_FRAGMENT,
      programDefines({ ...request, features: { ...features, bloom: bloom !== null } }),
    );
    const { exposure, curve } = resolveSettingsOf(scene.document.settings);
    gpu.post.resolve(program, {
      source,
      exposure,
      curve,
      dither: RESOLVE_DITHER_LEVELS,
      origin,
      bloom,
    });
  }

  /**
   * A final frame's flags for the target it draws into: `hdrPipeline` needs a
   * float target, so an `RGBA8` one (no half-float support, or
   * `halfFloat: false`) drops it and tone-maps in the fragment shaders.
   */
  private finalFeatures(
    mode: RenderMode,
    features: FeatureFlags | undefined,
    target: RenderTarget,
  ): FeatureFlags {
    const resolved = features ?? resolveFeatures(mode === 'enhanced');
    return target.format === 'rgba16f' ? resolved : withoutHdr(resolved);
  }

  /**
   * The target a final frame's colour is read from: the drawn target itself,
   * or, for an HDR frame, an `RGBA8` target the resolve pass writes. `origin`
   * is the tile's place in the whole frame (the dither's coordinates). The
   * material-slot attachment is always read from the drawn target.
   */
  private finalColourTarget(
    target: RenderTarget,
    features: FeatureFlags,
    scene: SceneSnapshot | null,
    origin: { x: number; y: number },
  ): RenderTarget {
    const gpu = this.gpu;
    if (!features.hdrPipeline || !gpu || !scene) return target;
    const display = gpu.post.displayTarget(target.width, target.height);
    display.bind();
    this.drawResolve(
      gpu,
      scene,
      { width: target.width, height: target.height, target: 'final', features },
      target.color,
      origin,
    );
    return display;
  }

  // --- the preview's adaptive detail mesh ------------------------------------

  /**
   * Draw one lit swatch per slot for the Materials panel (`materialPatch.ts`),
   * on this context, with the scene's current sun, ambient, haze, exposure and
   * texture arrays. `enhanced` picks the Classic or Enhanced evaluator. Every
   * piece of GL state the pass touches is restored, so it is safe between
   * preview frames. Returns null while there is no scene or the context is
   * unavailable; sky slots never touch GL.
   */
  renderMaterialPatches(
    slots: readonly number[],
    size: number,
    enhanced = false,
  ): MaterialPatch[] | null {
    const gpu = this.gpu;
    const scene = this.scene;
    if (!gpu || !scene || this.disposed || this.suspended || this.gl.isContextLost()) return null;
    const px = Math.max(8, Math.round(size));
    const atmosphere = scene.atmosphere;
    const lighting: PatchLighting = {
      sunDir: atmosphere.sunDir,
      sun: atmosphere.sun,
      ambient: atmosphere.ambient,
      hazeLit: atmosphere.hazeLit,
      hazeDensity: scene.document.settings.haze,
      gain: atmosphere.gain,
      reference: atmosphere.reference,
      horizon: scene.colours.horizon,
      zenith: scene.colours.sky,
      texturesOn: scene.texturesOn,
      enhanced,
    };
    const result: MaterialPatch[] = [];
    const lit = slots.filter((slot) => patchKindOf(slot) !== 'sky');
    for (const slot of slots) {
      if (patchKindOf(slot) !== 'sky') continue;
      const rgb = slotRgb(scene.document, slot);
      result.push({
        slot,
        size: px,
        rgba: skyChip(px, lighting.horizon, lighting.zenith, slot, rgb),
      });
    }
    if (lit.length === 0) return result;
    const gl = this.gl;
    const saved = this.saveGlState();
    try {
      if (!gpu.materialPatch.ensure(px)) return result;
      const program = gpu.programs.get(
        'materialPatch',
        MATERIAL_PATCH_VERTEX,
        MATERIAL_PATCH_FRAGMENT,
        patchProgramDefines(enhanced),
      );
      program.use();
      gl.disable(gl.BLEND);
      gl.disable(gl.SCISSOR_TEST);
      gl.disable(gl.CULL_FACE);
      gl.enable(gl.DEPTH_TEST);
      gl.depthMask(true);
      gl.depthFunc(gl.LESS);
      // The same arrays the terrain samples, on the same units (7..11).
      this.bindTextureArrays(gpu, program, 7);
      for (const slot of lit) {
        const kind = patchKindOf(slot);
        setPatchUniforms(
          gl,
          program,
          lighting,
          slot,
          slotRgb(scene.document, slot),
          kind,
          scene.texturesOn,
        );
        result.push({
          slot,
          size: px,
          rgba: gpu.materialPatch.draw(kind === 'water', px),
        });
      }
    } finally {
      this.restoreGlState(saved);
    }
    return result;
  }

  /** The GL state `renderMaterialPatches` changes, so it can put it back. */
  private saveGlState(): SavedGlState {
    const gl = this.gl;
    return {
      framebuffer: gl.getParameter(gl.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null,
      viewport: gl.getParameter(gl.VIEWPORT) as Int32Array | number[] | null,
      program: gl.getParameter(gl.CURRENT_PROGRAM) as WebGLProgram | null,
      vao: gl.getParameter(gl.VERTEX_ARRAY_BINDING) as WebGLVertexArrayObject | null,
      activeTexture: gl.getParameter(gl.ACTIVE_TEXTURE) as number,
      blend: gl.isEnabled(gl.BLEND),
      scissor: gl.isEnabled(gl.SCISSOR_TEST),
      cull: gl.isEnabled(gl.CULL_FACE),
      depthTest: gl.isEnabled(gl.DEPTH_TEST),
      depthMask: gl.getParameter(gl.DEPTH_WRITEMASK) as boolean,
      depthFunc: gl.getParameter(gl.DEPTH_FUNC) as number,
      clearColour: gl.getParameter(gl.COLOR_CLEAR_VALUE) as Float32Array | number[] | null,
    };
  }

  private restoreGlState(saved: SavedGlState): void {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, saved.framebuffer);
    if (saved.viewport && saved.viewport.length >= 4) {
      gl.viewport(saved.viewport[0]!, saved.viewport[1]!, saved.viewport[2]!, saved.viewport[3]!);
    }
    gl.useProgram(saved.program);
    gl.bindVertexArray(saved.vao);
    const setEnabled = (cap: number, on: boolean) => (on ? gl.enable(cap) : gl.disable(cap));
    setEnabled(gl.BLEND, saved.blend);
    setEnabled(gl.SCISSOR_TEST, saved.scissor);
    setEnabled(gl.CULL_FACE, saved.cull);
    setEnabled(gl.DEPTH_TEST, saved.depthTest);
    gl.depthMask(saved.depthMask);
    if (typeof saved.depthFunc === 'number') gl.depthFunc(saved.depthFunc);
    if (saved.clearColour && saved.clearColour.length >= 4) {
      gl.clearColor(
        saved.clearColour[0]!,
        saved.clearColour[1]!,
        saved.clearColour[2]!,
        saved.clearColour[3]!,
      );
    }
    gl.activeTexture(saved.activeTexture);
  }

  /**
   * Start building the viewport's adaptive detail mesh for the camera the last
   * preview frame drew. Returns false when there is nothing to do: no colour
   * map yet (the leaf re-pick and the flat shading need it), no grid, the mesh
   * for this key is already uploaded, or one failed to allocate.
   *
   * The caller drives the build with `stepPreviewDetail` while the preview is
   * idle, and calls `cancelPreviewDetail` as soon as the camera moves. The
   * coarse mesh keeps drawing in the meantime — nothing here touches that path.
   */
  startPreviewDetail(): boolean {
    const gpu = this.gpu;
    const scene = this.scene;
    const grid = this.grid;
    if (this.disposed || this.suspended || !gpu || !scene || !grid || !scene.maps) return false;
    const key = this.previewDetailKey;
    if (!key) return false;
    // A running build always belongs to the current key: the preview cancels it
    // on every redraw, so a leftover one is stale (a caller drew without
    // cancelling) and must not be mistaken for this key's build.
    if (this.previewDetailBuilder && this.previewDetailBuildingKey !== key) {
      this.cancelPreviewDetail();
    }
    if (this.previewDetailBuilder) return true;
    if (key === this.previewDetailFailedKey) return false;
    if (key === this.previewDetailReadyKey && gpu.previewDetailMesh.count > 0) return false;
    // Build from exactly the inputs the key was derived from.
    const inputs = this.previewDetailInputs;
    if (!inputs) return false;
    const visible = this.visibleChunks(gpu.mesh, scene, inputs.camera, inputs.planes);
    this.previewDetailBuilder = new PreviewDetailBuilder({
      ...inputs,
      chunks: this.detailChunks(gpu, visible),
    });
    this.previewDetailBuildingKey = key;
    return true;
  }

  /**
   * Advance the running preview build by one small batch and, when it finishes,
   * upload the mesh into its own buffer. The mesh never reaches the final
   * render's buffer, so a rejected preview allocation cannot poison the next
   * final render.
   */
  stepPreviewDetail(
    maxTriangles = PREVIEW_DETAIL_BATCH_TRIANGLES,
    maxCells = PREVIEW_DETAIL_BATCH_CELLS,
  ): PreviewDetailReport {
    const gpu = this.gpu;
    const builder = this.previewDetailBuilder;
    if (!gpu || !builder) {
      const triangles = gpu?.previewDetailMesh.triangles ?? 0;
      return { state: this.previewDetailState(), triangles, finished: false };
    }
    const progress = builder.advance(maxTriangles, maxCells);
    if (!progress.done)
      return { state: 'building', triangles: progress.triangles, finished: false };
    this.previewDetailBuilder = null;
    const key = this.previewDetailBuildingKey;
    this.previewDetailBuildingKey = '';
    const mesh = builder.mesh!;
    // The camera (or the scene) can have moved while the build ran: never
    // upload a mesh for a key the preview no longer draws.
    if (key !== this.previewDetailKey) return { state: 'idle', triangles: 0, finished: true };
    if (
      mesh.count === 0 ||
      !gpu.previewDetailMesh.upload(
        mesh.vertices,
        mesh.count,
        key,
        mesh.maxBytes,
        false,
        mesh.smoothNormals,
      )
    ) {
      this.previewDetailFailedKey = key;
      return { state: 'failed', triangles: 0, finished: true };
    }
    this.previewDetailReadyKey = key;
    return { state: 'ready', triangles: gpu.previewDetailMesh.triangles, finished: true };
  }

  /** Drop a running build (the camera moved). The uploaded mesh is kept. */
  cancelPreviewDetail(): void {
    this.previewDetailBuilder = null;
    this.previewDetailBuildingKey = '';
  }

  /** Where the preview's detail mesh stands for the last drawn frame. */
  previewDetailState(): PreviewDetailState {
    const gpu = this.gpu;
    if (!gpu || !this.previewDetailKey) return 'idle';
    if (this.previewDetailBuilder) return 'building';
    if (this.previewDetailReadyKey === this.previewDetailKey && gpu.previewDetailMesh.count > 0) {
      return 'ready';
    }
    return this.previewDetailFailedKey === this.previewDetailKey ? 'failed' : 'idle';
  }

  /** Triangles in the uploaded preview detail mesh (0 when there is none). */
  get previewDetailTriangles(): number {
    return this.previewDetailState() === 'ready' ? (this.gpu?.previewDetailMesh.triangles ?? 0) : 0;
  }

  /**
   * Render a final image offscreen and return it as RGBA rows top-down.
   *
   * Up to `DEFAULT_FINAL_TILE_LIMIT` pixels a side the frame is drawn in one
   * pass into a frame-sized target. Above that it is drawn tile by tile into one full-size buffer (`tiles.ts`),
   * and a supersampling factor above 1 renders at `size·factor` and reduces
   * with the scene's filter (the 2×2 box, or the hidden Gaussian at 2× when
   * `antialiasing == 2` — `antialiasFilterFor`). The antialiasing setting makes
   * the factor 2 for a final render (the renderer's 2×2 SSAA); the preview
   * never supersamples. The pixel dither runs on the drawn frame before the
   * reduce.
   * The colour target is `RGBA16F` when the device can render to one, `RGBA8`
   * otherwise (the format only changes the quantisation of the same picture).
   *
   * This form blocks while it draws; `renderImageAsync` is the UI path, which
   * queues each tile's readback on the GPU and polls it from the event loop, so
   * progress can paint and a cancel can land mid-tile.
   */
  renderImage(
    width: number,
    height: number,
    mode: RenderMode = 'classic',
    options: RenderImageOptions = {},
  ): RenderedImage | null {
    // The wind time holds for this frame only; the preview always draws t = 0.
    this.windTime = finiteWindTime(options.windTime);
    try {
      return this.renderImageBlocking(width, height, mode, options);
    } finally {
      this.windTime = 0;
    }
  }

  private renderImageBlocking(
    width: number,
    height: number,
    mode: RenderMode,
    options: RenderImageOptions,
  ): RenderedImage | null {
    const plan = this.renderPlan(width, height, options);
    if (!plan) return null;
    const float = this.floatSetup(plan, mode, options);
    if (float) return this.renderFloat(plan, mode, options, float);
    if (plan.tiles.length === 1) return this.renderSinglePass(plan, mode, options);
    const scene = this.scene;
    const halfFloat = options.halfFloat !== false;
    const reducer = frameReducerFor(plan);
    // The flare stream needs full rows top-down, so its bands are fed top row
    // of tiles first (tile.y is bottom-up) with the columns still left to
    // right: a band is complete when its last column arrives.
    const tiles = plan.flare ? [...plan.tiles].sort((a, b) => b.y - a.y || a.x - b.x) : plan.tiles;
    let done = 0;
    for (const tile of tiles) {
      if (options.isCancelled?.()) return cancelledImage(plan);
      const { pixels, sources } = this.drawTile(
        tile,
        mode,
        scene,
        halfFloat,
        plan.supersample,
        plan.flare !== null || plan.slotFrame !== null,
        options.features,
      );
      // A context lost mid-draw reads back garbage: fail, not a sky-only frame.
      if (this.gl.isContextLost()) return null;
      reducer.addTile(tile, pixels, sources);
      if (sources) plan.slotFrame?.addTile(tile, sources);
      done += 1;
      options.onProgress?.(done / plan.tiles.length);
    }
    options.onProgress?.(1);
    reducer.finish();
    return reducedImage(plan, reducer);
  }

  /**
   * `renderImage`, but drawing asynchronously: the tile's readback is queued on
   * the GPU and polled from the event loop (`RenderTarget.beginReadPixels`), so
   * Esc / right click / Cancel land within a few hundred milliseconds even
   * while a large tile rasterizes, instead of waiting for a 1–2 s blocking
   * `readPixels` (R7). It also yields between tiles so the progress bar paints.
   */
  async renderImageAsync(
    width: number,
    height: number,
    mode: RenderMode = 'classic',
    options: RenderImageOptions = {},
  ): Promise<RenderedImage | null> {
    // Bundled models are fetched lazily: a final frame waits for the ones its
    // scene places instead of rendering without them.
    if (this.scene) await preloadModels(this.scene.document);
    const plan = this.renderPlan(width, height, options);
    if (!plan) return null;
    // A one-tile frame still has to hold the preview and `setScene` off while
    // its readback is pending: a preview draw would queue behind the tile on the
    // same GL context (and, on a software device, block the event loop the
    // polled readback is trying to keep free — measured at ~2 s at 2048 px).
    this.finalRenderDepth += 1;
    this.windTime = finiteWindTime(options.windTime);
    try {
      const float = this.floatSetup(plan, mode, options);
      if (float) return await this.renderFloatAsync(plan, mode, options, float);
      if (plan.tiles.length === 1) return await this.renderSinglePassAsync(plan, mode, options);
      return await this.renderTilesAsync(plan, mode, options);
    } finally {
      this.windTime = 0;
      this.endFinalRender();
    }
  }

  /** Drop the final-render hold and apply the latest deferred `setScene`. */
  private endFinalRender(): void {
    this.finalRenderDepth -= 1;
    if (this.finalRenderDepth === 0 && this.pendingScene) {
      const pending = this.pendingScene;
      this.pendingScene = null;
      this.applyScene(...pending);
    }
  }

  /** The tiled branch of `renderImageAsync` (more than one tile). */
  private async renderTilesAsync(
    plan: RenderPlan,
    mode: RenderMode,
    options: RenderImageOptions,
  ): Promise<RenderedImage | null> {
    // Everything the tiles depend on, captured once. `setScene` is deferred
    // while the render runs, so these only change on a context loss/restore or
    // a dispose — and then the render fails rather than reporting a frame
    // whose later tiles are sky-only, black or from another scene.
    const scene = this.scene;
    const grid = this.grid;
    const gpu = this.gpu;
    const generation = this.generation;
    const intact = () =>
      !this.disposed &&
      !this.suspended &&
      this.gpu === gpu &&
      this.generation === generation &&
      this.scene === scene &&
      this.grid === grid &&
      !this.gl.isContextLost();
    const halfFloat = options.halfFloat !== false;
    const reducer = frameReducerFor(plan);
    const tiles = plan.flare ? [...plan.tiles].sort((a, b) => b.y - a.y || a.x - b.x) : plan.tiles;
    let done = 0;
    for (const tile of tiles) {
      if (options.isCancelled?.()) return cancelledImage(plan);
      if (!intact()) return null;
      const drawn = await this.drawTileAsync(
        tile,
        mode,
        scene,
        halfFloat,
        plan.supersample,
        plan.flare !== null || plan.slotFrame !== null,
        options.isCancelled,
        options.features,
      );
      if (!drawn) {
        if (options.isCancelled?.()) return cancelledImage(plan);
        return null;
      }
      const { pixels, sources } = drawn;
      if (!intact()) return null;
      reducer.addTile(tile, pixels, sources);
      if (sources) plan.slotFrame?.addTile(tile, sources);
      done += 1;
      options.onProgress?.(done / plan.tiles.length);
      // Yield long enough for a frame *and* the input pipeline: the browser
      // paints the progress bar and dispatches the Esc key / right click /
      // Cancel click that stops the render, both of which arrive a couple of
      // hundred milliseconds after the long task ends. A bare `setTimeout(0)`
      // is not enough — the input then lands after the next tile started.
      await new Promise<void>((resolve) => setTimeout(resolve, TILE_YIELD_MS));
    }
    if (!intact()) return null;
    options.onProgress?.(1);
    reducer.finish();
    return reducedImage(plan, reducer);
  }

  /** Output size, supersampled frame size and tile grid for one render. */
  private renderPlan(
    width: number,
    height: number,
    options: RenderImageOptions,
  ): RenderPlan | null {
    if (this.disposed || this.suspended || !this.gpu || !this.scene) return null;
    const outWidth = Math.max(1, Math.round(width));
    const outHeight = Math.max(1, Math.round(height));
    const settings = this.scene.document.settings;
    const requested = Math.round(options.supersample ?? 1);
    const supersample = effectiveSupersample(settings.antialiasing !== 0, requested);
    const filter = antialiasFilterFor(settings.antialiasing, supersample);
    const frameWidth = outWidth * supersample;
    const frameHeight = outHeight * supersample;
    // `pixel_dither` is the [amount, mode] pair (parameters.json): the renderer
    // applies the dither before the AA reduce, in 24-bit output too.
    const [ditherAmount, ditherMode] = settings.pixel_dither;
    const dither: DitherOptions | null =
      ditherAmount !== 0
        ? { amount: ditherAmount, mode: ditherMode, seed: options.ditherSeed ?? 0 }
        : null;
    // The foreground is painted after the frame is rendered, so it belongs on
    // the reduced output, not on the supersampled frame.
    const foreground = settings.foreground !== 0 ? (this.scene.foreground ?? null) : null;
    const foregroundPlacement = placementOf(settings.foreground_placement);
    // The per-slot flare post-pass: gated by `flare` (V4S 0x2dc, default 1) and
    // driven by the colour table's per-slot
    // flare attributes. Null when the switch is off or no slot glows.
    const flare =
      settings.flare !== 0 ? flareTableFromSlots(this.scene.document.colours.slots) : null;
    const capabilities = this.device.capabilities;
    const deviceLimit = Math.min(capabilities.maxRenderbufferSize, capabilities.maxTextureSize);
    // Cap every final render at `DEFAULT_FINAL_TILE_LIMIT` frame pixels a side:
    // the adaptive detail mesh's budget is per build, so a single full-frame
    // build of an AA frame closes to the cap and degrades to coarse leaves.
    // Per-tile meshes use the tile's
    // sub-frustum (`drawDetailMesh`), so each tile builds a quarter of the
    // frame at the renderer's density. Smaller tiles also keep `readPixels`
    // short enough to poll for cancel between them. `options.tileSize` and
    // `this.tileLimit` still override the default exactly.
    const requestedLimit =
      options.tileSize ??
      this.tileLimit ??
      Math.min(deviceLimit, finalTileLimit(this.device.qualityTier));
    const limit = Math.max(1, Math.min(deviceLimit, requestedLimit));
    return {
      width: outWidth,
      height: outHeight,
      frameWidth,
      frameHeight,
      supersample,
      filter,
      dither,
      foreground,
      foregroundPlacement,
      flare,
      slotFrame: options.keepSlots ? new SlotFrame(outWidth, outHeight, supersample) : null,
      tiles: tileGrid(frameWidth, frameHeight, limit),
    };
  }

  /** One pass into a frame-sized target. */
  private renderSinglePass(
    plan: RenderPlan,
    mode: RenderMode,
    options: RenderImageOptions,
  ): RenderedImage | null {
    const target = this.ensureTarget(
      plan.frameWidth,
      plan.frameHeight,
      options.halfFloat !== false,
    );
    const features = this.finalFeatures(mode, options.features, target);
    target.bind();
    this.drawFrame(
      {
        width: plan.frameWidth,
        height: plan.frameHeight,
        target: 'final',
        mode,
        features,
        supersample: plan.supersample,
      },
      plan.frameWidth,
      plan.frameHeight,
      emptyStats(plan.frameWidth, plan.frameHeight),
      this.scene,
    );
    const bottomUp = this.finalColourTarget(target, features, this.scene, {
      x: 0,
      y: 0,
    }).readPixels();
    // The material-slot attachment, only when the flare pass will read it.
    const slotBytes = plan.flare || plan.slotFrame ? target.readSlotPixels() : null;
    if (slotBytes && plan.tiles[0]) plan.slotFrame?.addTile(plan.tiles[0], slotBytes);
    this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, null);
    // A context lost mid-draw reads back garbage: fail rather than succeed.
    if (this.gl.isContextLost()) return null;
    options.onProgress?.(1);
    return finishedImage(
      plan,
      flipRows(bottomUp, plan.frameWidth, plan.frameHeight),
      slotBytes ? flipBytes(slotBytes, plan.frameWidth, plan.frameHeight) : null,
    );
  }

  /**
   * The material slot under one pixel of a `width × height` frame (`x`, `y`
   * top-down, as a pointer reports them): a 1×1 tile of the frame is drawn
   * into the slot attachment and read back. Null when nothing can be drawn
   * (no scene, a final render in progress, a lost context) or the pixel is
   * outside the frame. Sky and unlit pixels return whatever slot the pass
   * wrote there (0 when nothing did).
   *
   * Cheap enough to call on a click, not per frame. Pass the preview's own
   * `mode` and `features` so the pick sees the same geometry the user sees.
   */
  pickSlot(
    x: number,
    y: number,
    width: number,
    height: number,
    mode: RenderMode = 'classic',
    features?: FeatureFlags,
  ): number | null {
    const frameWidth = Math.max(1, Math.round(width));
    const frameHeight = Math.max(1, Math.round(height));
    const px = Math.floor(x);
    const py = Math.floor(y);
    if (px < 0 || py < 0 || px >= frameWidth || py >= frameHeight) return null;
    if (this.disposed || this.suspended || !this.gpu || !this.scene) return null;
    if (this.finalRenderDepth > 0 || this.gl.isContextLost()) return null;
    const tile: RenderTile = {
      frameWidth,
      frameHeight,
      x: px,
      y: frameHeight - 1 - py,
      width: 1,
      height: 1,
    };
    const { sources } = this.drawTile(tile, mode, this.scene, false, 1, true, features);
    if (this.gl.isContextLost()) return null;
    return sources ? (sources[0] ?? null) : null;
  }

  /**
   * Draw one tile of the full frame and return its bottom-up RGBA rows, plus
   * the material-slot rows when the flare pass needs them.
   */
  private drawTile(
    tile: RenderTile,
    mode: RenderMode,
    scene: SceneSnapshot | null,
    halfFloat: boolean,
    supersample: number,
    readSlots: boolean,
    features: FeatureFlags | undefined,
  ): { pixels: Uint8Array; sources: Uint8Array | null } {
    const target = this.ensureTarget(tile.width, tile.height, halfFloat);
    const frameFeatures = this.finalFeatures(mode, features, target);
    target.bind();
    this.drawFrame(
      {
        width: tile.frameWidth,
        height: tile.frameHeight,
        target: 'final',
        mode,
        features: frameFeatures,
        tile,
        supersample,
      },
      tile.width,
      tile.height,
      emptyStats(tile.frameWidth, tile.frameHeight),
      scene,
    );
    const pixels = this.finalColourTarget(target, frameFeatures, scene, tile).readPixels();
    const sources = readSlots ? target.readSlotPixels() : null;
    this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, null);
    return { pixels, sources };
  }

  /**
   * `renderSinglePass`, but with the tile's readback queued on the GPU and
   * polled from the event loop, so a heavy one-tile frame is cancellable
   * (R7). The sync `renderImage` path keeps the blocking read.
   */
  private async renderSinglePassAsync(
    plan: RenderPlan,
    mode: RenderMode,
    options: RenderImageOptions,
  ): Promise<RenderedImage | null> {
    const target = this.ensureTarget(
      plan.frameWidth,
      plan.frameHeight,
      options.halfFloat !== false,
    );
    const features = this.finalFeatures(mode, options.features, target);
    target.bind();
    this.drawFrame(
      {
        width: plan.frameWidth,
        height: plan.frameHeight,
        target: 'final',
        mode,
        features,
        supersample: plan.supersample,
      },
      plan.frameWidth,
      plan.frameHeight,
      emptyStats(plan.frameWidth, plan.frameHeight),
      this.scene,
    );
    const generation = this.generation;
    const colour = this.finalColourTarget(target, features, this.scene, { x: 0, y: 0 });
    const bottomUp = await this.awaitPixels(colour, options.isCancelled);
    if (!bottomUp) return options.isCancelled?.() ? cancelledImage(plan) : null;
    // The read above waited for the tile, so the slot attachment is ready too.
    const slotBytes = plan.flare || plan.slotFrame ? target.readSlotPixels() : null;
    if (slotBytes && plan.tiles[0]) plan.slotFrame?.addTile(plan.tiles[0], slotBytes);
    // A context lost (or lost and restored, or a dispose) while the read was
    // pending reads back garbage: fail rather than succeed.
    if (this.gl.isContextLost() || this.disposed || this.generation !== generation) return null;
    options.onProgress?.(1);
    return finishedImage(
      plan,
      flipRows(bottomUp, plan.frameWidth, plan.frameHeight),
      slotBytes ? flipBytes(slotBytes, plan.frameWidth, plan.frameHeight) : null,
    );
  }

  /**
   * Draw one tile and read it back without blocking on the rasterization: the
   * copy is queued into a pixel-pack buffer and polled from the event loop
   * until the fence signals (`PixelRead`). `isCancelled` is checked on every
   * turn, so a cancel abandons the read (and its PBO/fence) instead of waiting
   * for the tile to finish. Returns null when the read failed or was
   * cancelled; the caller tells the two apart with its own flag.
   */
  private async drawTileAsync(
    tile: RenderTile,
    mode: RenderMode,
    scene: SceneSnapshot | null,
    halfFloat: boolean,
    supersample: number,
    readSlots: boolean,
    isCancelled: (() => boolean) | undefined,
    features: FeatureFlags | undefined,
  ): Promise<{ pixels: Uint8Array; sources: Uint8Array | null } | null> {
    const target = this.ensureTarget(tile.width, tile.height, halfFloat);
    const frameFeatures = this.finalFeatures(mode, features, target);
    target.bind();
    this.drawFrame(
      {
        width: tile.frameWidth,
        height: tile.frameHeight,
        target: 'final',
        mode,
        features: frameFeatures,
        tile,
        supersample,
      },
      tile.width,
      tile.height,
      emptyStats(tile.frameWidth, tile.frameHeight),
      scene,
    );
    const colour = this.finalColourTarget(target, frameFeatures, scene, tile);
    const pixels = await this.awaitPixels(colour, isCancelled);
    if (!pixels) return null;
    const sources = readSlots ? target.readSlotPixels() : null;
    return { pixels, sources };
  }

  /**
   * Poll the target's queued readback once per task until it completes,
   * `isCancelled` turns true, or the read can never complete: the context was
   * lost (a lost context answers `getSyncParameter` with null, never
   * SIGNALED), restored (the fence belongs to the dead context), or the
   * renderer was disposed. Those abort with null, which the callers report as
   * a failed render, so `finalRenderDepth` drops and a deferred `setScene`
   * applies instead of the wait spinning forever. The read is always
   * released, including on a cancel, so no PBO or fence outlives the tile.
   */
  private async awaitPixels(
    target: RenderTarget,
    isCancelled?: () => boolean,
  ): Promise<Uint8Array | null> {
    const generation = this.generation;
    const gpu = this.gpu;
    const live = () =>
      !this.disposed &&
      !this.suspended &&
      this.gpu === gpu &&
      this.generation === generation &&
      !this.gl.isContextLost();
    const read = target.beginReadPixels();
    this.readbacksPending += 1;
    try {
      for (;;) {
        if (!live()) return null;
        const pixels = read.poll();
        if (pixels) return live() ? pixels : null;
        if (isCancelled?.()) return null;
        await nextTask();
      }
    } finally {
      read.dispose();
      this.readbacksPending -= 1;
      this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, null);
    }
  }

  // --- the float final path (HDR_PIPELINE; floatFrame.ts) -------------------

  /**
   * The float path's setup when this render takes it: the frame's flags ask
   * for `hdrPipeline` and the tile target really is `RGBA16F`. Null keeps the
   * 8-bit path (Classic, the flag off, or no half-float target).
   */
  private floatSetup(
    plan: RenderPlan,
    mode: RenderMode,
    options: RenderImageOptions,
  ): FloatSetup | null {
    const scene = this.scene;
    const first = plan.tiles[0];
    if (!scene || !first) return null;
    const requested = options.features ?? resolveFeatures(mode === 'enhanced');
    if (!requested.hdrPipeline || options.halfFloat === false) return null;
    const target = this.ensureTarget(first.width, first.height, true);
    const features = this.finalFeatures(mode, options.features, target);
    if (!features.hdrPipeline) return null;
    const settings = scene.document.settings;
    const params = bloomParamsOf(settings.bloom);
    const bloom =
      features.bloom && params.intensity > 0
        ? {
            params,
            factor: bloomFactor(plan.frameWidth, plan.frameHeight),
            gains: settings.flare !== 0 ? flareGainTable(scene.document.colours.slots) : null,
          }
        : null;
    const passes = features.progressiveRender
      ? progressiveParamsOf(settings.progressive_samples, settings.dof, this.device.qualityTier)
      : null;
    const progressive = passes && passes.samples > 1 ? passes : null;
    return { features, bloom, progressive };
  }

  /** The float reducer (and bloom base builder) for a float render. */
  private floatReducer(plan: RenderPlan, setup: FloatSetup): FloatFrameReducer {
    const bloom = setup.bloom
      ? new BloomBaseBuilder(
          plan.frameWidth,
          plan.frameHeight,
          setup.bloom.factor,
          setup.bloom.gains,
        )
      : null;
    return new FloatFrameReducer({
      width: plan.width,
      height: plan.height,
      factor: plan.supersample,
      filter: plan.filter,
      bloom,
    });
  }

  /** Draw one HDR tile into the float target; returns the target to read. */
  private drawFloatTile(
    plan: RenderPlan,
    tile: RenderTile,
    mode: RenderMode,
    scene: SceneSnapshot | null,
    features: FeatureFlags,
  ): RenderTarget {
    const target = this.ensureTarget(tile.width, tile.height, true);
    target.bind();
    const single = plan.tiles.length === 1;
    this.drawFrame(
      {
        width: tile.frameWidth,
        height: tile.frameHeight,
        target: 'final',
        mode,
        features,
        tile: single ? undefined : tile,
        supersample: plan.supersample,
      },
      tile.width,
      tile.height,
      emptyStats(tile.frameWidth, tile.frameHeight),
      scene,
    );
    return target;
  }

  /** The float path, blocking (`renderImage`). */
  private renderFloat(
    plan: RenderPlan,
    mode: RenderMode,
    options: RenderImageOptions,
    setup: FloatSetup,
  ): RenderedImage | null {
    const scene = this.scene;
    const reducer = this.floatReducer(plan, setup);
    const readSlots = setup.bloom?.gains != null || plan.slotFrame !== null;
    const progressive = setup.progressive;
    let done = 0;
    for (const tile of plan.tiles) {
      if (options.isCancelled?.()) return cancelledImage(plan);
      if (progressive && scene) {
        // N jittered passes of this tile, averaged in float (`progressive.ts`).
        const accumulator = new SampleAccumulator(tile.width * tile.height * 4);
        let slots: Uint8Array | null = null;
        const result = accumulatePasses(
          accumulator,
          progressive.samples,
          (index) => {
            const pass = progressivePassScene(scene, plan, progressive, index);
            const target = this.drawFloatTile(plan, tile, mode, pass, setup.features);
            const halves = target.readHalfRows();
            // The slot bytes (emissive flare) come from the centred pass 0.
            if (index === 0 && readSlots) slots = target.readSlotPixels();
            this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, null);
            options.onProgress?.((done + (index + 1) / progressive.samples) / plan.tiles.length);
            return this.gl.isContextLost() ? null : halves;
          },
          options.isCancelled,
        );
        if (result.cancelled) return cancelledImage(plan);
        if (result.failed) return null;
        reducer.addTile(tile, accumulator.meanHalves(), setup.bloom?.gains != null ? slots : null);
        if (slots) plan.slotFrame?.addTile(tile, slots);
        done += 1;
        continue;
      }
      const target = this.drawFloatTile(plan, tile, mode, scene, setup.features);
      const halves = target.readHalfRows();
      const slots = readSlots ? target.readSlotPixels() : null;
      this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, null);
      if (this.gl.isContextLost()) return null;
      reducer.addTile(tile, halves, setup.bloom?.gains != null ? slots : null);
      if (slots) plan.slotFrame?.addTile(tile, slots);
      done += 1;
      options.onProgress?.(done / plan.tiles.length);
    }
    const image = this.finishFloat(plan, reducer, setup, options);
    if (image) options.onProgress?.(1);
    return image;
  }

  /** The float path with polled readbacks (`renderImageAsync`). */
  private async renderFloatAsync(
    plan: RenderPlan,
    mode: RenderMode,
    options: RenderImageOptions,
    setup: FloatSetup,
  ): Promise<RenderedImage | null> {
    const scene = this.scene;
    const grid = this.grid;
    const gpu = this.gpu;
    const generation = this.generation;
    const live = () =>
      !this.disposed &&
      !this.suspended &&
      this.gpu === gpu &&
      this.generation === generation &&
      this.scene === scene &&
      this.grid === grid &&
      !this.gl.isContextLost();
    const reducer = this.floatReducer(plan, setup);
    const readSlots = setup.bloom?.gains != null || plan.slotFrame !== null;
    const progressive = setup.progressive;
    const passes = progressive?.samples ?? 1;
    let done = 0;
    for (const tile of plan.tiles) {
      if (options.isCancelled?.()) return cancelledImage(plan);
      if (!live()) return null;
      // One pass, or `PROGRESSIVE_RENDER`'s N jittered passes averaged in
      // float (`progressive.ts`); a cancel lands between passes too.
      const accumulator = progressive ? new SampleAccumulator(tile.width * tile.height * 4) : null;
      let halves: Uint16Array | null = null;
      let slots: Uint8Array | null = null;
      for (let index = 0; index < passes; index += 1) {
        if (index > 0) {
          if (options.isCancelled?.()) return cancelledImage(plan);
          if (!live()) return null;
          // Let the progress bar paint and the input land between passes.
          await nextTask();
        }
        const pass =
          progressive && scene ? progressivePassScene(scene, plan, progressive, index) : scene;
        const target = this.drawFloatTile(plan, tile, mode, pass, setup.features);
        const read = target.beginReadHalfRows();
        this.readbacksPending += 1;
        try {
          for (;;) {
            if (!live()) return null;
            halves = read.poll();
            if (halves) break;
            if (options.isCancelled?.()) return cancelledImage(plan);
            await nextTask();
          }
        } finally {
          read.dispose();
          this.readbacksPending -= 1;
          this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, null);
        }
        if (!live()) return null;
        // The read above waited for the tile, so the slot attachment is ready
        // too; a progressive tile takes it from the centred pass 0.
        if (index === 0 && readSlots) slots = target.readSlotPixels();
        if (accumulator) {
          accumulator.add(halves);
          options.onProgress?.((done + (index + 1) / passes) / plan.tiles.length);
        }
      }
      if (accumulator) halves = accumulator.meanHalves();
      reducer.addTile(tile, halves!, setup.bloom?.gains != null ? slots : null);
      if (slots) plan.slotFrame?.addTile(tile, slots);
      done += 1;
      options.onProgress?.(done / plan.tiles.length);
      if (plan.tiles.length > 1) {
        await new Promise<void>((resolve) => setTimeout(resolve, TILE_YIELD_MS));
      }
    }
    if (!live()) return null;
    const image = this.finishFloat(plan, reducer, setup, options);
    if (image) options.onProgress?.(1);
    return image;
  }

  /**
   * After the last tile: the bloom pyramid from the whole frame's base, then
   * the resolve of the float frame one output tile at a time, the pixel
   * dither on the display rows and the foreground overlay.
   */
  private finishFloat(
    plan: RenderPlan,
    reducer: FloatFrameReducer,
    setup: FloatSetup,
    options: RenderImageOptions,
  ): RenderedImage | null {
    const gpu = this.gpu;
    const scene = this.scene;
    const gl = this.gl;
    if (!gpu || !scene || gl.isContextLost()) return null;
    if (!reducer.complete) throw new Error('tiled render: the tiles did not cover the frame');
    reducer.releaseBands();
    const { exposure, curve } = resolveSettingsOf(scene.document.settings);
    let bloom: ResolveBloom | null = null;
    let cpuBloom: FloatFrame['bloom'];
    if (setup.bloom && reducer.bloom) {
      const { params, factor } = setup.bloom;
      const base = reducer.bloom.finish(exposure, params.threshold);
      const result = gpu.post.bloom(
        this.bloomPrograms(gpu),
        { kind: 'base', base },
        {
          exposure,
          threshold: params.threshold,
          radius: params.radius,
          mips: bloomMips(this.device.qualityTier),
        },
      );
      bloom = {
        texture: result.texture,
        intensity: params.intensity,
        scale: bloomSampleScale(result.base, plan.supersample, factor),
      };
      // The same pyramid on the CPU, for a display-referred export of the frame.
      if (options.keepFloat) {
        cpuBloom = {
          image: bloomPyramid(base, bloomMips(this.device.qualityTier), params.radius),
          intensity: params.intensity,
          scale: bloom.scale,
        };
      }
    }
    const request: RenderRequest = {
      width: plan.width,
      height: plan.height,
      target: 'final',
      features: setup.features,
    };
    const rgba = new Uint8Array(plan.width * plan.height * 4);
    const limit = plan.tiles[0] ? Math.max(plan.tiles[0].width, plan.tiles[0].height) : plan.width;
    let scratch: Uint16Array | undefined;
    for (const tile of tileGrid(plan.width, plan.height, Math.max(1, limit))) {
      scratch = frameTileHalves(reducer.output, plan.width, plan.height, tile, scratch);
      const source = gpu.post.uploadFrameTile(tile.width, tile.height, scratch);
      const display = gpu.post.displayTarget(tile.width, tile.height);
      display.bind();
      this.drawResolve(gpu, scene, request, source, { x: tile.x, y: tile.y }, bloom);
      placeDisplayTile(rgba, plan.width, plan.height, tile, display.readPixels());
    }
    gpu.post.releaseFrameTile();
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (gl.isContextLost()) return null;
    // The scene's pixel dither, after the tone curve and at the output size:
    // the float path has no 8-bit supersampled frame to dither.
    const dithered = plan.dither ? applyDither(rgba, plan.width, plan.height, plan.dither) : rgba;
    const image = withSlots(overlaidImage(plan, dithered), plan);
    if (options.keepFloat) {
      image.float = {
        width: plan.width,
        height: plan.height,
        rgba: reducer.output,
        exposure,
        curve,
        ...(cpuBloom ? { bloom: cpuBloom } : {}),
      };
    }
    return image;
  }

  /** The offscreen target, reallocated when its size or format changes. */
  private ensureTarget(width: number, height: number, halfFloat: boolean): RenderTarget {
    if (
      this.target &&
      this.targetSize.width === width &&
      this.targetSize.height === height &&
      this.targetHalfFloat === halfFloat
    ) {
      return this.target;
    }
    this.target?.dispose();
    this.target = createRenderTarget(this.gl, width, height, { halfFloat });
    this.targetSize = { width, height };
    this.targetHalfFloat = halfFloat;
    return this.target;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.gpu) {
      const { programs, ...rest } = this.gpu;
      programs.clear();
      for (const resource of Object.values(rest)) resource.dispose();
    }
    this.gpu = null;
    this.target?.dispose();
    this.device.dispose();
  }

  // --- internals -----------------------------------------------------------

  private drawFrame(
    request: RenderRequest,
    width: number,
    height: number,
    stats: RenderStats,
    scene: SceneSnapshot | null,
  ): void {
    const gl = this.gl;
    const gpu = this.gpu;
    if (!gpu) return;
    const tile = request.tile;
    // The renderer's square frame, cropped top-left with the integer
    // `⌊(M−H)/2⌋` row shift (projection.md rule 4, docs/architecture.md rule 11). A
    // negative viewport origin is legal in GL and lets one pass draw the M×M
    // square straight into a W×H target; the odd half-size and the crop's
    // dropped half pixel are folded into the uploaded matrix by
    // `withIntegerFrame` (the identity for even sizes).
    // A tile instead gets its own `tw×th` viewport and a matrix that maps the
    // full frame's NDC onto it (`tileViewProjection`), so the two paths agree
    // pixel for pixel.
    const m = tile ? Math.max(tile.frameWidth, tile.frameHeight) : Math.max(width, height);
    this.setFrameViewport(request, width, height);
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);
    gl.depthMask(true);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    if (!scene) {
      const background = request.background ?? [0.1, 0.12, 0.11];
      gl.clearColor(background[0], background[1], background[2], 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      return;
    }

    // The square frame's side: the projection scale and the tree pixel scale
    // use it, not the tile's own size (the texture mip ratio reads the Image
    // size instead, scene.imageMaxdim).
    const maxdim = tile ? m : Math.max(width, height);
    const frameViewProj = tile
      ? tileViewProjection(
          withIntegerFrame(scene.viewProj, tile.frameWidth, tile.frameHeight),
          tile,
        )
      : withIntegerFrame(scene.viewProj, width, height);
    // HDR_PIPELINE (the callers drop the flag when the target is not float).
    this.frameHdr = (
      request.features ?? resolveFeatures((request.mode ?? 'classic') === 'enhanced')
    ).hdrPipeline;
    this.uploadFrameUniforms(gpu, scene, frameViewProj);
    // Frame order (rule 1): [background], sky dome, stars, sun, moon,
    // [clouds when the camera is below the layer], horizon, terrain,
    // [clouds otherwise], [foreground].
    // The background comes first so the sky and terrain cover it
    // (docs/architecture.md rule 10: `bg-sunset` is bit-identical to the base frame).
    const mode = request.mode ?? 'classic';
    const requested = request.features ?? resolveFeatures(mode === 'enhanced');
    // The shadow pass needs the Enhanced flag, the scene's Shadows setting and
    // a grid. When any of them is missing the lit programs are compiled with
    // `SHADOW_MAPS 0`: no shadow sampler is bound, so the frame is the
    // Classic/flag-off frame exactly rather than a map sampled from a
    // half-initialised texture.
    // The light camera is fitted *here*, before the features are chosen, so a
    // pass that cannot run (a refused depth texture, no bounds, a sun at or
    // below the horizon) compiles the frame without `SHADOW_MAPS` instead of
    // leaving a stale map or an unbound sampler behind. `shadowView` is
    // cleared every frame for the same reason.
    this.shadowView = null;
    const wantShadows =
      requested.shadowMaps && scene.document.settings.shadows !== 0 && this.grid !== null;
    const shadowPlan = wantShadows
      ? this.planShadowPass(gpu, scene, request, requested.cascadedShadows)
      : null;
    // Planning may allocate the depth map (`ShadowMap.ensure`), which leaves
    // the default framebuffer bound: re-bind the frame's own target before the
    // sky and anything else draws, or the first frame's first tile is lost.
    if (wantShadows) this.restoreFrameTarget(request, width, height);
    const shadowsOn = shadowPlan !== null;
    // The physical sky needs the scene's sky_model 1 (its kernel tables) and
    // rides on the aerial-perspective hook; otherwise the frame compiles
    // without PHYSICAL_SKY, exactly the slot-sky frame.
    const physicalSky = requested.physicalSky && requested.aerialPerspective && scene.sky !== null;
    // Volumetric clouds need the HDR frame target (their pass reads its
    // depth and blends linear radiance), the clouds on with a thickness and
    // their assets; otherwise the frame keeps the flat layer.
    this.cloudFrame = requested.volumetricClouds ? this.volumetricCloudFrame(scene, request) : null;
    const volumetricClouds = this.cloudFrame !== null;
    // Cascades (and their horizon far field) only when the cascaded pass was fitted.
    const cascadedShadows = shadowsOn && shadowPlan!.cascades !== null;
    const features = {
      ...requested,
      shadowMaps: shadowsOn && requested.shadowMaps,
      cascadedShadows,
      physicalSky,
      volumetricClouds,
    };
    const frameRequest: RenderRequest =
      shadowsOn &&
      physicalSky === requested.physicalSky &&
      cascadedShadows === requested.cascadedShadows &&
      volumetricClouds === requested.volumetricClouds
        ? request
        : { ...request, features };
    // The CPU-generated atmosphere colours are baked into one mesh per frame
    // with the same feature table the shaders compile with. A request whose
    // flags differ from the settings the scene was applied under (a preview and
    // a final render can pick different modes) rebuilds them once.
    if (
      this.atmosphereParams !== null &&
      (scene.atmosphere.aerialPerspective !== features.aerialPerspective ||
        scene.atmosphere.starCatalogue !== features.starCatalogue ||
        (scene.atmosphere.physicalSky ?? false) !== features.physicalSky)
    ) {
      scene.atmosphere.aerialPerspective = features.aerialPerspective;
      scene.atmosphere.starCatalogue = features.starCatalogue;
      scene.atmosphere.physicalSky = features.physicalSky;
      if (scene.sky) {
        // The sun light (and the lit haze colours) follow the sky model.
        const lighting = features.physicalSky ? scene.sky.physical : scene.sky.classic;
        scene.atmosphere.sun = lighting.sun;
        scene.atmosphere.hazeLit = lighting.hazeLit;
        scene.atmosphere.skyHazeLit = lighting.skyHazeLit;
        this.uploadFrameUniforms(gpu, scene, frameViewProj);
      }
      this.buildAtmosphere(scene.atmosphere, scene.slots, this.atmosphereParams);
    }
    // Enhanced triplanar ground textures ask the arrays for trilinear +
    // anisotropic sampling; Classic keeps NEAREST/NEAREST_MIPMAP_NEAREST. The
    // call is a no-op when the mode did not change, and re-applies the filter
    // to every class array when the flag flips (no re-upload needed).
    gpu.textures.setFiltering(features.triplanar ? 'trilinear' : 'nearest');
    // Enhanced material splatting: the relief layers join the class arrays
    // (a no-op unless they changed; without the flag the plain upload stays).
    gpu.textures.setRelief(features.materialSplat ? this.textureRelief : null);
    // Enhanced `shAmbient`: the sky (physical when this frame draws it, else
    // the slot gradient) as SH irradiance, scaled to the ambient coefficient.
    this.frameShAmbient = features.shAmbient
      ? skyAmbientUniform({
          ambient: scene.atmosphere.ambient,
          albedo: skyAtmosphereParams(scene.document.settings.atmosphere).groundAlbedo,
          physical: features.physicalSky ? scene.sky : null,
          horizon: scene.colours.horizon,
          zenith: scene.colours.sky,
        })
      : null;
    if (features.physicalSky && scene.sky) {
      // Fill the sky atlas (kernel tables, and the GPU sky-view/aerial
      // tables when the sun or altitude moved), then bind it for the frame.
      const plan = this.skyPlan();
      const drew = gpu.sky.prepare(gpu.programs, plan, {
        tables: scene.sky.tables,
        frameKey: skyFrameKey(scene.sky, plan),
      });
      if (drew) this.restoreFrameTarget(request, width, height);
      gpu.sky.bind();
    }
    this.drawBackground(gpu, scene, frameRequest, width, height);
    // The dome, stars, sun and moon all belong to the sky pass: with the sky
    // switched off the renderer draws none of them (`sky-off-b2` is black).
    if (scene.skyOn) {
      this.drawAtmosphereMesh(gpu, gpu.dome, features, 1);
      if (scene.starsMoon) {
        const supersample =
          request.target === 'final' ? Math.max(1, Math.round(request.supersample ?? 1)) : 1;
        this.drawStars(gpu, scene, frameRequest, supersample);
      }
      // A physical sun below the horizon (twilight) draws no disc.
      const sunUp = !features.physicalSky || (scene.sky?.sunVisible ?? true);
      if (scene.sunSize !== 0 && sunUp) this.drawDisc(gpu, scene, 'sun', features);
      if (scene.starsMoon && scene.moonSize !== 0) this.drawDisc(gpu, scene, 'moon', features);
    }
    const cloudPass = cloudDrawPass(mode, features.cloudDetail, scene.cloudsBeforeTerrain);
    if (scene.cloudsOn && cloudPass === 'before-terrain' && !volumetricClouds) {
      this.drawClouds(gpu, true, mode, features);
    }
    if (scene.horizonOn) this.drawAtmosphereMesh(gpu, gpu.horizon, features, 2);

    // The shadow map is filled before the lit terrain pass (and before the
    // objects, whose depth it needs). It draws into its own framebuffer, so
    // the frame's colour and depth attachments are untouched; the target and
    // viewport are restored immediately after.
    if (shadowsOn) {
      this.drawShadowPass(gpu, scene, frameRequest, maxdim, shadowPlan!);
      this.restoreFrameTarget(request, width, height);
    }

    // Enhanced planar water reflection: render the reflected scene (sky and
    // terrain) into a half-resolution colour target from the mirrored camera.
    // It runs after the shadow pass so the reflected terrain can sample the
    // same map, and before the main terrain pass because the reflected image
    // must not contain the water surface itself. The pass writes to its own
    // framebuffer, so the frame's colour and depth are untouched; the frame
    // target, viewport and uniforms are restored immediately after.
    const reflection = this.waterReflectionFor(gpu, request, scene, features, width, height);
    if (reflection) {
      this.drawWaterReflection(gpu, scene, frameRequest, reflection, features, maxdim);
      this.restoreFrameTarget(request, width, height);
      this.uploadFrameUniforms(gpu, scene, frameViewProj);
    }

    stats.empty = false;
    if (this.grid) {
      this.drawTerrain(gpu, scene, frameRequest, stats, maxdim, null, reflection);
      // Trees after the terrain (pass 4): they are depth-tested against it, and
      // the renderer's per-cell painter order is replaced by the z-buffer.
      this.drawTrees(gpu, scene, frameRequest, stats, maxdim);
      // Houses last, also depth-tested. The renderer paints a house inside its
      // cell's terrain sweep (objects.md rule 8), so the z-buffer changes what
      // can be seen: a house is hidden by terrain in front of it instead of
      // being painted over it, and its own faces never bleed through each other.
      this.drawHouses(gpu, scene, stats, features);
      this.drawModels(gpu, scene, stats, features);
    }
    if (this.cloudFrame) {
      // Enhanced volumetric clouds: ray-marched over the finished opaque
      // scene, before the foreground and the resolve (cloudPass.ts).
      this.drawVolumetricClouds(
        gpu,
        this.cloudFrame,
        frameViewProj,
        request,
        width,
        height,
        features,
      );
      this.restoreFrameTarget(request, width, height);
    } else if (scene.cloudsOn && cloudPass !== 'before-terrain') {
      const tiled = cloudPass === 'depth-tested';
      // The Enhanced layer is built/uploaded on demand: only a frame with
      // CLOUD_DETAIL pays for it, and small camera moves reuse its cells.
      if (tiled) this.ensureTiledClouds(scene);
      this.drawClouds(gpu, false, mode, features, tiled);
    }
    // The foreground is overlaid after the whole sweep (docs/architecture.md rule 10).
    this.drawForeground(gpu, scene, frameRequest, width, height);
  }

  /**
   * The frame's volumetric clouds, or null when it keeps the flat layer: no
   * HDR target, clouds off, `cloud_thickness` 0, or an asset not ready yet.
   * Uploads the coverage and noise textures and (re)computes the shadow map
   * when its inputs changed.
   */
  private volumetricCloudFrame(
    scene: SceneSnapshot,
    request: RenderRequest,
  ): VolumetricCloudFrame | null {
    const gpu = this.gpu;
    if (!gpu || !this.frameHdr || !scene.cloudsOn) return null;
    const settings = scene.document.settings;
    const slab = cloudSlab(settings);
    const assets = this.cloudAssets;
    const pattern = assets?.cloudPattern ?? null;
    const table = assets?.cloudTable ?? null;
    const noise = assets?.cloudNoise ?? null;
    const target = request.target === 'final' ? this.target : this.previewHdr;
    if (!slab || !pattern || !table || !noise || !target || target.format !== 'rgba16f') {
      return null;
    }
    if (
      !this.cloudCoverage ||
      this.cloudCoverage.pattern !== pattern ||
      this.cloudCoverage.table !== table
    ) {
      this.cloudCoverage = { pattern, table, bytes: cloudCoverageBytes(pattern, table) };
    }
    gpu.cloudVolume.setCoverage(this.cloudCoverage.bytes);
    gpu.cloudVolume.setNoise(noise, CLOUD_NOISE_SIZE);
    const camera = settings.camera_position as Vec3;
    const field: CloudField = {
      coverage: this.cloudCoverage.bytes,
      noise,
      noiseSize: CLOUD_NOISE_SIZE,
      ...slab,
      fractal: cloudFractalAmount(settings.cloud_detail[0]),
      spacingX: scene.dx,
      spacingY: scene.dy,
      fade: cloudFade(camera, scene.dx, scene.dy),
    };
    const pass = request.target === 'final' ? 'final' : 'preview';
    let shadow: CloudShadowFrame | null = null;
    const sun = scene.atmosphere.sunDir;
    if (this.grid && sun[2] > 0) {
      const scale = scene.verticalScale || 1;
      const lo = Math.min(scene.minElevation, scene.minElevation * scale, 0);
      const hi = Math.max(scene.maxElevation, scene.maxElevation * scale);
      shadow = this.cloudShadows.get(
        field,
        [sun[0], sun[1], sun[2]],
        {
          extentX: this.grid.width * scene.dx,
          extentY: this.grid.height * scene.dy,
          minZ: lo,
          maxZ: hi,
        },
        CLOUD_SHADOW_SIZE[pass],
      );
    }
    return {
      field,
      target,
      plan: cloudMarchPlan(pass, this.device.qualityTier),
      shadow,
      albedo: decodeColour255(scene.slots.clouds.rgb).map((v) => v / 255) as [
        number,
        number,
        number,
      ],
    };
  }

  /** Draw the frame's volumetric clouds onto its target (`cloudPass.ts`). */
  private drawVolumetricClouds(
    gpu: GpuResources,
    cloud: VolumetricCloudFrame,
    viewProj: Mat4,
    request: RenderRequest,
    width: number,
    height: number,
    features: FeatureFlags,
  ): void {
    const viewport = request.tile
      ? { x: 0, y: 0, width: request.tile.width, height: request.tile.height }
      : integerFrame(width, height).viewport;
    gpu.cloudVolume.draw(gpu.programs, {
      target: cloud.target,
      viewProj,
      viewport,
      plan: cloud.plan,
      slab: { base: cloud.field.base, top: cloud.field.top, sigma: cloud.field.sigma },
      noiseMetres: CLOUD_NOISE_METRES,
      fractal: cloud.field.fractal ?? 0,
      fade: cloud.field.fade?.range ?? [1e9, 2e9],
      cell: [16 * (cloud.field.spacingX || 1), 16 * (cloud.field.spacingY || 1)],
      albedo: cloud.albedo,
      jitter: true,
      defines: featureDefines(features),
    });
  }

  /** The `gl.viewport` of the frame being drawn (a tile has its own). */
  private setFrameViewport(request: RenderRequest, width: number, height: number): void {
    const gl = this.gl;
    const tile = request.tile;
    if (tile) {
      gl.viewport(0, 0, tile.width, tile.height);
      return;
    }
    const viewport = integerFrame(width, height).viewport;
    gl.viewport(viewport.x, viewport.y, viewport.width, viewport.height);
  }

  /**
   * Re-bind the framebuffer and viewport the shadow pass interrupted: the
   * offscreen target for a final render (which also sets its own viewport),
   * or the canvas with the frame's square viewport for the preview.
   */
  private restoreFrameTarget(request: RenderRequest, width: number, height: number): void {
    if (request.target === 'final' && this.target) {
      this.target.bind();
      // `bind()` sets the whole target's viewport; a single-pass final frame
      // draws the M×M square (cropped by `withIntegerFrame`), so the frame
      // viewport has to be re-applied here. A tile's two viewports are equal.
      this.setFrameViewport(request, width, height);
      return;
    }
    if (this.previewHdr) {
      this.previewHdr.bind();
      this.setFrameViewport(request, width, height);
      return;
    }
    this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, null);
    this.setFrameViewport(request, width, height);
  }

  /**
   * The background overlay: placed by `background_placement` (offset in
   * output pixels, scale where 1.00 spans the full output), un-keyed (every
   * covered texel writes colour).
   *
   * In a final render it writes alpha 0, the dither's "background only" mask
   * (`drawImagePass`): the renderer composites it before the sweep, so the
   * pixels it owns are never dithered.
   */
  private drawBackground(
    gpu: GpuResources,
    scene: SceneSnapshot,
    request: RenderRequest,
    width: number,
    height: number,
  ): void {
    if (!scene.backgroundOn || !scene.background) return;
    this.drawImagePass(
      gpu,
      gpu.background,
      scene.background,
      request,
      width,
      height,
      false,
      placementOf(scene.document.settings.background_placement),
      scene.document.settings.image_size[0],
    );
  }

  /**
   * The foreground overlay: placed by `foreground_placement`, keyed on
   * its alpha channel when it has one, pure black otherwise.
   */
  private drawForeground(
    gpu: GpuResources,
    scene: SceneSnapshot,
    request: RenderRequest,
    width: number,
    height: number,
  ): void {
    if (!scene.foregroundOn || !scene.foreground) return;
    // The foreground is painted after the frame is rendered, i.e. on the
    // reduced W×H image. Final renders composite it in
    // `finishedImage` (after the dither and the AA reduce); only the preview,
    // which is always 1×, draws it here. An HDR preview draws it after the
    // resolve instead (`resolvePreview`), so it is never tone-mapped.
    if (request.target === 'final') return;
    if (request.features?.hdrPipeline) return;
    this.drawImagePass(
      gpu,
      gpu.foreground,
      scene.foreground,
      request,
      width,
      height,
      true,
      placementOf(scene.document.settings.foreground_placement),
      scene.document.settings.image_size[0],
    );
  }

  /**
   * One overlay pass: a full-viewport quad whose UV comes from the full-frame
   * pixel coordinate (`imageUv`), so the single-pass M×M viewport and a tile
   * sample the same image pixels. `uImageScale` makes the background's
   * output-resolution pixels replicate into a supersampled frame. No depth
   * test, no cull; the quad writes colour only, so the terrain's z-buffer is
   * untouched for the next pass.
   */
  private drawImagePass(
    gpu: GpuResources,
    texture: Texture2D,
    asset: ImageAsset,
    request: RenderRequest,
    width: number,
    height: number,
    keyed: boolean,
    placement: ImagePlacement,
    imageFrameWidth: number,
  ): void {
    const gl = this.gl;
    const program = gpu.programs.get(
      'image',
      IMAGE_VERTEX,
      IMAGE_FRAGMENT,
      programDefines(request),
    );
    program.use();
    // The drawing→output factor: supersampling for a final render; for the
    // preview, canvas pixels per image-size pixel (the letterboxed canvas has
    // the image's aspect). Placement is in output pixels of the image-size
    // frame in both cases, so the overlay sits exactly where the final render
    // puts it — at any window size, dpr or dynamic-resolution scale.
    const scale = imagePassScale(request, width, imageFrameWidth);
    const { frame, origin } = imagePassFrame(request.tile ?? null, width, height, scale);
    gl.uniform2f(program.uniform('uImageOrigin'), origin.x, origin.y);
    gl.uniform2f(program.uniform('uImageFrame'), frame.width, frame.height);
    gl.uniform2f(program.uniform('uImageSize'), asset.width, asset.height);
    gl.uniform1f(program.uniform('uImageScale'), scale);
    gl.uniform2f(program.uniform('uImageOffset'), placement.x, placement.y);
    gl.uniform2f(program.uniform('uImageZoom'), placement.scaleX, placement.scaleY);
    gl.uniform1f(program.uniform('uImageKey'), keyed ? FOREGROUND_BLACK_KEY : -1);
    // A foreground that carries real transparency is keyed on its alpha
    // channel, not on pure black (vignette.webp is black in every RGB texel).
    gl.uniform1f(
      program.uniform('uImageUseAlpha'),
      keyed && hasAlphaTransparency(asset.pixels) ? 1 : 0,
    );
    // A final render's background writes alpha 0: the coverage mask the dither
    // skips (`ditherRow`). The renderer composites the background before the
    // sweep, so its pixels never reach the span writer (docs/architecture.md rule 6b;
    // AA/dither note §6). The preview and the foreground keep alpha 1 — the
    // preview's canvas is composited over the page and the foreground is
    // applied to the reduced output, after the dither.
    const backgroundMask = !keyed && request.target === 'final';
    gl.uniform1f(program.uniform('uImageAlpha'), backgroundMask ? 0 : 1);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture.texture);
    gl.uniform1i(program.uniform('uImage'), 0);
    gl.disable(gl.SCISSOR_TEST);
    this.beginFlatPass(keyed ? 'alpha' : 'off');
    gpu.imageQuad.draw(program);
    this.endFlatPass();
  }

  /**
   * The state of a pass drawn over the frame without the depth buffer (the
   * sky meshes, stars, discs and overlays): no depth test or write, no cull,
   * and the given blend. `'colour'` blends the colour and raises the target's
   * alpha by the source coverage instead of multiplying it down, so an opaque
   * target stays opaque and a background-only pixel becomes covered (see
   * `drawClouds`).
   */
  private beginFlatPass(blend: 'off' | 'alpha' | 'colour'): void {
    const gl = this.gl;
    gl.disable(gl.DEPTH_TEST);
    gl.depthMask(false);
    gl.disable(gl.CULL_FACE);
    if (blend === 'off') {
      gl.disable(gl.BLEND);
      return;
    }
    gl.enable(gl.BLEND);
    if (blend === 'alpha') gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    else gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ZERO, gl.ONE);
  }

  /** Restore the default after `beginFlatPass`: blend off, depth test and write on. */
  private endFlatPass(): void {
    const gl = this.gl;
    gl.disable(gl.BLEND);
    gl.depthMask(true);
    gl.enable(gl.DEPTH_TEST);
  }

  private uploadFrameUniforms(
    gpu: GpuResources,
    scene: SceneSnapshot,
    viewProj: Mat4,
    camera: Vec3 = scene.document.settings.camera_position as Vec3,
    realCamera: Vec3 | null = null,
    reflectPlaneZ = 0,
  ): void {
    const settings = scene.document.settings;
    // The lighting terms are constant for the frame (docs/architecture.md rules 3, 5, 6)
    // and were derived from the same document in `applyScene`.
    const atmosphere = scene.atmosphere;
    const uniforms = gpu.uniforms;
    uniforms.setMat4('uViewProj', viewProj);
    uniforms.setVec3('uCameraPos', camera[0], camera[1], camera[2]);
    // The reflection pass draws from the mirrored eye, but its haze/aerial and
    // RenderRange terms belong to the real camera (the folded path C -> W -> P).
    if (realCamera)
      uniforms.setVec4('uReflectCamera', realCamera[0], realCamera[1], realCamera[2], 1);
    else uniforms.setVec4('uReflectCamera', 0, 0, 0, 0);
    uniforms.setVec4('uReflectPlane', realCamera ? reflectPlaneZ : 0, 0, 0, 0);
    uniforms.setVec3('uSunDir', ...atmosphere.sunDir);
    uniforms.setVec3('uSkyHorizon', ...scene.colours.horizon);
    uniforms.setVec3('uSkyZenith', ...scene.colours.sky);
    uniforms.setVec4(
      'uTerrainLines',
      scene.treeLine,
      scene.snowLine,
      scene.seaLevel,
      scene.verticalScale,
    );
    uniforms.setVec4(
      'uGridParams',
      scene.dx,
      scene.dy,
      this.grid?.width ?? 0,
      this.grid?.height ?? 0,
    );
    uniforms.setVec4('uLight', ...atmosphere.sun, atmosphere.gain);
    uniforms.setVec4('uAmbient', ...atmosphere.ambient, settings.haze);
    // The haze colour is mixed into lit colour: under HDR_PIPELINE it is lit
    // in linear light too, so it is decoded from sRGB like the slot colours.
    const haze = this.frameHdr ? decodeColour255(atmosphere.hazeLit) : atmosphere.hazeLit;
    uniforms.setVec4('uHazeColour', haze[0], haze[1], haze[2], scene.minElevation);
    uniforms.setVec4(
      'uCliff',
      settings.cliff_threshold,
      settings.cliffs,
      settings.cliff_strata,
      settings.cliff_strata_thickness,
    );
    uniforms.setVec4(
      'uStrataDir',
      settings.strata_dir[0],
      settings.strata_dir[1],
      settings.strata_dir[2],
      settings.cliff_strata_warp,
    );
    uniforms.setVec4(
      'uShadeParams',
      settings.lighting_roughness,
      settings.exaggeration,
      settings.phong,
      0,
    );
    // Texture sampling (docs/architecture.md rule 4): the renderer's per-cell mip
    // ratio is maxdim·ps·((dx+dy)/2)·lens/Σdist (the local spacing is the
    // mean of dx and dy, not the diagonal). The ×5.0 fourth-root scale lives in
    // the shader, so this is maxdim alone — the fitted 667 is gone. `ps` is
    // omitted because every port render path forces polygon_size 1 (the
    // mesh draws every cell); the renderer's ps only widens the cell spacing.
    uniforms.setVec4(
      'uTextureParams',
      scene.imageMaxdim,
      scene.factor,
      (scene.dx + scene.dy) / 2,
      scene.texturesOn ? 1 : 0,
    );
    // The two colour switches and the surface-detail gains
    // (docs/architecture.md rules 5, 9, 10). The midpoint noise belongs to the
    // subdivision, so it is gated on a non-zero depth cap.
    uniforms.setVec4(
      'uQuality',
      settings.gouraud !== 0 ? 1 : 0,
      settings.blend !== 0 ? 1 : 0,
      settings.horizontal_deformation !== 0 ? 1 : 0,
      settings.fractal_texture_depth > 0 ? 1 : 0,
    );
    const gains = roughnessTable(
      settings.texture_large_roughness,
      settings.texture_small_roughness,
    );
    uniforms.setVec4('uDetail', gains[0]!, gains[1]!, gains[2]!, 0);
    // The leaf zone picker's elevation range (docs/architecture.md rule 4): the same
    // working-area min/max the kernel's colour-map precompute bands by.
    uniforms.setVec4('uZoneParams', scene.zoneRange[0], scene.zoneRange[1], 0, 0);
    // The Enhanced output transform (TONE_MAPPING): the renderer's gain already
    // carries the scene exposure, so this is only the curve's knee/white point.
    // Classic programs never read it.
    uniforms.setVec4('uToneParams', ...toneMapParams());
    // Enhanced aerial perspective: (scale height, extinction per metre per
    // haze unit, sunward glow, forward-scattering exponent). The remaining
    // inputs live in the existing block: uAmbient.w (Haze), uHazeColour.rgb/w,
    // uLight, uAmbient and uSunDir.
    uniforms.setVec4('uAerialParams', ...AERIAL_PARAMS);
    // Enhanced physical sky (zeros for the slot sky; flag-off programs never
    // read them). An HDR frame takes the sky's linear radiance as is; the
    // 8-bit path display-encodes it (uSkyParams.y).
    setSkyUniforms(uniforms, scene.sky, this.skyPlan(), this.frameHdr);
    uniforms.bind();
  }

  /** Upload the 256-slot colour table and its Phong/flare attributes. */
  private uploadColourTable(document: SceneDocument): void {
    const gpu = this.gpu;
    if (!gpu) return;
    const colours = new Uint8Array(256 * 4);
    const attributes = new Uint8Array(256 * 4);
    document.colours.slots.forEach((slot, index) => {
      if (index >= 256) return;
      const base = index * 4;
      colours[base] = slot.rgb[0];
      colours[base + 1] = slot.rgb[1];
      colours[base + 2] = slot.rgb[2];
      colours[base + 3] = 255;
      attributes[base] = slot.attributes.phong_intensity;
      attributes[base + 1] = slot.attributes.phong_sharpness;
      attributes[base + 2] = slot.attributes.flare_intensity;
      attributes[base + 3] = slot.attributes.flare_radius;
    });
    gpu.colorTable.upload(256, colours);
    gpu.attributes.upload(256, attributes);
  }

  /** Build (or reuse) the sky dome, horizon, stars, sun/moon discs and clouds. */
  private buildAtmosphere(
    atmosphere: AtmosphereInputs,
    slots: SceneSnapshot['slots'],
    params: AtmosphereParams,
  ): void {
    const gpu = this.gpu;
    if (!gpu) return;
    this.atmosphereParams = params;
    this.cloudAtmosphere = atmosphere;
    this.cloudAssets = params.assets;
    // The Sun/Moon slot maps: the renderer's  /
    // records. A slot with no map keeps the 1×1 colour texel.
    const sunAsset = params.textures?.textures.get(SLOT_SUN) ?? null;
    const moonAsset = params.textures?.textures.get(SLOT_MOON) ?? null;
    const key = JSON.stringify([
      atmosphere.camera,
      atmosphere.sunDir,
      atmosphere.sun,
      atmosphere.ambient,
      atmosphere.hazeLit,
      atmosphere.skyHazeLit,
      atmosphere.gain,
      atmosphere.reference,
      atmosphere.phong,
      atmosphere.antialiasing,
      atmosphere.minElevation,
      atmosphere.maxElevation,
      atmosphere.hazeDensity,
      atmosphere.imageSize,
      // The CPU sky/horizon/cloud/disc colours follow the aerial-perspective
      // feature, so a flag change must rebuild (and not reuse) them.
      atmosphere.aerialPerspective,
      // The catalogue swap changes the star positions/colours/sizes.
      atmosphere.starCatalogue,
      // The physical sky drops the CPU haze from the horizon plane.
      atmosphere.physicalSky ?? false,
      // The lens factor sets the disc tessellation and the cloud cull.
      atmosphere.factor,
      slots,
      params.skyOn,
      params.horizonOn,
      params.starsMoon,
      params.cloudsOn,
      params.cloudsBeforeTerrain,
      params.sunSize,
      params.moonSize,
      params.sunRotation,
      params.moonRotation,
      params.moonPosition,
      params.cloudAltitude,
      params.cloudDetail,
      params.cloudDetailScale,
      params.polygonSize,
      params.spacing,
      objectId(params.assets),
      // A map's size sets the disc UVs, so its identity is part of the key.
      objectId(sunAsset),
      objectId(moonAsset),
    ]);
    // The camera orientation only moves the cloud cull (the dome, horizon,
    // stars and discs are world-space): a heading/pitch/bank change rebuilds
    // just the clouds, from the cached cells.
    const viewKey = JSON.stringify(atmosphere.frame);
    let previous = this.atmosphereGeometry;
    const spare = this.spareAtmosphereGeometry;
    if (previous?.key !== key && spare?.key === key) {
      // The other flag variant is still cached: swap it back in.
      this.uploadAtmosphereGeometry(gpu, spare, slots, params);
      this.spareAtmosphereGeometry = previous;
      this.atmosphereGeometry = spare;
      // `gpu.clouds` still holds the other variant's Classic layer.
      spare.cloudsFresh = false;
      previous = spare;
    }
    if (previous?.key === key) {
      if (previous.viewKey === viewKey) return;
      // Only the cloud cull follows the view: the Classic layer is rebuilt on
      // demand (`ensureClassicClouds`), not here.
      previous.viewKey = viewKey;
      previous.cloudsFresh = false;
      return;
    }

    const empty: ColourMesh = {
      positions: new Float32Array(0),
      colours: new Float32Array(0),
      triangles: 0,
    };
    const dome = params.skyOn ? skyDome(atmosphere, slots.sky, params.horizonOn) : empty;
    const horizon = params.horizonOn ? horizonPlane(atmosphere, slots.horizon) : empty;
    const stars =
      params.starsMoon && params.assets
        ? starField(atmosphere, params.assets.stars)
        : { positions: new Float32Array(0), colours: new Float32Array(0), count: 0 };
    // The discs sit at 1.5e11 m (sun) and 3.8e8 m (moon), far beyond the
    // projection's far plane. Only their *angular* size matters — the phase
    // shading uses the local vertex direction and the haze the world origin —
    // so they are pulled in to a safe distance with a proportional radius.
    const discAt = (position: Vec3, radius: number): [Vec3, number] => {
      const dx = position[0] - atmosphere.camera[0];
      const dy = position[1] - atmosphere.camera[1];
      const dz = position[2] - atmosphere.camera[2];
      const distance = Math.hypot(dx, dy, dz) || 1;
      const k = DISC_DISTANCE / distance;
      return [
        [
          atmosphere.camera[0] + dx * k,
          atmosphere.camera[1] + dy * k,
          atmosphere.camera[2] + dz * k,
        ],
        radius * k,
      ];
    };
    const sunPositionWorld: Vec3 = [
      atmosphere.sunDir[0] * 1.5e11,
      atmosphere.sunDir[1] * 1.5e11,
      atmosphere.sunDir[2] * 1.5e11,
    ];
    const [sunPos, sunRadius] = discAt(sunPositionWorld, params.sunSize * SUN_RADIUS_SCALE);
    const [moonPos, moonRadius] = discAt(params.moonPosition, params.moonSize * MOON_RADIUS_SCALE);
    // The UVs are the slot map's texel grid, so a mapped disc is
    // built with its map's size; the 1×1 colour texel keeps the default.
    const sun =
      params.sunSize !== 0
        ? disc(
            atmosphere,
            slots.sun,
            sunPos,
            sunRadius,
            params.sunRotation,
            'sun',
            sunAsset ? [sunAsset.width, sunAsset.height] : [1, 1],
            sunAsset !== null,
          )
        : emptyDisc();
    const moon =
      params.starsMoon && params.moonSize !== 0
        ? disc(
            atmosphere,
            slots.moon,
            moonPos,
            moonRadius,
            params.moonRotation,
            'moon',
            moonAsset ? [moonAsset.width, moonAsset.height] : [1, 1],
            moonAsset !== null,
          )
        : emptyDisc();
    const built: AtmosphereGeometry = {
      key,
      viewKey,
      cloudsFresh: false,
      dome,
      horizon,
      stars,
      sun,
      moon,
    };
    this.uploadAtmosphereGeometry(gpu, built, slots, params);
    this.spareAtmosphereGeometry = this.atmosphereGeometry;
    this.atmosphereGeometry = built;
  }

  /** Upload one built atmosphere geometry (slot maps, meshes, discs). */
  private uploadAtmosphereGeometry(
    gpu: GpuResources,
    geometry: AtmosphereGeometry,
    slots: SceneSnapshot['slots'],
    params: AtmosphereParams,
  ): void {
    const { dome, horizon, stars, sun, moon } = geometry;
    const empty: ColourMesh = {
      positions: new Float32Array(0),
      colours: new Float32Array(0),
      triangles: 0,
    };
    const sunAsset = params.textures?.textures.get(SLOT_SUN) ?? null;
    const moonAsset = params.textures?.textures.get(SLOT_MOON) ?? null;
    // Level 0 only: the disc record points at the full-size level, with the
    // texel fetch's nearest filter and repeat wrap.
    this.uploadDiscTexture(gpu.sunTexture, sunAsset, slots.sun.rgb, 0);
    this.uploadDiscTexture(gpu.moonTexture, moonAsset, slots.moon.rgb, 1);
    gpu.dome.upload(dome);
    gpu.horizon.upload(horizon);
    gpu.stars.upload(stars);
    gpu.sun.upload(sun.visible ? sun : empty);
    gpu.moon.upload(moon.visible ? moon : empty);
  }

  /**
   * Upload one disc's slot map, or the 1×1 opaque slot-colour texel the
   * original passes when the slot's flag is clear (/).
   * Keyed so a colour or asset change is the only re-upload.
   */
  private uploadDiscTexture(
    texture: Texture2D,
    asset: TextureAsset | null,
    rgb: Rgb,
    slot: 0 | 1,
  ): void {
    const key = asset ? `t:${objectId(asset)}` : `c:${rgb.join(',')}`;
    if (key === this.lastDiscTextureKeys[slot]) return;
    const gl = this.gl;
    if (asset) {
      texture.upload(asset.width, asset.height, asset.pixels, gl.NEAREST, gl.REPEAT);
    } else {
      const solid = solidDiscTexture(rgb);
      texture.upload(solid.width, solid.height, solid.pixels, gl.NEAREST, gl.REPEAT);
    }
    this.lastDiscTextureKeys[slot] = key;
  }

  /**
   * Build (when stale) and upload the Classic cloud layer. Called by the
   * Classic draw only: an Enhanced frame that takes the tiled path never
   * builds or uploads the Classic mesh, whose geometry key would change with
   * every camera move.
   */
  private ensureClassicClouds(gpu: GpuResources): void {
    const geometry = this.atmosphereGeometry;
    const atmosphere = this.cloudAtmosphere;
    const params = this.atmosphereParams;
    if (!geometry || !atmosphere || !params || geometry.cloudsFresh) return;
    const clouds = this.buildClouds(atmosphere, params);
    gpu.clouds.upload(clouds);
    geometry.cloudsFresh = true;
    publishAtmosphereDebug(atmosphere, params, clouds);
  }

  /** The cloud layer for this frame (rule 7), reusing the cached cells. */
  private buildClouds(atmosphere: AtmosphereInputs, params: AtmosphereParams): AlphaMesh {
    if (!params.cloudsOn || !params.assets?.cloudPattern) {
      return {
        positions: new Float32Array(0),
        colours: new Float32Array(0),
        alphas: new Float32Array(0),
        triangles: 0,
      };
    }
    return this.cloudCache.build({
      camera: atmosphere.camera,
      frame: atmosphere.frame,
      factor: atmosphere.factor,
      minElevation: atmosphere.minElevation,
      maxElevation: atmosphere.maxElevation,
      altitude: params.cloudAltitude,
      detail: params.cloudDetail,
      detailScale: params.cloudDetailScale,
      polygonSize: params.polygonSize,
      spacingX: params.spacing[0],
      spacingY: params.spacing[1],
      pattern: params.assets.cloudPattern,
      table: params.assets.cloudTable,
      hazeDensity: atmosphere.hazeDensity,
      // The cloud pass uses whichever haze slot is current at its place
      // in the frame order: sky_haze before the horizon, haze after the
      // terrain (rule 1).
      hazeColour: params.cloudsBeforeTerrain ? atmosphere.skyHazeLit : atmosphere.hazeLit,
      sunDir: atmosphere.sunDir,
      aerialPerspective: atmosphere.aerialPerspective,
      imageSize: atmosphere.imageSize,
      light: atmosphere,
      reference: atmosphere.reference,
    });
  }

  /**
   * Draw one disc through the `DISC_*` program: the slot's map (when one is
   * loaded) sampled at the sphere UV, fed to the evaluator with the disc's
   * shade (rule 6). The sun is emissive (shade 255); the moon evaluates the
   * decoded phase terminator per fragment. Everything else — the
   * near-hemisphere geometry, the pass order, the AA reduce and the dither — is
   * shared.
   */
  private drawDisc(
    gpu: GpuResources,
    scene: SceneSnapshot,
    slot: 'sun' | 'moon',
    features: FeatureFlags,
  ): void {
    const mesh = gpu[slot];
    if (mesh.empty) return;
    const texture = slot === 'sun' ? gpu.sunTexture : gpu.moonTexture;
    const gl = this.gl;
    const program = gpu.programs.get('disc', DISC_VERTEX, DISC_FRAGMENT, featureDefines(features));
    program.use();
    const atmosphere = scene.atmosphere;
    const centre = this.atmosphereGeometry?.[slot].centre ?? ([0, 0, 0] as Vec3);
    // The disc's haze is the **world origin's** (position `(0,0,0)`, slot 0x19).
    const haze = hazeWeight(
      atmosphere.hazeDensity,
      hazeH(atmosphere.camera, [0, 0, 0], atmosphere.minElevation, atmosphere.hazeDensity),
    );
    const material = scene.slots[slot].rgb;
    const hazeColour = atmosphere.skyHazeLit;
    gl.uniform3f(program.uniform('uDiscCentre'), centre[0], centre[1], centre[2]);
    gl.uniform3f(program.uniform('uDiscMaterial'), material[0], material[1], material[2]);
    gl.uniform4f(program.uniform('uDiscHaze'), hazeColour[0], hazeColour[1], hazeColour[2], haze);
    gl.uniform1f(program.uniform('uDiscEmissive'), slot === 'sun' ? 1 : 0);
    // The flare index byte the disc stamps (sun 0x4d, moon 0x4f).
    gl.uniform1f(program.uniform('uDiscSlot'), slot === 'sun' ? 0x4d : 0x4f);
    gl.uniform2f(program.uniform('uDiscTextureSize'), texture.width, texture.height);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture.texture);
    gl.uniform1i(program.uniform('uDiscTexture'), 0);
    this.beginFlatPass('off');
    mesh.draw(program);
    this.endFlatPass();
  }

  /** The physical sky's plan for this device (render/sky.ts). */
  private skyPlan() {
    return devicePlan(this.device.qualityTier, this.device.capabilities.halfFloatRenderable);
  }

  /**
   * Draw a vertex-coloured atmosphere mesh (dome, horizon). `skyPass` tells
   * the physical sky which it is: 1 the dome (sky radiance), 2 the horizon
   * plane (aerial perspective), 0 neither.
   */
  private drawAtmosphereMesh(
    gpu: GpuResources,
    mesh: DynamicColourMesh,
    features: FeatureFlags,
    skyPass: 0 | 1 | 2 = 0,
  ): void {
    if (mesh.empty) return;
    const program = gpu.programs.get(
      'atmosphere',
      ATMOSPHERE_VERTEX,
      ATMOSPHERE_FRAGMENT,
      featureDefines(features),
    );
    program.use();
    if (features.physicalSky) this.gl.uniform1f(program.uniform('uSkyPass'), skyPass);
    this.beginFlatPass('off');
    mesh.draw(program);
    this.endFlatPass();
  }

  /**
   * Draw the star field as points (rule 5).
   *
   * The decoded dot is a 2×2 *output* block when antialiasing is on. At 1×
   * (the preview, or an AA-off render) a 2-drawing-pixel point is that block.
   * A supersampled final render draws a `2·scale` point whose quadrants are
   * anchored to the output-grid 2×2 block (the vertex shader), so each
   * quadrant is exactly one output pixel and the box reduce reproduces the
   * decoded block instead of smearing the point across fractional cells. The
   * plus's cell follows the star's sub-pixel phase (`step(0.5, fract(p))`),
   * so the darkest corner lands at `round(p)` as the renderer's 3×3
   * supersample does.
   */
  private drawStars(
    gpu: GpuResources,
    scene: SceneSnapshot,
    request: RenderRequest,
    supersample: number,
  ): void {
    if (gpu.stars.empty) return;
    const gl = this.gl;
    const program = gpu.programs.get('stars', STAR_VERTEX, STAR_FRAGMENT, programDefines(request));
    program.use();
    const antialias = scene.atmosphere.antialiasing;
    // A supersampled final render anchors the dot's 2×2 output block to the
    // output grid (the vertex shader); at 1× the old centre-anchored point
    // already is the decoded block.
    const anchoredDot = antialias && supersample > 1;
    gl.uniform1f(program.uniform('uPointSize'), (antialias ? 2 : 1) * supersample);
    gl.uniform1f(program.uniform('uAntialias'), antialias ? 1 : 0);
    // The star anchor works in the *drawing* viewport, not in output pixels:
    // the M×M square may extend below the frame (negative viewport y), and a
    // tile is a window into it. `uStarFrame` is the viewport size and
    // `uStarOrigin` its bottom-left in global drawing pixels; `uStarOutput` is
    // the reduced frame the 2×2 block has to line up with.
    const tile = request.tile;
    const mDraw = tile
      ? Math.max(tile.frameWidth, tile.frameHeight)
      : Math.max(request.width, request.height);
    gl.uniform2f(
      program.uniform('uStarFrame'),
      tile ? tile.width : mDraw,
      tile ? tile.height : mDraw,
    );
    gl.uniform2f(
      program.uniform('uStarOrigin'),
      tile ? tile.x : 0,
      tile ? tile.y : -Math.floor((mDraw - request.height) / 2),
    );
    gl.uniform2f(
      program.uniform('uStarOutput'),
      request.width / supersample,
      request.height / supersample,
    );
    gl.uniform1f(program.uniform('uStarScale'), supersample);
    gl.uniform1f(program.uniform('uStarAnchor'), anchoredDot ? 1 : 0);
    // The antialiased dot blends its three coverage levels over the sky
    // (colour only — see `drawClouds` for why the target's alpha must stay 1).
    this.beginFlatPass(antialias ? 'colour' : 'off');
    gpu.stars.draw(program, true);
    this.endFlatPass();
  }

  /**
   * Build (or reuse) and upload the Enhanced tiled cloud layer.
   *
   * The tiled mesh repeats the patch around the camera's patch and is drawn
   * after the terrain, so the depth buffer must be the terrain's. It is built
   * only for a `CLOUD_DETAIL` frame; the upload is keyed on the same inputs the
   * classic cache uses plus the view, so preview tiles and repeated frames do
   * not re-upload it.
   */
  private ensureTiledClouds(scene: SceneSnapshot): void {
    const gpu = this.gpu;
    if (!gpu) return;
    const assets = this.cloudAssets;
    const pattern = assets?.cloudPattern ?? null;
    const table = assets?.cloudTable ?? null;
    if (!scene.cloudsOn || !pattern || !table) {
      gpu.tiledClouds.upload({
        positions: new Float32Array(0),
        colours: new Float32Array(0),
        triangles: 0,
      });
      this.tiledUploadKey = '';
      return;
    }
    const settings = scene.document.settings;
    const atmosphere = scene.atmosphere;
    const inputs: CloudInputs = {
      camera: atmosphere.camera,
      frame: atmosphere.frame,
      factor: atmosphere.factor,
      minElevation: atmosphere.minElevation,
      maxElevation: atmosphere.maxElevation,
      altitude: settings.cloud_altitude,
      detail: settings.cloud_detail[0],
      detailScale: settings.cloud_detail[1],
      polygonSize: settings.polygon_size,
      spacingX: scene.dx,
      spacingY: scene.dy,
      pattern,
      table,
      hazeDensity: atmosphere.hazeDensity,
      hazeColour: scene.cloudsBeforeTerrain ? atmosphere.skyHazeLit : atmosphere.hazeLit,
      sunDir: atmosphere.sunDir,
      aerialPerspective: atmosphere.aerialPerspective,
      imageSize: atmosphere.imageSize,
      light: atmosphere,
      reference: atmosphere.reference,
    };
    const fade = cloudFadeRange(inputs.spacingX, inputs.spacingY);
    const key = JSON.stringify([
      inputs.camera,
      inputs.frame,
      inputs.factor,
      inputs.altitude,
      inputs.detail,
      inputs.detailScale,
      inputs.polygonSize,
      inputs.spacingX,
      inputs.spacingY,
      inputs.hazeDensity,
      inputs.hazeColour,
      inputs.imageSize,
      inputs.reference,
      // Everything the per-frame colour pass reads: the light, the elevation
      // range (dome sag and haze base), the sun direction and the aerial flag.
      inputs.light.gain,
      inputs.light.sun,
      inputs.light.ambient,
      inputs.minElevation,
      inputs.maxElevation,
      inputs.sunDir,
      inputs.aerialPerspective,
      fade,
      objectId(assets),
    ]);
    if (key === this.tiledUploadKey) return;
    const mesh = this.tiledCloudCache.build(inputs);
    gpu.tiledClouds.upload(mesh);
    this.tiledUploadKey = key;
    this.tiledCloudFade = fade;
  }

  /**
   * Draw the cloud layer (rule 7): alpha-blended, in painter order relative to
   * the terrain, but depth-tested **against itself**.
   *
   * The renderer has no z-buffer and instead tags cloud pixels with slot 0x4c
   * so a second cloud cell cannot blend over the first ("no cloud-over-cloud
   * blend"). The layer is a sagging height field, so a ray crosses it once —
   * but the mesh draws every cell, including the ones behind the first hit,
   * and without a test those blend on top and double the opacity. Clearing the
   * depth buffer here reproduces the tag rule's effect: the nearest cell wins,
   * and the terrain (drawn before or after, per rule 1) is unaffected because
   * the buffer is cleared again when the clouds come first.
   *
   * Enhanced `CLOUD_DETAIL` (`tiled`) instead keeps the terrain's depth buffer
   * and draws the tiled mesh after it, so terrain in front hides the clouds and
   * clouds above the horizon still show. The tiled mesh is ordered near-to-far,
   * so the nearest cell writes the depth buffer and farther cells fail
   * `LEQUAL` rather than blending over it.
   */
  private drawClouds(
    gpu: GpuResources,
    clearAfter: boolean,
    mode: RenderMode,
    features: FeatureFlags,
    tiled = false,
  ): void {
    if (!tiled) this.ensureClassicClouds(gpu);
    const mesh = tiled ? gpu.tiledClouds : gpu.clouds;
    if (mesh.empty) return;
    const gl = this.gl;
    // A CLOUD_DETAIL override must not leak into the Classic compile: its
    // fragment shader has no world varying or camera position for the fade.
    const cloudFeatures = mode === 'classic' ? { ...features, cloudDetail: false } : features;
    const program: Program = gpu.programs.get('clouds', CLOUD_VERTEX, CLOUD_FRAGMENT, {
      CLASSIC: mode === 'classic',
      ...featureDefines(cloudFeatures),
    });
    program.use();
    if (!tiled) gl.clear(gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.depthMask(true);
    gl.disable(gl.CULL_FACE);
    gl.enable(gl.BLEND);
    // Blend the colour, and raise the target's alpha by the cloud's coverage
    // instead of letting the plain `SRC_ALPHA, ONE_MINUS_SRC_ALPHA` pair
    // multiply it down (`a·a + (1-a)` would leave the final PNG semi-
    // transparent over the layer, and the Image window shows the clouds washed
    // out against its background). `ONE, ONE_MINUS_SRC_ALPHA` keeps an opaque
    // destination exactly 1 (the sky dome writes 1), and over a background-only
    // pixel — alpha 0, no sky — it marks the cloud's coverage so the pixel
    // dither still applies there.
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    if (tiled) {
      gl.uniform2f(program.uniform('uCloudFade'), this.tiledCloudFade[0], this.tiledCloudFade[1]);
    }
    mesh.draw(program);
    gl.disable(gl.BLEND);
    if (clearAfter && !tiled) gl.clear(gl.DEPTH_BUFFER_BIT);
    gl.depthMask(true);
    gl.enable(gl.DEPTH_TEST);
  }

  /**
   * Fill the frame's depth map (Enhanced `shadowMaps`).
   *
   * One orthographic light camera is fitted around the camera-centred region
   * (`shadow.ts`), then the terrain chunks, the tree instances and the house
   * instances are drawn into a `DEPTH_COMPONENT24` texture with depth-only
   * programs. The tree and house passes first *prepare* their instance buffers
   * for this frame (`skipDraw`), so their draws here and in the lit pass share
   * one CPU cull and one upload; the lit pass then redraws the same buffers.
   *
   * A pass that cannot run (no grid, a refused texture, a degenerate sun) is
   * rejected up front by `planShadowPass`; the frame then compiles its lit
   * programs without `SHADOW_MAPS` and `shadowView` stays null.
   */
  private planShadowPass(
    gpu: GpuResources,
    scene: SceneSnapshot,
    request: RenderRequest,
    cascaded = false,
  ): ShadowPlan | null {
    const grid = this.grid;
    if (!grid) return null;
    if (cascaded) {
      const plan = this.planCascades(gpu, scene, request);
      if (plan) return plan;
      // A refused array or a failed fit falls back to the single map.
    }
    const size = shadowMapSize(request.target, this.device.qualityTier);
    const shadow = request.target === 'final' ? gpu.shadowFinal : gpu.shadow;
    if (!shadow.ensure(size)) return null;
    const camera = scene.document.settings.camera_position as Vec3;
    const bounds = terrainShadowBounds({
      width: grid.width,
      height: grid.height,
      dx: scene.dx,
      dy: scene.dy,
      verticalScale: scene.verticalScale,
      minElevation: this.gridMinElevation,
      maxElevation: this.gridMaxElevation,
      objectHeight: SHADOW_OBJECT_HEIGHT,
    });
    if (!bounds) return null;
    const radius = Math.min(
      scene.renderRange > 0 ? scene.renderRange : DEFAULT_SHADOW_RADIUS,
      MAX_SHADOW_RADIUS,
    );
    const region = clipShadowBounds(bounds, [camera[0], camera[1]], radius);
    const fitted = fitShadowCamera({
      sunDir: scene.shadowSunDir ?? scene.atmosphere.sunDir,
      bounds: region,
      resolution: size,
      terrainBounds: bounds,
    });
    return fitted ? { fitted, size, cascades: null } : null;
  }

  /**
   * Enhanced `cascadedShadows`: the tier's cascade layout (`cascadeLayout`:
   * low 2, mid 3, high 4) fitted along the camera's view axis out to the
   * RenderRange (or `DEFAULT_CASCADE_DISTANCE`). The fit uses the shadow-map
   * sun (`shadowSunDir`, a progressive pass's point on the solar disc).
   */
  private planCascades(
    gpu: GpuResources,
    scene: SceneSnapshot,
    request: RenderRequest,
  ): ShadowPlan | null {
    const grid = this.grid;
    if (!grid) return null;
    const layout = cascadeLayout(
      this.device.qualityTier,
      request.target,
      this.device.capabilities.maxTextureSize,
    );
    const map = request.target === 'final' ? gpu.cascadesFinal : gpu.cascades;
    if (!map.ensure(layout.size, layout.count)) return null;
    const bounds = terrainShadowBounds({
      width: grid.width,
      height: grid.height,
      dx: scene.dx,
      dy: scene.dy,
      verticalScale: scene.verticalScale,
      minElevation: this.gridMinElevation,
      maxElevation: this.gridMaxElevation,
      objectHeight: SHADOW_OBJECT_HEIGHT,
    });
    if (!bounds) return null;
    const cascades = fitShadowCascades({
      sunDir: scene.shadowSunDir ?? scene.atmosphere.sunDir,
      camera: scene.document.settings.camera_position as Vec3,
      forward: scene.frame.forward,
      factor: scene.factor,
      terrainBounds: bounds,
      count: layout.count,
      resolution: layout.size,
      distance: Math.min(
        scene.renderRange > 0 ? scene.renderRange : DEFAULT_CASCADE_DISTANCE,
        MAX_CASCADE_DISTANCE,
      ),
    });
    if (!cascades) return null;
    return { fitted: cascades[cascades.length - 1]!, size: layout.size, cascades };
  }

  private drawShadowPass(
    gpu: GpuResources,
    scene: SceneSnapshot,
    request: RenderRequest,
    maxdim: number,
    plan: ShadowPlan,
  ): void {
    if (plan.cascades) {
      this.drawCascadePass(gpu, scene, request, maxdim, plan.cascades, plan.size);
      return;
    }
    const { fitted, size } = plan;
    const shadow = request.target === 'final' ? gpu.shadowFinal : gpu.shadow;
    // The light's own frustum: casters behind the camera but inside the map
    // must still be drawn.
    const planes = frustumPlanes(fitted.viewProj);

    // The map is a pure function of the sun, the fit, the terrain/object data
    // and the tree LOD inputs, so a frame that changes none of them (a static
    // preview, every tile of a tiled final render) reuses it as drawn.
    const treeParams = this.treeDrawParams(scene, request, maxdim);
    const houseParams = this.houseDrawParams(scene);
    const cacheKey = this.shadowCacheKey(scene, size, fitted.viewProj, treeParams, houseParams);
    const cached = this.shadowCache.get(shadow);
    if (cached && cached.key === cacheKey) {
      this.shadowView = cached.view;
      this.activeShadow = shadow;
      return;
    }

    shadow.begin();
    this.drawShadowCasters(
      gpu,
      scene,
      request,
      fitted.viewProj,
      planes,
      treeParams,
      houseParams,
      true,
    );
    shadow.end();
    // Constant depth bias of two shadow texels (normalised by the depth range),
    // not slope-multiplied: the caster is the smooth fine mesh while the lit
    // surface is the noise-displaced detail mesh, and a smaller constant
    // (measured at 0.15 texel) shows contour stripes on plains and dark
    // blotches on lit rock. The lit shaders add a normal offset of ~1.25
    // texels scaled by (1 - N.L) and a receiver-plane slope per PCF tap
    // (`shadowVisibility`), which keep contact shadows attached at low sun.
    const span = Math.max(fitted.far - fitted.near, 1e-3);
    const bias = Math.max(0.3, 2.0 * fitted.texelSize) / span;
    this.shadowView = {
      viewProj: fitted.viewProj,
      texel: 1 / size,
      bias,
      fit: [fitted.halfSize, span / 2, fitted.texelSize],
    };
    this.activeShadow = shadow;
    this.shadowCache.set(shadow, { key: cacheKey, view: this.shadowView });
  }

  /**
   * Clear the bound depth target and draw the shadow casters into it: the
   * terrain's fine chunk mesh, then (with `withTrees`) the tree instances and
   * the houses, each culled by the light frustum `planes`.
   */
  private drawShadowCasters(
    gpu: GpuResources,
    scene: SceneSnapshot,
    request: RenderRequest,
    viewProj: Mat4,
    planes: Float32Array,
    treeParams: TreeDrawParams,
    houseParams: HouseDrawParams,
    withTrees: boolean,
  ): void {
    const gl = this.gl;
    const camera = scene.document.settings.camera_position as Vec3;
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.BLEND);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.depthMask(true);
    gl.disable(gl.CULL_FACE);
    gl.clearDepth(1);
    gl.clear(gl.DEPTH_BUFFER_BIT);

    // Terrain: a final render casts from the 7.5 m fine mesh; the preview's
    // smaller map cannot show the difference, so it uses the 15 m mesh (a
    // quarter of the triangles).
    const terrain = gpu.programs.get(
      'terrain-depth',
      TERRAIN_SHADOW_VERTEX,
      SHADOW_DEPTH_FRAGMENT,
      programDefines(request),
    );
    terrain.use();
    gl.uniformMatrix4fv(terrain.uniform('uLightViewProj'), false, viewProj);
    gl.uniform1f(terrain.uniform('uHeightScale'), scene.verticalScale);
    // SMOOTH_TERRAIN: the caster is the lit pass's smooth surface (and its
    // low-tier bilinear heights), so receiver and caster agree.
    const features =
      request.features ?? resolveFeatures((request.mode ?? 'classic') === 'enhanced');
    if (features.smoothTerrain) {
      const surface = surfaceParams(scene.document.settings.surface_smoothness);
      gl.uniform4f(
        terrain.uniform('uSurface'),
        surface.smoothness,
        surface.sharpness,
        surface.steep,
        this.device.qualityTier === 'low' ? 1 : 0,
      );
    }
    this.bindTiled(terrain, gpu.heights, 0, 'uHeights');
    const mesh = gpu.mesh;
    // The fine mesh (7.5 m facets at 4x per cell), not the coarse 30 m chunk
    // mesh: the lit terrain is the adaptive detail mesh, and a 30 m caster is
    // far enough from it that clearing the acne needs a bias as large as the
    // real shadows. The fine mesh follows the same bilinear heightfield.
    mesh.bindFine(terrain);
    const origin = terrain.uniform('uChunkOrigin');
    const casterStep = request.target === 'final' ? 4 : 2;
    for (const index of this.visibleChunks(mesh, scene, camera, planes)) {
      const chunk = mesh.chunks[index]!;
      gl.uniform2f(origin, chunk.col0, chunk.row0);
      mesh.drawChunkFine(casterStep);
    }
    gl.bindVertexArray(null);

    // Trees: the depth program reads the same instance attributes as the lit
    // one, so `draw` prepares the buffers and `drawUploaded` draws them. The
    // cull uses the *light* frustum: a tree just off-screen on the sun side
    // still shadows visible ground. The lit pass later culls with the camera
    // frustum (a different frame key), so it re-prepares its own buffers.
    const trees = scene.trees;
    if (withTrees && trees && trees.count > 0 && scene.treeTemplates) {
      const program = gpu.programs.get(
        'trees-depth',
        TREE_SHADOW_VERTEX,
        TREE_SHADOW_FRAGMENT,
        programDefines(request),
      );
      program.use();
      gl.uniformMatrix4fv(program.uniform('uLightViewProj'), false, viewProj);
      const heading = (scene.document.settings.heading * Math.PI) / 180;
      gl.uniform2f(program.uniform('uBillboardRight'), Math.cos(heading), Math.sin(heading));
      gl.uniform2f(program.uniform('uTreeLod'), scene.treeDraw.focal, scene.treeDraw.maxdim);
      this.bindTreeWind(program, scene);
      // The billboards' alpha test samples the lit pass's texture arrays.
      this.bindTextureArrays(gpu, program, TREE_TEXTURE_UNIT);
      // Far trees cast through their blade fans, as without impostors.
      const params: TreeDrawParams = { ...treeParams, planes, impostors: null };
      gpu.trees.draw(program, trees, params, { skipDraw: true });
      gpu.trees.drawUploaded(program, params);
      gl.bindVertexArray(null);
      gl.disable(gl.CULL_FACE);
    }

    // Houses: the same unit templates, scaled/placed/rotated.
    const houses = scene.houses;
    if (houses && houses.count > 0 && scene.houseTemplates) {
      const program = gpu.programs.get(
        'houses-depth',
        HOUSE_SHADOW_VERTEX,
        SHADOW_DEPTH_FRAGMENT,
        programDefines(request),
      );
      program.use();
      gl.uniformMatrix4fv(program.uniform('uLightViewProj'), false, viewProj);
      const params: HouseDrawParams = { ...houseParams, planes };
      gpu.houses.draw(program, houses, params, { skipDraw: true });
      gpu.houses.drawUploaded(program);
      gl.bindVertexArray(null);
      gl.disable(gl.CULL_FACE);
    }

    // Bundled models cast too (depth only; their own faces are not culled).
    const modelInstances = this.modelInstances(scene);
    if (modelInstances.length > 0) {
      const program = gpu.programs.get(
        'models-depth',
        MODEL_SHADOW_VERTEX,
        SHADOW_DEPTH_FRAGMENT,
        programDefines(request),
      );
      program.use();
      gl.uniformMatrix4fv(program.uniform('uLightViewProj'), false, viewProj);
      gl.disable(gl.CULL_FACE);
      gpu.models.draw(program, modelInstances, { lit: false });
    }
  }

  /**
   * Enhanced `cascadedShadows`: draw every cascade into its layer of the
   * cascade array (trees in the first `CASCADE_TREE_CASTERS` only), then
   * publish the per-cascade matrices, fits and the PCSS parameters. The
   * whole array is cached like the single map.
   */
  private drawCascadePass(
    gpu: GpuResources,
    scene: SceneSnapshot,
    request: RenderRequest,
    maxdim: number,
    cascades: readonly ShadowCascade[],
    size: number,
  ): void {
    const map = request.target === 'final' ? gpu.cascadesFinal : gpu.cascades;
    const treeParams = this.treeDrawParams(scene, request, maxdim);
    const houseParams = this.houseDrawParams(scene);
    const matrices = new Float32Array(16 * MAX_CASCADES);
    const fit = new Float32Array(4 * MAX_CASCADES);
    cascades.forEach((cascade, i) => {
      matrices.set(cascade.viewProj, 16 * i);
      // The single map's bias rule, per cascade (`drawShadowPass`).
      const span = Math.max(cascade.far - cascade.near, 1e-3);
      fit.set(
        [
          cascade.halfSize,
          span / 2,
          cascade.texelSize,
          Math.max(0.3, 2.0 * cascade.texelSize) / span,
        ],
        4 * i,
      );
    });
    const softness = Math.max(0, scene.document.settings.shadow_softness ?? 1);
    const view: ShadowView = {
      viewProj: cascades[cascades.length - 1]!.viewProj,
      texel: 1 / size,
      bias: fit[4 * (cascades.length - 1) + 3]!,
      fit: [
        fit[4 * (cascades.length - 1)]!,
        fit[4 * (cascades.length - 1) + 1]!,
        fit[4 * (cascades.length - 1) + 2]!,
      ],
      cascades: {
        viewProj: matrices,
        fit,
        params: [
          cascades.length,
          Math.tan(SUN_ANGULAR_RADIUS_RAD * Math.min(softness, 8)),
          request.target === 'final' ? 32 : 16,
          CASCADE_BLEND_BAND,
        ],
      },
    };
    // The key covers the casters; the PCSS parameters are only uniforms.
    const cacheKey = this.shadowCacheKey(scene, size, matrices, treeParams, houseParams);
    const cached = this.shadowCache.get(map);
    if (cached && cached.key === cacheKey) {
      this.shadowView = view;
      this.activeShadow = map;
      return;
    }
    cascades.forEach((cascade, i) => {
      map.begin(i);
      this.drawShadowCasters(
        gpu,
        scene,
        request,
        cascade.viewProj,
        frustumPlanes(cascade.viewProj),
        treeParams,
        houseParams,
        i < CASCADE_TREE_CASTERS,
      );
    });
    map.end();
    this.shadowView = view;
    this.activeShadow = map;
    this.shadowCache.set(map, { key: cacheKey, view });
  }

  /** A stable small id for a GPU-side input object (reference identity). */
  private identityOf(value: object | null): number {
    if (!value) return 0;
    let id = this.identities.get(value);
    if (id === undefined) {
      id = this.nextIdentity;
      this.nextIdentity += 1;
      this.identities.set(value, id);
    }
    return id;
  }

  /**
   * Everything the depth map's contents depend on. The light camera (which
   * carries the sun and the fitted region), the terrain data and spacing, the
   * placed objects and their templates and textures, and the inputs of the
   * tree LOD (camera, lens, sizes, billboards) that choose each tree's mesh.
   */
  private shadowCacheKey(
    scene: SceneSnapshot,
    size: number,
    viewProj: Mat4,
    trees: TreeDrawParams,
    houses: HouseDrawParams,
  ): string {
    const { planes: _treePlanes, cellVisible: _mask, impostors: _impostors, ...treeKey } = trees;
    const { planes: _housePlanes, ...houseKey } = houses;
    return JSON.stringify([
      size,
      Array.from(viewProj),
      this.identityOf(this.grid),
      this.identityOf(scene.trees),
      this.identityOf(scene.houses),
      this.modelsKey(scene),
      this.identityOf(this.lastTextures),
      this.lastTemplateKey,
      this.lastHouseTemplateKey,
      scene.dx,
      scene.dy,
      scene.verticalScale,
      scene.renderRange,
      scene.bbox,
      // The SMOOTH_TERRAIN caster surface.
      scene.document.settings.surface_smoothness,
      scene.document.settings.heading,
      // The tree wind sways the casters (TREE_WIND).
      scene.document.settings.wind,
      this.windTime,
      { ...treeKey, billboards: trees.billboards.map((b) => (b ? [b.width, b.height] : null)) },
      houseKey,
    ]);
  }

  /**
   * The Enhanced water reflection's gate and setup, or null when the frame
   * must not render one:
   *
   *  - the flag is off (Classic is therefore untouched);
   *  - the colour maps have not arrived or contain no water slot (no water,
   *    so no reflection target is even allocated);
   *  - there is no grid, or the camera is at/below the water plane (a mirror
   *    of an underwater eye has no above-water scene to show);
   *  - the driver refused the half-resolution framebuffer.
   *
   * The returned pass carries the mirrored matrix, the mirrored eye, the
   * half-resolution target/viewport and the shader's uv scale. A tile gets its
   * own reflected sub-frustum, so each tile sees exactly the terrain behind
   * the water in *its* part of the picture.
   */
  private waterReflectionFor(
    gpu: GpuResources,
    request: RenderRequest,
    scene: SceneSnapshot,
    features: FeatureFlags,
    width: number,
    height: number,
  ): WaterReflectionPass | null {
    if (!features.waterReflection) return null;
    if (!scene.maps || !this.grid || !this.waterPresent) return null;
    const camera = scene.document.settings.camera_position as Vec3;
    const tile = request.tile;
    // The plane is the level of the nearest water chunk in view that the
    // camera is above; with no such chunk (water behind the camera, out of
    // range, or all above the eye) the half-resolution redraw is skipped.
    const planeZ = this.waterPlaneInView(scene, tile);
    if (planeZ === null) return null;
    const mirrored = mirrorCamera(camera, scene.frame, planeZ);
    if (!mirrored) return null;
    const settings = scene.document.settings;
    // FFT waves raise the surface by up to the tile's height (both scales).
    const oceanTile = features.fftWaves && settings.waves !== 0 ? getOceanField().tile : null;
    const band =
      waterPlaneBand(settings.wave_amplitude, settings.wave_length) +
      oceanBandSlack(oceanTile?.maxHeight ?? 0);
    const drawWidth = tile ? tile.width : width;
    const drawHeight = tile ? tile.height : height;
    // Half of the frame on mid/high (unchanged); the low tier halves it again.
    const scale = reflectionScaleForTier(this.appliedTier ?? this.device.qualityTier);
    const size = reflectionTargetSize(drawWidth, drawHeight, scale);
    const target = gpu.waterReflection;
    if (!target.ensure(size.width, size.height, this.frameHdr)) return null;
    const mirroredProj = mirrorViewProjection(scene.viewProj, planeZ);
    const viewProj = tile
      ? tileViewProjection(withIntegerFrame(mirroredProj, tile.frameWidth, tile.frameHeight), tile)
      : withIntegerFrame(mirroredProj, width, height);
    const frameViewport: ViewportRect = tile
      ? { x: 0, y: 0, width: tile.width, height: tile.height }
      : integerFrame(width, height).viewport;
    const viewport = reflectionViewport(frameViewport, scale);
    return {
      target,
      viewProj,
      planes: frustumPlanes(viewProj),
      camera: mirrored.position,
      realCamera: camera,
      planeZ,
      band,
      uvScale: reflectionUvScale(target.width, target.height, scale),
      uvTransform: reflectionUvTransform(frameViewport, viewport, target.width, target.height),
      viewport,
    };
  }

  /**
   * The world z of the water plane to reflect this frame, or null when no
   * water chunk qualifies: the nearest chunk with water that is inside the
   * frame's real frustum (and RenderRange / bounding box) and whose level the
   * camera is above (`isBetterWaterPlane`). The per-chunk water levels are
   * scanned once per map set; the pick then costs one frustum check per
   * flagged chunk. Sea chunks have level 0, so the sea keeps its old plane.
   */
  private waterPlaneInView(scene: SceneSnapshot, tile: RenderRequest['tile']): number | null {
    const gpu = this.gpu;
    const grid = this.grid;
    const maps = this.waterMaps;
    if (!gpu || !grid || !maps) return null;
    const mesh = gpu.mesh;
    if (
      !this.chunkWater ||
      this.chunkWaterMaps !== maps ||
      this.chunkWaterGrid !== grid ||
      this.chunkWater.length !== mesh.chunks.length
    ) {
      const levels = new Float32Array(mesh.chunks.length);
      mesh.chunks.forEach((chunk, index) => {
        levels[index] = chunkWaterLevel(
          maps.color,
          grid.data,
          grid.width,
          grid.height,
          chunk.col0,
          chunk.row0,
          CHUNK_QUADS,
        );
      });
      this.chunkWater = levels;
      this.chunkWaterMaps = maps;
      this.chunkWaterGrid = grid;
    }
    const levels = this.chunkWater;
    const settings = scene.document.settings;
    const camera = settings.camera_position as Vec3;
    // The mesh bounds use the same scale (the kernel pass already subtracted
    // the sea level, so the mesh's own level argument is 0).
    const verticalScale = settings.vertical_scale;
    const planes = tile
      ? tileFrustumPlanes(withIntegerFrame(scene.viewProj, tile.frameWidth, tile.frameHeight), tile)
      : scene.planes;
    let best: number | null = null;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (let index = 0; index < mesh.chunks.length; index += 1) {
      const raw = levels[index]!;
      if (Number.isNaN(raw)) continue;
      const chunk = mesh.chunks[index]!;
      const level = raw * verticalScale;
      const distance = chunkDistance(camera, chunk.min, chunk.max);
      if (!isBetterWaterPlane(camera[2], level, distance, bestDistance)) continue;
      if (!aabbInFrustum(planes, chunk.min, chunk.max)) continue;
      if (!chunkInRenderRange(scene.renderRange, camera, chunk.min, chunk.max)) continue;
      best = level;
      bestDistance = distance;
    }
    return best;
  }

  /**
   * Draw the reflected scene into the half-resolution target: the sky dome,
   * the horizon plane and the terrain, from the mirrored camera.
   *
   * Trees and houses are deliberately **not** reflected. They need their own
   * depth-tested draw with the mirrored instance buffers and a sky/terrain
   * cut-off (a tree behind a hill would otherwise leak into the water at half
   * resolution), and the shader's Fresnel/ripple mix hides their absence in
   * the small, warped part of the frame the water occupies. The terrain and
   * sky carry the reflection's silhouette and colour, which is what the eye
   * reads at this scale.
   *
   * The pass draws into its own framebuffer, so it cannot disturb the frame's
   * colour or depth; the caller restores the frame target afterwards.
   */
  private drawWaterReflection(
    gpu: GpuResources,
    scene: SceneSnapshot,
    request: RenderRequest,
    pass: WaterReflectionPass,
    features: FeatureFlags,
    maxdim: number,
  ): void {
    const gl = this.gl;
    pass.target.bind();
    gl.viewport(pass.viewport.x, pass.viewport.y, pass.viewport.width, pass.viewport.height);
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.BLEND);
    gl.depthMask(true);
    // Alpha is coverage: 0 where nothing was drawn (the sky is off, or a
    // shoreline fragment was masked), 1 where the dome or terrain wrote. The
    // water composite weights the image by it, so uncovered pixels keep the
    // water's own colour instead of fading to black.
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    this.uploadFrameUniforms(gpu, scene, pass.viewProj, pass.camera, pass.realCamera, pass.planeZ);
    // Sky first (flat, no depth write), then the terrain over it. The stars,
    // sun and moon are omitted: the reflection is sampled at half resolution
    // through a rippled Fresnel and a tessellated disc adds nothing a pixel
    // there could show.
    //
    // The horizon plane is deliberately **not** reflected. It is a flat disc at
    // the terrain's minimum elevation — for a sea scene the water surface
    // itself — and a stand-in for the far ground below the horizon, not a
    // surface with an underside. The mirrored eye sits below the water plane,
    // so from it the disc is an overhead lid: drawing it paints the horizon
    // slot's green over the sky dome that the water should mirror. The main
    // pass keeps drawing it exactly as before.
    if (scene.skyOn) this.drawAtmosphereMesh(gpu, gpu.dome, features, 1);
    if (this.grid) {
      // Counters go into a scratch object: the reflection is not part of the
      // frame's reported triangle count.
      const stats = emptyStats(pass.target.width, pass.target.height);
      this.drawTerrain(gpu, scene, request, stats, maxdim, pass, null);
    }
    pass.target.end();
  }

  /**
   * Bind the frame's shadow map and sampling uniforms to `program`. A no-op
   * when `shadowView` is null: that frame's program was compiled without
   * `SHADOW_MAPS`, so its uniforms do not exist and no texture is bound.
   */
  private bindShadowMap(program: Program): void {
    const shadow = this.shadowView;
    const gpu = this.gpu;
    if (!shadow || !gpu) return;
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0 + SHADOW_TEXTURE_UNIT);
    const cascades = shadow.cascades;
    if (cascades) {
      // Enhanced `cascadedShadows`: the cascade array on the same unit.
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, (this.activeShadow ?? gpu.cascades).texture);
      gl.uniform1i(program.uniform('uShadowMap'), SHADOW_TEXTURE_UNIT);
      gl.uniformMatrix4fv(program.uniform('uCascadeViewProj'), false, cascades.viewProj);
      gl.uniform4fv(program.uniform('uCascadeFit'), cascades.fit);
      gl.uniform4f(program.uniform('uCascadeParams'), ...cascades.params);
      gl.uniform2f(program.uniform('uShadowTexel'), shadow.texel, shadow.texel);
      return;
    }
    gl.bindTexture(gl.TEXTURE_2D, (this.activeShadow ?? gpu.shadow).texture);
    gl.uniform1i(program.uniform('uShadowMap'), SHADOW_TEXTURE_UNIT);
    gl.uniformMatrix4fv(program.uniform('uLightViewProj'), false, shadow.viewProj);
    gl.uniform2f(program.uniform('uShadowTexel'), shadow.texel, shadow.texel);
    gl.uniform1f(program.uniform('uShadowBias'), shadow.bias);
    gl.uniform4f(program.uniform('uShadowFit'), shadow.fit[0], shadow.fit[1], shadow.fit[2], 0);
  }

  private drawTerrain(
    gpu: GpuResources,
    scene: SceneSnapshot,
    request: RenderRequest,
    stats: RenderStats,
    maxdim: number,
    reflectionPass: WaterReflectionPass | null = null,
    mainReflection: WaterReflectionPass | null = null,
  ): void {
    const gl = this.gl;
    const { heights, mesh } = gpu;
    const coloured = scene.maps !== null;
    // Enhanced `continuousLod` selects the smooth per-point irregularity
    // field of the detail mesh; Classic keeps the per-leaf value. (The smooth
    // *diffuse* normal is a separate scene setting — smooth_shading — compiled
    // as the SMOOTH_SHADING define below.)
    const smoothNoise = (
      request.features ?? resolveFeatures((request.mode ?? 'classic') === 'enhanced')
    ).continuousLod;
    // The scene's smooth-shading flag (settings.smooth_shading) ANDs into the
    // feature define below: the shader's SMOOTH_SHADING branch only compiles
    // when the Enhanced feature is resolved *and* the scene asks for it, so
    // Classic and an Enhanced flag-off render keep the faceted shade exactly.
    // Enhanced `smoothTerrain`: the sub-cell surface is the monotone bicubic of
    // `terrainSurface.ts` (settings.surface_smoothness), on the detail mesh and
    // in the chunk shader's SMOOTH_TERRAIN branch. It implies smooth shading.
    const surface: SurfaceParams | null = (
      request.features ?? resolveFeatures((request.mode ?? 'classic') === 'enhanced')
    ).smoothTerrain
      ? surfaceParams(scene.document.settings.surface_smoothness)
      : null;
    const smoothShading =
      surface !== null ||
      (scene.document.settings.smooth_shading !== 0 &&
        (request.features ?? resolveFeatures((request.mode ?? 'classic') === 'enhanced'))
          .smoothShading);
    // Final renders draw the renderer's adaptive quadtree (`detailMesh.ts`);
    // the preview draws its own bounded copy of it (`previewDetail.ts`)
    // once one is uploaded for exactly this camera and frame, and the shared
    // coarse mesh with its distance LOD until then. The adaptive mesh is only
    // usable with the real colour map (its per-leaf slot re-pick and flat
    // shading are what the detail exists for).
    // A tile culls and builds against its own world-space sub-frustum, so each
    // tile's detail mesh holds only the cells that can land in its viewport:
    // the per-tile 5 M budget then covers a normal frame's density instead of a
    // whole supersampled frame's (`tileFrustumPlanes`). Single-pass final
    // renders and the preview keep the full-frame planes.
    //
    // The reflection pass has its own mirrored sub-frustum and draws the
    // coarse mesh only: the adaptive mesh for this frame was built for the
    // *real* camera, so most of the reflected terrain is not in it.
    const planes = reflectionPass
      ? reflectionPass.planes
      : request.tile
        ? tileFrustumPlanes(
            withIntegerFrame(scene.viewProj, request.tile.frameWidth, request.tile.frameHeight),
            request.tile,
          )
        : scene.planes;
    const finalDetail =
      !reflectionPass && request.target === 'final' && coloured && this.grid !== null;
    // `lod: false` is the preview's "no distance LOD" mode (the tiling tests):
    // it always draws the coarse mesh.
    const previewDetail = !reflectionPass && request.target === 'preview' && request.lod !== false;
    let detail = finalDetail;
    if (!reflectionPass && request.target === 'preview') {
      // The key identifies the camera and every input of the mesh; the build
      // (`startPreviewDetail`) aims at it and a redraw invalidates it.
      if (previewDetail && coloured && this.grid !== null) {
        const knobs = previewDetailKnobs(scene.document.settings);
        const inputs = this.detailInputs(this.grid, scene, maxdim, planes, {
          size: knobs.size,
          depthCap: knobs.depthCap,
          maxTriangles: previewDetailBudget(this.device.qualityTier),
          smoothNoise,
          smoothShading,
          surface,
        });
        this.previewDetailInputs = inputs;
        this.previewDetailKey = detailMeshKey(inputs, 'preview');
      } else {
        this.previewDetailInputs = null;
        this.previewDetailKey = '';
      }
      detail =
        previewDetail &&
        coloured &&
        this.grid !== null &&
        this.previewDetailReadyKey === this.previewDetailKey &&
        gpu.previewDetailMesh.count > 0;
    }
    // Bind the terrain program (with or without the adaptive mesh's `MESH`
    // define) and set every uniform and sampler both paths read. A final
    // render whose detail mesh cannot be drawn (an upload the driver refused)
    // calls this again without `MESH` and draws those chunks coarse.
    // Enhanced water: the surface texture (wave field + depth + FFT tile) and
    // its uniforms; null keeps the classic wave texture (Classic, flags off).
    const water = prepareWaterSurface(gpu.waterSurface, {
      features: request.features ?? resolveFeatures((request.mode ?? 'classic') === 'enhanced'),
      grid: this.grid,
      color: scene.maps?.color ?? null,
      wave: scene.wavesOn ? (this.lastWave?.heights ?? null) : null,
      document: scene.document,
      maxTextureSize: this.device.capabilities.maxTextureSize,
      tier: this.device.qualityTier,
      ocean: getOceanField().tile,
      cloudShadow: this.cloudFrame?.shadow?.map ?? null,
    });
    const cloudShadow = this.cloudFrame?.shadow ?? null;
    const setupProgram = (meshDefine: boolean): Program => {
      const defines = programDefines(request, {
        CLASSIC: (request.mode ?? 'classic') === 'classic',
        MESH: meshDefine,
      });
      // `featureDefines` emits the app-level flag; the scene's setting wins
      // here (see `smoothShading` above).
      defines.SMOOTH_SHADING = smoothShading;
      const program = gpu.programs.get(
        coloured ? 'terrain-color' : 'terrain',
        TERRAIN_VERTEX,
        coloured ? TERRAIN_COLOR_FRAGMENT : TERRAIN_FRAGMENT,
        defines,
      );
      program.use();
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.LEQUAL);
      gl.enable(gl.CULL_FACE);
      gl.cullFace(gl.BACK);
      gl.frontFace(gl.CCW);
      // The reflection pass culls back faces too, but the mirrored matrix
      // (det −1) reverses the screen winding of the upward facets the mirrored
      // eye sees, so its front faces are clockwise (see the waterReflection.ts
      // module comment). The water surface itself is discarded by the
      // fragment shader.
      if (reflectionPass) gl.frontFace(gl.CW);

      this.bindTiled(program, heights, 0, 'uHeights');
      // The vertex stage declares uColorMap and uWave in *both* programs (it
      // reads the water slots and the wave field for the displacement), so the
      // two samplers need units of their own even in the placeholder pass. Left
      // at the default 0 they share uHeights' unit, and a draw with two sampler
      // types on one unit is rejected (GL_INVALID_OPERATION). An empty map
      // texture is legal to bind — it samples as 0 — so no stand-in is needed.
      gpu.colorMap.bind(1);
      gl.uniform1i(program.uniform('uColorMap'), 1);
      if (water?.surfaceBound) gpu.waterSurface.bind(6);
      else gpu.wave.bind(6);
      gl.uniform1i(program.uniform('uWave'), 6);
      if (water) setWaterUniforms(gl, (name) => program.uniform(name), water);
      if (this.cloudFrame) {
        // Volumetric cloud shadows: the map's region of the surface texture.
        const region = cloudShadow?.region;
        const texels = water?.cloud ?? null;
        gl.uniform4f(
          program.uniform('uCloudShadow'),
          region?.originX ?? 0,
          region?.originY ?? 0,
          1 / (region?.spanX ?? 1),
          1 / (region?.spanY ?? 1),
        );
        gl.uniform4f(
          program.uniform('uCloudShadowMap'),
          texels?.x ?? 0,
          texels?.y ?? 0,
          region && texels ? texels.size : 0,
          this.cloudFrame.field.base,
        );
        gl.uniform1f(program.uniform('uCloudShadowTop'), this.cloudFrame.field.top);
      }
      if (coloured) {
        gpu.shadeMap.bind(2);
        gl.uniform1i(program.uniform('uShadeMap'), 2);
        gpu.colorTable.bind(3);
        gl.uniform1i(program.uniform('uColorTable'), 3);
        gpu.attributes.bind(4);
        gl.uniform1i(program.uniform('uAttributes'), 4);
        gpu.strata.bind(5);
        gl.uniform1i(program.uniform('uStrata'), 5);
      }
      // The texture arrays: units 7..10 are the size classes, 11 the slot
      // index. Both terrain programs declare the index (the vertex stage builds
      // the uv), so they are bound whether or not the colour map is ready.
      this.bindTextureArrays(gpu, program, 7);
      gl.uniform1f(program.uniform('uWavesOn'), scene.wavesOn ? 1 : 0);
      gl.uniform3f(program.uniform('uColorLow'), ...scene.colours.groundLow);
      gl.uniform3f(program.uniform('uColorMid'), ...scene.colours.groundMid);
      gl.uniform3f(program.uniform('uColorHigh'), ...scene.colours.groundHigh);
      gl.uniform1f(program.uniform('uSkirtDepth'), 0);
      // Enhanced continuous LOD's geomorph band. A degenerate (0, 0) band
      // disables the morph in the shader; the preview's LOD path replaces it
      // with the real radii below.
      gl.uniform2f(program.uniform('uLodMorph'), 0, 0);
      gl.uniform1f(program.uniform('uSubdiv'), 1);
      // SMOOTH_TERRAIN's surface parameters; the low tier keeps bilinear
      // heights in the chunk shader and takes only the bicubic normals.
      if (surface) {
        gl.uniform4f(
          program.uniform('uSurface'),
          surface.smoothness,
          surface.sharpness,
          surface.steep,
          this.device.qualityTier === 'low' ? 1 : 0,
        );
      }

      // RenderRange and the bounding box (terrain.md rule 4). The coarse
      // chunk mesh gates every fragment's *cell* with these (a shared chunk
      // vertex cannot be collapsed per cell); `visibleChunks` above is only the
      // pre-pass. The MESH program culled per cell while it built
      // (`detailMesh.ts`), so its gate compiles out and these locations are null.
      const [bboxOn, bx0, by0, bx1, by1] = scene.bbox;
      gl.uniform1f(program.uniform('uRenderRange'), scene.renderRange);
      gl.uniform4i(
        program.uniform('uBBox'),
        Math.min(bx0, bx1),
        Math.min(by0, by1),
        Math.max(bx0, bx1),
        Math.max(by0, by1),
      );
      gl.uniform1f(program.uniform('uBBoxOn'), bboxOn ? 1 : 0);
      // Enhanced `shadowMaps`: the frame's depth map and its sampling uniforms
      // (a no-op when the pass did not run, which is also when the compiled
      // variant has no shadow sampler at all).
      this.bindShadowMap(program);
      // Enhanced `terrainAux`: the analysis layers on their fixed unit, and the
      // preview's Analysis view (never a final render or the reflection pass).
      const auxReady = this.bindTerrainAux(gpu);
      const auxView: [number, number, number] =
        auxReady && !reflectionPass && request.target === 'preview'
          ? analysisViewUniform(this.analysisView)
          : [0, 0, 0];
      gl.uniform3i(program.uniform('uAuxView'), ...auxView);
      // Enhanced `materialSplat`: the scene's rules and the tier/analysis state.
      const splatFeatures =
        request.features ?? resolveFeatures((request.mode ?? 'classic') === 'enhanced');
      if (splatFeatures.materialSplat) {
        const splat = splatUniforms(
          materialRulesOf(scene.document.settings.material_rules),
          this.device.qualityTier,
          auxReady && splatFeatures.terrainAux,
        );
        gl.uniform4fv(program.uniform('uSplatRules'), splat.rules);
        gl.uniform4f(program.uniform('uSplatParams'), ...splat.params);
      }
      // Enhanced `terrainAo` / `shAmbient` (shaders/ambient.ts): AO only once
      // the bound layers carry the horizon bake; the frame's sky SH.
      const aoOn = auxReady && (this.terrainAux?.layers ?? 0) >= ANALYSIS_LAYERS + HORIZON_LAYERS;
      gl.uniform1f(program.uniform('uAoOn'), aoOn ? 1 : 0);
      // Enhanced `cascadedShadows`: the horizon-map sun shadow past the last
      // cascade, once the bound layers carry the horizon bake (w = 0 off).
      this.setHorizonSun(program, scene, aoOn);
      if (this.frameShAmbient) {
        gl.uniform3fv(program.uniform('uShAmbient'), this.frameShAmbient);
      }
      // Enhanced `waterReflection`: the reflected colour image and its
      // sampling parameters. A texture is bound even when the flag compiles
      // the sampler out: with the flag on the sampler exists, and leaving unit
      // 13 at 0 would alias the integer samplers on unit 0 (the same
      // two-sampler-types rule the wave/height bindings follow). During the
      // reflection pass itself the target is the bound framebuffer, so its
      // texture is unbound (sampling it would be a feedback loop) — the water
      // fragments that would read it are discarded before the sample.
      const reflection = reflectionPass ?? mainReflection;
      gl.activeTexture(gl.TEXTURE0 + WATER_REFLECTION_TEXTURE_UNIT);
      gl.bindTexture(gl.TEXTURE_2D, reflectionPass ? null : gpu.waterReflection.texture);
      gl.uniform1i(program.uniform('uWaterReflection'), WATER_REFLECTION_TEXTURE_UNIT);
      gl.uniform4f(
        program.uniform('uWaterReflectionScale'),
        reflection?.uvTransform[0] ?? 1,
        reflection?.uvTransform[1] ?? 1,
        reflection?.uvTransform[2] ?? 0,
        reflection?.uvTransform[3] ?? 0,
      );
      gl.uniform4f(
        program.uniform('uWaterReflectionParams'),
        reflection?.planeZ ?? WATER_PLANE_Z,
        reflection?.band ?? 0,
        WATER_REFLECTION_DISTORTION,
        reflection && !reflectionPass ? 1 : 0,
      );
      gl.uniform1f(program.uniform('uReflectionPass'), reflectionPass ? 1 : 0);
      return program;
    };

    // RenderRange gates from the *real* camera in the reflection pass too: the
    // mirrored eye would measure every hill from the wrong side of the plane.
    const camera = scene.document.settings.camera_position as Vec3;
    const visible = this.visibleChunks(mesh, scene, camera, planes);
    /** The chunks the coarse path below draws (all of them, unless detail). */
    let coarseChunks: readonly number[] = visible;

    // Detail (final renders only): the Detail knobs pick a subdivision factor
    // per chunk and the fine mesh draws it. `S = 1` keeps the coarse mesh.
    const finalStep = request.target === 'final';

    // LOD (preview only): each chunk is drawn at exactly one step — fine in
    // the near field, coarse beyond — with skirts on the coarse side of every
    // coarse→fine edge to hide the T-junction cracks (terrainMesh.ts).
    //
    // Enhanced `continuousLod` keeps the step-1 topology through a band just
    // inside that radius and geomorphs its vertices to the step-4 surface
    // (`terrainLod.ts`): the switch to step 4 then happens where the band's
    // vertices already lie on the coarse triangles. The band's outer bound is
    // the original radius, so the refined set and its triangle cost are
    // unchanged. Enhanced also closes the boundary from *both* sides: the
    // coarse chord can be above or below the fine edge, and a one-sided skirt
    // only hides one of those signs.
    const useLod = request.target === 'preview' && request.lod !== false;
    const features =
      request.features ?? resolveFeatures((request.mode ?? 'classic') === 'enhanced');
    const continuousLod = useLod && features.continuousLod;
    const coarse: LodStep = 4;
    const fine = new Set<number>();
    const lodRadius = Math.max(scene.dx, scene.dy) * CHUNK_QUADS * 6;
    const morphBand = lodMorphBand(lodRadius);
    if (useLod) {
      const radius = continuousLod ? morphBand.outer : lodRadius;
      for (const index of visible) {
        const chunk = mesh.chunks[index]!;
        if (chunkDistance(camera, chunk.min, chunk.max) <= radius) fine.add(index);
      }
    }
    const settings = scene.document.settings;
    // The peak wave displacement the wave field can add on top of the land
    // heights (the same bound `depthRange.ts` uses for the near plane). Skirts
    // have to clear it or a wave crest can open a crack again.
    const waveMargin =
      continuousLod && scene.wavesOn
        ? (4 * Math.abs(settings.wave_amplitude) * Math.abs(settings.wave_length)) / 800
        : 0;

    /**
     * Draw the chunk mesh for `chunks` (the coarse path below, and the detail
     * mesh's backdrop).
     *
     * The backdrop exists because the renderer's painter order leaves the
     * already-painted far cell in a T-junction gap. The adaptive mesh's
     * midpoints jitter and kick, so neighbouring leaves at different depths
     * part along their shared edge; with a z-buffer and no backdrop the sky
     * shows through those hairlines (the horizon colour is the seam colour).
     * The caller draws this mesh first, clears the depth buffer, and then draws
     * the adaptive mesh with a clean depth buffer: wherever the detail mesh has
     * coverage it paints over the backdrop, and a gap falls back to that cell's
     * coarse surface — exactly the far cell the renderer's sweep would leave.
     * The coarse pass itself keeps normal depth writes, so its own overdrawn
     * skirts and chunk overlaps resolve as they do on the coarse path.
     */
    let coarseProgram: Program | null = null;
    const drawCoarseChunks = (chunks: readonly number[]): void => {
      coarseProgram ??= setupProgram(false);
      const program = coarseProgram;
      // `setupProgram` binds its program only when the cache is first filled.
      // The second call is the refused-detail fallback, after `drawDetailMesh`
      // bound the `MESH` program, so the cached coarse program has to be made
      // current again or its uniforms raise INVALID_OPERATION and the coarse
      // VAO feeds nothing (`aPos` is bound to `MESH`'s locations).
      program.use();
      const skirtDepth = program.uniform('uSkirtDepth');
      const subdivUniform = program.uniform('uSubdiv');
      const morphUniform = program.uniform('uLodMorph');
      if (continuousLod) gl.uniform2f(morphUniform, morphBand.inner, morphBand.outer);
      /**
       * The skirt drop for one LOD boundary edge. The coarse chord's exact
       * deviation from the edge's fine samples bounds the gap; the wave margin
       * covers the displacement the shader adds on top of the land heights.
       */
      const skirtDrop = (index: number, edge: number): number => {
        const chunk = mesh.chunks[index]!;
        const grid = this.grid;
        const deviation = grid
          ? edgeHeightDeviation(
              grid,
              chunk.col0,
              chunk.row0,
              Math.min(grid.width, chunk.col0 + CHUNK_QUADS),
              Math.min(grid.height, chunk.row0 + CHUNK_QUADS),
              edge,
              coarse,
              scene.verticalScale,
            )
          : 0;
        return skirtDepthForEdge(deviation, waveMargin);
      };
      mesh.bind(program);
      const origin = program.uniform('uChunkOrigin');
      let boundFine = false;
      for (const index of chunks) {
        const chunk = mesh.chunks[index]!;
        gl.uniform2f(origin, chunk.col0, chunk.row0);
        stats.chunks += 1;
        const step: FineStep = finalStep
          ? detailSubdivision(settings, camera, chunk, [scene.dx, scene.dy], maxdim, scene.factor)
          : 1;
        if (step > 1) {
          if (!boundFine) {
            mesh.bindFine(program);
            boundFine = true;
          }
          gl.uniform1f(subdivUniform, step);
          stats.triangles += mesh.drawChunkFine(step);
          continue;
        }
        if (boundFine) {
          mesh.bind(program);
          boundFine = false;
        }
        gl.uniform1f(subdivUniform, 1);
        if (!useLod || fine.has(index)) {
          mesh.drawChunk(1);
          stats.triangles += CHUNK_QUADS * CHUNK_QUADS * 2;
          if (continuousLod) {
            // The finer side's own skirt: it catches the case where the fine
            // edge is above the coarse chord, which a coarse-side skirt
            // (hanging from the lower edge) cannot cover.
            for (let edge = 0; edge < CHUNK_EDGES.length; edge += 1) {
              const neighbour = mesh.neighbour(index, edge);
              if (neighbour < 0 || fine.has(neighbour)) continue;
              gl.uniform1f(skirtDepth, skirtDrop(index, edge));
              stats.triangles += mesh.drawSkirt(1, edge);
            }
          }
          continue;
        }
        mesh.drawChunk(coarse);
        stats.triangles += (CHUNK_QUADS / coarse) * (CHUNK_QUADS / coarse) * 2;
        if (continuousLod) {
          for (let edge = 0; edge < CHUNK_EDGES.length; edge += 1) {
            const neighbour = mesh.neighbour(index, edge);
            if (neighbour < 0 || !fine.has(neighbour)) continue;
            gl.uniform1f(skirtDepth, skirtDrop(index, edge));
            stats.triangles += mesh.drawSkirt(coarse, edge);
          }
          continue;
        }
        // Classic / flag-off: the fine edge deviates from the coarse chord by
        // at most the chunk's height range (both share the edge samples), so
        // that is deep enough.
        let depth = -1;
        for (let edge = 0; edge < CHUNK_EDGES.length; edge += 1) {
          const neighbour = mesh.neighbour(index, edge);
          if (neighbour < 0 || !fine.has(neighbour)) continue;
          if (depth < 0) {
            depth = Math.abs(chunk.max[2] - chunk.min[2]) + 1;
            gl.uniform1f(skirtDepth, depth);
          }
          stats.triangles += mesh.drawSkirt(coarse, edge);
        }
      }
      gl.bindVertexArray(null);
      gl.disable(gl.CULL_FACE);
    };

    // The adaptive detail mesh: the final render's per-tile quadtree, or the
    // preview's own bounded mesh, built off the render path and drawn here
    // only once it is uploaded for exactly this camera and frame.
    if (finalDetail) {
      drawCoarseChunks(visible);
      // The backdrop's depth is only there to resolve its own chunks; the
      // detail mesh must win wherever it has coverage, so it starts from a
      // clean depth buffer (the colour is kept).
      gl.clear(gl.DEPTH_BUFFER_BIT);
      const missed = this.drawDetailMesh(
        gpu,
        scene,
        stats,
        maxdim,
        visible,
        setupProgram(true),
        request.tile ?? null,
        planes,
        smoothNoise,
        smoothShading,
        surface,
      );
      if (missed.length === 0) {
        gl.bindVertexArray(null);
        gl.disable(gl.CULL_FACE);
        return;
      }
      // Never a terrainless frame: the chunks whose detail mesh the driver
      // refused are drawn with the coarse chunk mesh (and its per-chunk fine
      // subdivision) instead.
      coarseChunks = missed;
    } else if (detail) {
      drawCoarseChunks(visible);
      gl.clear(gl.DEPTH_BUFFER_BIT);
      const program = setupProgram(true);
      if (gpu.previewDetailMesh.bind(program)) stats.triangles += gpu.previewDetailMesh.draw();
      stats.chunks = visible.length;
      gl.bindVertexArray(null);
      gl.disable(gl.CULL_FACE);
      return;
    }

    drawCoarseChunks(coarseChunks);
  }

  /**
   * The tree pass: one instanced draw per (species, depth) template, with the
   * per-tree position, scale, colour jitter and yaw.
   */
  private drawTrees(
    gpu: GpuResources,
    scene: SceneSnapshot,
    request: RenderRequest,
    stats: RenderStats,
    maxdim: number,
  ): void {
    const layer = scene.trees;
    const draw = scene.treeDraw;
    // The perf harness reads `__TREE_DEBUG__` per frame, so a trees-off frame
    // publishes a fresh (empty) record rather than leave a stale trees-on one.
    const publish = (record: Record<string, unknown>) => {
      if (typeof window === 'undefined') return;
      (window as unknown as Record<string, unknown>).__TREE_DEBUG__ = {
        layer: layer?.count ?? 0,
        ...record,
        sizes: draw.sizes,
        focal: draw.focal,
        maxdim: draw.maxdim,
        threeD: draw.threeD,
        detail: draw.detail,
        preview: request.target === 'preview',
      };
    };
    if (!layer || layer.count === 0 || !scene.treeTemplates) {
      publish({
        instances: 0,
        triangles: 0,
        drawCalls: 0,
        templates: 0,
        buckets: {},
        chunks: 0,
        chunkCount: 0,
        reused: false,
        culled: 0,
        cpuMs: 0,
        uploadBytes: 0,
        phases: { cull: 0, bucket: 0, pack: 0, upload: 0 },
        sample: [],
      });
      return;
    }
    const gl = this.gl;
    const params = this.treeDrawParams(scene, request, maxdim, gpu);
    if (params.impostors) {
      // Bake (or keep) the atlas for the layer's species and variants before
      // the pass binds its own program and units.
      params.impostors.ensure(
        gpu.programs,
        impostorLayout(this.device.qualityTier),
        gpu.trees.impostorKeys(layer, draw.sizes),
        scene.treeTemplateKey,
        (species, variant) => gpu.trees.impostorSource(species, variant),
      );
    }
    const program = gpu.programs.get('trees', TREE_VERTEX, TREE_FRAGMENT, programDefines(request));
    program.use();
    this.bindShadeLookup(gpu, program);
    // The colour-slot Phong intensity/sharpness the Enhanced Blinn-Phong
    // hilite reads, at the tree pass's own free unit.
    gpu.attributes.bind(TREE_ATTRIBUTES_UNIT);
    gl.uniform1i(program.uniform('uAttributes'), TREE_ATTRIBUTES_UNIT);
    // The billboard's texture (rule 6): the same slot index and size-class
    // arrays the terrain samples, at their own units.
    this.bindTextureArrays(gpu, program, TREE_TEXTURE_UNIT);
    // Rule 6's yaw: the quad's width axis is `(cos, sin)` of the camera heading
    //, which the store re-derives on every camera or target move.
    const heading = (scene.document.settings.heading * Math.PI) / 180;
    gl.uniform2f(program.uniform('uBillboardRight'), Math.cos(heading), Math.sin(heading));
    gl.uniform2f(program.uniform('uTreeLod'), draw.focal, draw.maxdim);
    this.bindTreeWind(program, scene);
    this.bindShadowMap(program);
    const result = gpu.trees.draw(program, layer, params);
    if (params.impostors && (result.impostors ?? 0) > 0) {
      this.drawTreeImpostors(gpu, scene, request, draw);
    }
    stats.trees += result.instances;
    stats.triangles += result.triangles;
    publish({
      instances: result.instances,
      triangles: result.triangles,
      drawCalls: result.drawCalls,
      templates: result.templates,
      buckets: result.buckets,
      chunks: result.chunks,
      chunkCount: result.chunkCount,
      reused: result.reused,
      culled: result.culled,
      cpuMs: result.cpuMs,
      uploadBytes: result.uploadBytes,
      phases: result.phases,
      impostors: result.impostors ?? 0,
      sample: Array.from(layer.instances.slice(0, TREE_INSTANCE_STRIDE)),
    });
    gl.disable(gl.CULL_FACE);
  }

  /**
   * The tree draw's per-frame inputs. The lit pass and the shadow pass share
   * this, so both upload exactly the same instance buffers (`Trees.draw`'s
   * frame key includes the camera, lens, budgets and the cell gate).
   */
  private treeDrawParams(
    scene: SceneSnapshot,
    request: RenderRequest,
    maxdim: number,
    gpu: GpuResources | null = this.gpu,
  ): TreeDrawParams {
    const draw = scene.treeDraw;
    // Enhanced impostors: the preview's far 3D trees (render/treeImpostors.ts).
    const features =
      request.features ?? resolveFeatures((request.mode ?? 'classic') === 'enhanced');
    const impostors =
      features.treeImpostors && request.target === 'preview' && draw.threeD && gpu
        ? gpu.treeImpostors
        : null;
    // The per-cell gate (terrain.md rule 4, R6): the renderer tests each
    // placement cell's RenderRange/box before its code switch, so trees are
    // culled with their cell. Null (neither set) keeps the gate inactive.
    const cells = this.treeCellMask(scene);
    return {
      camera: scene.document.settings.camera_position as Vec3,
      forward: scene.frame.forward,
      planes: scene.planes,
      focal: draw.focal,
      maxdim: draw.maxdim,
      pixelsPerMetre: (maxdim / 2) * scene.factor,
      detail: draw.detail,
      threeD: draw.threeD,
      sizes: draw.sizes,
      billboards: draw.billboards,
      preview: request.target === 'preview',
      cap: treeInstanceCap(this.device.qualityTier),
      cellVisible: cells?.visible ?? null,
      cellCols: cells?.cols ?? 0,
      cellRows: cells?.rows ?? 0,
      cellKey: cells?.key ?? '',
      ...(impostors ? { impostors, impostorPx: IMPOSTOR_PREVIEW_PX } : {}),
    };
  }

  /**
   * The impostor buckets `TreeRenderer.draw` filled: the lit tree material on
   * a camera-facing quad per far tree, read from the baked atlas.
   */
  private drawTreeImpostors(
    gpu: GpuResources,
    scene: SceneSnapshot,
    request: RenderRequest,
    draw: SceneSnapshot['treeDraw'],
  ): void {
    const gl = this.gl;
    const program = gpu.programs.get(
      'tree-impostors',
      TREE_IMPOSTOR_VERTEX,
      TREE_IMPOSTOR_FRAGMENT,
      programDefines(request),
    );
    program.use();
    this.bindShadeLookup(gpu, program);
    gpu.attributes.bind(TREE_ATTRIBUTES_UNIT);
    gl.uniform1i(program.uniform('uAttributes'), TREE_ATTRIBUTES_UNIT);
    // The shared fragment declares the billboard's samplers; bind them like
    // the mesh pass so no two sampler types share a unit.
    this.bindTextureArrays(gpu, program, TREE_TEXTURE_UNIT);
    gl.uniform1f(program.uniform('uFlat'), 0);
    gl.uniform1f(program.uniform('uBillboard'), 0);
    gl.uniform2f(program.uniform('uTreeLod'), draw.focal, draw.maxdim);
    this.bindTreeWind(program, scene);
    this.bindShadowMap(program);
    const atlas = gpu.treeImpostors;
    atlas.bind(IMPOSTOR_MATERIAL_UNIT, IMPOSTOR_NORMAL_UNIT);
    gl.uniform1i(program.uniform('uImpostorMaterial'), IMPOSTOR_MATERIAL_UNIT);
    gl.uniform1i(program.uniform('uImpostorNormal'), IMPOSTOR_NORMAL_UNIT);
    gl.uniform1f(program.uniform('uImpostorGrid'), atlas.layout.grid);
    gl.uniform1f(program.uniform('uImpostorView'), atlas.layout.viewPx);
    gpu.trees.drawImpostors(program, draw.sizes);
  }

  /**
   * The house pass: one instanced draw per house code, depth-tested and
   * back-face culled (objects.md rules 4, 6 and 8).
   */
  private drawHouses(
    gpu: GpuResources,
    scene: SceneSnapshot,
    stats: RenderStats,
    features: FeatureFlags,
  ): void {
    const layer = scene.houses;
    if (!layer || layer.count === 0 || !scene.houseTemplates) return;
    const gl = this.gl;
    // Rule 5's light term is the face's own Lambert term in both modes
    // (docs/architecture.md Open 1), and every other input is
    // mode-independent too, so the program has no per-mode define.
    const program = gpu.programs.get(
      'houses',
      HOUSE_VERTEX,
      HOUSE_FRAGMENT,
      featureDefines(features),
    );
    program.use();
    this.bindShadeLookup(gpu, program);
    // Rule 5's Phong intensity/sharpness per colour slot, at their own unit.
    gpu.attributes.bind(HOUSE_ATTRIBUTES_UNIT);
    gl.uniform1i(program.uniform('uAttributes'), HOUSE_ATTRIBUTES_UNIT);
    // Rule 6 samples the same per-slot table as the terrain: the slot index and
    // the four size-class arrays, plus each class's texel size (its `fit`).
    const bound = this.bindTextureArrays(gpu, program, HOUSE_TEXTURE_UNIT);
    const classSizes = this.houseClassSizes;
    bound.classSizes.forEach((size, index) => {
      classSizes[index * 2] = size.width;
      classSizes[index * 2 + 1] = size.height;
    });
    gl.uniform2fv(program.uniform('uTexClassSize'), classSizes);
    gl.uniform2f(program.uniform('uHouseLod'), scene.houseDraw.focal, scene.houseDraw.maxdim);
    this.bindShadowMap(program);
    const result = gpu.houses.draw(program, layer, this.houseDrawParams(scene));
    stats.triangles += result.triangles;
    if (typeof window !== 'undefined') {
      (window as unknown as Record<string, unknown>).__HOUSE_DEBUG__ = {
        layer: layer.count,
        instances: result.instances,
        triangles: result.triangles,
        drawCalls: result.drawCalls,
        codes: result.codes,
        reused: result.reused,
        sample: Array.from(layer.instances.slice(0, HOUSE_INSTANCE_STRIDE)),
        focal: scene.houseDraw.focal,
        maxdim: scene.houseDraw.maxdim,
        classSizes: Array.from(classSizes),
      };
    }
    gl.disable(gl.CULL_FACE);
  }

  /**
   * The placed bundled models that have finished loading, resolved to world
   * space: the cell centre on the terrain's cell maximum (as houses sit), plus
   * the object's vertical offset. A model still downloading is skipped and
   * `getModel` starts its fetch; the preview redraws when it lands.
   */
  private modelInstances(scene: SceneSnapshot): ModelInstance[] {
    const grid = this.grid;
    const out: ModelInstance[] = [];
    if (!grid) return out;
    for (const object of scene.document.objects) {
      if (!isModelType(object.type)) continue;
      const model = getModel(modelIdOf(object.type));
      if (!model) continue;
      const [col, row] = object.cell;
      if (!(col >= 0 && row >= 0 && col < grid.width && row < grid.height)) continue;
      const x = (col + 0.5) * scene.dx;
      const y = (row + 0.5) * scene.dy;
      const z =
        cellMaxAt(grid, x, y, scene.dx, scene.dy, scene.verticalScale) +
        clampElevation(object.elevation ?? 0);
      out.push({
        model,
        origin: [x, y, z],
        rotation: object.rotation,
        scale: clampModelScale(object.scale),
      });
    }
    return out;
  }

  /** What the shadow cache must notice about placed models. */
  private modelsKey(scene: SceneSnapshot): string {
    return this.modelInstances(scene)
      .map((i) => `${i.model.id}:${i.origin.join(',')}:${i.rotation}:${i.scale}`)
      .join('|');
  }

  /** The bundled-model pass: depth-tested, lit, haze-blended like a house. */
  private drawModels(
    gpu: GpuResources,
    scene: SceneSnapshot,
    stats: RenderStats,
    features: FeatureFlags,
  ): void {
    const instances = this.modelInstances(scene);
    if (instances.length === 0) return;
    const gl = this.gl;
    const program = gpu.programs.get(
      'models',
      MODEL_VERTEX,
      MODEL_FRAGMENT,
      featureDefines(features),
    );
    program.use();
    this.bindShadowMap(program);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.depthMask(true);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.BLEND);
    stats.triangles += gpu.models.draw(program, instances, { lit: true, planes: scene.planes });
  }

  /** The house draw's per-frame inputs (shared by the lit and shadow passes). */
  private houseDrawParams(scene: SceneSnapshot): HouseDrawParams {
    return {
      camera: scene.document.settings.camera_position as Vec3,
      forward: scene.frame.forward,
      planes: scene.planes,
      focal: scene.houseDraw.focal,
      maxdim: scene.houseDraw.maxdim,
      renderRange: scene.renderRange,
      bbox: scene.bbox,
      gridDx: scene.dx,
      gridDy: scene.dy,
    };
  }

  /**
   * Push the terrain analysis layers (`scene/terrainAnalysis.ts`). They are
   * uploaded lazily, at the next terrain draw, and only while they describe
   * the grid on the GPU; null (or a stale set) leaves the Analysis view off.
   */
  setTerrainAux(maps: TerrainAuxMaps | null): void {
    this.terrainAux = maps;
  }

  /**
   * Push the ground maps' relief layers (`scene/textureRelief.ts`); they are
   * uploaded with the texture arrays while `materialSplat` is on.
   */
  setTextureRelief(relief: TextureReliefLayers | null): void {
    this.textureRelief = relief;
  }

  /**
   * `uHorizonSun` (shaders/shadow.ts `HORIZON_SHADOW_GLSL`): the shadow-map
   * sun and the soft edge's half-width in sine units (the sun disc scaled by
   * `shadow_softness`, at least one 8-bit horizon step); w = 0 without the
   * horizon layers or the cascades, which leaves the far field as before.
   */
  private setHorizonSun(program: Program, scene: SceneSnapshot, horizonBound: boolean): void {
    const sun = scene.shadowSunDir ?? scene.atmosphere.sunDir;
    const length = Math.hypot(sun[0], sun[1], sun[2]);
    const on = horizonBound && this.shadowView?.cascades !== undefined && length > 0;
    const softness = Math.min(8, Math.max(0, scene.document.settings.shadow_softness ?? 1));
    const width = Math.max(1 / 255, Math.sin(SUN_ANGULAR_RADIUS_RAD * softness));
    const k = length > 0 ? 1 / length : 0;
    this.gl.uniform4f(
      program.uniform('uHorizonSun'),
      sun[0] * k,
      sun[1] * k,
      sun[2] * k,
      on ? width : 0,
    );
  }

  /** The preview's Analysis view (Enhanced `terrainAux`); 'off' draws normally. */
  setAnalysisView(view: AnalysisView): void {
    this.analysisView = view;
  }

  /**
   * Upload the pushed analysis layers if they are new and match the grid, and
   * bind the array on `TERRAIN_AUX_UNIT` (a fixed program binding, so the
   * texture is bound even while it is empty). True when the bound layers
   * describe the current grid.
   */
  private bindTerrainAux(gpu: GpuResources): boolean {
    const maps = this.terrainAux;
    const current = maps !== null && maps.grid === this.grid;
    // Activate the aux unit first: the upload binds the array on the active
    // unit, which must not be one of the other samplers' units.
    gpu.terrainAux.bind(TERRAIN_AUX_UNIT);
    if (current && maps !== this.uploadedAux) {
      const ok = gpu.terrainAux.upload(maps, this.device.capabilities.maxArrayTextureLayers);
      this.uploadedAux = ok ? maps : null;
    }
    gpu.terrainAux.bind(TERRAIN_AUX_UNIT);
    return current && this.uploadedAux === maps;
  }

  /** Bind a tiled grid texture at `unit` with the tile-lookup uniforms the shaders share. */
  private bindTiled(
    program: Program,
    texture: HeightTexture | MapTexture,
    unit: number,
    sampler: string,
  ): void {
    const gl = this.gl;
    texture.bind(unit);
    gl.uniform1i(program.uniform(sampler), unit);
    gl.uniform1i(program.uniform('uTileSize'), 1024);
    gl.uniform2i(program.uniform('uTiles'), texture.tilesX, texture.tilesY);
    gl.uniform2f(
      program.uniform('uGridMax'),
      Math.max(0, texture.gridWidth),
      Math.max(0, texture.gridHeight),
    );
  }

  /**
   * The tree wind's uniforms (`TREE_WIND`; render/treeWind.ts). A program
   * compiled without the flag has no such uniforms, and the calls are no-ops.
   */
  private bindTreeWind(program: Program, scene: SceneSnapshot): void {
    const gl = this.gl;
    const [x, y, speed, gust] = windUniform(scene.document.settings.wind);
    gl.uniform4f(program.uniform('uWind'), x, y, speed, gust);
    gl.uniform1f(program.uniform('uWindTime'), this.windTime);
  }

  /** The tree and house passes' shade map (unit 2) and colour table (unit 3). */
  private bindShadeLookup(gpu: GpuResources, program: Program): void {
    this.bindTiled(program, gpu.shadeMap, 2, 'uShadeMap');
    gpu.colorTable.bind(3);
    this.gl.uniform1i(program.uniform('uColorTable'), 3);
  }

  /** Bind the texture arrays from `unit` up and point the `uTex*` samplers at them. */
  private bindTextureArrays(gpu: GpuResources, program: Program, unit: number): BoundTextureArrays {
    const gl = this.gl;
    const bound = gpu.textures.bind(unit);
    gl.uniform1i(program.uniform('uTexIndex'), unit + TEXTURE_CLASS_LIMIT);
    TEXTURE_CLASS_UNIFORMS.forEach((name, index) =>
      gl.uniform1i(program.uniform(name), unit + index),
    );
    gl.uniform1i(program.uniform('uTexClassCount'), bound.classCount);
    return bound;
  }

  /**
   * Draw the adaptive detail mesh (the renderer's terrain quadtree, terrain.md
   * rule 5). A tiled final render builds one tile at a time from the tile's
   * sub-frustum (`tileFrustumPlanes`); a single-pass render builds the whole
   * frame once. The cache key carries the tile rectangle, and each leaf is
   * shaded flat from its own facet normal in the fragment shader (the `MESH`
   * define).
   *
   * The builder **streams** the tile's quadtree in batches that each fit the
   * triangle budget (`buildDetailMeshes`), so a frame whose exact mesh is
   * larger than one buffer is still built at full density. A 2× AA 1920×1080
   * Ultra frame needs 8–12 M triangles in several of its tiles; a single
   * capped build starved everything after the budget and left whole distant
   * mountains unsubdivided (`docs/architecture.md`).
   * Each batch is uploaded and drawn before the next starts, so only one detail
   * buffer is live. The key is kept only for a single-batch mesh — a streamed
   * tile must be rebuilt on a redraw.
   *
   * A mesh the driver refuses to upload is not skipped: the tile's chunks are
   * returned and `drawTerrain` draws them with the coarse chunk mesh.
   *
   * Returns the visible chunks that still need drawing (empty on success).
   */
  private drawDetailMesh(
    gpu: GpuResources,
    scene: SceneSnapshot,
    stats: RenderStats,
    maxdim: number,
    visible: readonly number[],
    program: Program,
    tile: RenderTile | null,
    planes: Float32Array,
    smoothNoise: boolean,
    smoothShading: boolean,
    surface: SurfaceParams | null,
  ): readonly number[] {
    const grid = this.grid;
    if (!grid) return [];
    // Each tile has its own sub-frustum, so its mesh differs from its
    // neighbours' (only single-pass renders share the `full` scope). The
    // planes are in the key too: the cull depends on the camera's orientation,
    // which `camera_position` alone does not capture.
    const scope = tile
      ? `${tile.frameWidth}x${tile.frameHeight}:${tile.x},${tile.y}+${tile.width}x${tile.height}`
      : 'full';
    const inputs = this.detailInputs(grid, scene, maxdim, planes, {
      clipPlanes: tile ? planes : null,
      smoothNoise,
      smoothShading,
      surface,
    });
    const key = detailMeshKey(inputs, scope);
    if (gpu.detailMesh.key !== key) {
      let batches = 0;
      let failed = false;
      buildDetailMeshes({ ...inputs, chunks: this.detailChunks(gpu, visible) }, (batch) => {
        if (failed || batch.count === 0) return;
        batches += 1;
        // The batch's vertices are a view of the builder's reused sink, so
        // the upload has to happen here, before the next batch starts. Only
        // the tile's first batch may update the buffer in place: a streamed
        // tile orphans the storage per batch, or an earlier batch's queued
        // draw would read the last batch's vertices (see `upload`'s
        // `orphan`).
        if (
          !gpu.detailMesh.upload(
            batch.vertices,
            batch.count,
            key,
            batch.maxBytes,
            batches > 1,
            batch.smoothNormals,
          )
        ) {
          failed = true;
          return;
        }
        if (gpu.detailMesh.bind(program)) stats.triangles += gpu.detailMesh.draw();
      });
      if (failed) {
        reportDetailFallback(0, visible.length);
        gpu.detailMesh.key = '';
        return visible;
      }
      // One batch is the whole mesh and can stay cached; a streamed tile (or an
      // empty one) must rebuild, since the buffer holds only its last batch.
      if (batches !== 1) gpu.detailMesh.key = '';
      return [];
    }
    if (gpu.detailMesh.bind(program)) stats.triangles += gpu.detailMesh.draw();
    return [];
  }

  /** The visible chunks' cell rectangles, as `buildDetailMeshes` wants them. */
  private detailChunks(gpu: GpuResources, visible: readonly number[]): DetailChunkRect[] {
    const grid = this.grid;
    if (!grid) return [];
    return visible.map((index) => {
      const chunk = gpu.mesh.chunks[index]!;
      return {
        col0: chunk.col0,
        row0: chunk.row0,
        col1: Math.min(grid.width, chunk.col0 + CHUNK_QUADS),
        row1: Math.min(grid.height, chunk.row0 + CHUNK_QUADS),
      };
    });
  }

  /**
   * The builder's inputs for the current scene, shared by the final render's
   * per-tile mesh and the preview's bounded one. `overrides` carries the
   * preview's coarser FrTextureSize, clipped depth and triangle budget, and the
   * final render's clip planes and over-budget rejection.
   *
   * The chunk list is left out: it is derived from the inputs here, and the
   * caller adds it only when it builds. The mesh's cache key is taken from this
   * same record (`detailMeshKey`), so the key and the build cannot disagree.
   */
  private detailInputs(
    grid: TerrainGrid,
    scene: SceneSnapshot,
    maxdim: number,
    planes: Float32Array,
    overrides: {
      size?: number;
      depthCap?: number;
      maxTriangles?: number;
      clipPlanes?: Float32Array | null;
      smoothNoise?: boolean;
      smoothShading?: boolean;
      surface?: SurfaceParams | null;
    } = {},
  ): DetailMeshKeyInputs {
    const settings = scene.document.settings;
    const camera = settings.camera_position as Vec3;
    const wave = scene.wavesOn ? (this.lastWave?.heights ?? null) : null;
    // The renderer evaluates the wave at every leaf corner (docs/architecture.md rule 2),
    // so the water keeps its ripple at the leaf scale. The per-sample field
    // above is the coarse mesh's and the preview's source.
    let waveHeightAt: ((x: number, y: number) => number) | null = null;
    if (scene.wavesOn && wave && this.lastWave) {
      // The phase comes from the field itself, not the document: a render
      // advances the live phase after it finishes (docs/architecture.md rule 5), so the
      // document's percent can be one frame ahead of the heights.
      const percent = (this.lastWave.phi * 100) / (2 * Math.PI);
      const constants = waveConstantsForGrid(
        {
          ...waveParams(scene.document),
          phase: percent,
        },
        grid,
      );
      waveHeightAt = (x, y) => waveAt(x, y, constants);
    }
    const roughness = roughnessTable(
      settings.texture_large_roughness,
      settings.texture_small_roughness,
    );
    const slotRoughness = new Uint8Array(256);
    for (let slot = 0; slot < 256; slot += 1) {
      slotRoughness[slot] = scene.document.colours.slots[slot]?.attributes.roughness ?? 100;
    }
    return {
      grid,
      colorMap: scene.maps?.color ?? null,
      wave,
      wavesOn: scene.wavesOn,
      waveHeightAt,
      // The quad's shadow magnitude and specular terms come from the shade map
      // and the sun (docs/architecture.md rules 8–9); the adaptive mesh is only drawn
      // with the real maps, so the shade map is there whenever this matters.
      shadeMap: scene.maps?.shade ?? null,
      sun: scene.atmosphere.sunDir,
      dx: scene.dx,
      dy: scene.dy,
      verticalScale: scene.verticalScale,
      size: overrides.size ?? settings.fractal_texture_size,
      depthCap: overrides.depthCap ?? settings.fractal_texture_depth,
      roughness,
      horizontalDeformation: settings.horizontal_deformation !== 0,
      dither: settings.dither,
      irregularity: settings.lighting_roughness,
      smoothNoise: overrides.smoothNoise === true,
      smoothShading: overrides.smoothShading === true,
      surface: overrides.surface ?? null,
      slotRoughness,
      zoneLines: {
        minElev: Math.trunc(scene.zoneRange[0] * scene.verticalScale),
        maxElev: Math.trunc(scene.zoneRange[1] * scene.verticalScale),
        treeLine: scene.treeLine,
        snowLine: scene.snowLine,
      },
      valley: {
        effect: settings.valley_effect !== 0,
        width: settings.valley_width,
        strength: settings.valley_strength,
      },
      camera,
      factor: scene.factor,
      maxdim,
      planes,
      clipPlanes: overrides.clipPlanes ?? null,
      renderRange: scene.renderRange,
      bbox: scene.bbox,
      maxTriangles: overrides.maxTriangles,
    };
  }

  /**
   * The tree pass's per-cell gate (terrain.md rule 4, R6): one byte per
   * placement cell (`(w+1)×(h+1)`), built from the same corner metric the
   * terrain builder and the coarse shader use and cached by its inputs. `null`
   * when neither RenderRange nor the bounding box is set — the gate is then
   * inactive and existing frames are pixel-identical.
   */
  private treeCellMask(scene: SceneSnapshot): (CellVisibilityMask & { key: string }) | null {
    const grid = this.grid;
    if (!grid || (scene.renderRange === 0 && scene.bbox[0] === 0)) return null;
    const camera = scene.document.settings.camera_position as Vec3;
    const key = JSON.stringify([
      camera,
      scene.renderRange,
      scene.bbox,
      scene.dx,
      scene.dy,
      scene.verticalScale,
      grid.width,
      grid.height,
    ]);
    if (this.cellMask?.key === key) return this.cellMask;
    const mask = cellVisibilityMask(
      scene.renderRange,
      scene.bbox,
      camera,
      grid,
      scene.dx,
      scene.dy,
      scene.verticalScale,
    );
    this.cellMask = { ...mask, key };
    return this.cellMask;
  }

  /**
   * Frustum, RenderRange and bounding-box culling (terrain.md rule 4); chunk
   * indices.
   *
   * This is only the cheap pre-pass: the renderer culls *cells*, and so do the
   * detail builders and the coarse mesh's fragment gate (`uRenderRange` /
   * `uBBox` in `shaders/terrain.ts`). A chunk survives exactly when it can
   * still hold a cell those tests keep, so dropping one here never changes
   * which cells end up visible: RenderRange uses the AABB's near distance for a
   * far limit and its **far** distance for a near cull (a chunk that straddles a
   * near cull has its nearest point inside the window and cells beyond it), and
   * the box uses the same half-open cell interval as the per-cell gate.
   */
  private visibleChunks(
    mesh: TerrainMesh,
    scene: SceneSnapshot,
    camera: Vec3,
    planes: Float32Array,
  ): number[] {
    const out: number[] = [];
    mesh.chunks.forEach((chunk, index) => {
      if (!aabbInFrustum(planes, chunk.min, chunk.max)) return;
      if (!chunkInRenderRange(scene.renderRange, camera, chunk.min, chunk.max)) return;
      if (
        !chunkInRenderBox(
          scene.bbox,
          chunk.col0,
          chunk.row0,
          chunk.col0 + CHUNK_QUADS,
          chunk.row0 + CHUNK_QUADS,
        )
      ) {
        return;
      }
      out.push(index);
    });
    return out;
  }
}

/**
 * The sun's unit direction from the scene's azimuth/declination.
 */
export function sunDirection(azimuth: number, declination: number): Vec3 {
  const a = (azimuth * Math.PI) / 180;
  const d = (declination * Math.PI) / 180;
  const x = -Math.cos(d) * Math.sin(a);
  const y = Math.cos(d) * Math.cos(a);
  const z = Math.sin(d);
  const length = Math.hypot(x, y, z) || 1;
  return [x / length, y / length, z / length];
}

/** Where the sun/moon discs are placed (well inside the projection's far plane). */
const DISC_DISTANCE = 5e6;

function emptyStats(width: number, height: number): RenderStats {
  return { width, height, chunks: 0, triangles: 0, trees: 0, empty: true };
}

/** An empty sun/moon disc. */
function emptyDisc(): DiscMesh {
  return {
    positions: new Float32Array(0),
    colours: new Float32Array(0),
    uvs: new Float32Array(0),
    triangles: 0,
    centre: [0, 0, 0],
    visible: false,
  };
}

/** A colour slot's RGB as 0..255 integers. */
function slotRgb(document: SceneDocument, slot: number): Rgb {
  const rgb = document.colours.slots[slot]?.rgb ?? [0, 0, 0];
  return [rgb[0], rgb[1], rgb[2]];
}

/** The working-area elevation range (the haze/cloud altitude references). */
function workingElevationRange(grid: TerrainGrid): [number, number] {
  const stride = grid.width + 2;
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  // The working-area minimum ignores 0 and -0x8000 (the sea floor and the
  // "no data" marker), matching the renderer's  and the kernel's
  // `min_max_peak` (`water.rs`); the maximum keeps every value. This is the
  // haze altitude base (`uHazeColour.w`) and the zone picker's lower bound.
  for (let row = 0; row <= grid.height; row += 1) {
    const base = row * stride;
    for (let col = 0; col <= grid.width; col += 1) {
      const value = grid.data[base + col] ?? 0;
      if (value < min && value !== 0 && value > -0x8000) min = value;
      if (value > max) max = value;
    }
  }
  if (min > max) min = max;
  return [Number.isFinite(min) ? min : 0, Number.isFinite(max) ? max : 0];
}

/** Warn once per render path that the detail mesh fell back to coarse chunks. */
function reportDetailFallback(triangles: number, chunks: number): void {
  console.warn(
    `[renderer] detail mesh upload failed (${Math.round(triangles)} triangles); ` +
      `drawing ${chunks} chunk(s) with the coarse terrain mesh`,
  );
}

/**
 * The scene as progressive pass `index` draws it (`progressive.ts`): the
 * camera matrix jittered by the pass's sub-pixel offset and lens point (its
 * culling planes follow, so the tile's detail mesh is built for the moved
 * frustum), and the shadow map's sun moved over the solar disc. Pass 0 is the
 * unjittered scene.
 */
function progressivePassScene(
  scene: SceneSnapshot,
  plan: RenderPlan,
  params: ProgressiveParams,
  index: number,
): SceneSnapshot {
  if (index === 0) return scene;
  const sample = progressiveSample(index);
  const radius = params.aperture / 2;
  const viewProj = jitterViewProjection(scene.viewProj, {
    pixel: sample.pixel,
    frameSide: Math.max(plan.frameWidth, plan.frameHeight),
    factor: scene.factor,
    lens: [sample.lens[0] * radius, sample.lens[1] * radius],
    focus: params.focus,
  });
  return {
    ...scene,
    viewProj,
    planes: frustumPlanes(viewProj),
    shadowSunDir: jitterSunDirection(scene.atmosphere.sunDir, sample.sun),
  };
}

/** The result of a render the caller cancelled before the last tile. */
function cancelledImage(plan: RenderPlan): RenderedImage {
  return { width: plan.width, height: plan.height, rgba: new Uint8Array(0), cancelled: true };
}

/** The result of a finished render, dithered, flared, reduced and overlaid. */
function finishedImage(
  plan: RenderPlan,
  rgba: Uint8Array,
  slots: Uint8Array | null,
): RenderedImage {
  // Dither at the drawn resolution, then reduce: the renderer's span writer
  // dithers each supersample before  averages the 2×2 block.
  const samples = plan.dither
    ? applyDither(rgba, plan.frameWidth, plan.frameHeight, plan.dither)
    : rgba;
  // The flare post-pass runs after the sweep (and its per-span dither) and
  // before the AA reduce ( →  → ).
  if (plan.flare && slots) {
    applyFlare(samples, slots, plan.frameWidth, plan.frameHeight, plan.flare);
  }
  const reduced =
    plan.supersample > 1
      ? downsampleFrame(samples, plan.width, plan.height, plan.supersample, plan.filter)
      : samples;
  return withSlots(overlaidImage(plan, reduced), plan);
}

/**
 * The banded finisher for a tiled render: the same dither and reduce as
 * `finishedImage`, applied per row of tiles into the output-size buffer, so a
 * large supersampled frame is never held whole (`frameReduce.ts`). With flare
 * on, the reducer also streams the material-slot rows through the banded
 * `FlareStream` before the reduce.
 */
function frameReducerFor(plan: RenderPlan): FrameReducer {
  return new FrameReducer({
    width: plan.width,
    height: plan.height,
    factor: plan.supersample,
    filter: plan.filter,
    dither: plan.dither,
    flare: plan.flare,
  });
}

/** The result of a tiled render whose tiles all went through `reducer`. */
function reducedImage(plan: RenderPlan, reducer: FrameReducer): RenderedImage {
  if (!reducer.complete) throw new Error('tiled render: the tiles did not cover the frame');
  return withSlots(overlaidImage(plan, reducer.output), plan);
}

/**
 * The foreground is overlaid after the frame, on the reduced output: placed
 * by `foreground_placement` (offset in output pixels, scale where 1.00 spans
 * the full output), undithered.
 *
 * The alpha channel is the scene-coverage mask the dither reads (0 = only the
 * background wrote the pixel). It has done its job by here, and the result is
 * an opaque picture — the renderer's fourth byte is a palette/material index,
 * not transparency — so the output is forced opaque.
 */
function overlaidImage(plan: RenderPlan, reduced: Uint8Array): RenderedImage {
  const pixels = plan.foreground
    ? compositeForeground(
        reduced,
        plan.width,
        plan.height,
        plan.foreground,
        plan.foregroundPlacement,
      )
    : reduced;
  for (let index = 3; index < pixels.length; index += 4) pixels[index] = 255;
  return { width: plan.width, height: plan.height, rgba: pixels, cancelled: false };
}

/** Attach the collected slot frame to a finished image, when the render keeps one. */
function withSlots(image: RenderedImage, plan: RenderPlan): RenderedImage {
  if (plan.slotFrame) image.slots = plan.slotFrame.output;
  return image;
}

/** GL reads bottom-up; PNG/ImageData is top-down. */
function flipRows(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const stride = width * 4;
  const out = new Uint8Array(rgba.length);
  for (let row = 0; row < height; row += 1) {
    const source = (height - 1 - row) * stride;
    out.set(rgba.subarray(source, source + stride), row * stride);
  }
  return out;
}

/** `flipRows` for the one-byte material-slot frame. */
function flipBytes(bytes: Uint8Array, width: number, height: number): Uint8Array {
  const out = new Uint8Array(bytes.length);
  for (let row = 0; row < height; row += 1) {
    const source = (height - 1 - row) * width;
    out.set(bytes.subarray(source, source + width), row * width);
  }
  return out;
}
