/**
 * Camera screen (M3 step 9) against docs/user-guide.md/camera.md: the derived
 * heading/pitch/distance readouts and the edits that stand in for them, the
 * axis locks, the height re-placement and the lens presets.
 *
 * The edit logic is pure (`screens/camera/edits.ts`), so most cases need no
 * store at all; the rendering cases drive the real screen against the app
 * store, which is reset after each test the way the terrain screens do.
 */
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';

import { CameraScreen } from '@/screens/CameraScreen';
import {
  cameraReadout,
  coalesceKey,
  formatFov,
  isPresetLens,
  withAutoExposure,
  withBank,
  withCameraAxis,
  withCameraDistance,
  withCameraHeight,
  withFocalMm,
  withHeadingPitch,
  withLock,
  withTargetAxis,
  type CameraField,
  type SettingsPatch,
} from '@/screens/camera/edits';
import {
  focalMmToFactor,
  headingPitchFrom,
  targetFromHeadingPitch,
  viewDistance,
  type Vec3,
} from '@/scene/derived';
import { createDefaultDocument, defaultSettings } from '@/scene/document';
import type { SceneSettings } from '@/scene/schema.gen';
import { createSceneStore, useSceneStore } from '@/scene/store';
import type { TerrainGrid } from '@/scene/terrain';
import {
  generateTerrain,
  resetTerrainRuntime,
  setTerrainKernel,
  whenTerrainSettled,
} from '@/scene/terrainRuntime';
import { useUiStore } from '@/scene/uiState';

import { renderWithTheme } from './helpers';

/** A flat 4×4 grid (6×6 samples) — enough for `elevationAt` to answer. */
function flatGrid(elevation: number): TerrainGrid {
  return { width: 4, height: 4, data: new Int16Array(6 * 6).fill(elevation) };
}

/** A 2×2 grid whose north row is 100 m higher (S12's cell max). */
function slopedGrid(): TerrainGrid {
  const width = 2;
  const height = 2;
  const stride = width + 2;
  const data = new Int16Array(stride * stride);
  for (let row = 0; row <= height; row += 1) {
    for (let col = 0; col <= width; col += 1) data[row * stride + col] = row * 100;
  }
  return { width, height, data };
}

/** The kernel stand-in the terrain runtime needs before it can derive a grid. */
function flatKernel(elevation: number) {
  return {
    async generate(): Promise<TerrainGrid> {
      return flatGrid(elevation);
    },
    async applyEdit(current: TerrainGrid): Promise<TerrainGrid> {
      return current;
    },
  };
}

function withCamera(settings: SceneSettings, camera: Vec3): SceneSettings {
  return { ...settings, camera_position: camera };
}

afterEach(() => {
  setTerrainKernel(null);
  useSceneStore.getState().replaceDocument(createDefaultDocument());
  resetTerrainRuntime();
  useUiStore.getState().setPlacement('none');
});

