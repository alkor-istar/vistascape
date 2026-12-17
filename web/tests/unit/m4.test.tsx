import { fireEvent, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';

import { directionOffset, pickDirection } from '@/app/ui/PolarPicker';
import {
  exposureGain,
  hazeLit,
  lightCoefficients,
  referenceShade,
  rgbToHsv,
} from '@/render/lighting';
import {
  getColorMaps,
  resetColorMaps,
  setColorMapsKernel,
  whenColorMapsSettled,
  type ColorMapsKernel,
} from '@/scene/colorMaps';
import { createDefaultDocument } from '@/scene/document';
import { resetMaterialUi } from '@/scene/materialUiState';
import { useSceneStore } from '@/scene/store';
import { TREE_INSTANCE_STRIDE } from '@/scene/treeLayer';
import { useUiStore } from '@/scene/uiState';
import {
  generateTerrain,
  resetTerrainRuntime,
  setTerrainKernel,
  whenTerrainSettled,
} from '@/scene/terrainRuntime';
import type { TerrainGrid, TerrainKernel } from '@/scene/terrain';
import { LightScreen } from '@/screens/LightScreen';
import { MaterialsPanel } from '@/screens/materials/MaterialEditor';
import { TerrainScreen } from '@/screens/TerrainScreen';
import { strataAngles, strataVector } from '@/screens/terrain/strataDirection';

import { renderWithTheme } from './helpers';

afterEach(() => {
  setTerrainKernel(null);
  setColorMapsKernel(null);
  useSceneStore.getState().replaceDocument(createDefaultDocument());
  resetTerrainRuntime();
  resetColorMaps();
  useUiStore.getState().setPlacement('none');
});

describe('lighting maths (docs/architecture.md)', () => {
  it('splits white light into sun 237 / ambient 17 at contrast 192', () => {
    const coefficients = lightCoefficients([255, 255, 255], [255, 255, 255], 192);
    expect(coefficients.sun).toEqual([237, 237, 237]);
    expect(coefficients.ambient).toEqual([17, 17, 17]);
  });

  it('keeps only hue and saturation of the light colours', () => {
    // A dark red sun still tints: its value is forced to 255 first.
    const coefficients = lightCoefficients([64, 0, 0], [255, 255, 255], 192);
    expect(coefficients.sun[0]).toBe(237);
    expect(coefficients.sun[1]).toBe(0);
    expect(coefficients.sun[2]).toBe(0);
  });

  it('computes the reference shade and gain of the doc', () => {
    expect(referenceShade(45, 192, false)).toBe(181);
    expect(exposureGain(128, true, 181)).toBe(200);
    expect(exposureGain(128, false, 181)).toBe(176);
    expect(exposureGain(96, true, 181)).toBe(136);
    expect(exposureGain(192, true, 181)).toBe(328);
    expect(referenceShade(45, 0, false)).toBe(255);
  });

  it('lights the haze colour at shade 256', () => {
    expect(hazeLit([152, 152, 152], [237, 237, 237], [17, 17, 17])).toEqual([150, 150, 150]);
  });

  it('round-trips RGB through HSV', () => {
    expect(rgbToHsv(255, 0, 0)).toEqual([0, 255, 255]);
    expect(rgbToHsv(0, 255, 0)).toEqual([85, 255, 255]);
  });
});

describe('polar picker (features/light.md)', () => {
  it('maps the centre to straight up and the rim to the horizon', () => {
    expect(pickDirection(0, 0)).toEqual({ declination: 90, azimuth: 0 });
    const rim = pickDirection(0, -60);
    expect(rim.declination).toBe(0);
    expect(rim.azimuth).toBe(0);
  });

  it('puts east at negative azimuth and west positive', () => {
    expect(pickDirection(60, 0).azimuth).toBe(-90);
    expect(pickDirection(-60, 0).azimuth).toBe(90);
    expect(pickDirection(0, -60).azimuth).toBe(0);
    // Due south is ±180; atan2 gives −180 for the exact axis.
    expect(Math.abs(pickDirection(0, 60).azimuth)).toBe(180);
  });

  it('draws the current direction back at the picked offset', () => {
    const [dx, dy] = directionOffset(45, -90);
    expect(dx).toBeGreaterThan(0);
    expect(Math.abs(dy)).toBeLessThan(1e-9);
    const picked = pickDirection(dx, dy);
    expect(picked.declination).toBe(45);
    expect(picked.azimuth).toBe(-90);
  });
});

describe('strata direction', () => {
  it('stores the unit vector from the integer pick', () => {
    const up = strataVector(90, 0);
    expect(up[0]).toBeCloseTo(0, 9);
    expect(up[1]).toBeCloseTo(0, 9);
    expect(up[2]).toBeCloseTo(1, 9);
    const [x, y, z] = strataVector(45, 0);
    expect(x).toBeCloseTo(0, 6);
    expect(y).toBeCloseTo(Math.SQRT1_2, 6);
    expect(z).toBeCloseTo(Math.SQRT1_2, 6);
  });

  it('recovers the angles from a stored vector', () => {
    for (const [declination, azimuth] of [
      [90, 0],
      [45, 0],
      [30, 135],
      [60, -45],
    ] as const) {
      const angles = strataAngles(strataVector(declination, azimuth));
      expect(angles.declination).toBe(declination);
      expect(angles.azimuth).toBe(azimuth);
    }
  });
});

describe('Light screen', () => {
  it('applies the N/W/S/E presets at 45 degrees', async () => {
    const user = userEvent.setup();
    renderWithTheme(<LightScreen />);
    await user.click(screen.getByRole('button', { name: 'W' }));
    const settings = useSceneStore.getState().document.settings;
    expect(settings.sun_declination).toBe(45);
    expect(settings.sun_azimuth).toBe(90);
  });

  it('toggles shadows and exaggeration and edits contrast', async () => {
    const user = userEvent.setup();
    renderWithTheme(<LightScreen />);
    await user.click(screen.getAllByLabelText('On')[0]!);
    expect(useSceneStore.getState().document.settings.shadows).toBe(0);
    const contrast = screen.getByLabelText('Contrast value');
    await user.clear(contrast);
    await user.type(contrast, '96{Enter}');
    expect(useSceneStore.getState().document.settings.contrast).toBe(96);
  });

  it('shows the auto-exposure gain and opens the Materials panel on the sky role', async () => {
    const user = userEvent.setup();
    resetMaterialUi();
    renderWithTheme(
      <>
        <LightScreen />
        <MaterialsPanel />
      </>,
    );
    expect(screen.getByText(/reference shade 181, gain 200/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Colors…' }));
    expect(screen.getByRole('dialog', { name: 'Materials' })).toBeInTheDocument();
    // The colour names come from the lazily loaded catalog chunk.
    expect(await screen.findByRole('option', { name: /^sky_haze \(/ })).toBeInTheDocument();
    resetMaterialUi();
  });

  it('writes a slot colour from the Materials panel', async () => {
    const user = userEvent.setup();
    resetMaterialUi();
    renderWithTheme(
      <>
        <LightScreen />
        <MaterialsPanel />
      </>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Colors…' }));
    await user.click(await screen.findByRole('option', { name: /^sky_haze \(/ }));
    const hex = screen.getByRole('textbox', { name: 'sky_haze hex' });
    await user.clear(hex);
    await user.type(hex, '#123456');
    expect(useSceneStore.getState().document.colours.slots[25]?.rgb).toEqual([0x12, 0x34, 0x56]);
    resetMaterialUi();
  });
});

describe('Terrain screen', () => {
  it('edits the tree line and the strata mode', async () => {
    const user = userEvent.setup();
    renderWithTheme(<TerrainScreen />);
    const treeLine = screen.getByLabelText('Tree line');
    await user.clear(treeLine);
    await user.type(treeLine, '1200{Enter}');
    expect(useSceneStore.getState().document.settings.tree_line).toBe(1200);
    await user.click(screen.getByLabelText('Stratified cliffs'));
    expect(useSceneStore.getState().document.settings.cliff_strata).toBe(2);
  });

  it('arms the tree/snow line map placement', async () => {
    const user = userEvent.setup();
    renderWithTheme(<TerrainScreen />);
    const buttons = screen.getAllByRole('button', { name: 'Set from map' });
    await user.click(buttons[0]!);
    expect(useUiStore.getState().placement).toBe('tree-line');
    // Arming does not edit the line; the map click does.
    expect(useSceneStore.getState().document.settings.tree_line).toBe(908);
    await user.click(buttons[1]!);
    expect(useUiStore.getState().placement).toBe('snow-line');
    await user.click(buttons[1]!);
    expect(useUiStore.getState().placement).toBe('none');
  });
});

/** A terrain kernel whose grid is a fixed 8×8 ramp. */
function fakeTerrainKernel(): TerrainKernel {
  return {
    async generate(): Promise<TerrainGrid> {
      const data = new Int16Array(10 * 10);
      for (let i = 0; i < data.length; i += 1) data[i] = i * 10;
      return { width: 8, height: 8, data };
    },
    async applyEdit(current: TerrainGrid): Promise<TerrainGrid> {
      return current;
    },
  };
}

/** A colour-maps kernel that counts which precompute was requested. */
function fakeMapsKernel(): ColorMapsKernel & { colors: number; shades: number } {
  const kernel = {
    colors: 0,
    shades: 0,
    async colorMap(grid: TerrainGrid): Promise<Uint8Array> {
      kernel.colors += 1;
      return new Uint8Array((grid.width + 2) * (grid.height + 2));
    },
    async shadeMap(grid: TerrainGrid): Promise<Uint16Array> {
      kernel.shades += 1;
      return new Uint16Array((grid.width + 2) * (grid.height + 2));
    },
    async strataPattern(): Promise<Uint8Array> {
      return new Uint8Array(256);
    },
    async treePlacement(grid: TerrainGrid): Promise<Uint8Array> {
      return new Uint8Array((grid.width + 1) * (grid.height + 1));
    },
    async treeInstances(): Promise<Float32Array> {
      return new Float32Array(0);
    },
    async treeTemplates(): Promise<Float32Array> {
      return new Float32Array([1, 0]);
    },
    async houseInstances(): Promise<Float32Array> {
      return new Float32Array(0);
    },
    async houseTemplates(): Promise<Float32Array> {
      return new Float32Array([1, 0]);
    },
  };
  return kernel;
}

describe('colour/shade map staleness', () => {
  async function ready(): Promise<ColorMapsKernel & { colors: number; shades: number }> {
    setTerrainKernel(fakeTerrainKernel());
    const kernel = fakeMapsKernel();
    setColorMapsKernel(kernel);
    generateTerrain();
    await whenTerrainSettled();
    await whenColorMapsSettled();
    return kernel;
  }

  it('computes both maps once for a new grid', async () => {
    const kernel = await ready();
    expect(kernel.colors).toBe(1);
    expect(kernel.shades).toBe(1);
    expect(getColorMaps().maps).not.toBeNull();
  });

  it('recomputes only the colour map for a colouring parameter', async () => {
    const kernel = await ready();
    useSceneStore.getState().update((draft) => {
      draft.settings.tree_line = 500;
    });
    await whenColorMapsSettled();
    expect(kernel.colors).toBe(2);
    expect(kernel.shades).toBe(1);
  });

  it('recomputes only the shade map for a light parameter', async () => {
    const kernel = await ready();
    useSceneStore.getState().update((draft) => {
      draft.settings.sun_declination = 30;
    });
    await whenColorMapsSettled();
    expect(kernel.colors).toBe(1);
    expect(kernel.shades).toBe(2);
  });

  it('reuses both when nothing relevant changed', async () => {
    const kernel = await ready();
    useSceneStore.getState().update((draft) => {
      draft.settings.camera_position = [100, 0, 100];
    });
    await whenColorMapsSettled();
    expect(kernel.colors).toBe(1);
    expect(kernel.shades).toBe(1);
  });
});

/**
 * The M6 × M7 seam: the water overlay feeds the colour map, the tree placement
 * reads that colour map, and the tree stamp lands in the shade map. Neither
 * milestone could test this alone, so the merge adds it here.
 */
describe('water overlay and trees together', () => {
  const STRIDE = TREE_INSTANCE_STRIDE;

  function fakeTerrainKernelWithSea(): TerrainKernel {
    return {
      async generate(): Promise<TerrainGrid> {
        const data = new Int16Array(10 * 10);
        for (let i = 0; i < data.length; i += 1) data[i] = i * 10;
        return { width: 8, height: 8, data };
      },
      async applyEdit(current: TerrainGrid): Promise<TerrainGrid> {
        return current;
      },
      // The sea edit: heights shifted down, one water slot per sample.
      async seaLevel(grid: TerrainGrid, sea: number) {
        const heights = new Int16Array(grid.data.length);
        for (let i = 0; i < heights.length; i += 1) heights[i] = grid.data[i]! - sea;
        const slots = new Uint8Array((grid.width + 2) * (grid.height + 2));
        slots.fill(0x33);
        return { heights, slots };
      },
    };
  }

  function recordedKernel() {
    const calls = {
      colors: 0,
      shades: 0,
      placements: 0,
      overlay: null as Uint8Array | undefined | null,
      placementColorMap: null as Uint8Array | null,
      shadeCodes: null as Uint8Array | undefined | null,
    };
    const color = new Uint8Array(10 * 10).fill(0x22);
    const codes = new Uint8Array(9 * 9).fill(0x23);
    const kernel: ColorMapsKernel = {
      async colorMap(_grid, _params, overlay) {
        calls.colors += 1;
        calls.overlay = overlay;
        return color;
      },
      async shadeMap(_grid, _params, treeCodes) {
        calls.shades += 1;
        calls.shadeCodes = treeCodes;
        return new Uint16Array(10 * 10);
      },
      async houseInstances() {
        return new Float32Array(0);
      },
      async houseTemplates() {
        return new Float32Array([1, 0]);
      },
      async strataPattern() {
        return new Uint8Array(256);
      },
      async treePlacement(_grid, colorMap) {
        calls.placements += 1;
        calls.placementColorMap = colorMap;
        return codes;
      },
      async treeInstances() {
        return new Float32Array(STRIDE);
      },
      async treeTemplates() {
        return new Float32Array([1, 0]);
      },
    };
    return { kernel, calls, color, codes };
  }

  async function ready() {
    setTerrainKernel(fakeTerrainKernelWithSea());
    const recorded = recordedKernel();
    setColorMapsKernel(recorded.kernel);
    useSceneStore.getState().update((draft) => {
      draft.settings.trees = 1;
      draft.settings.sea_level = 500;
    });
    generateTerrain();
    await whenTerrainSettled();
    await whenColorMapsSettled();
    return recorded;
  }

  it('hands the sea-level slots to the colour map and its result to placement', async () => {
    const { calls, color, codes } = await ready();
    expect(calls.overlay).toBeInstanceOf(Uint8Array);
    expect(calls.overlay!.every((slot) => slot === 0x33)).toBe(true);
    // The placement reads the *overlaid* colour map, not a fresh one.
    expect(calls.placementColorMap).toBe(color);
    // The stamp reads the placement codes.
    expect(calls.shadeCodes).toBe(codes);
  });

  it('re-colours and re-places when the sea level moves', async () => {
    const { calls } = await ready();
    const colors = calls.colors;
    const placements = calls.placements;
    useSceneStore.getState().update((draft) => {
      draft.settings.sea_level = 900;
    });
    // The sea level re-derives the grid (a new overlay), then the maps follow.
    await whenTerrainSettled();
    await whenColorMapsSettled();
    expect(calls.colors).toBe(colors + 1);
    expect(calls.placements).toBe(placements + 1);
  });
});
