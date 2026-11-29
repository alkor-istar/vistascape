/**
 * The topo map (docs/user-guide.md): the canvas component plus the pure
 * pieces it is built from — the view transform, the hypsometric shading and the
 * click placement.
 */
export { BoundingBoxFields } from './BoundingBoxFields';
export { MAP_BACKGROUND, drawTopoMap, type TopoDrawState } from './drawMap';
export {
  buildMapImage,
  hypsometricColor,
  sunDirection,
  type MapImage,
  type MapShading,
} from './hypsometric';
export { MapButton } from './MapButton';
export {
  MAX_ZOOM,
  MIN_ZOOM,
  ZOOM_STEP,
  centreView,
  clampView,
  clipRayToRect,
  fitView,
  fovSegments,
  imageRectFor,
  panBy,
  pixelToWorld,
  pixelsPerMetre,
  worldAtPixel,
  worldRectFor,
  worldToPixel,
  zoomAt,
  type CanvasSize,
  type MapView,
  type Point,
  type Segment,
  type WorldRect,
} from './mapView';
export {
  applyPlacement,
  applyWaterClick,
  cellUnder,
  clearAllRoads,
  deleteSelection,
  eraseAllObjects,
  isObjectTool,
  placementPatch,
  placementPosition,
  type ObjectToolTarget,
  type PlacementTarget,
} from './placement';
export {
  autoPlacementOrigin,
  cancelLandscapePlacement,
  compositeColormapWords,
  compositeTerrainGrid,
  getLandscapePlacementRequest,
  placeImportedLandscape,
  placementCellRect,
  placementFits,
  requestLandscapePlacement,
  resolveLandscapePlacement,
  snapPlacementOrigin,
  useLandscapePlacementRequest,
  type CellRect,
  type LandscapePlacementRequest,
  type PlaceImportedInput,
} from './manualPlacement';
export {
  addPathNodeAt,
  movePathNode,
  nearestPathNodeIndex,
  removePathNodeAt,
  selectPathNode,
} from './pathTools';
export { TopoMapView, type TopoMapViewProps } from './TopoMapView';
export { WaterToolPrompts } from './WaterToolPrompts';