describe('camera edits', () => {
  it('re-aims the target at the stored distance when heading is edited', () => {
    const settings = defaultSettings();
    const distance = viewDistance(settings.camera_position, settings.target_position);

    const patch = withHeadingPitch(settings, { heading: 30 });

    // The camera does not move; the target is placed on the new view ray.
    expect(patch.camera_position).toEqual(settings.camera_position);
    const expected = targetFromHeadingPitch(settings.camera_position, 30, settings.pitch, distance);
    expect(patch.target_position?.[0]).toBeCloseTo(expected[0], 6);
    expect(patch.target_position?.[1]).toBeCloseTo(expected[1], 6);
    expect(patch.target_position?.[2]).toBeCloseTo(expected[2], 6);
    expect(patch.heading).toBe(30);
  });

  it('re-aims the target when pitch is edited and leaves the camera fixed', () => {
    const settings = defaultSettings();
    const patch = withHeadingPitch(settings, { pitch: 10 });

    expect(patch.camera_position).toEqual(settings.camera_position);
    expect(patch.pitch).toBe(10);
    expect(patch.heading).toBe(settings.heading);
    // Looking up from the same spot: the target rises above the camera.
    expect(patch.target_position?.[2]).toBeGreaterThan(settings.camera_position[2]);
  });

  it('wraps heading mod 360 and keeps pitch inside the asin range', () => {
    const settings = defaultSettings();
    expect(withHeadingPitch(settings, { heading: 190 }).heading).toBe(-170);
    expect(withHeadingPitch(settings, { heading: 360 }).heading).toBe(0);
    expect(withHeadingPitch(settings, { pitch: 200 }).pitch).toBe(90);
    expect(withHeadingPitch(settings, { pitch: -200 }).pitch).toBe(-90);
  });

  it('moves only the camera along the view line when the distance is edited', () => {
    const settings = defaultSettings();
    const before = headingPitchFrom(settings.camera_position, settings.target_position);

    const patch = withCameraDistance(settings, 1000);
    const camera = patch.camera_position as Vec3;

    expect(patch.target_position).toEqual(settings.target_position);
    // The view direction is preserved, so heading and pitch do not change.
    const after = headingPitchFrom(camera, settings.target_position);
    expect(after.heading).toBeCloseTo(before.heading, 6);
    expect(after.pitch).toBeCloseTo(before.pitch, 6);
    // The startup camera has no fraction, so the typed distance is exact.
    expect(viewDistance(camera, settings.target_position)).toBeCloseTo(1000, 6);
  });

  it('carries the sub-integer part of the old camera over', () => {
    // camera.md "Editing distance": camera := target − D·û_int +
    // (camera − round(camera)); the direction comes from the rounded camera.
    const settings = withCamera(defaultSettings(), [3840.25, 0.5, 3505.75]);
    const target = settings.target_position;
    const rounded: Vec3 = [
      Math.round(settings.camera_position[0]),
      Math.round(settings.camera_position[1]),
      Math.round(settings.camera_position[2]),
    ];
    const delta: Vec3 = [target[0] - rounded[0], target[1] - rounded[1], target[2] - rounded[2]];
    const length = Math.hypot(delta[0], delta[1], delta[2]);

    const camera = withCameraDistance(settings, 1000).camera_position as Vec3;

    for (const axis of [0, 1, 2] as const) {
      const expected =
        target[axis] -
        (1000 * delta[axis]) / length +
        (settings.camera_position[axis] - rounded[axis]);
      expect(camera[axis]).toBeCloseTo(expected, 6);
    }
    // The carried fraction keeps the new distance within rounding distance of
    // the typed value instead of exactly on it.
    expect(Math.abs(viewDistance(camera, target) - 1000)).toBeLessThan(2);
  });

  it('re-places the camera on the terrain when the height is edited', () => {
    const settings = defaultSettings();
    const patch = withCameraHeight(settings, 250, flatGrid(120), 30, 30);

    expect(patch.camera_height).toBe(250);
    expect(patch.camera_position?.[0]).toBe(settings.camera_position[0]);
    expect(patch.camera_position?.[1]).toBe(settings.camera_position[1]);
    expect(patch.camera_position?.[2]).toBe(120 + 250);
  });

  it('uses the cell maximum, not the node, when the height is edited (S12)', () => {
    const settings: SceneSettings = { ...defaultSettings(), camera_position: [30, 0, 0] };
    const patch = withCameraHeight(settings, 120, slopedGrid(), 30, 30);
    // The camera's node is at 0 m, its cell's north corners at 100 m: the
    // renderer re-places at max(0, 0, 100, 100) + Height.
    expect(patch.camera_height).toBe(120);
    expect(patch.camera_position).toEqual([30, 0, 220]);
  });

  it('samples the cell maximum in world metres at a non-1 vertical scale (T17)', () => {
    const settings: SceneSettings = {
      ...defaultSettings(),
      camera_position: [30, 0, 0],
      vertical_scale: 0.5,
    };
    const patch = withCameraHeight(settings, 100, slopedGrid(), 30, 30);
    // Raw cell max 100 m → 50 m at scale 0.5; Height is a world offset.
    expect(patch.camera_height).toBe(100);
    expect(patch.camera_position).toEqual([30, 0, 150]);
  });

  it('ignores a camera or target edit on a locked axis', () => {
    const settings: SceneSettings = { ...defaultSettings(), camera_locks: [1, 0, 0] };

    expect(withCameraAxis(settings, 0, 5000)).toEqual({});
    expect(withTargetAxis(settings, 0, 5000)).toEqual({});

    // A free axis still moves, and the locked X keeps camera and target apart.
    const patch = withCameraAxis(settings, 1, 100);
    expect(patch.camera_position?.[0]).toBe(settings.camera_position[0]);
    expect(patch.camera_position?.[1]).toBe(100);
    expect(patch.target_position?.[0]).toBe(settings.target_position[0]);
  });

  it('clamps the focal length to 1…30000 mm and stores the lens factor', () => {
    const settings = defaultSettings();

    expect(withFocalMm(0).focal_length).toBe(focalMmToFactor(1));
    expect(withFocalMm(-5).focal_length).toBe(focalMmToFactor(1));
    expect(withFocalMm(40000).focal_length).toBe(focalMmToFactor(30000));
    expect(withFocalMm(16.5).focal_length).toBe(focalMmToFactor(16));
    expect(withFocalMm(50).focal_length).toBe(focalMmToFactor(50));

    // The Wide/Zoom presets are idempotent setters, and the pressed look is
    // derived from the stored factor (camera.md "Focal length and lens").
    const wide: SceneSettings = { ...settings, ...withFocalMm(16) };
    const zoom: SceneSettings = { ...settings, ...withFocalMm(32) };
    expect(isPresetLens(wide, 16)).toBe(true);
    expect(isPresetLens(wide, 32)).toBe(false);
    expect(isPresetLens(zoom, 32)).toBe(true);
    expect(isPresetLens(settings, 16)).toBe(false);
    expect(isPresetLens(settings, 32)).toBe(true); // the startup lens is 32 mm
  });

  it('truncates the readouts and derives the FOV from the stored factor', () => {
    const settings = defaultSettings();
    const readout = cameraReadout(settings);

    expect(readout.heading).toBe(0);
    expect(readout.pitch).toBe(-29); // stored −29.797882
    expect(readout.distance).toBe(4425); // trunc 4425.47
    expect(readout.focalMm).toBe(32);
    expect(formatFov(readout.fov)).toBe('53.1°');
  });

  it('commits each patch as one undoable store step', () => {
    // The screen's commit path: a field's coalesce key merges a run of edits in
    // that field, while a discrete action (lock, toggle) starts a new step.
    const store = createSceneStore();
    const apply = (patch: SettingsPatch, field?: CameraField): void => {
      store.getState().update(
        (draft) => {
          Object.assign(draft.settings, patch);
        },
        { coalesce: field === undefined ? undefined : coalesceKey(field) },
      );
    };

    apply(withBank(12), 'bank');
    apply(withBank(13), 'bank');
    expect(store.getState().past).toHaveLength(1);

    apply(withLock(store.getState().document.settings, 0, true));
    apply(withAutoExposure(false));

    expect(store.getState().document.settings.bank).toBe(13);
    expect(store.getState().document.settings.camera_locks[0]).toBe(1);
    expect(store.getState().document.settings.auto_exposure).toBe(0);
    expect(store.getState().past).toHaveLength(3);

    store.getState().undo();
    expect(store.getState().document.settings.auto_exposure).toBe(1);
    store.getState().undo();
    expect(store.getState().document.settings.camera_locks[0]).toBe(0);
    store.getState().undo();
    expect(store.getState().document.settings.bank).toBe(0);
  });
});

