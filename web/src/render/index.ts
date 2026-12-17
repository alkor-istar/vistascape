/**
 * The WebGL2 renderer (docs/architecture.md §5): camera/projection maths, the
 * chunked terrain mesh, the height-tile texture, the preview loop and the
 * final-render path.
 *
 * `Renderer` is the message-style API (`setScene` / `render` / `renderImage`);
 * `Preview` owns the canvas loop, render-on-demand and dynamic resolution.
 * Screens never touch WebGL directly — the viewport does.
 */
export {
  aabbInFrustum,
  cameraFrame,
  factorFromFovDegrees,
  focalMmFromFactor,
  fovDegreesFromFactor,
  frustumPlanes,
  integerFrame,
  lensFactorFromMm,
  pixelRay,
  projectPoint,
  projectionMatrix,
  viewMatrix,
  viewProjection,
  withIntegerFrame,
  type CameraFrame,
  type IntegerFrame,
  type Mat4,
  type ProjectedPoint,
  type Ray,
  type Vec3,
} from './camera';
export { frameFromRgba, rgbaToPngDataUrl, type RenderedFrame } from './final';
export {
  DEFAULT_ENHANCED_FEATURES,
  currentFeatures,
  currentRenderMode,
  featureDefines,
  resolveFeatures,
  type EnhancedFeatureId,
  type FeatureFlags,
} from './features';
export {
  axesFromKeys,
  dollyPatch,
  dollyToPointPatch,
  flyPatch,
  focusPatch,
  frameAllPatch,
  lookPatch,
  orbitPatch,
  panPatch,
  sunMarker,
  viewBasis,
  type SunMarker,
  type TerrainExtent,
} from './navigation';
export { pickTerrain, type PickHit } from './pick';
export {
  getLookOverride,
  setLookOverride,
  subscribeLookOverride,
  withLookInstalled,
  withLookOverride,
} from './lookOverride';
export {
  clearTrackOverride,
  getTrackOverride,
  setTrackFrame,
  subscribeTrackOverride,
  withTrackOverride,
} from './trackOverride';
export {
  getPreviewLightOverride,
  setPreviewLightOverride,
  subscribePreviewLightOverride,
  type PreviewLightOverride,
} from './previewLight';
export {
  getPreviewCameraOverride,
  setPreviewCameraOverride,
  subscribePreviewCameraOverride,
  withPreviewCameraOverride,
  type PreviewCameraOverride,
} from './previewCamera';
export {
  Preview,
  REDUCED_SCALE,
  TARGET_FPS,
  type PreviewOptions,
  type PreviewStats,
} from './preview';
export { inRenderRange } from './renderRange';
export {
  Renderer,
  sunDirection,
  type RenderMode,
  type RenderRequest,
  type RenderStats,
} from './renderer';
export { CHUNK_QUADS, chunkCounts, buildChunkIndices, type TerrainChunk } from './terrainMesh';
export { HEIGHT_TILE_SIZE, diffGridRect, fullGridRect, type GridRect } from './heightTexture';
