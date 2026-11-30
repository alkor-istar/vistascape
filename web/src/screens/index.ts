import type { ComponentType } from 'react';

import { AnimationScreen } from './AnimationScreen';
import { CameraScreen } from './CameraScreen';
import { CreationScreen } from './CreationScreen';
import { DisplayScreen } from './DisplayScreen';
import { ImageScreen } from './ImageScreen';
import { LightScreen } from './LightScreen';
import { ManipulationScreen } from './ManipulationScreen';
import { PathScreen } from './PathScreen';
import { PlacementScreen } from './PlacementScreen';
import { PreviewScreen } from './PreviewScreen';
import { RenderScreen } from './RenderScreen';
import { SkyScreen } from './SkyScreen';
import { TerrainScreen } from './TerrainScreen';
import { TextureScreen } from './TextureScreen';
import { TopoScreen } from './TopoScreen';
import { TreeScreen } from './TreeScreen';
import { VrControlScreen } from './VrControlScreen';
import { WaterScreen } from './WaterScreen';

/**
 * The renderer's 18 Select-panel screens (docs/user-guide.md).
 * Five of them are not in the right column: Topo/Preview are the workspace
 * panels, Render is a toolbar button, Display and VR Control are dropped
 * (port-plan §6). The Render page group is named after that button; it does
 * not contain the Render screen.
 */
export type ScreenId =
  | 'topo'
  | 'preview'
  | 'camera'
  | 'light'
  | 'sky'
  | 'terrain'
  | 'water'
  | 'tree'
  | 'texture'
  | 'manipulation'
  | 'creation'
  | 'placement'
  | 'image'
  | 'vr-control'
  | 'path'
  | 'animation'
  | 'display'
  | 'render';

export interface ScreenDefinition {
  id: ScreenId;
  label: string;
  component: ComponentType;
}

export const screenDefinitions: Record<ScreenId, ScreenDefinition> = {
  topo: { id: 'topo', label: 'Topo', component: TopoScreen },
  preview: { id: 'preview', label: 'Preview', component: PreviewScreen },
  camera: { id: 'camera', label: 'Camera', component: CameraScreen },
  light: { id: 'light', label: 'Light', component: LightScreen },
  sky: { id: 'sky', label: 'Sky', component: SkyScreen },
  terrain: { id: 'terrain', label: 'Mountains', component: TerrainScreen },
  water: { id: 'water', label: 'Water', component: WaterScreen },
  tree: { id: 'tree', label: 'Tree', component: TreeScreen },
  texture: { id: 'texture', label: 'Texture', component: TextureScreen },
  manipulation: { id: 'manipulation', label: 'Manipulation', component: ManipulationScreen },
  creation: { id: 'creation', label: 'Creation', component: CreationScreen },
  placement: { id: 'placement', label: 'Objects', component: PlacementScreen },
  image: { id: 'image', label: 'Image', component: ImageScreen },
  'vr-control': { id: 'vr-control', label: 'VR Control', component: VrControlScreen },
  path: { id: 'path', label: 'Path', component: PathScreen },
  animation: { id: 'animation', label: 'Animation', component: AnimationScreen },
  display: { id: 'display', label: 'Display', component: DisplayScreen },
  render: { id: 'render', label: 'Render', component: RenderScreen },
};

export interface ScreenGroup {
  id: string;
  label: string;
  screens: readonly ScreenId[];
}

/** Right-column page groups (port-plan §6 "Screens → panels"). */
export const screenGroups: readonly ScreenGroup[] = [
  { id: 'terrain', label: 'Terrain', screens: ['creation', 'manipulation', 'terrain', 'water'] },
  {
    id: 'landscape',
    label: 'Landscape',
    screens: ['tree', 'texture', 'light', 'sky', 'placement'],
  },
  { id: 'render', label: 'Render', screens: ['camera', 'image', 'path', 'animation'] },
];

/** Every screen that appears as an accordion section, in page order. */
export const groupedScreenIds: readonly ScreenId[] = screenGroups.flatMap((group) => group.screens);

export const defaultScreenId: ScreenId = 'creation';

export function isGroupedScreen(id: ScreenId): boolean {
  return groupedScreenIds.includes(id);
}