describe('Camera screen', () => {
  it('shows the derived view summary', () => {
    renderWithTheme(<CameraScreen />);

    expect(screen.getByTestId('camera-view')).toHaveTextContent(
      'heading 0° · pitch -29° · FOV 53.1° · distance 4425 m',
    );
  });

  it('re-aims the target when the heading field is edited', async () => {
    const user = userEvent.setup();
    renderWithTheme(<CameraScreen />);
    const camera = useSceneStore.getState().document.settings.camera_position;
    const target = useSceneStore.getState().document.settings.target_position;

    const heading = screen.getByLabelText('Heading');
    await user.clear(heading);
    await user.type(heading, '30{Enter}');

    const settings = useSceneStore.getState().document.settings;
    expect(settings.heading).toBe(30);
    expect(settings.camera_position).toEqual(camera);
    expect(settings.target_position).not.toEqual(target);
    expect(screen.getByTestId('camera-view')).toHaveTextContent('heading 30°');
  });

  it('moves only the camera when the distance field is edited', async () => {
    const user = userEvent.setup();
    renderWithTheme(<CameraScreen />);
    const target = useSceneStore.getState().document.settings.target_position;

    const distance = screen.getByLabelText('Camera–target distance');
    await user.clear(distance);
    await user.type(distance, '1000{Enter}');

    const settings = useSceneStore.getState().document.settings;
    expect(settings.target_position).toEqual(target);
    expect(viewDistance(settings.camera_position, target)).toBeCloseTo(1000, 6);
    expect(screen.getByTestId('camera-view')).toHaveTextContent('distance 1000 m');
  });

  it('re-places the camera on the terrain when the height field is edited', async () => {
    setTerrainKernel(flatKernel(120));
    generateTerrain();
    await whenTerrainSettled();

    const user = userEvent.setup();
    renderWithTheme(<CameraScreen />);

    const height = screen.getByLabelText('Height above ground');
    await waitFor(() => expect(height).toBeEnabled());
    await user.clear(height);
    await user.type(height, '250{Enter}');

    const settings = useSceneStore.getState().document.settings;
    expect(settings.camera_height).toBe(250);
    expect(settings.camera_position[2]).toBe(120 + 250);
  });

  it('disables a locked axis field', async () => {
    const user = userEvent.setup();
    renderWithTheme(<CameraScreen />);

    expect(screen.getByLabelText('Camera position x')).toBeEnabled();
    await user.click(screen.getByLabelText('X'));

    expect(useSceneStore.getState().document.settings.camera_locks).toEqual([1, 0, 0]);
    expect(screen.getByLabelText('Camera position x')).toBeDisabled();
    expect(screen.getByLabelText('Target position x')).toBeDisabled();
    expect(screen.getByLabelText('Camera position y')).toBeEnabled();
  });

  it('clamps the focal field and lights up the lens presets', async () => {
    const user = userEvent.setup();
    renderWithTheme(<CameraScreen />);

    const focal = screen.getByLabelText('Focal length');
    await user.clear(focal);
    await user.type(focal, '40000{Enter}');
    expect(useSceneStore.getState().document.settings.focal_length).toBe(focalMmToFactor(30000));

    await user.click(screen.getByTestId('wide-angle'));
    expect(useSceneStore.getState().document.settings.focal_length).toBe(focalMmToFactor(16));
    expect(screen.getByTestId('wide-angle')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('zoom-lens')).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByTestId('focal-fov')).toHaveTextContent('FOV 90.0°');

    await user.click(screen.getByTestId('zoom-lens'));
    expect(useSceneStore.getState().document.settings.focal_length).toBe(focalMmToFactor(32));
    expect(screen.getByTestId('zoom-lens')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('wide-angle')).toHaveAttribute('aria-pressed', 'false');
  });

  it('arms one placement mode at a time', async () => {
    const user = userEvent.setup();
    renderWithTheme(<CameraScreen />);

    await user.click(screen.getByTestId('place-camera'));
    expect(useUiStore.getState().placement).toBe('camera');
    expect(screen.getByTestId('place-camera')).toHaveAttribute('aria-pressed', 'true');

    await user.click(screen.getByTestId('place-target'));
    expect(useUiStore.getState().placement).toBe('target');
    expect(screen.getByTestId('place-camera')).toHaveAttribute('aria-pressed', 'false');

    await user.click(screen.getByTestId('place-target'));
    expect(useUiStore.getState().placement).toBe('none');
  });

  it('collapses a run of nudges in one field into one undo step', async () => {
    const user = userEvent.setup();
    renderWithTheme(<CameraScreen />);

    const x = screen.getByLabelText('Camera position x');
    await user.click(x);
    await user.keyboard('{ArrowUp}{ArrowUp}');

    await waitFor(() =>
      expect(useSceneStore.getState().document.settings.camera_position[0]).toBe(3842),
    );
    expect(useSceneStore.getState().past).toHaveLength(1);
  });

  it('toggles auto exposure', async () => {
    const user = userEvent.setup();
    renderWithTheme(<CameraScreen />);

    await user.click(screen.getByLabelText('Auto exposure'));
    expect(useSceneStore.getState().document.settings.auto_exposure).toBe(0);
  });
});
