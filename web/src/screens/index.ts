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
  /** One or two sentences for the header's help dialog. */
  description: string;
  /**
   * Heading anchor in `docs/user-guide.md`. The per-screen help links to that
   * section locally; the file is part of the repository, not rehosted.
   */
  guideAnchor: string;
}

export const screenDefinitions: Record<ScreenId, ScreenDefinition> = {
  topo: {
    id: 'topo',
    label: 'Topo',
    component: TopoScreen,
    description:
      'The overhead elevation map with the camera marker, view wedge and target. Zoom with + / = / −, and press C or T to centre on the camera or target.',
    guideAnchor: 'the-topo-map',
  },
  preview: {
    id: 'preview',
    label: 'Preview',
    component: PreviewScreen,
    description:
      'The live 3D view. Right-drag to look around, use WASD/QE to fly, the wheel to move and Shift to go faster.',
    guideAnchor: 'first-run',
  },
  camera: {
    id: 'camera',
    label: 'Camera',
    component: CameraScreen,
    description:
      'Camera position, target, height above ground, bank, heading, pitch and focal-length presets. Heading and pitch follow the camera-to-target direction.',
    guideAnchor: 'camera',
  },
  light: {
    id: 'light',
    label: 'Light',
    component: LightScreen,
    description:
      'Sun azimuth and declination, brightness, contrast, exaggeration, shadows and lighting irregularity.',
    guideAnchor: 'light',
  },
  sky: {
    id: 'sky',
    label: 'Sky',
    component: SkyScreen,
    description:
      'Sky, horizon, haze, clouds, sun, moon and stars. Cloud patterns can be generated, loaded from a .CLD or imported from an image.',
    guideAnchor: 'sky',
  },
  terrain: {
    id: 'terrain',
    label: 'Shading',
    component: TerrainScreen,
    description:
      'The 3D surface detail level with its two roughness gains, horizontal deformation and the Enhanced-only smooth shading, plus the altitude bands, the valley effect, cliffs and strata.',
    guideAnchor: 'shading',
  },
  water: {
    id: 'water',
    label: 'Water',
    component: WaterScreen,
    description: 'Wave length, speed, amplitude, phase and source direction.',
    guideAnchor: 'water',
  },
  tree: {
    id: 'tree',
    label: 'Tree',
    component: TreeScreen,
    description:
      'Tree types, density, size, zone masks and lists, tree detail, 2D/3D mode and leaf/bend options.',
    guideAnchor: 'tree',
  },
  texture: {
    id: 'texture',
    label: 'Texture',
    component: TextureScreen,
    description:
      'Colour blending, Gouraud shading and the texture-map pickers for ground, water, tree, house and sky/sun/moon maps.',
    guideAnchor: 'texture',
  },
  manipulation: {
    id: 'manipulation',
    label: 'Manipulation',
    component: ManipulationScreen,
    description:
      'Local terrain edits: raise/lower, smooth, flatten, set an exact altitude and change the vertical scale. Every edit is undoable.',
    guideAnchor: 'manipulation',
  },
  creation: {
    id: 'creation',
    label: 'Creation',
    component: CreationScreen,
    description:
      'Generate or regenerate the landscape from the fractal settings, apply whole-grid operations such as stretch, smooth, erode and fractalize, and set the landscape size. The 3D surface detail group is on the Shading screen.',
    guideAnchor: 'creation',
  },
  placement: {
    id: 'placement',
    label: 'Objects',
    component: PlacementScreen,
    description:
      'Plant and remove houses and trees, and paint water, beach, road and ground colours cell by cell on the topographic map.',
    guideAnchor: 'placement',
  },
  image: {
    id: 'image',
    label: 'Image',
    component: ImageScreen,
    description:
      'Output width and height, palette depth, antialiasing, Phong highlights, flare, dithering, the redraw policy and overlay images.',
    guideAnchor: 'image',
  },
  'vr-control': {
    id: 'vr-control',
    label: 'VR Control',
    component: VrControlScreen,
    description:
      'Reserved for the renderer’s VR and stereo controls. This port does not implement them.',
    guideAnchor: 'view-screens',
  },
  path: {
    id: 'path',
    label: 'Path',
    component: PathScreen,
    description:
      'Camera path control nodes, vehicle presets, open or closed loops, speed, node targets and roll, plus the altitude strip.',
    guideAnchor: 'path',
  },
  animation: {
    id: 'animation',
    label: 'Animation',
    component: AnimationScreen,
    description:
      'Render the camera path to a numbered PNG/JPEG/BMP/Targa series or a WebM/MP4 video, with a cancellable progress dialog.',
    guideAnchor: 'animation',
  },
  display: {
    id: 'display',
    label: 'Display',
    component: DisplayScreen,
    description:
      'Reserved for display and colour-depth options. This port folds those settings into the Image and Texture screens.',
    guideAnchor: 'view-screens',
  },
  render: {
    id: 'render',
    label: 'Render',
    component: RenderScreen,
    description:
      'Produce a full-size still image with the current camera and image settings. The result opens in the Image window.',
    guideAnchor: 'first-run',
  },
};

/**
 * The user-guide link for a screen: a heading anchor in `guide.html`, the page
 * the build (and the dev server) renders from `docs/user-guide.md`.
 */
export function screenGuideHref(id: ScreenId): string {
  return `guide.html#${screenDefinitions[id].guideAnchor}`;
}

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
